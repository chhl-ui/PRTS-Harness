/**
 * 回合超时的来源（S10 教训：硬编码 120s 在本地模型上常态撞墙）。
 *
 * 判别点：
 * - 默认仍是 120s（不改变既有行为，云端模型够用）
 * - `PRTS_TURN_TIMEOUT_MS` 可覆盖（本地模型 59–71 t/s + 多工具调用，120s 不够）
 * - 非法值回落默认，不因配置笔误把超时变成 0 或负数
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveTurnConvergeBeforeMs, resolveTurnTimeoutMs, runChat, waitIdle } from '../../src/cli/chat.ts'
import { makeTmp } from '../support/tmp.ts'

const withEnv = (v: string | undefined): (() => void) => {
  const prev = process.env.PRTS_TURN_TIMEOUT_MS
  if (v === undefined) delete process.env.PRTS_TURN_TIMEOUT_MS
  else process.env.PRTS_TURN_TIMEOUT_MS = v
  return () => {
    if (prev === undefined) delete process.env.PRTS_TURN_TIMEOUT_MS
    else process.env.PRTS_TURN_TIMEOUT_MS = prev
  }
}

test('T1 未设 env 时默认 120000ms（不改变既有行为）', () => {
  const restore = withEnv(undefined)
  try { assert.equal(resolveTurnTimeoutMs(), 120_000) } finally { restore() }
})

test('T2 PRTS_TURN_TIMEOUT_MS 可覆盖', () => {
  const restore = withEnv('300000')
  try { assert.equal(resolveTurnTimeoutMs(), 300_000) } finally { restore() }
})

test('T3 非法值回落默认，不把超时变成 0/负数', () => {
  for (const bad of ['abc', '0', '-5', '']) {
    const restore = withEnv(bad)
    try { assert.equal(resolveTurnTimeoutMs(), 120_000, `输入 ${JSON.stringify(bad)} 应回落默认`) } finally { restore() }
  }
})

test('T4 waitIdle 用给定预算且到底返回 false（不会一直等）', async () => {
  const agent = { status: 'running' } // 永不 idle
  const t0 = Date.now()
  const settled = await waitIdle(agent, 300)
  const elapsed = Date.now() - t0
  assert.equal(settled, false, '永不变 idle 时必须返回 false')
  assert.ok(elapsed < 2000, `应在预算附近返回，实际 ${elapsed}ms`)
})

test('T5 已 idle 的 agent 立即收敛', async () => {
  const settled = await waitIdle({ status: 'idle' }, 5000)
  assert.equal(settled, true)
})

test('T6 resolveTurnConvergeBeforeMs 按超时比例计算并在 <30s 或配 0 时关闭', () => {
  assert.equal(resolveTurnConvergeBeforeMs(240_000, {}), 45_000)
  assert.equal(resolveTurnConvergeBeforeMs(180_000, {}), 45_000)
  assert.equal(resolveTurnConvergeBeforeMs(120_000, {}), 30_000)
  assert.equal(resolveTurnConvergeBeforeMs(60_000, {}), 15_000)
  assert.equal(resolveTurnConvergeBeforeMs(20_000, {}), 0, '短超时不自动触发收敛引导')
  assert.equal(resolveTurnConvergeBeforeMs(240_000, { PRTS_TURN_CONVERGE_BEFORE_MS: '0' }), 0)
  assert.equal(resolveTurnConvergeBeforeMs(240_000, { PRTS_TURN_CONVERGE_BEFORE_MS: '-10' }), 0)
  assert.equal(resolveTurnConvergeBeforeMs(240_000, { PRTS_TURN_CONVERGE_BEFORE_MS: '25000' }), 25_000)
  assert.equal(resolveTurnConvergeBeforeMs(240_000, { PRTS_TURN_CONVERGE_BEFORE_MS: 'abc' }), 45_000)
  assert.equal(resolveTurnConvergeBeforeMs(10_000, { PRTS_TURN_CONVERGE_BEFORE_MS: '99999' }), 5_000, '显式覆盖不得超过总超时的一半')
})

test('T7 runChat 在临近超时前只发一次 agent.steer 收口提醒，收到后及时收敛不触发硬超时', async () => {
  const t = makeTmp('prts-turn-steer-')
  const prevTimeout = process.env.PRTS_TURN_TIMEOUT_MS
  const prevConverge = process.env.PRTS_TURN_CONVERGE_BEFORE_MS
  const prevProgress = process.env.PRTS_TURN_PROGRESS_MS
  process.env.PRTS_TURN_TIMEOUT_MS = '900'
  process.env.PRTS_TURN_CONVERGE_BEFORE_MS = '450'
  process.env.PRTS_TURN_PROGRESS_MS = '0'
  try {
    const steered: unknown[] = []
    let cancelled = 0
    const streamHandlers: Array<(e: unknown) => void> = []
    const agent = {
      status: 'idle',
      followup() {
        agent.status = 'running'
      },
      steer(msg: unknown) {
        steered.push(msg)
        // 收到收口提醒后立即吐出最终汇总并收敛
        for (const h of streamHandlers) {
          h({
            agent: { session: { id: 's-steer' } },
            frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'text-delta', text: '汇总完毕：共 3 项。' } },
          })
        }
        agent.status = 'idle'
      },
      cancel() {
        cancelled += 1
        agent.status = 'idle'
      },
    }
    const ctx = {
      get(name: string) {
        if (name === 'agents') return { create: async () => ({ agent }) }
        return undefined
      },
      events: {
        on(name: string, fn: (e: unknown) => void) {
          if (name === 'agent/assistant-stream') streamHandlers.push(fn)
          return () => {}
        },
      },
    }
    async function* input() {
      yield '跨会话帮我汇总一下'
      yield '/exit'
    }
    const out: string[] = []
    const res = await runChat({
      ctx: ctx as never,
      lines: input(),
      out: (s) => out.push(s),
      cwd: t.dir,
      dataRoot: t.dir,
      sessionId: 's-steer',
    })
    assert.equal(steered.length, 1, '超时前应只发一次 steer 收口提醒')
    assert.equal(cancelled, 0, '提前收敛时不应调用 cancel')
    assert.equal(res.replies[0], '汇总完毕：共 3 项。')
  } finally {
    if (prevTimeout === undefined) delete process.env.PRTS_TURN_TIMEOUT_MS
    else process.env.PRTS_TURN_TIMEOUT_MS = prevTimeout
    if (prevConverge === undefined) delete process.env.PRTS_TURN_CONVERGE_BEFORE_MS
    else process.env.PRTS_TURN_CONVERGE_BEFORE_MS = prevConverge
    if (prevProgress === undefined) delete process.env.PRTS_TURN_PROGRESS_MS
    else process.env.PRTS_TURN_PROGRESS_MS = prevProgress
    t.cleanup()
  }
})

test('T8 runChat 硬超时未收敛时必须调用 agent.cancel({ kind: "system" }) 释放后端槽位', async () => {
  const t = makeTmp('prts-turn-cancel-')
  const prevTimeout = process.env.PRTS_TURN_TIMEOUT_MS
  const prevConverge = process.env.PRTS_TURN_CONVERGE_BEFORE_MS
  const prevProgress = process.env.PRTS_TURN_PROGRESS_MS
  process.env.PRTS_TURN_TIMEOUT_MS = '350'
  process.env.PRTS_TURN_CONVERGE_BEFORE_MS = '0'
  process.env.PRTS_TURN_PROGRESS_MS = '0'
  try {
    const cancelReasons: unknown[] = []
    const agent = {
      status: 'idle',
      followup() {
        agent.status = 'running'
      },
      cancel(reason: unknown) {
        cancelReasons.push(reason)
        setTimeout(() => { agent.status = 'idle' }, 30)
      },
    }
    const ctx = {
      get(name: string) {
        if (name === 'agents') return { create: async () => ({ agent }) }
        return undefined
      },
      events: { on: () => () => {} },
    }
    async function* input() {
      yield '无限卡住的问题'
      yield '/exit'
    }
    const out: string[] = []
    const res = await runChat({
      ctx: ctx as never,
      lines: input(),
      out: (s) => out.push(s),
      cwd: t.dir,
      dataRoot: t.dir,
      sessionId: 's-cancel',
    })
    assert.equal(cancelReasons.length, 1, '硬超时必须调用 agent.cancel 防止僵尸回合继续占槽')
    assert.deepEqual(cancelReasons[0], { kind: 'system' })
    assert.equal(agent.status, 'idle', 'runChat 返回前应短暂等待取消生效释放槽位')
    assert.equal(res.replies[0], '[回合未收敛：等待超时且无任何输出]')
    assert.match(out.join(''), /回合未在时限内收敛，已放弃等待/)
  } finally {
    if (prevTimeout === undefined) delete process.env.PRTS_TURN_TIMEOUT_MS
    else process.env.PRTS_TURN_TIMEOUT_MS = prevTimeout
    if (prevConverge === undefined) delete process.env.PRTS_TURN_CONVERGE_BEFORE_MS
    else process.env.PRTS_TURN_CONVERGE_BEFORE_MS = prevConverge
    if (prevProgress === undefined) delete process.env.PRTS_TURN_PROGRESS_MS
    else process.env.PRTS_TURN_PROGRESS_MS = prevProgress
    t.cleanup()
  }
})
