/**
 * T1-a 写入期卡片的库层前提（先红后绿）：
 *
 * - C1: `assertFact` 的 `confidence` / `applicableWhen` 进事件、重开库后投影可读回；
 * - C2: 同槽状态卡经 `supersedeSameSlot` 取代旧值：旧值默认不可检索、新值可检索，
 *   且旧卡仍可用 `includeRetired` 读到（历史问题不该被删掉）。
 *
 * 卡复用事实层，不新建表——这两条是复用成立的最小证据。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryStore } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

function factIdOf(hits: Array<{ kind: string; id: string }>): string {
  const hit = hits.find((h) => h.kind === 'fact')
  assert.ok(hit !== undefined, '应命中 fact')
  return hit.id
}

test('C1 confidence / applicableWhen 写入后重开库仍可读回（投影不是仅内存）', () => {
  const t = makeTmp('prts-t1a-c1-')
  let m = MemoryStore.open(t.db('memory.sqlite'))
  const turnId = m.recordTurn({
    actor: 'system', sessionId: 'sess-card', turnIndex: 0, speaker: 'user',
    text: '我不喜欢太甜的咖啡', occurredAtMs: Date.now() - 1000,
  })
  try {
    m.assertFact({
      actor: 'model',
      subject: '博士', predicate: '偏好', object: '咖啡不加糖',
      provenance: 'inferred', confirmationBasis: 'model-inferred',
      slot: 'coffee-preference', confidence: 0.82,
      applicableWhen: '推荐饮品时', sourceTurnIds: [turnId],
    })
  } finally {
    m.close()
  }

  m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    const id = factIdOf(m.search({ text: '咖啡' }))
    const meta = m.factMeta([id]).get(id)
    assert.ok(meta !== undefined)
    assert.equal(meta.confidence, 0.82)
    assert.equal(meta.applicableWhen, '推荐饮品时')
    assert.equal(meta.slot, 'coffee-preference')
    assert.deepEqual(meta.sourceTurnIds, [turnId])

    // 不传时保持 null（不猜置信度）
    const plain = m.assertFact({
      actor: 'model', subject: '博士', predicate: '在研', object: '光学设计',
      provenance: 'inferred', confirmationBasis: 'model-inferred',
    })
    const plainMeta = m.factMeta([plain]).get(plain)
    assert.equal(plainMeta?.confidence, null)
    assert.equal(plainMeta?.applicableWhen, null)
  } finally {
    m.close()
    t.cleanup()
  }
})

test('C2 同槽状态卡：新值取代旧值，旧值默认不检索但 includeRetired 仍可读', () => {
  const t = makeTmp('prts-t1a-c2-')
  const m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    const old = m.assertFact({
      actor: 'model', subject: '博士', predicate: '居住城市', object: '北京',
      provenance: 'inferred', confirmationBasis: 'model-inferred',
      slot: 'home-city', validFromMs: 1_600_000_000_000, supersedeSameSlot: true,
      confidence: 0.7,
    })
    const now = m.assertFact({
      actor: 'model', subject: '博士', predicate: '居住城市', object: '杭州',
      provenance: 'inferred', confirmationBasis: 'model-inferred',
      slot: 'home-city', validFromMs: 1_700_000_000_000, supersedeSameSlot: true,
      confidence: 0.9,
    })
    assert.notEqual(old, now)

    const live = m.search({ text: '居住城市' }).filter((h) => h.kind === 'fact')
    assert.equal(live.length, 1)
    assert.equal(live[0]?.id, now)

    const withRetired = m.search({ text: '居住城市', includeRetired: true }).filter((h) => h.kind === 'fact')
    assert.equal(withRetired.length, 2)
    assert.ok(withRetired.some((h) => h.id === old))
  } finally {
    m.close()
    t.cleanup()
  }
})
