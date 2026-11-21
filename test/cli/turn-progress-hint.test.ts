/**
 * 回合进度提示（`waitIdle` 的 onStall 通道）。
 *
 * 症状：后端不可达时 `agent.followup` 之后没有任何 delta，用户要等满
 * `resolveTurnTimeoutMs()`（默认 120s）才看到「回合未在时限内收敛」。
 * 本测试守住的是**可见性**，不是「回合是否收敛」——提示不终止回合、不改 settled 判定、
 * 不新增轮次、一轮最多一次，且文本以 `[prts]` 开头（chat.ts 现有惯例），
 * 使上游（chat-serve 的 host 通道 / REPL 的 stdout）不会把它当成模型输出。
 *
 * 用假 ctx/agent 而不是真运行时：这条行为只依赖 `ctx.get('agents')` 与
 * `ctx.events`，起真运行时会把 20s 级的等待放大成分钟级。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runChat, resolveProgressHintMs } from '../../src/cli/chat.ts'
import type { Context } from '@deepseek-ai/cordis'

/** 提示的固定前缀：与 chat.ts 里其它宿主文案同源，上游据此区分非模型文本。 */
const HINT_PREFIX = '[prts]'

interface FakeTurn {
  /** 每条 delta 之间的间隔；不传表示这个回合一个 delta 都不发。 */
  deltaEveryMs?: number
  /** 发多少条 delta。 */
  deltaCount?: number
  /** 多少毫秒后把 status 置为 idle；不传表示永远不收敛。 */
  idleAfterMs?: number
}

interface Harness {
  ctx: Context
  printed: string[]
  stop(): void
}

function makeHarness(turn: FakeTurn): Harness {
  const printed: string[] = []
  const handlers = new Map<string, (e: unknown) => void>()
  const timers: ReturnType<typeof setTimeout>[] = []

  const agent = {
    status: 'running',
    followup(): void {
      if (turn.deltaEveryMs !== undefined && turn.deltaCount !== undefined) {
        let sent = 0
        const tick = (): void => {
          if (sent >= (turn.deltaCount ?? 0)) return
          sent += 1
          handlers.get('agent/assistant-stream')?.({
            frame: {
              type: 'chunk',
              attemptId: 'a1',
              chunk: { type: 'text-delta', index: 0, text: `片段${sent}` },
            },
          })
          timers.push(setTimeout(tick, turn.deltaEveryMs))
        }
        timers.push(setTimeout(tick, turn.deltaEveryMs))
      }
      if (turn.idleAfterMs !== undefined) {
        timers.push(setTimeout(() => { agent.status = 'idle' }, turn.idleAfterMs))
      }
    },
  }

  const ctx = {
    get(name: string): unknown {
      if (name !== 'agents') return undefined
      return {
        create: async () => ({ agent }),
        get: () => undefined,
      }
    },
    events: {
      on(name: string, fn: (e: unknown) => void): () => void {
        handlers.set(name, fn)
        return () => { handlers.delete(name) }
      },
    },
  } as unknown as Context

  return {
    ctx,
    printed,
    stop: () => { for (const t of timers) clearTimeout(t) },
  }
}

/** 设好两个环境变量、跑一轮 runChat、复原环境变量。 */
async function runOneTurn(
  turn: FakeTurn,
  env: { progressMs?: string; timeoutMs?: string } = {},
): Promise<{ printed: string[]; replies: string[]; turns: number; ended: Array<{ text: string; settled: boolean }> }> {
  const prevProgress = process.env.PRTS_TURN_PROGRESS_MS
  const prevTimeout = process.env.PRTS_TURN_TIMEOUT_MS
  const set = (key: string, v: string | undefined): void => {
    if (v === undefined) delete process.env[key]
    else process.env[key] = v
  }
  const dir = mkdtempSync(join(tmpdir(), 'progress-hint-'))
  const h = makeHarness(turn)
  const ended: Array<{ text: string; settled: boolean }> = []

  async function* lines(): AsyncIterable<string> {
    yield 'hi'
    yield '/exit'
  }

  try {
    set('PRTS_TURN_PROGRESS_MS', env.progressMs)
    set('PRTS_TURN_TIMEOUT_MS', env.timeoutMs)
    const r = await runChat({
      ctx: h.ctx,
      lines: lines(),
      out: (s) => h.printed.push(s),
      cwd: dir,
      dataRoot: dir,
      sessionId: 'progress-hint-session',
      onTurnEnd: (info) => { ended.push({ text: info.text, settled: info.settled }) },
    })
    return { ...r, printed: h.printed, ended }
  } finally {
    h.stop()
    if (prevProgress === undefined) delete process.env.PRTS_TURN_PROGRESS_MS
    else process.env.PRTS_TURN_PROGRESS_MS = prevProgress
    if (prevTimeout === undefined) delete process.env.PRTS_TURN_TIMEOUT_MS
    else process.env.PRTS_TURN_TIMEOUT_MS = prevTimeout
    rmSync(dir, { recursive: true, force: true })
  }
}

function hints(printed: string[]): string[] {
  return printed.filter((s) => s.startsWith(HINT_PREFIX) && s.includes('尚未收到模型输出'))
}

