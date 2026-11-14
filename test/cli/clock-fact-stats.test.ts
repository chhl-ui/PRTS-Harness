/**
 * `/clock` 的「惦记候选」观测行（2026-11-14 挂账核查的可见化）。
 *
 * 背景：`lonelyFacts` 在生产上永远返回空——阈值 0.6，而 59 条事实最高 0.542。
 * 「没事可惦记」和「阈值够不着」在终端上是同一句话（从没提过），
 * 这条输出把两个数字摆出来，免得下次再靠翻库才发现。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { runChat } from '../../src/cli/chat.ts'
import type { WakeClock, WakeClockStats } from '../../src/runtime/wake-clock.ts'
import type { MemoryStore } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'
import type { Context } from '@deepseek-ai/cordis'

async function* lines(...xs: string[]): AsyncIterable<string> {
  for (const x of xs) yield x
}

const fakeCtx = {
  get(name: string): unknown {
    if (name !== 'agents') return undefined
    const agent = { status: 'idle', followup: () => {}, session: { id: 'sess', append: () => {} } }
    return {
      get: () => undefined,
      async create(): Promise<unknown> { return { agent, dispose: async () => {} } },
    }
  },
  on: () => () => {},
} as unknown as Context

function fakeClock(): WakeClock {
  const stats: WakeClockStats = {
    ticks: 1, fired: 0, skipped: 1, failures: 0, unanswered: 0, stopped: false,
    lastFiredAtMs: null, lastReason: null,
  }
  return {
    start(): void {},
    stop(): void {},
    async tick(): Promise<never[]> { return [] },
    stats: () => ({ ...stats }),
  }
}

function fakeMemory(impl: () => { active: number; maxImportance: number | null; eligible: number; minImportance: number }): MemoryStore {
  return { factImportanceStats: impl } as unknown as MemoryStore
}

async function chat(dataRoot: string, memory: MemoryStore | undefined, env: Record<string, string> = {}): Promise<string> {
  const printed: string[] = []
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
  try {
    await runChat({
      ctx: fakeCtx,
      lines: lines('/clock', '/exit'),
      out: (s) => printed.push(s),
      cwd: dataRoot,
      dataRoot,
      clock: fakeClock(),
      ...(memory === undefined ? {} : { memory }),
    })
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  return printed.join('')
}

test('CLK21 /clock 打出惦记候选数与当前最高重要性（生产形状：0 条 / 最高 0.542）', async () => {
  const t = makeTmp('prts-clock-facts-')
  try {
    const memory = fakeMemory(() => ({ active: 59, maxImportance: 0.542, eligible: 0, minImportance: 0.6 }))
    const text = await chat(t.dir, memory)
    assert.match(text, /惦记候选：0 条/)
    assert.match(text, /阈值 0\.60/)
    assert.match(text, /有效事实 59/)
    assert.match(text, /最高重要性 0\.542/)
  } finally { t.cleanup() }
})

test('CLK22 有候选时如实显示条数；空库显示「—」而不是 0', async () => {
  const t = makeTmp('prts-clock-facts-')
  try {
    const withCandidates = await chat(t.dir, fakeMemory(() => ({ active: 3, maxImportance: 0.9, eligible: 2, minImportance: 0.6 })))
    assert.match(withCandidates, /惦记候选：2 条/)

    const empty = await chat(t.dir, fakeMemory(() => ({ active: 0, maxImportance: null, eligible: 0, minImportance: 0.6 })))
    assert.match(empty, /有效事实 0，最高重要性 —/)
  } finally { t.cleanup() }
})

test('CLK23 阈值显示跟随 PRTS_CLOCK_FACT_MIN_IMPORTANCE（与时钟判定同一函数）', async () => {
  const t = makeTmp('prts-clock-facts-')
  try {
    const memory = fakeMemory(() => ({ active: 10, maxImportance: 0.8, eligible: 4, minImportance: 0.7 }))
    const text = await chat(t.dir, memory, { PRTS_CLOCK_FACT_MIN_IMPORTANCE: '0.7' })
    assert.match(text, /阈值 0\.70/, '改配置后显示与判定不能各说各的')
  } finally { t.cleanup() }
})

test('CLK24 读取失败只降级这一行，不影响 /clock 其余输出', async () => {
  const t = makeTmp('prts-clock-facts-')
  try {
    const memory = fakeMemory(() => { throw new Error('db gone') })
    const text = await chat(t.dir, memory)
    assert.match(text, /惦记候选：读取失败（db gone）/)
    assert.match(text, /tick 1/, '时钟统计仍要打出来')
  } finally { t.cleanup() }
})
