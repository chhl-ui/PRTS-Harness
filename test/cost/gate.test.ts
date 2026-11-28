/**
 * 费用配额闸门（V1-16 的「不超过预先冻结的额度」）。
 *
 * 此前 `cost.summary({capUsd})` 的 `exceeded` 在生产里零消费方：额度设了也不会
 * 挡住任何一次模型调用。这里钉住三件事：
 * ① 配置解析（未配=不判、0 合法、写错要报而不是静默失效）；
 * ② 判定（超限拒、未超放、库读不出来时放行并告警）；
 * ③ 接线（runChat 真的不发这一轮、时钟真的不开这个口）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runChat } from '../../src/cli/chat.ts'
import {
  checkCostGate, renderCostReport, resolveCostCap, startOfLocalDay,
} from '../../src/cost/gate.ts'
import type { CostStore, CostSummary } from '../../src/cost/types.ts'
import { attachWakeClock, type WakeReason } from '../../src/runtime/wake-clock.ts'
import { makeTmp } from '../support/tmp.ts'
import type { Context } from '@deepseek-ai/cordis'

async function* lines(...xs: string[]): AsyncIterable<string> {
  for (const x of xs) yield x
}

function bucket(
  inputTokens: number,
  outputTokens: number,
  usd: number,
  cache: { read?: number; write?: number } = {},
): CostSummary['model'] {
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: cache.read ?? 0,
    cacheWriteTokens: cache.write ?? 0,
    usd,
  }
}

const PRICE = { inputPerM: 0.14, outputPerM: 0.28, cacheReadPerM: 0, cacheWritePerM: 0 }
const PRICE_NO_CACHE = { inputPerM: 0.14, outputPerM: 0.28, cacheReadPerM: 0, cacheWritePerM: 0 }
const ZERO_PRICE = { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 }

function summary(over: Partial<CostSummary> = {}): CostSummary {
  const model = over.model ?? bucket(1000, 500, 0.5)
  const consolidation = over.consolidation ?? bucket(200, 100, 0.1)
  return {
    model,
    consolidation,
    totalUsd: over.totalUsd ?? model.usd + consolidation.usd,
    ...(over.capUsd === undefined ? {} : { capUsd: over.capUsd }),
    exceeded: over.exceeded ?? false,
  }
}

/**
 * 只实现闸门/报告用到的 `summary`：`record`/`close` 是接口占位。
 * `exceeded` 与真实库同口径（按调用方传进来的 capUsd 现算），
 * 否则闸门读到的是一个假结论，测的就不是「超没超」而是「fake 会不会算」。
 */
function fakeCost(next: CostSummary | (() => CostSummary)): CostStore {
  return {
    record: () => { /* 闸门不记账 */ },
    summary: (opts = {}) => {
      const base = typeof next === 'function' ? next() : next
      const cap = opts.capUsd
      return {
        ...base,
        ...(cap === undefined ? {} : { capUsd: cap }),
        exceeded: cap !== undefined && base.totalUsd > cap,
      }
    },
    close: () => { /* 无句柄 */ },
  }
}

// ---------------------------------------------------------------- 配置解析

test('CG-G1 额度解析：未配=不判，0 合法，写错进 problems 而不是猜一个上限', () => {
  assert.deepEqual(resolveCostCap({}).problems, [])
  assert.equal(resolveCostCap({}).capUsd, undefined, '未配置时不启用闸门')
  assert.equal(resolveCostCap({ PRTS_COST_CAP_USD: '0' }).capUsd, 0, '0 = 一分钱都不许花，是合法值')
  assert.equal(resolveCostCap({ PRTS_COST_CAP_USD: '2.5' }).capUsd, 2.5)
  const bad = resolveCostCap({ PRTS_COST_CAP_USD: 'abc' })
  assert.equal(bad.capUsd, undefined, '写错不生效——不能把 abc 当成 0 去拦人')
  assert.equal(bad.problems.length, 1)
  assert.match(bad.problems[0] ?? '', /PRTS_COST_CAP_USD/)
  assert.equal(resolveCostCap({ PRTS_COST_CAP_USD: '-1' }).capUsd, undefined)
  assert.equal(resolveCostCap({ PRTS_COST_CAP_USD: '   ' }).capUsd, undefined, '空串按未配处理')

  // 统计起点：ISO 与毫秒都收，非法值也进 problems。
  assert.equal(resolveCostCap({ PRTS_COST_SINCE: '2026-11-12T00:00:00Z' }).sinceMs, Date.parse('2026-11-12T00:00:00Z'))
  assert.equal(resolveCostCap({ PRTS_COST_SINCE: '1762905600000' }).sinceMs, 1762905600000)
  const badSince = resolveCostCap({ PRTS_COST_SINCE: 'yesterday' })
  assert.equal(badSince.sinceMs, undefined)
  assert.equal(badSince.problems.length, 1)
  assert.match(badSince.problems[0] ?? '', /PRTS_COST_SINCE/)
})

