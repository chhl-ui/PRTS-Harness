/**
 * `MemoryStore.forgetSessionTurns` / `planForgetSession` 级联删除回归测试（FST1–FST4）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applySessionCards, MemoryStore } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

test('FST1: forgetSessionTurns 级联清理该会话 turn、衍生卡/事实、摘要与向量，保留其他会话', () => {
  const t = makeTmp('prts-fst1-')
  const dbPath = t.db('memory.sqlite')
  const m = MemoryStore.open(dbPath)
  try {
    const ta1 = m.recordTurn({ actor: 'owner', sessionId: 'sess-a', turnIndex: 0, speaker: 'user', text: '阿尔法秘密口令是 9527' })
    const ta2 = m.recordTurn({ actor: 'model', sessionId: 'sess-a', turnIndex: 1, speaker: 'assistant', text: '已记录阿尔法秘密口令 9527' })
    const tb1 = m.recordTurn({ actor: 'owner', sessionId: 'sess-b', turnIndex: 0, speaker: 'user', text: '贝塔项目代码是 8848' })

    const cardsA = applySessionCards(m, {
      sessionId: 'sess-a',
      sourceTurnIds: [ta1, ta2],
      cards: {
        preferences: [{ statement: '博士喜欢阿尔法秘密口令展示用表格', when: '展示口令', confidence: 0.9 }],
        states: [{ subject: '博士', predicate: '阿尔法状态', value: '已激活9527', slot: 'alpha-9527', validFromMs: Date.parse('2026-11-24'), confidence: 0.9 }],
        dropped: 0,
      },
    })
    assert.equal(cardsA.preferencesAdded + cardsA.statesAdded, 2)

    applySessionCards(m, {
      sessionId: 'sess-b',
      sourceTurnIds: [tb1],
      cards: {
        preferences: [{ statement: '博士在贝塔项目偏好 Python 脚本', when: '贝塔任务', confidence: 0.9 }],
        states: [],
        dropped: 0,
      },
    })

    m.putSummary({
      summaryId: 'compact-sess-a-1',
      subjectKind: 'compaction',
      subjectId: 'sess-a',
      text: '阿尔法秘密口令 9527 的压缩摘要',
      sourceTurnIds: [ta1, ta2],
    })

    m.putVectors([
      { ownerKind: 'turn', ownerId: ta1, vector: [1, 0, 0] },
      { ownerKind: 'turn', ownerId: tb1, vector: [0, 1, 0] },
    ], 'bge-m3')

    const plan = m.planForgetSession(['sess-a'])
    assert.equal(plan.turns.length, 2)
    assert.equal(plan.facts.length, 2)
    assert.equal(plan.summaries.length, 1)

    const res = m.forgetSessionTurns(['sess-a'], 'owner')
    assert.equal(res.ok, true)
    assert.equal(res.plan?.turns.length, 2)
    assert.equal(res.plan?.facts.length, 2)
    assert.equal(res.plan?.summaries.length, 1)

    assert.equal(m.search({ text: '9527', limit: 10, summaryQuota: 2 }).length, 0)
    assert.equal(m.search({ text: '阿尔法秘密口令', limit: 10, summaryQuota: 2 }).length, 0)
    assert.ok(m.search({ text: '8848', limit: 10 }).length >= 1)
    assert.ok(m.search({ text: '贝塔项目', limit: 10 }).length >= 1)
  } finally {
    m.close()
    t.cleanup()
  }
})

test('FST2: 级联删除在重开与 rebuildProjections 后一致且哈希链完好', () => {
  const t = makeTmp('prts-fst2-')
  const dbPath = t.db('memory.sqlite')
  const m1 = MemoryStore.open(dbPath)
  try {
    const ta = m1.recordTurn({ actor: 'owner', sessionId: 'sess-reopen', turnIndex: 0, speaker: 'user', text: '敏感条目 xyz123' })
    m1.assertFact({
      actor: 'model',
      subject: '博士',
      predicate: '偏好',
      object: 'xyz123 敏感偏好',
      provenance: 'inferred',
      confirmationBasis: 'model-inferred',
      sourceTurnIds: [ta],
    })
    const res = m1.forgetSessionTurns(['sess-reopen'], 'owner')
    assert.equal(res.ok, true)
    assert.equal(m1.verifyChain().ok, true)
  } finally {
    m1.close()
  }

  const m2 = MemoryStore.open(dbPath)
  try {
    m2.rebuildProjections()
    assert.equal(m2.search({ text: 'xyz123', limit: 10 }).length, 0)
    assert.equal(m2.verifyChain().ok, true)
  } finally {
    m2.close()
    t.cleanup()
  }
})

test('FST3: 非 owner actor 调用 forgetSessionTurns 抛 FORBIDDEN', () => {
  const t = makeTmp('prts-fst3-')
  const m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    m.recordTurn({ actor: 'owner', sessionId: 'sess-guard', turnIndex: 0, speaker: 'user', text: 'hello' })
    assert.throws(() => m.forgetSessionTurns(['sess-guard'], 'model'), /FORBIDDEN/)
    assert.throws(() => m.forgetSessionTurns(['sess-guard'], 'system'), /FORBIDDEN/)
  } finally {
    m.close()
    t.cleanup()
  }
})

test('FST4: 不存在的会话返回零计数空计划且不抛错', () => {
  const t = makeTmp('prts-fst4-')
  const m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    const plan = m.planForgetSession(['nonexistent-sess', '  '])
    assert.equal(plan.turns.length, 0)
    assert.equal(plan.facts.length, 0)
    const res = m.forgetSessionTurns(['nonexistent-sess'], 'owner')
    assert.equal(res.ok, true)
    assert.equal(res.plan?.turns.length, 0)
  } finally {
    m.close()
    t.cleanup()
  }
})
