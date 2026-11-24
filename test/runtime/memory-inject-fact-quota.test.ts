/**
 * T1-a：事实卡独立名额（`factQuota`）。
 *
 * 钉住两件事：
 * - FQ1 打开 factQuota 时，事实不占 `limit` 内名额，turn 的注入面与基线一致，卡只做增量；
 * - FQ2 默认 0 时保持旧行为：所有命中同池竞争，前 limit 条原样截断。
 *
 * 用最小 stub store（只实现注入路径用到的三个方法），不起真实库。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { attachMemoryInjection } from '../../src/runtime/memory-inject.ts'
import type { MemoryHit, MemoryStore } from '../../src/memory/index.ts'

type Handler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

function fakeHookCtx(): { ctx: { on(name: string, fn: Handler): () => void }; fire: Handler } {
  let handler: Handler | undefined
  return {
    ctx: { on(name: string, fn: Handler): () => void { if (name === 'agent/pre-step') handler = fn; return () => {} } },
    fire: (payload, next) => {
      if (handler === undefined) throw new Error('未注册 agent/pre-step')
      return handler(payload, next)
    },
  }
}

function hit(kind: MemoryHit['kind'], id: string, text: string): MemoryHit {
  return {
    kind, id, score: 10, origin: 'live', text, recallPath: 'fts-trigram' as const,
    ...(kind === 'turn' ? { sessionId: 'sess-other', turnIndex: 0, occurredAtMs: 1_700_000_000_000 } : {}),
    ...(kind === 'fact' ? { provenance: 'inferred' as const } : {}),
  }
}

function stubStore(hits: MemoryHit[]): MemoryStore {
  return {
    search: () => hits,
    recentCorrections: () => [],
    recordInjection: () => {},
  } as unknown as MemoryStore
}

function payloadOf(text: string): unknown {
  return {
    agent: { session: { id: 'sess-inject' } },
    messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }],
    turn: 1,
    step: 1,
  }
}

async function fire(deps: Parameters<typeof attachMemoryInjection>[1]): Promise<string> {
  const fake = fakeHookCtx()
  const att = attachMemoryInjection(fake.ctx, deps)
  try {
    const payload = payloadOf('我之前说过的光学偏好是什么？') as { messages: unknown[] }
    const out = await fake.fire(payload, async () => ({ kind: 'enter', messages: [...payload.messages] })) as {
      messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>
    }
    assert.equal(out.messages.length, 2)
    return out.messages[1]?.content?.[0]?.text ?? ''
  } finally {
    att.dispose()
  }
}

const HITS = [
  hit('turn', 't1', 'TURN-ONE 光学'),
  hit('turn', 't2', 'TURN-TWO 光学'),
  hit('turn', 't3', 'TURN-THREE 光学'),
  hit('fact', 'f1', 'PREF-CARD 光学偏好'),
  hit('fact', 'f2', 'STATE-CARD 光学状态'),
]

test('FQ1 factQuota>0：turn 占满 limit，卡不挤名额、另取 N 条', async () => {
  const text = await fire({ store: stubStore(HITS), limit: 2, factQuota: 2 })
  assert.match(text, /TURN-ONE/)
  assert.match(text, /TURN-TWO/)
  assert.doesNotMatch(text, /TURN-THREE/, 'turn 名额仍是 limit=2')
  assert.match(text, /PREF-CARD/, '卡以独立名额注入')
  assert.match(text, /STATE-CARD/, '最多 factQuota=2 条')
})

test('FQ2 factQuota=0：旧行为，同池竞争只取前 limit 条', async () => {
  const text = await fire({ store: stubStore(HITS), limit: 2 })
  assert.match(text, /TURN-ONE/)
  assert.match(text, /TURN-TWO/)
  assert.doesNotMatch(text, /PREF-CARD/, '默认不额外注入事实')
  assert.doesNotMatch(text, /STATE-CARD/)
})