// ---------------------------------------------------------------- 判定

test('CG-G2 判定：未配额度或未超 → 放行；超了 → 拒绝并报金额；库坏了 → 放行但告警', () => {
  assert.deepEqual(checkCostGate(undefined, { capUsd: 1 }), { ok: true }, '没有费用库就没有可判的量')
  assert.deepEqual(checkCostGate(fakeCost(summary({ totalUsd: 9, exceeded: true })), {}), { ok: true }, '未配额度不判')

  const under = checkCostGate(fakeCost(summary({ totalUsd: 0.6 })), { capUsd: 1 })
  assert.equal(under.ok, true)

  const over = checkCostGate(fakeCost(summary({ totalUsd: 1.6 })), { capUsd: 1 })
  assert.equal(over.ok, false)
  assert.match(over.message ?? '', /\$1\.6000 \/ \$1\.0000/)
  assert.match(over.message ?? '', /本轮未发送/)
  assert.match(over.message ?? '', /\/cost/)

  const broken = checkCostGate({
    record: () => { /* noop */ },
    summary: () => { throw new Error('db gone') },
    close: () => { /* noop */ },
  }, { capUsd: 1 })
  assert.equal(broken.ok, true, '量不到的数不能拿来当禁令')
  assert.match(broken.warning ?? '', /db gone/)
})

test('CG-G2b 报告的「今日」从本地零点起算', () => {
  const now = new Date(2026, 10, 14, 12, 39, 0).getTime()
  const start = startOfLocalDay(now)
  assert.equal(new Date(start).getHours(), 0)
  assert.equal(new Date(start).getMinutes(), 0)
  assert.ok(start < now && now - start < 86_400_000)
})

// ---------------------------------------------------------------- 渲染

test('CG-G3 /cost 报告：两个账户分开、额度剩余、单价未配要说出来', () => {
  const text = renderCostReport({
    model: bucket(1234, 567, 0.5, { read: 100, write: 200 }),
    consolidation: bucket(89, 12, 0.05),
    totalUsd: 0.55,
    todayUsd: 0.2,
    capUsd: 5,
    sinceMs: Date.parse('2026-11-12T00:00:00Z'),
    price: PRICE,
    consolidationPrice: PRICE,
  })
  assert.match(text, /模型/)
  assert.match(text, /巩固/)
  assert.match(text, /1,234/, 'token 数带千分位')
  assert.match(text, /缓存读 100 · 缓存写 200/, '缓存两路必须可见，不能只显示 input')
  assert.match(text, /\$0\.5500 \/ 额度 \$5\.0000/)
  assert.match(text, /剩余 \$4\.4500/)
  assert.match(text, /自 2026-11-12T00:00:00\.000Z 起算/)

  const noCap = renderCostReport({
    model: bucket(0, 0, 0),
    consolidation: bucket(0, 0, 0),
    totalUsd: 0,
    todayUsd: 0,
    price: ZERO_PRICE,
    consolidationPrice: ZERO_PRICE,
  })
  assert.match(noCap, /未设额度/)
  assert.match(noCap, /单价未配置/, '全 0 不能看起来像「没花钱」')
})

test('CG-G3b 小额金额不显示成 $0.0000；有缓存 token 却没配缓存单价要告警', () => {
  // 本机真实形状：一次调用 1 个未缓存输入 + 5682 个缓存写，金额 $0.00001078。
  const text = renderCostReport({
    model: bucket(1, 38, 0.00001078, { write: 5682 }),
    consolidation: bucket(0, 0, 0),
    totalUsd: 0.00001078,
    todayUsd: 0.00001078,
    capUsd: 0.000001,
    price: PRICE_NO_CACHE,
    consolidationPrice: PRICE_NO_CACHE,
  })
  assert.match(text, /\$0\.000011/, '四位小数会把真实金额抹成 0')
  assert.match(text, /剩余 \$-0\.000010/, '负的剩余要看得出来，但不能是 -0.0000')
  assert.match(text, /缓存 token 5,682 条未计价/)
  assert.match(text, /已超，新回合会被拒/)
})

// ---------------------------------------------------------------- 接线

function chatCtx(hits: { followup: number; created: number }): Context {
  const agent = {
    status: 'idle',
    followup: () => { hits.followup += 1 },
    session: { id: 'sess-cost', append: () => { /* 不需要 */ } },
  }
  return {
    get(name: string): unknown {
      if (name !== 'agents') return undefined
      return {
        get: () => undefined,
        async create(): Promise<unknown> {
          hits.created += 1
          return { agent, dispose: async () => { /* noop */ } }
        },
      }
    },
    on: () => () => {},
  } as unknown as Context
}