test('H0 阈值解析：默认 20s、0/负数关闭、非法值回落默认', () => {
  const prev = process.env.PRTS_TURN_PROGRESS_MS
  const at = (v: string | undefined): number => {
    if (v === undefined) delete process.env.PRTS_TURN_PROGRESS_MS
    else process.env.PRTS_TURN_PROGRESS_MS = v
    return resolveProgressHintMs()
  }
  try {
    assert.equal(at(undefined), 20_000, '缺省应 20s')
    assert.equal(at('  '), 20_000, '空白应回落默认')
    assert.equal(at('0'), 0, '0 表示关闭')
    assert.equal(at('-5'), 0, '负数表示关闭')
    assert.equal(at('abc'), 20_000, '非数字回落默认')
    assert.equal(at('Infinity'), 20_000, 'Infinity 回落默认')
    assert.equal(at('500'), 500, '合法值原样生效')
  } finally {
    if (prev === undefined) delete process.env.PRTS_TURN_PROGRESS_MS
    else process.env.PRTS_TURN_PROGRESS_MS = prev
  }
})

test('H1 全程无 delta：N 秒后收到且只收到一次提示', { timeout: 60000 }, async () => {
  const r = await runOneTurn({}, { progressMs: '200', timeoutMs: '1200' })
  const hs = hints(r.printed)
  assert.equal(hs.length, 1, `提示应恰好一次，实际 ${hs.length} 次：${JSON.stringify(r.printed)}`)
  assert.ok(hs[0]!.startsWith(HINT_PREFIX), `提示必须以 ${HINT_PREFIX} 开头：${JSON.stringify(hs[0])}`)
})

test('H2 有 delta 时不提示', { timeout: 60000 }, async () => {
  // 每 100ms 一片、共 6 片 ≈ 600ms，超过 progressMs=300 的总时长，但任何间隙都短于阈值。
  const r = await runOneTurn(
    { deltaEveryMs: 100, deltaCount: 6, idleAfterMs: 900 },
    { progressMs: '300', timeoutMs: '5000' },
  )
  assert.equal(hints(r.printed).length, 0, `有输出时不该提示：${JSON.stringify(r.printed)}`)
  assert.equal(r.replies[0], '片段1片段2片段3片段4片段5片段6', `模型文本不应被提示污染：${JSON.stringify(r.replies)}`)
})

test('H3 PRTS_TURN_PROGRESS_MS=0 关闭提示（回合照常超时）', { timeout: 60000 }, async () => {
  const r = await runOneTurn({}, { progressMs: '0', timeoutMs: '900' })
  assert.equal(hints(r.printed).length, 0, `关闭后不该提示：${JSON.stringify(r.printed)}`)
  assert.equal(r.ended[0]?.settled, false, '关闭提示不应改动 settled 判定')
})

test('H4 提示不影响返回的 text / settled / turns，且不进 replies', { timeout: 60000 }, async () => {
  // 先静默 400ms 触发提示（progressMs=200），随后才收敛。
  const r = await runOneTurn({ idleAfterMs: 400 }, { progressMs: '200', timeoutMs: '5000' })
  const hs = hints(r.printed)
  assert.equal(hs.length, 1, `应提示一次：${JSON.stringify(r.printed)}`)
  assert.equal(r.turns, 1, '不得因提示新增轮次')
  assert.deepEqual(r.replies, [''], `无模型文本时 replies 不受提示影响：${JSON.stringify(r.replies)}`)
  assert.equal(r.ended[0]?.settled, true, '回合照常收敛')
  assert.ok(!r.replies.some((t) => t.includes(HINT_PREFIX)), '提示不得进入模型文本')
})

test('H5 短超时按比例联动：未配 PRTS_TURN_PROGRESS_MS 时取 min(20s, timeout/2)，短超时也能在收敛前给出提示', { timeout: 60000 }, async () => {
  const prevProgress = process.env.PRTS_TURN_PROGRESS_MS
  const prevTimeout = process.env.PRTS_TURN_TIMEOUT_MS
  try {
    delete process.env.PRTS_TURN_PROGRESS_MS
    process.env.PRTS_TURN_TIMEOUT_MS = '12000'
    assert.equal(resolveProgressHintMs(), 6_000, '12s 超时下未显式配 progress 时应联动为 6s（早于 ~15s provider 失败）')
    process.env.PRTS_TURN_TIMEOUT_MS = '120000'
    assert.equal(resolveProgressHintMs(), 20_000, '120s 默认超时下仍封顶 20s')
  } finally {
    if (prevProgress === undefined) delete process.env.PRTS_TURN_PROGRESS_MS
    else process.env.PRTS_TURN_PROGRESS_MS = prevProgress
    if (prevTimeout === undefined) delete process.env.PRTS_TURN_TIMEOUT_MS
    else process.env.PRTS_TURN_TIMEOUT_MS = prevTimeout
  }

  // 端到端：只配 timeoutMs=800、不配 progressMs（联动为 400ms），回合超时前应触发 1 次提示
  const r = await runOneTurn({}, { timeoutMs: '800' })
  assert.equal(hints(r.printed).length, 1, `短超时未配 progressMs 时也应在超时前给出一次提示：${JSON.stringify(r.printed)}`)
})
