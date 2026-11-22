/**
 * P1-d / ADR-21：按库 `base_seq` 乐观并发防线（防编译幽灵复活与覆写博士裁决）。
 *
 * TDD 先红后绿：
 * - WB1: 编译期间博士删除批内部分 turn → 自动作废重算，绝不幽灵复活；
 * - WB2: 编译期间博士删除批内全部 turn → 作废后发现空批跳过，不二次调模型、游标推进；
 * - WB3: 编译期间博士写入同槽 owner-stated → 检测 owner-fact-asserted 并作废重算，跳过覆写；
 * - WB4: 编译期间博士 correctFact / pinFact → 检测 fact-corrected / fact-pin-changed 并防覆写；
 * - WB5: consolidateProfiles 在模型调用期间 turn 被删 → 作废重算，不生成幽灵画像；
 * - WB6: 持续冲突超 maxConflictRetries → fail-closed（0 写入、游标不推进、stop === 'conflict'）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  MemoryStore,
  consolidateProfiles,
  type TextGenerator,
} from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

function activeFactBodies(dbPath: string): Array<{ fact_id: string; confirmation_basis: string; body: string }> {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare(
      `SELECT f.fact_id, f.confirmation_basis, COALESCE(b.body, '') AS body
         FROM mem_facts f
         LEFT JOIN mem_bodies b ON b.body_ref = f.body_ref
        WHERE f.deleted_at_ms IS NULL AND f.retired_at_ms IS NULL
        ORDER BY f.recorded_at_ms ASC, f.fact_id ASC`,
    ).all() as Array<{ fact_id: string; confirmation_basis: string; body: string }>
  } finally {
    db.close()
  }
}

function activeProfiles(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return (db.prepare(
      'SELECT profile_body FROM mem_profiles WHERE deleted_at_ms IS NULL ORDER BY updated_at_ms ASC',
    ).all() as Array<{ profile_body: string }>).map((r) => r.profile_body)
  } finally {
    db.close()
  }
}

test('WB1 consolidateFacts 期间博士删除批内部分 turn → 作废重算，绝不幽灵复活', async () => {
  const t = makeTmp('prts-wb1-')
  const dbPath = t.db()
  const store = MemoryStore.open(dbPath)
  try {
    const t1 = store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: '我住在杭州' })
    store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 1, speaker: 'user', text: '我喜欢喝拿铁' })

    const prompts: string[] = []
    const gen: TextGenerator = {
      model: 'fake',
      async generate(prompt: string): Promise<string> {
        prompts.push(prompt)
        if (prompts.length === 1) {
          // 模拟模型推理期间博士删除了第一条 turn
          store.forget([t1], 'owner')
          return JSON.stringify([
            { subject: '博士', predicate: '居住', object: '杭州', slot: '居住地', source_index: 0 },
            { subject: '博士', predicate: '饮品偏好', object: '拿铁', slot: '咖啡', source_index: 1 },
          ])
        }
        return JSON.stringify([
          { subject: '博士', predicate: '饮品偏好', object: '拿铁', slot: '咖啡', source_index: 0 },
        ])
      },
    }

    const res = await store.consolidateFacts({ generator: gen, limit: 10, batchSize: 10 })
    assert.equal(prompts.length, 2, '冲突后应自动重算一次')
    assert.ok(!prompts[1]!.includes('杭州'), '重算时已删除的 turn 不应再送入模型')
    assert.equal(res.stop, 'done')
    assert.ok(res.conflicts >= 1, `应计入冲突次数，实得 ${String(res.conflicts)}`)
    assert.ok(res.retries >= 1, `应计入重试次数，实得 ${String(res.retries)}`)
    assert.equal(res.added, 1, '只写入重算后仍存活的 1 条事实')

    const facts = activeFactBodies(dbPath)
    assert.deepEqual(facts.map((f) => f.body), ['拿铁'], '被删除的杭州不得幽灵复活')
    assert.equal(store.verifyChain().ok, true)
  } finally {
    t.cleanup(store)
  }
})

test('WB2 编译期间博士删除批内全部 turn → 作废重算后发现空批跳过，不再调模型且游标推进', async () => {
  const t = makeTmp('prts-wb2-')
  const dbPath = t.db()
  const store = MemoryStore.open(dbPath)
  try {
    const t1 = store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: '临时测试句子 A' })
    const t2 = store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 1, speaker: 'user', text: '临时测试句子 B' })

    let calls = 0
    const gen: TextGenerator = {
      model: 'fake',
      async generate(): Promise<string> {
        calls++
        store.forget([t1, t2], 'owner')
        return JSON.stringify([
          { subject: '博士', predicate: '测试', object: '幽灵事实', slot: '测试', source_index: 0 },
        ])
      },
    }

    const res = await store.consolidateFacts({ generator: gen, limit: 10, batchSize: 10 })
    assert.equal(calls, 1, '批内全部 turn 已删时，重算发现空批直接跳过，不再二次调模型')
    assert.equal(res.added, 0)
    assert.equal(res.conflicts, 1)
    assert.equal(res.retries, 1)
    assert.equal(res.stop, 'done')
    assert.ok(res.cursor > 0, '空批跳过后游标应推进')
    assert.equal(activeFactBodies(dbPath).length, 0)
  } finally {
    t.cleanup(store)
  }
})

test('WB3 编译期间博士写入同槽 owner-stated → 检测 owner-fact-asserted 并作废重算，跳过覆写', async () => {
  const t = makeTmp('prts-wb3-')
  const dbPath = t.db()
  const store = MemoryStore.open(dbPath)
  try {
    store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: '我平常喝美式咖啡' })

    let calls = 0
    const gen: TextGenerator = {
      model: 'fake',
      async generate(): Promise<string> {
        calls++
        if (calls === 1) {
          store.assertFact({
            actor: 'owner', subject: '博士', predicate: '饮品偏好', object: '手冲耶加雪菲',
            slot: '咖啡', provenance: 'stated', confirmationBasis: 'owner-stated',
          })
        }
        return JSON.stringify([
          { subject: '博士', predicate: '饮品偏好', object: '美式咖啡', slot: '咖啡', source_index: 0 },
        ])
      },
    }

    const res = await store.consolidateFacts({ generator: gen, limit: 10, batchSize: 10 })
    assert.equal(calls, 2)
    assert.ok(res.conflicts >= 1)
    assert.ok(res.retries >= 1)
    assert.equal(res.stop, 'done')
    const facts = activeFactBodies(dbPath)
    assert.equal(facts.length, 1, '模型推断不得再同槽覆写博士明说的事实')
    assert.equal(facts[0]?.body, '手冲耶加雪菲')
    assert.equal(facts[0]?.confirmation_basis, 'owner-stated')
  } finally {
    t.cleanup(store)
  }
})

test('WB4 编译期间博士 correctFact / pinFact → 检测 fact-corrected / fact-pin-changed 并防覆写', async () => {
  const t = makeTmp('prts-wb4-')
  const dbPath = t.db()
  const store = MemoryStore.open(dbPath)
  try {
    const f1 = store.assertFact({
      actor: 'system', subject: '博士', predicate: '饮品偏好', object: '旧美式',
      slot: '咖啡', provenance: 'inferred', confirmationBasis: 'model-inferred',
    })

    const seqBeforeCorrect = (store as unknown as { headSeq(): number }).headSeq()
    const f2 = store.correctFact({ factId: f1, object: '博士纠正为拿铁', actor: 'owner' })
    const c1 = (store as unknown as {
      detectWritebackConflicts(seq: number, scope: { relatedFactIds?: string[]; slots?: string[] }): Array<{ kind: string }>
    }).detectWritebackConflicts(seqBeforeCorrect, { relatedFactIds: [f1], slots: ['咖啡'] })
    assert.ok(c1.some((c) => c.kind === 'fact-corrected'), `应命中 fact-corrected，实际：${JSON.stringify(c1)}`)

    const seqBeforePin = (store as unknown as { headSeq(): number }).headSeq()
    store.pinFact({ actor: 'owner', factId: f2, reason: '钉住咖啡偏好' })
    const c2 = (store as unknown as {
      detectWritebackConflicts(seq: number, scope: { relatedFactIds?: string[]; slots?: string[] }): Array<{ kind: string }>
    }).detectWritebackConflicts(seqBeforePin, { relatedFactIds: [f2], slots: ['咖啡'] })
    assert.ok(c2.some((c) => c.kind === 'fact-pin-changed'), `应命中 fact-pin-changed，实际：${JSON.stringify(c2)}`)

    // consolidateFacts 期间博士在另一槽位事实执行 pinFact → 触发作废重算且跳过同槽模型写回
    const fTea = store.assertFact({
      actor: 'system', subject: '博士', predicate: '饮品偏好', object: '乌龙茶',
      slot: '茶饮', provenance: 'inferred', confirmationBasis: 'model-inferred',
    })
    store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: '我最近也喝绿茶' })
    let calls = 0
    const gen: TextGenerator = {
      model: 'fake',
      async generate(): Promise<string> {
        calls++
        if (calls === 1) {
          store.pinFact({ actor: 'owner', factId: fTea, reason: '确认常驻茶饮' })
        }
        return JSON.stringify([
          { subject: '博士', predicate: '饮品偏好', object: '绿茶', slot: '茶饮', source_index: 0 },
        ])
      },
    }
    const res = await store.consolidateFacts({ generator: gen, limit: 10, batchSize: 10 })
    assert.equal(calls, 2)
    assert.ok(res.conflicts >= 1)
    assert.ok(res.retries >= 1)
    const teaBodies = activeFactBodies(dbPath).filter((f) => f.body === '乌龙茶' || f.body === '绿茶').map((f) => f.body)
    assert.deepEqual(teaBodies, ['乌龙茶'], '同槽已被博士钉住后，模型不得再写入覆盖项')
  } finally {
    t.cleanup(store)
  }
})

test('WB5 consolidateProfiles 在模型调用期间批内 turn 被删 → 作废重算，不生成幽灵画像', async () => {
  const t = makeTmp('prts-wb5-')
  const dbPath = t.db()
  const store = MemoryStore.open(dbPath)
  try {
    const t1 = store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: 'I hate spicy food' })
    store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 1, speaker: 'user', text: 'I edit video in Premiere Pro' })

    const db = (store as unknown as { db: DatabaseSync }).db
    const prompts: string[] = []
    const gen: TextGenerator = {
      model: 'fake',
      async generate(prompt: string): Promise<string> {
        prompts.push(prompt)
        if (prompts.length === 1) {
          store.forget([t1], 'owner')
          return JSON.stringify([
            { subject: 'user', aspect: 'food', profile: 'The user dislikes spicy food.' },
            { subject: 'user', aspect: 'video_tool', profile: 'The user edits video in Premiere Pro.' },
          ])
        }
        return JSON.stringify([
          { subject: 'user', aspect: 'video_tool', profile: 'The user edits video in Premiere Pro.' },
        ])
      },
    }

    const res = await consolidateProfiles(db, { generator: gen, batchTurns: 10, maxTurns: 10 })
    assert.equal(prompts.length, 2)
    assert.ok(!prompts[1]!.includes('spicy food'), '重算时已删 turn 不再出现在 prompt 中')
    assert.equal(res.stopped, 'done')
    assert.ok((res.conflicts ?? 0) >= 1)
    assert.ok((res.retries ?? 0) >= 1)
    const profs = activeProfiles(dbPath)
    assert.deepEqual(profs, ['The user edits video in Premiere Pro.'])
  } finally {
    t.cleanup(store)
  }
})

test('WB6 持续冲突超 maxConflictRetries → fail-closed（0 写入、游标不推进、stop === conflict）', async () => {
  const t = makeTmp('prts-wb6-')
  const dbPath = t.db()
  const store = MemoryStore.open(dbPath)
  try {
    store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: '测试持续冲突' })

    let calls = 0
    const gen: TextGenerator = {
      model: 'fake',
      async generate(): Promise<string> {
        calls++
        store.assertFact({
          actor: 'owner', subject: '博士', predicate: '测试', object: `博士并发值-${calls}`,
          slot: '冲突槽', provenance: 'stated', confirmationBasis: 'owner-stated',
        })
        return JSON.stringify([
          { subject: '博士', predicate: '测试', object: '模型并发值', slot: '冲突槽', source_index: 0 },
        ])
      },
    }

    const res = await store.consolidateFacts({
      generator: gen, limit: 10, batchSize: 10, maxConflictRetries: 1,
    })
    assert.equal(calls, 2, '1 次初试 + 1 次重试')
    assert.equal(res.stop, 'conflict')
    assert.equal(res.conflicts, 2)
    assert.equal(res.retries, 1)
    assert.equal(res.cursor, 0, '冲突中止不得推进游标')
    const modelFacts = activeFactBodies(dbPath).filter((f) => f.confirmation_basis === 'model-inferred')
    assert.equal(modelFacts.length, 0, 'fail-closed 不得写出任何 model-inferred 事实')
  } finally {
    t.cleanup(store)
  }
})