test('CG-G4 超额度时 runChat 不发这一轮（followup 为零次），并打出出口', async () => {
  const tmp = makeTmp('prts-cost-gate-')
  const hits = { followup: 0, created: 0 }
  const printed: string[] = []
  try {
    const result = await runChat({
      ctx: chatCtx(hits),
      lines: lines('你好', '/exit'),
      out: (t) => printed.push(t),
      cwd: tmp.dir,
      dataRoot: tmp.dir,
      cost: fakeCost(summary({ totalUsd: 3, exceeded: true })),
      costCap: { capUsd: 1 },
    })
    assert.equal(result.turns, 0, '被闸门挡住的轮次不算一轮对话')
    assert.equal(hits.followup, 0, '不能先发给模型再截断——闸门的意义是不发')
    const text = printed.join('')
    assert.match(text, /费用已超冻结额度/)
    assert.match(text, /\/cost/)
  } finally {
    tmp.cleanup()
  }
})

test('CG-G4b 未超额度照常开口；/cost 打印两个账户', async () => {
  const tmp = makeTmp('prts-cost-view-')
  const hits = { followup: 0, created: 0 }
  const printed: string[] = []
  try {
    const result = await runChat({
      ctx: chatCtx(hits),
      lines: lines('你好', '/cost', '/exit'),
      out: (t) => printed.push(t),
      cwd: tmp.dir,
      dataRoot: tmp.dir,
      cost: fakeCost(summary({ totalUsd: 0.2 })),
      costCap: { capUsd: 5, sinceMs: Date.parse('2026-11-12T00:00:00Z') },
    })
    assert.equal(hits.followup, 1, '未超额度必须照常发')
    assert.equal(result.turns, 1)
    const text = printed.join('')
    assert.match(text, /模型/)
    assert.match(text, /巩固/)
    assert.match(text, /额度 \$5\.0000/)
  } finally {
    tmp.cleanup()
  }
})

test('CG-G4c 未注入费用库时 /cost 明确报不可用，不静默', async () => {
  const tmp = makeTmp('prts-cost-none-')
  const printed: string[] = []
  try {
    await runChat({
      ctx: chatCtx({ followup: 0, created: 0 }),
      lines: lines('/cost', '/exit'),
      out: (t) => printed.push(t),
      cwd: tmp.dir,
      dataRoot: tmp.dir,
    })
    assert.match(printed.join(''), /费用库不可用/)
  } finally {
    tmp.cleanup()
  }
})

test('CG-G5 费用额度用尽时时钟不开这个口（canSpend=false → 不 deliver）', async () => {
  const delivered: WakeReason[] = []
  const reason: WakeReason = { kind: 'intent', text: '该吃药了', refId: 'i1' }
  let allowed = false
  const clock = attachWakeClock({
    collectDue: () => [reason],
    deliver: async (r) => { delivered.push(r) },
    onFired: () => { /* 不关心 */ },
    canSpend: () => allowed,
    now: () => 1_000_000,
    log: () => { /* 静音 */ },
  })
  assert.deepEqual(await clock.tick(), [])
  assert.equal(delivered.length, 0, '额度用尽时不能起离屏会话')
  assert.equal(clock.stats().skipped, 1, '算跳过，不算投递失败——失败会把时钟打到自停')

  allowed = true
  assert.equal((await clock.tick()).length, 1)
  assert.equal(delivered.length, 1, '额度恢复后照常开口')
})

test('CG-G6 运行时把额度接到时钟，并把费用句柄交给所有者通道（源码守卫）', () => {
  const start = readFileSync(fileURLToPath(new URL('../../src/runtime/start.ts', import.meta.url)), 'utf8')
  const wakeClock = readFileSync(fileURLToPath(new URL('../../src/runtime/boot/wake-clock-wiring.ts', import.meta.url)), 'utf8')
  assert.match(wakeClock, /canSpend:\s*\(\)\s*=>\s*checkCostGate\(/, '时钟必须走同一个闸门')
  assert.match(start, /\breturn \{[\s\S]*?\bcost,/, 'startRuntime 必须把 cost 句柄暴露给 chat')
  const builder = readFileSync(fileURLToPath(new URL('../../src/cli/owner-chat-deps.ts', import.meta.url)), 'utf8')
  assert.match(builder, /cost:\s*app\.cost/, 'ChatDeps 的 cost 必须在单一组装点接')
  assert.match(builder, /costCap:\s*app\.costCap/, '闸门配置同上')
})
