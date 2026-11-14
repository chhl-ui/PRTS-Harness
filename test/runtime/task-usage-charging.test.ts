/**
 * D5：回合用量计费接线（`chargeUsage` 从「无人调用」变成「按回合计」）。
 *
 * 语义（本轮定下的口径）：
 * - 计量发生在**回合边界**（`agent/turn-stopping`）：`rounds` +1（一次回合，不是一次模型调用）、
 *   `ms` = 回合墙钟（`agent/inbox/claimed` → turn-stopping）、`costUsd` = 该回合累计
 *   （每个 usage chunk 用 `priceOf` 折成美元后相加）。
 * - 只有会话在账本里绑定任务才计（时钟/子任务会话没有绑定，`taskForSession` 为 undefined）。
 * - 计费失败只打日志：不能因为账本写失败改变回合结果。
 *
 * 先红后绿的依据：修复前 `chargeUsage` 在 `src/` 零调用点，usage 恒为 0.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startRuntime } from '../../src/runtime/start.ts'
import { scriptedLlmPlugin } from '../support/scripted-llm.ts'
import { runTurn } from '../support/drive.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'
const prtsYml = fileURLToPath(new URL('../../config/prts.yml', import.meta.url))
const OWNER = { kind: 'owner' } as const

async function boot(t: ReturnType<typeof makeTmp>) {
  mkdirSync(join(t.dir, 'data'), { recursive: true })
  mkdirSync(join(t.dir, 'ws'), { recursive: true })
  return startRuntime({
    configPath: prtsYml,
    dataRoot: join(t.dir, 'data'),
    workspace: join(t.dir, 'ws'),
    mode: 'normal',
    patches: [{ id: 'llm-deepseek', disabled: true }],
  })
}

function bindTask(
  app: Awaited<ReturnType<typeof boot>>,
  sessionId: string,
  budget?: { maxRounds?: number; maxCostUsd?: number },
): string {
  const created = app.ledger.create(OWNER, {
    title: '用量计费', objective: '计费测试', acceptance: { kind: 'owner-confirm' },
    ...(budget === undefined ? {} : { budget }),
  })
  const active = app.ledger.activate(OWNER, { id: created.id, revision: created.revision })
  app.ledger.bindSession(OWNER, { id: active.id, revision: active.revision }, sessionId)
  return active.id
}

test('U1 绑定任务的回合结束 → rounds/ms/costUsd 都记进账本', { skip: !WIN, timeout: 180000 }, async () => {
  const t = makeTmp('prts-usage-')
  const prev = process.env.PRTS_PRICE_INPUT_PER_M
  // 10 input tokens × 1,000,000 USD/M = 10 USD，便于断言 token→美元真的走了 priceOf。
  process.env.PRTS_PRICE_INPUT_PER_M = '1000000'
  let app: Awaited<ReturnType<typeof boot>> | undefined
  try {
    app = await boot(t)
    scriptedLlmPlugin([{ text: 'done' }]).apply(app.ctx)
    const taskId = bindTask(app, 'sess-usage-1')
    await runTurn(app.ctx, '你好', { cwd: join(t.dir, 'ws'), sessionId: 'sess-usage-1' })

    const snap = app.ledger.get(taskId as never)
    assert.equal(snap.usage.rounds, 1, '一次回合记 1 round（不是一次模型调用）')
    assert.ok(snap.usage.ms >= 0, `ms 应为非负数：${snap.usage.ms}`)
    assert.ok(Math.abs(snap.usage.costUsd - 10) < 1e-9, `costUsd 应由 token 按单价折算，实得 ${snap.usage.costUsd}`)
  } finally {
    await app?.dispose()
    if (prev === undefined) delete process.env.PRTS_PRICE_INPUT_PER_M
    else process.env.PRTS_PRICE_INPUT_PER_M = prev
    t.cleanup()
  }
})

test('U2 未绑定任务的会话不计费，也不报错', { skip: !WIN, timeout: 180000 }, async () => {
  const t = makeTmp('prts-usage-')
  let app: Awaited<ReturnType<typeof boot>> | undefined
  try {
    app = await boot(t)
    scriptedLlmPlugin([{ text: 'done' }]).apply(app.ctx)
    const created = app.ledger.create(OWNER, {
      title: '没人绑它', objective: '对照', acceptance: { kind: 'owner-confirm' },
    })
    const active = app.ledger.activate(OWNER, { id: created.id, revision: created.revision })
    await runTurn(app.ctx, '你好', { cwd: join(t.dir, 'ws'), sessionId: 'sess-unbound' })

    const snap = app.ledger.get(active.id)
    assert.equal(snap.usage.rounds, 0, '未绑定的任务不应被计费')
    assert.equal(snap.usage.costUsd, 0)
  } finally {
    await app?.dispose()
    t.cleanup()
  }
})

test('U3 计费触发预算：maxRounds=0 的绑定任务在回合结束时转 blocked', { skip: !WIN, timeout: 180000 }, async () => {
  const t = makeTmp('prts-usage-')
  let app: Awaited<ReturnType<typeof boot>> | undefined
  try {
    app = await boot(t)
    scriptedLlmPlugin([{ text: 'done' }]).apply(app.ctx)
    const taskId = bindTask(app, 'sess-budget', { maxRounds: 0 })
    await runTurn(app.ctx, '你好', { cwd: join(t.dir, 'ws'), sessionId: 'sess-budget' })

    const snap = app.ledger.get(taskId as never)
    assert.equal(snap.phase, 'blocked', '超出 maxRounds 应转 blocked')
    assert.match(snap.blockedReason?.message ?? '', /rounds/, JSON.stringify(snap.blockedReason))
    assert.equal(snap.blockedReason?.by, 'system', '预算阻塞的 actor 是 system/budget')
  } finally {
    await app?.dispose()
    t.cleanup()
  }
})
