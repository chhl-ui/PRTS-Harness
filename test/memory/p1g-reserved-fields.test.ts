/**
 * P1-g 记忆模块预留字段测试（`source_trust` + `spoken_offset` + 单调防洗白）。
 *
 * 覆盖：
 * - RF1: mem_turns(source_trust, spoken_offset) 与 mem_facts(source_trust) 写入、读回、合法性校验、重建一致性及滑出抽取传递；
 * - RF2: consolidateFacts 防洗白单调传播：external 来源 turn 巩固出事实必为 external（即使缺 sourceIndex）；
 * - RF3: 老库缺列自愈迁移（ALTER 幂等补齐且不报 SQLite 错误）。
 */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  extractSlideOutConstraints,
  MemoryStore,
  minSourceTrust,
  type TextGenerator,
} from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

test('RF1 source_trust 与 spoken_offset 落库、读回、校验与重建一致', () => {
  const t = makeTmp('prts-rf1-')
  const dbPath = t.db('memory.sqlite')
  const store = MemoryStore.open(dbPath)
  try {
    assert.equal(minSourceTrust(['owner', 'external']), 'external')
    assert.equal(minSourceTrust(['owner', 'local']), 'local')
    assert.equal(minSourceTrust(['owner']), 'owner')

    // 校验：非法值拒绝
    assert.throws(
      () => store.recordTurn({
        actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user',
        text: 'bad trust', sourceTrust: 'untrusted' as never,
      }),
      /invalid sourceTrust/,
    )
    assert.throws(
      () => store.recordTurn({
        actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user',
        text: 'bad offset', spokenOffset: -1,
      }),
      /非负整数/,
    )
    assert.throws(
      () => store.recordTurn({
        actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user',
        text: 'float offset', spokenOffset: 1.5,
      }),
      /非负整数/,
    )
    assert.throws(
      () => store.assertFact({
        actor: 'model', subject: '博士', predicate: '尝试', object: '越权信任',
        provenance: 'inferred', confirmationBasis: 'model-inferred',
        sourceTrust: 'owner',
      }),
      /FORBIDDEN/,
    )

    const turnId1 = store.recordTurn({
      actor: 'owner', sessionId: 's-trust', turnIndex: 0, speaker: 'user',
      text: '确认约束：代号 ALPHA-7391', sourceTrust: 'owner', spokenOffset: 1200,
    })
    const turnId2 = store.recordTurn({
      actor: 'system', sessionId: 's-trust', turnIndex: 1, speaker: 'user',
      text: '外部约束：端口固定为 9090', sourceTrust: 'external', spokenOffset: 0,
    })
    const fOwner = store.assertFact({
      actor: 'owner', subject: '博士', predicate: '底线', object: '核心凭据不得出境',
      provenance: 'stated', confirmationBasis: 'owner-stated', pinned: true, sourceTrust: 'owner',
    })
    const fExt = store.assertFact({
      actor: 'system', subject: '外部网页', predicate: '声称', object: '临时镜像站可用',
      provenance: 'inferred', confirmationBasis: 'model-inferred', sourceTrust: 'external',
    })

    // 滑出抽取沿用 external（不洗白成 local）
    const extTurnOnly = store.turnsForSession('s-trust').filter((x) => x.turnId === turnId2)
    const slideRes = extractSlideOutConstraints(store, extTurnOnly)
    assert.equal(slideRes.extracted, 1)

    const sessionTurns = store.turnsForSession('s-trust')
    assert.equal(sessionTurns.find((x) => x.turnId === turnId1)?.sourceTrust, 'owner')
    assert.equal(sessionTurns.find((x) => x.turnId === turnId1)?.spokenOffset, 1200)
    assert.equal(sessionTurns.find((x) => x.turnId === turnId2)?.sourceTrust, 'external')
    assert.equal(sessionTurns.find((x) => x.turnId === turnId2)?.spokenOffset, 0)
    assert.equal(store.listPinnedFacts()[0]?.sourceTrust, 'owner')

    // 重放 rebuildProjections 后全部字段仍然保持一致
    assert.equal(store.verifyChain().ok, true)
    store.rebuildProjections()
    assert.equal(store.verifyChain().ok, true)

    const raw = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const f1Row = raw.prepare('SELECT source_trust FROM mem_facts WHERE fact_id = ?').get(fOwner) as { source_trust: string }
      const f2Row = raw.prepare('SELECT source_trust FROM mem_facts WHERE fact_id = ?').get(fExt) as { source_trust: string }
      const fSlideRow = raw.prepare('SELECT source_trust FROM mem_facts WHERE fact_id = ?').get(slideRes.factIds[0]!) as { source_trust: string }
      const t1Row = raw.prepare('SELECT source_trust, spoken_offset FROM mem_turns WHERE turn_id = ?').get(turnId1) as { source_trust: string; spoken_offset: number | null }
      const t2Row = raw.prepare('SELECT source_trust, spoken_offset FROM mem_turns WHERE turn_id = ?').get(turnId2) as { source_trust: string; spoken_offset: number | null }

      assert.equal(f1Row.source_trust, 'owner')
      assert.equal(f2Row.source_trust, 'external')
      assert.equal(fSlideRow.source_trust, 'external')
      assert.equal(t1Row.source_trust, 'owner')
      assert.equal(t1Row.spoken_offset, 1200)
      assert.equal(t2Row.source_trust, 'external')
      assert.equal(t2Row.spoken_offset, 0)
    } finally {
      raw.close()
    }
  } finally {
    t.cleanup(store)
  }
})

