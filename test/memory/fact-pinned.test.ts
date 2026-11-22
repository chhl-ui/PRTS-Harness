/**
 * P1-c 前半 / ADR-03：`mem_facts.pinned` 与 `proposed_pin` 落库与 L3 遗忘豁免。
 *
 * 覆盖：
 * - PIN1: owner pinFact / unpinFact / assertFact({ pinned: true }) 与 listPinnedFacts；
 * - PIN2: model / system 调用 pinFact / unpinFact / assertFact({ pinned: true }) 抛 FORBIDDEN；
 * - PIN3: proposePinFact 仅置 proposed_pin=1，owner pinFact 转正并清零 proposed_pin；
 * - PIN4: L3 遗忘豁免：retireFacts 与 model-inferred 同槽取代均跳过 pinned=1；
 * - PIN5: correctFact 继承 pinned=1 且旧行清零；L4 forget 硬删可彻底删除 pinned=1；
 * - PIN6: verifyChain 与 rebuildProjections 一致性，及老库缺列幂等补列迁移。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { MemoryStore, RETIRE_IMPORTANCE_FLOOR } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

function readCols(dbPath: string, factId: string): {
  pinned: number
  proposed_pin: number
  retired_at_ms: number | null
  deleted_at_ms: number | null
} | undefined {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare(
      'SELECT pinned, proposed_pin, retired_at_ms, deleted_at_ms FROM mem_facts WHERE fact_id = ?',
    ).get(factId) as {
      pinned: number
      proposed_pin: number
      retired_at_ms: number | null
      deleted_at_ms: number | null
    } | undefined
  } finally {
    db.close()
  }
}

test('PIN1 owner 可通过 assertFact(pinned) 与 pinFact/unpinFact 管理钉住状态', () => {
  const t = makeTmp('prts-pin1-')
  const dbPath = t.db()
  const m = MemoryStore.open(dbPath)
  try {
    const f1 = m.assertFact({
      actor: 'owner', subject: '博士', predicate: '原则', object: '核验数据以磁盘真值为准',
      provenance: 'stated', confirmationBasis: 'owner-stated', pinned: true,
    })
    const f2 = m.assertFact({
      actor: 'owner', subject: '博士', predicate: '偏好', object: '美式咖啡不加糖',
      provenance: 'stated', confirmationBasis: 'owner-stated', slot: '咖啡',
    })

    assert.deepEqual(m.listPinnedFacts().map((x) => x.factId), [f1])
    m.pinFact({ actor: 'owner', factId: f2, reason: '核心偏好' })
    const pinnedIds = new Set(m.listPinnedFacts().map((x) => x.factId))
    assert.deepEqual(pinnedIds, new Set([f1, f2]))

    m.unpinFact({ actor: 'owner', factId: f1, reason: '不再需要常驻' })
    assert.deepEqual(m.listPinnedFacts().map((x) => x.factId), [f2])
    assert.equal(readCols(dbPath, f1)?.pinned, 0)
    assert.equal(readCols(dbPath, f2)?.pinned, 1)
  } finally {
    t.cleanup(m)
  }
})

test('PIN2 非 owner（model / system）不得直接置 pinned 或解除 pinned（全部 FORBIDDEN）', () => {
  const t = makeTmp('prts-pin2-')
  const dbPath = t.db()
  const m = MemoryStore.open(dbPath)
  try {
    const f1 = m.assertFact({
      actor: 'owner', subject: '博士', predicate: '准则', object: '不能直接改链',
      provenance: 'stated', confirmationBasis: 'owner-stated',
    })

    for (const actor of ['model', 'system'] as const) {
      assert.throws(
        () => m.assertFact({
          actor, subject: '博士', predicate: '尝试', object: '越权钉住',
          provenance: 'inferred', confirmationBasis: 'model-inferred', pinned: true,
        }),
        /FORBIDDEN/,
      )
      assert.throws(() => m.pinFact({ actor, factId: f1 }), /FORBIDDEN/)
      assert.throws(() => m.unpinFact({ actor, factId: f1 }), /FORBIDDEN/)
    }

    assert.equal(m.listPinnedFacts().length, 0)
    assert.equal(readCols(dbPath, f1)?.pinned, 0)
  } finally {
    t.cleanup(m)
  }
})

test('PIN3 model 可 proposePinFact 仅置 proposed_pin，owner pinFact 后转正并清零提议', () => {
  const t = makeTmp('prts-pin3-')
  const dbPath = t.db()
  const m = MemoryStore.open(dbPath)
  try {
    const f1 = m.assertFact({
      actor: 'system', subject: '博士', predicate: '约束', object: '实验结果优先于推测',
      provenance: 'inferred', confirmationBasis: 'model-inferred',
    })

    assert.throws(() => m.proposePinFact({ actor: 'model', factId: f1, reason: '   ' }), /non-empty/)
    m.proposePinFact({ actor: 'model', factId: f1, reason: '多次在实验复核中被引用' })

    assert.equal(m.listPinnedFacts().length, 0, 'model 提议绝不直接进入 pinned')
    const proposed = m.listProposedPins()
    assert.equal(proposed.length, 1)
    assert.equal(proposed[0]?.factId, f1)
    assert.equal(proposed[0]?.proposedPin, true)
    assert.equal(proposed[0]?.pinned, false)
    assert.equal(readCols(dbPath, f1)?.proposed_pin, 1)

    m.pinFact({ actor: 'owner', factId: f1, reason: '确认常驻' })
    assert.equal(m.listProposedPins().length, 0, '转正后应清零 proposed_pin')
    assert.equal(m.listPinnedFacts().length, 1)
    assert.equal(readCols(dbPath, f1)?.pinned, 1)
    assert.equal(readCols(dbPath, f1)?.proposed_pin, 0)
  } finally {
    t.cleanup(m)
  }
})

test('PIN4 L3 遗忘豁免：retireFacts 与 model-inferred 同槽取代均跳过 pinned=1 事实', () => {
  const t = makeTmp('prts-pin4-')
  const dbPath = t.db()
  const m = MemoryStore.open(dbPath)
  try {
    const fPinnedLow = m.assertFact({
      actor: 'owner', subject: '博士', predicate: '习惯', object: '关键工作先写恢复脚本',
      provenance: 'stated', confirmationBasis: 'owner-stated',
      retentionClass: 'clearable', importance: 0.05, pinned: true,
    })
    const fUnpinnedLow = m.assertFact({
      actor: 'system', subject: '博士', predicate: '闲聊', object: '那天路过便利店买了水',
      provenance: 'inferred', confirmationBasis: 'model-inferred',
      retentionClass: 'clearable', importance: 0.05,
    })

    // 确认普通低重要度事实已满足退役条件（对照组），pinned 事实被跳过
    const futureMs = Date.now() + 365 * 86_400_000
    const res = m.retireFacts({
      actor: 'system',
      nowMs: futureMs,
      minAgeDays: 1,
      floor: Math.max(RETIRE_IMPORTANCE_FLOOR, 0.2),
    })
    assert.deepEqual(res.retired, [fUnpinnedLow])
    assert.equal(readCols(dbPath, fPinnedLow)?.retired_at_ms, null, 'pinned 事实不得被自动衰减退役')
    assert.ok(readCols(dbPath, fUnpinnedLow)?.retired_at_ms !== null, '对照组普通事实应正常退役')

    // 即便是 model-inferred 同槽取代（且即便同为 model-inferred 目标被 owner pin 过），也不得顶掉 pinned
    const fInferredPinned = m.assertFact({
      actor: 'system', subject: '博士', predicate: '饮品', object: '只喝黑咖啡',
      provenance: 'inferred', confirmationBasis: 'model-inferred', slot: '咖啡',
    })
    m.pinFact({ actor: 'owner', factId: fInferredPinned, reason: '博士确认' })

    m.assertFact({
      actor: 'system', subject: '博士', predicate: '饮品', object: '改喝果汁',
      provenance: 'inferred', confirmationBasis: 'model-inferred', slot: '咖啡',
      supersedeSameSlot: true,
    })
    assert.equal(readCols(dbPath, fInferredPinned)?.retired_at_ms, null, 'model-inferred 同槽取代不得顶掉已钉住事实')
  } finally {
    t.cleanup(m)
  }
})

test('PIN5 correctFact 继承 pinned 到新事实并清零旧行；L4 forget 可彻底硬删 pinned 事实', () => {
  const t = makeTmp('prts-pin5-')
  const dbPath = t.db()
  const m = MemoryStore.open(dbPath)
  try {
    const oldId = m.assertFact({
      actor: 'owner', subject: '博士', predicate: '工作目录', object: 'D:\\old-ws',
      provenance: 'stated', confirmationBasis: 'owner-stated', slot: 'workspace', pinned: true,
    })

    const newId = m.correctFact({ factId: oldId, object: 'C:\\prts-workspace', actor: 'owner' })
    assert.equal(readCols(dbPath, oldId)?.pinned, 0, '旧行退役后不再保留 pinned')
    assert.ok(readCols(dbPath, oldId)?.retired_at_ms !== null)
    assert.equal(readCols(dbPath, newId)?.pinned, 1, '纠正后的新事实继承 pinned=1')
    assert.deepEqual(m.listPinnedFacts().map((x) => x.factId), [newId])

    // L4 硬删除覆盖 pinned 事实
    m.forget([newId], 'owner')
    assert.equal(m.listPinnedFacts().length, 0)
    const afterDel = readCols(dbPath, newId)
    assert.ok(afterDel?.deleted_at_ms !== null)
    assert.equal(afterDel?.pinned, 0)
  } finally {
    t.cleanup(m)
  }
})

test('PIN6 verifyChain 与 rebuildProjections 一致性，及老库缺列迁移幂等', () => {
  const t = makeTmp('prts-pin6-')
  const dbPath = t.db()
  const m = MemoryStore.open(dbPath)
  try {
    const f1 = m.assertFact({
      actor: 'owner', subject: '博士', predicate: '底线', object: '所有删除必须走账本',
      provenance: 'stated', confirmationBasis: 'owner-stated', pinned: true,
    })
    const f2 = m.assertFact({
      actor: 'system', subject: '博士', predicate: '偏好', object: '本地模型需限制并发',
      provenance: 'inferred', confirmationBasis: 'model-inferred',
    })
    m.proposePinFact({ actor: 'model', factId: f2, reason: '与稳定运行相关' })

    assert.equal(m.verifyChain().ok, true)
    const beforePinned = m.listPinnedFacts()
    const beforeProposed = m.listProposedPins()

    m.rebuildProjections()
    assert.deepEqual(m.listPinnedFacts(), beforePinned)
    assert.deepEqual(m.listProposedPins(), beforeProposed)
    assert.equal(readCols(dbPath, f1)?.pinned, 1)
    assert.equal(readCols(dbPath, f2)?.proposed_pin, 1)
  } finally {
    t.cleanup(m)
  }

  // 老库缺 pinned / proposed_pin 列时的自愈补列迁移测试
  const tOld = makeTmp('prts-pin6-old-')
  const oldPath = tOld.db()
  try {
    const raw = new DatabaseSync(oldPath)
    try {
      raw.exec(`
        CREATE TABLE mem_facts (
          fact_id TEXT PRIMARY KEY, scope TEXT NOT NULL DEFAULT 'prts',
          subject TEXT NOT NULL, predicate TEXT NOT NULL, identity_key TEXT,
          body_ref TEXT, valid_from_ms INTEGER, valid_to_ms INTEGER,
          recorded_at_ms INTEGER NOT NULL, provenance TEXT NOT NULL,
          confirmation_basis TEXT NOT NULL, origin TEXT NOT NULL,
          confidence REAL, revision INTEGER NOT NULL DEFAULT 1,
          applicable_when TEXT, retention_class TEXT NOT NULL DEFAULT 'clearable',
          source_turn_ids TEXT, importance REAL NOT NULL DEFAULT 0.5,
          access_count INTEGER NOT NULL DEFAULT 0, last_access_ms INTEGER,
          superseded_by TEXT, slot TEXT, retired_at_ms INTEGER, deleted_at_ms INTEGER
        );
        INSERT INTO mem_facts (fact_id, subject, predicate, recorded_at_ms, provenance, confirmation_basis, origin)
        VALUES ('fact-legacy', '博士', '旧事实', 1000, 'stated', 'owner-stated', 'live');
      `)
    } finally {
      raw.close()
    }

    const migrated = MemoryStore.open(oldPath)
    try {
      const row = readCols(oldPath, 'fact-legacy')
      assert.equal(row?.pinned, 0)
      assert.equal(row?.proposed_pin, 0)
      assert.equal(migrated.listPinnedFacts().length, 0)
      migrated.pinFact({ actor: 'owner', factId: 'fact-legacy', reason: '老库升级后钉住' })
      assert.equal(migrated.listPinnedFacts().length, 1)
    } finally {
      migrated.close()
    }
  } finally {
    tOld.cleanup()
  }
})
