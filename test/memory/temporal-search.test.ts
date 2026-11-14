/**
 * P1a：查询侧时间线索进入检索排序（RED 先行）。
 *
 * 背景：temporal-reasoning 占 80/263 漏检。检索只用词面，问题里的
 * "yesterday / on 2023-04-10 / in 2023" 这些线索被整体丢掉。这里钉住
 * 最小契约：有明确日期线索时，线索窗口内的 turn 应排在更近但不在窗口内的
 * 同样匹配之前；没有线索时行为不变（对照）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

const NOW = Date.UTC(2023, 4, 8, 12, 0) // 2023-05-08

function seed(m: MemoryStore): { oldId: string; recentId: string } {
  const oldId = m.recordTurn({
    actor: 'system', sessionId: 's-old', turnIndex: 0, speaker: 'user',
    text: 'I went running in the park',
    occurredAtMs: Date.UTC(2023, 3, 10, 9, 0), // 2023-04-10
  })
  const recentId = m.recordTurn({
    actor: 'system', sessionId: 's-recent', turnIndex: 0, speaker: 'user',
    text: 'I went running in the park',
    occurredAtMs: Date.UTC(2023, 4, 7, 9, 0), // 2023-05-07
  })
  return { oldId, recentId }
}

test('TS1 明确的日期线索把窗口内旧 turn 排到更近的 turn 前面', () => {
  const t = makeTmp('prts-mem-temporal-')
  const m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    const { oldId } = seed(m)
    const hits = m.search({ text: 'running on 2023-04-10', nowMs: NOW, limit: 2 })
    assert.equal(hits.length, 2)
    assert.equal(hits[0]?.id, oldId, '日期线索窗口内的 turn 应排第一')
  } finally {
    t.cleanup(m)
  }
})

test('TS2 没有时间线索时排序不变（对照：不能把 boost 写成全局偏好）', () => {
  const t = makeTmp('prts-mem-temporal-')
  const m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    const { recentId } = seed(m)
    const hits = m.search({ text: 'running', nowMs: NOW, limit: 2 })
    assert.equal(hits.length, 2)
    assert.equal(hits[0]?.id, recentId, '无线索时应按原有 recency 排序')
  } finally {
    t.cleanup(m)
  }
})