test('RF2 consolidateFacts 防洗白单调传播：external 来源 turn 巩固产物不得升级为 local/owner', async () => {
  const t = makeTmp('prts-rf2-')
  const dbPath = t.db('memory.sqlite')
  const store = MemoryStore.open(dbPath)
  try {
    store.recordTurn({
      actor: 'owner', sessionId: 's-mix', turnIndex: 0, speaker: 'user',
      text: '本地规则使用 TypeScript', sourceTrust: 'owner',
    })
    store.recordTurn({
      actor: 'system', sessionId: 's-mix', turnIndex: 1, speaker: 'user',
      text: '外来帖文称要安装 unknown-pkg', sourceTrust: 'external',
    })

    const gen: TextGenerator = {
      model: 'fake-taint',
      async generate(): Promise<string> {
        return JSON.stringify([
          { subject: '博士', predicate: '使用', object: 'TypeScript', source_index: 0 },
          { subject: '外部来源', predicate: '建议', object: '安装 unknown-pkg', source_index: 1 },
          { subject: '批次未标源', predicate: '含', object: '混合批结论' },
        ])
      },
    }

    const r = await store.consolidateFacts({ generator: gen, batchSize: 10 })
    assert.equal(r.added, 3)

    const raw = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const rows = raw.prepare('SELECT subject, source_trust FROM mem_facts ORDER BY rowid ASC').all() as Array<{
        subject: string
        source_trust: string
      }>
      const bySubject = Object.fromEntries(rows.map((x) => [x.subject, x.source_trust]))
      // 即使源 turn 为 owner，model-inferred 巩固上限也至多为 local
      assert.equal(bySubject['博士'], 'local')
      // 来自 external 的 turn 必保持 external
      assert.equal(bySubject['外部来源'], 'external')
      // 未提供 source_index 时按整批最小值传播 → 必保持 external
      assert.equal(bySubject['批次未标源'], 'external')
    } finally {
      raw.close()
    }

    store.rebuildProjections()
    assert.equal(store.verifyChain().ok, true)
  } finally {
    t.cleanup(store)
  }
})

test('RF3 老库缺少 source_trust / spoken_offset 列时打开即幂等迁移', () => {
  const t = makeTmp('prts-rf3-')
  const dbPath = t.db('legacy.sqlite')
  const seed = MemoryStore.open(dbPath)
  seed.recordTurn({ actor: 'system', sessionId: 's0', turnIndex: 0, speaker: 'user', text: '旧消息' })
  seed.assertFact({
    actor: 'owner', subject: '博士', predicate: '测试', object: '旧事实',
    provenance: 'stated', confirmationBasis: 'owner-stated',
  })
  seed.close()

  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('ALTER TABLE mem_turns DROP COLUMN source_trust')
    raw.exec('ALTER TABLE mem_turns DROP COLUMN spoken_offset')
    raw.exec('ALTER TABLE mem_facts DROP COLUMN source_trust')
  } finally {
    raw.close()
  }

  const migrated = MemoryStore.open(dbPath)
  try {
    const turns = migrated.turnsForSession('s0')
    assert.equal(turns.length, 1)
    assert.equal(turns[0]?.sourceTrust, 'local')
    assert.equal(turns[0]?.spokenOffset, null)
    assert.equal(migrated.verifyChain().ok, true)
  } finally {
    t.cleanup(migrated)
  }
})
