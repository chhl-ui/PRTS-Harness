/**
 * `src/memory/store.ts` 内部子域拆解测试（SM1—SM3）。
 *
 * 检验被抽离的子域辅助模块（forget-ops / benchmark-import / observability-ops）
 * 能独立对 SQLite 连接 / 回调工作，且 `MemoryStore` 对外方法继续同源委托。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { openMemoryDb } from '../../src/memory/schema.ts'
import { MemoryStore } from '../../src/memory/store.ts'
import { buildForgetPlan, readBodyForForget } from '../../src/memory/forget-ops.ts'
import { importLoCoMoData, importLongMemEvalData } from '../../src/memory/benchmark-import.ts'
import {
  queryLonelyFacts,
  queryFactImportanceStats,
  queryInjectionRecords,
} from '../../src/memory/observability-ops.ts'

describe('store.ts 内部子域模块拆解', () => {
  it('SM1: forget-ops 独立提供 buildForgetPlan 与 readBodyForForget，与 MemoryStore 同源', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prts-sm1-'))
    try {
      const dbPath = join(dir, 'mem.sqlite')
      const store = MemoryStore.open(dbPath)
      const turnId = store.recordTurn({
        actor: 'owner',
        sessionId: 's1',
        turnIndex: 0,
        speaker: 'user',
        text: '测试遗忘级联正文',
      })
      const factId = store.assertFact({
        actor: 'owner',
        subject: '博士',
        predicate: '测试偏好',
        object: '黑咖啡',
        provenance: 'stated',
        confirmationBasis: 'owner-stated',
        sourceTurnIds: [turnId],
      })
      store.close()

      const db = openMemoryDb(dbPath)
      try {
        assert.equal(readBodyForForget(db, 'turn', turnId), '测试遗忘级联正文')
        assert.equal(readBodyForForget(db, 'fact', factId), '黑咖啡')
        const plan = buildForgetPlan(db, [turnId, 'turn-nonexistent'])
        assert.deepEqual(plan.turns, [turnId])
        assert.deepEqual(plan.facts, [factId])
        assert.equal(plan.causeOf[factId], turnId)
        assert.deepEqual(plan.notFound, ['turn-nonexistent'])
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('SM2: benchmark-import 独立驱动 LoCoMo 与 LongMemEval 结构导入', () => {
    const recorded: Array<{ sessionId: string; text: string; isEvidence?: boolean }> = []
    const loStats = importLoCoMoData((input) => {
      recorded.push({ sessionId: input.sessionId, text: input.text })
      return `turn-${recorded.length}`
    }, [
      {
        sample_id: 'loc1',
        conversation: {
          session_1_date_time: '2026-11-01T10:00:00Z',
          session_1: [{ speaker: 'Alice', dia_id: 'd1', text: 'hello locomo' }],
        },
      },
    ])
    assert.equal(loStats.sessions, 1)
    assert.equal(loStats.turns, 1)
    assert.equal(recorded[0]?.sessionId, 'loc1/session_1')

    const lmeStats = importLongMemEvalData((input) => {
      recorded.push({ sessionId: input.sessionId, text: input.text, isEvidence: input.isEvidence })
      return `turn-${recorded.length}`
    }, [
      {
        question_id: 'q42',
        haystack_session_ids: ['hs1'],
        haystack_dates: ['2026-11-01T12:00:00Z'],
        haystack_sessions: [[{ role: 'user', content: 'evidence turn', has_answer: true }]],
      },
    ])
    assert.equal(lmeStats.sessions, 1)
    assert.equal(lmeStats.turns, 1)
    assert.equal(lmeStats.evidence, 1)
    assert.equal(recorded[1]?.isEvidence, true)
  })

  it('SM3: observability-ops 独立查询 lonelyFacts / factImportanceStats / injectionRecords', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prts-sm3-'))
    try {
      const dbPath = join(dir, 'mem.sqlite')
      const store = MemoryStore.open(dbPath)
      const fHigh = store.assertFact({
        actor: 'owner',
        subject: '博士',
        predicate: '长期研究',
        object: '超对称量子力学',
        provenance: 'stated',
        confirmationBasis: 'owner-stated',
        importance: 0.78,
      })
      store.recordInjection({
        sessionId: 'sess-obs',
        turn: 1,
        step: 1,
        injected: 1,
        hitIds: [fHigh],
        kinds: { fact: 1 },
        usedChars: 42,
        limit: 2000,
        outcome: 'injected',
      })
      store.close()

      const db = openMemoryDb(dbPath)
      try {
        const nowMs = Date.now() + 20 * 86_400_000
        const lonely = queryLonelyFacts(db, 'prts', { nowMs })
        assert.equal(lonely.length, 1)
        assert.equal(lonely[0]?.factId, fHigh)

        const stats = queryFactImportanceStats(db, 'prts', { nowMs })
        assert.equal(stats.active, 1)
        assert.equal(stats.eligible, 1)
        assert.equal(stats.maxImportance, 0.78)

        const recs = queryInjectionRecords(db, { sessionId: 'sess-obs' })
        assert.equal(recs.length, 1)
        assert.deepEqual(recs[0]?.hitIds, [fHigh])
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
