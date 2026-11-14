/**
 * P1b：排序后的多会话多样性约束（RED 先行）。
 *
 * 假设：multi-session 的漏检（88/263）来自 top-8 被单一会话挤占。
 * 契约：`diversityCap > 0` 时，每个 session 最多返回 N 条 turn；
 * 0 = 关闭，行为与原来完全一致（对照）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

const NOW = Date.UTC(2023, 4, 8, 12, 0)
const DAY = 86_400_000

function seed(m: MemoryStore): { aIds: string[]; bId: string } {
  const aIds: string[] = []
  for (let i = 0; i < 5; i += 1) {
    aIds.push(m.recordTurn({
      actor: 'system', sessionId: 's-a', turnIndex: i, speaker: 'user',
      text: `I went running in the park, session a turn ${i}`,
      occurredAtMs: NOW - i * 60_000, // 都比 B 新
    }))
  }
  const bId = m.recordTurn({
    actor: 'system', sessionId: 's-b', turnIndex: 0, speaker: 'user',
    text: 'I went running in the park, session b turn 0',
    occurredAtMs: NOW - 10 * DAY,
  })
  return { aIds, bId }
}

test('DV1 diversityCap=2 时单会话最多两条，另一个会话能进 top-3', () => {
  const t = makeTmp('prts-mem-diversity-')
  const m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    const { bId } = seed(m)
    const hits = m.search({ text: 'running in the park', nowMs: NOW, limit: 3, diversityCap: 2 })
    assert.equal(hits.length, 3)
    assert.equal(hits.filter((h) => h.sessionId === 's-a').length, 2)
    assert.ok(hits.some((h) => h.id === bId), '另一个会话的 turn 应入选')
  } finally {
    t.cleanup(m)
  }
})

test('DV2 diversityCap=0（默认）时行为不变：top-3 全来自更近的会话', () => {
  const t = makeTmp('prts-mem-diversity-')
  const m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    const { bId } = seed(m)
    const hits = m.search({ text: 'running in the park', nowMs: NOW, limit: 3 })
    assert.equal(hits.length, 3)
    assert.ok(hits.every((h) => h.sessionId === 's-a'))
    assert.ok(!hits.some((h) => h.id === bId))
  } finally {
    t.cleanup(m)
  }
})
