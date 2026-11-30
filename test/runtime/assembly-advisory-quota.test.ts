/**
 * RSI Slice 4B · `skill` + `meta-asset` Tier 3 合并建议配额单测（先红后绿）：
 * AQ1 双链并发超限优先裁掉旧 skill 链并保留双门禁 meta-asset、
 * AQ2 单链（仅 skill 或仅 meta-asset）不受合并配额误伤、
 * AQ3 双链合计在配额内两者均保留且指标正确记录。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { attachAssembly } from '../../src/runtime/assembly.ts'

function mkMsg(id: string, text: string): { id: string; role: string; content: Array<{ type: string; text: string }> } {
  return { id, role: 'user', content: [{ type: 'text', text }] }
}

test('AQ1 skill 与 meta-asset 并发超出 advisoryMaxTokens 时优先裁 skill、保留 meta-asset', async () => {
  let hookFn: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  let delivered: readonly string[] = []
  let recordedDropped: string[] = []
  const asm = attachAssembly(
    { on: (_n, fn) => { hookFn = fn; return () => {} } },
    {
      advisoryMaxTokens: 50,
      onDelivered: (chains) => { delivered = chains },
      record: (inp) => { recordedDropped = [...(inp.droppedChains ?? [])] },
    },
  )
  try {
    const res = await hookFn!(
      { agent: { session: { id: 's-aq1' } }, turn: 1, step: 1 },
      async () => ({
        kind: 'enter',
        messages: [
          mkMsg('user-1', 'hello'),
          mkMsg('skill-1', 'a'.repeat(80)),       // ~40 tokens
          mkMsg('meta-asset-1', 'b'.repeat(80)),  // ~40 tokens => total 80 > 50
        ],
      }),
    ) as { kind: string; messages: Array<{ id?: string }> }
    assert.equal(res.kind, 'enter')
    const ids = res.messages.map((m) => m.id)
    assert.equal(ids.includes('skill-1'), false, '并发超限应先裁掉旧 skill 链')
    assert.equal(ids.includes('meta-asset-1'), true, '应保留通过双门禁的 meta-asset 链')
    assert.ok(recordedDropped.includes('skill'))
    assert.deepEqual(delivered, ['meta-asset'])
  } finally {
    asm.dispose()
  }
})

test('AQ2 仅有 skill 或仅有 meta-asset 单链时不触发双链合并裁剪', async () => {
  let hookFn: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const asm = attachAssembly(
    { on: (_n, fn) => { hookFn = fn; return () => {} } },
    { advisoryMaxTokens: 50 },
  )
  try {
    const resSkill = await hookFn!(
      { agent: { session: { id: 's-aq2' } }, turn: 1, step: 1 },
      async () => ({
        kind: 'enter',
        messages: [mkMsg('user-1', 'hello'), mkMsg('skill-1', 'a'.repeat(160))],
      }),
    ) as { messages: Array<{ id?: string }> }
    assert.equal(resSkill.messages.some((m) => m.id === 'skill-1'), true, '仅 skill 单链时不应被双链配额误裁')

    const resMeta = await hookFn!(
      { agent: { session: { id: 's-aq2' } }, turn: 1, step: 2 },
      async () => ({
        kind: 'enter',
        messages: [mkMsg('user-1', 'hello'), mkMsg('meta-asset-1', 'b'.repeat(160))],
      }),
    ) as { messages: Array<{ id?: string }> }
    assert.equal(resMeta.messages.some((m) => m.id === 'meta-asset-1'), true, '仅 meta-asset 单链时不应被误裁')
  } finally {
    asm.dispose()
  }
})

test('AQ3 双链合计未超过 advisoryMaxTokens 时两者完整保留', async () => {
  let hookFn: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const asm = attachAssembly(
    { on: (_n, fn) => { hookFn = fn; return () => {} } },
    { advisoryMaxTokens: 200 },
  )
  try {
    const res = await hookFn!(
      { agent: { session: { id: 's-aq3' } }, turn: 1, step: 1 },
      async () => ({
        kind: 'enter',
        messages: [
          mkMsg('user-1', 'hello'),
          mkMsg('skill-1', 'a'.repeat(60)),
          mkMsg('meta-asset-1', 'b'.repeat(60)),
        ],
      }),
    ) as { messages: Array<{ id?: string }> }
    assert.equal(res.messages.some((m) => m.id === 'skill-1'), true)
    assert.equal(res.messages.some((m) => m.id === 'meta-asset-1'), true)
  } finally {
    asm.dispose()
  }
})
