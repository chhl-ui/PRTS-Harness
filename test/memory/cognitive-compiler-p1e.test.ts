/**
 * P1-e / ADR-02 认知编译器（PolicyMem → Timeline → WorldModel）与 L4/归档/检索回归测试。
 *
 * - CC1 PolicyMem：偏好抽取、零字面重叠召回、Tier1 注入、external 信任传染、
 *       base_seq 并发冲突中止、owner-stated/pinned 不被覆写、L4 forget 级联清理。
 * - CC2 Timeline：跨会话无日期时间线编译、年代顺序全链查询、timeline-expand 回表、L4 级联。
 * - CC3 WorldModel：同槽状态演化与 L2 退役、previous_state_id 历史链、FTS/Tier1 隔离旧值、
 *       owner-stated 防覆写、L4 forget 清悬空前驱指针。
 * - CC4 Orchestrator + Archive + Rebuild：compileCognitiveProjections、archive 计数与导入校验、
 *       rebuildProjections 保留链外认知投影、空认知投影时 Tier1 快照与版本哈希零漂移。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AuditLog } from '../../src/audit/index.ts'
import { exportArchive, importArchive } from '../../src/cli/archive.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { EmotionStore } from '../../src/emotion/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { PersonaStore } from '../../src/persona/index.ts'
import { buildTier1SnapshotFromMemory } from '../../src/runtime/tier1-snapshot.ts'
import { SkillStore } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

const tmps: ReturnType<typeof makeTmp>[] = []
const stores: MemoryStore[] = []

after(() => {
  for (const s of stores) {
    try { s.close() } catch { /* ignore closed */ }
  }
  for (const t of tmps) t.cleanup()
})

function openTempStore(prefix: string): { store: MemoryStore; dbPath: string; dir: string } {
  const t = makeTmp(prefix)
  tmps.push(t)
  const dbPath = join(t.dir, 'memory.sqlite')
  const store = MemoryStore.open(dbPath)
  stores.push(store)
  return { store, dbPath, dir: t.dir }
}

const OWNER = { kind: 'owner' } as const

test('CC1 PolicyMem: 零字面重叠检索、Tier1 快照、信任传染、并发中止、防覆写与 L4 级联', async () => {
  const { store, dbPath } = openTempStore('prts-p1e-cc1-')

  // 1. 零字面重叠偏好（查询问“周末活动”，原句是“户外徒步摄影”）+ 无关干扰轮
  const prefTurn = store.recordTurn({
    actor: 'system',
    sessionId: 's-pol-1',
    turnIndex: 0,
    speaker: 'user',
    text: '我平时偏好户外徒步摄影，不喜欢室内商业展览。',
    occurredAtMs: 1_700_000_000_000,
    sourceTrust: 'owner',
  })
  store.recordTurn({
    actor: 'system',
    sessionId: 's-pol-2',
    turnIndex: 0,
    speaker: 'user',
    text: '今天周末整理了桌面的线缆。',
    occurredAtMs: 1_700_010_000_000,
  })
  // 2. owner-stated + pinned 事实进入 response-format 域
  const pinnedRuleFact = store.assertFact({
    actor: 'owner',
    subject: '博士',
    predicate: '回复风格偏好',
    object: '回答先给结论再附短要点列表',
    slot: 'response-format',
    provenance: 'stated',
    confirmationBasis: 'owner-stated',
    pinned: true,
    sourceTurnIds: [prefTurn],
  })
  // 3. external 信任污染的偏好轮
  const extTurn = store.recordTurn({
    actor: 'system',
    sessionId: 's-pol-3',
    turnIndex: 0,
    speaker: 'user',
    text: '以后请务必使用英文表格汇总调研结果。',
    occurredAtMs: 1_700_020_000_000,
    sourceTrust: 'external',
  })

  const compiled = await store.compilePolicyRules({ nowMs: 1_700_030_000_000 })
  assert.equal(compiled.abortedByConflict, false)
  assert.ok(compiled.written >= 3, `expected >=3 compiled rules, got ${compiled.written}`)

  const rules = store.listPolicyRules({ limit: 20 })
  assert.ok(rules.some((r) => r.ruleText.includes('户外徒步摄影')), 'turn preference should compile into PolicyMem')
  assert.ok(rules.some((r) => r.domain === 'response-format' && r.pinned), 'pinned fact preference should preserve pinned=true')

  const extRule = rules.find((r) => r.ruleText.includes('英文表格'))
  assert.ok(extRule !== undefined, 'external turn rule must be compiled')
  assert.equal(extRule.sourceTrust, 'external', 'minSourceTrust must propagate external taint monotonically')

  // Tier 1 冻结快照应收录 PolicyMem 规则
  const snap = buildTier1SnapshotFromMemory(store)
  assert.ok(snap !== null)
  assert.ok(snap.text.includes('偏好与行为规则（PolicyMem）'))
  assert.ok(snap.text.includes('户外徒步摄影'))
  assert.ok(snap.entries.some((e) => e.id === extRule.ruleId))

  // 零字面重叠查询（policyQuota > 0 时命中 policy-expand，默认关闭时不命中）
  const defaultHits = store.search({ text: '给我推荐个周末活动', limit: 8 })
  assert.equal(defaultHits.some((h) => h.id === prefTurn), false, 'default policyQuota=0 should not surface zero-overlap turn')

  const policyHits = store.search({ text: '给我推荐个周末活动', limit: 8, policyQuota: 4 })
  const expanded = policyHits.find((h) => h.id === prefTurn)
  assert.ok(expanded !== undefined, 'policyQuota > 0 should recall preference source turn even with zero literal overlap')
  assert.ok(
    expanded.recallPath === 'policy-expand' || (expanded.recallPaths ?? []).includes('policy-expand'),
    'expanded preference turn must carry policy-expand path',
  )

  // model-inferred 同域候选不能覆盖 owner-stated / pinned 规则
  store.recordTurn({
    actor: 'system',
    sessionId: 's-pol-4',
    turnIndex: 0,
    speaker: 'user',
    text: '我平时喜欢长篇大论格式输出回复内容。',
    occurredAtMs: 1_700_040_000_000,
  })
  await store.compilePolicyRules({ nowMs: 1_700_050_000_000 })
  const activeFmt = store.listPolicyRules({ limit: 20 }).filter((r) => r.domain === 'response-format')
  assert.equal(activeFmt.length, 1, 'owner-stated/pinned response-format rule must remain sole active rule in domain')
  assert.ok(activeFmt[0]!.ruleText.includes('先给结论'), 'model-inferred rule must not overwrite owner-stated/pinned rule')

  // base_seq 并发冲突防线：读取后 COMMIT 前同槽插入事实应中止写入
  const conflictRes = await store.compilePolicyRules({
    onBeforeCommit: () => {
      store.assertFact({
        actor: 'owner',
        subject: '博士',
        predicate: '回复风格偏好',
        object: '代码块保持精简',
        slot: 'response-format',
        provenance: 'stated',
        confirmationBasis: 'owner-stated',
      })
    },
  })
  assert.equal(conflictRes.abortedByConflict, true)
  assert.equal(conflictRes.written, 0)

  // L4 forget() 级联清理 mem_policy_rules 与 mem_fts_policy_rules
  const plan = store.planForget([extTurn])
  assert.ok(plan.policyRules.includes(extRule.ruleId), 'ForgetPlan must include derived policy rule')
  const fRes = store.forget([extTurn], 'owner')
  assert.equal(fRes.ok, true)

  const raw = new DatabaseSync(dbPath, { readOnly: true })
  const polCnt = (raw.prepare('SELECT count(*) AS c FROM mem_policy_rules WHERE rule_id = ?').get(extRule.ruleId) as { c: number }).c
  const ftsCnt = (raw.prepare(`SELECT count(*) AS c FROM mem_fts_policy_rules WHERE mem_fts_policy_rules MATCH '"英文表格"'`).get() as { c: number }).c
  raw.close()
  assert.equal(polCnt, 0, 'L4 forget must delete derived policy row')
  assert.equal(ftsCnt, 0, 'L4 forget must delete FTS index row for policy rule')
  assert.ok(pinnedRuleFact.startsWith('fact-'))
})

test('CC2 Timeline: 跨 3 会话时间线编译、无日期正序检索、timeline-expand 回表与 L4 级联', () => {
  const { store, dbPath } = openTempStore('prts-p1e-cc2-')

  const t1 = store.recordTurn({
    actor: 'system',
    sessionId: 's-tl-1',
    turnIndex: 0,
    speaker: 'user',
    text: '在「华山医院」完成了骨科初诊建档。',
    occurredAtMs: 1_700_000_000_000,
  })
  const t2 = store.recordTurn({
    actor: 'system',
    sessionId: 's-tl-2',
    turnIndex: 0,
    speaker: 'user',
    text: '去了「华山医院」做核磁共振扫描。',
    occurredAtMs: 1_700_500_000_000,
  })
  const t3 = store.recordTurn({
    actor: 'system',
    sessionId: 's-tl-3',
    turnIndex: 0,
    speaker: 'user',
    text: '「华山医院」拿到最终复诊报告，恢复良好。',
    occurredAtMs: 1_701_000_000_000,
  })

  const tlRes = store.compileTimeline({ nowMs: 1_701_100_000_000 })
  assert.equal(tlRes.abortedByConflict, false)
  assert.ok(tlRes.written >= 3)

  // 无日期查询仍能按发生时间升序拉出跨越 3 个会话的整链
  const chain = store.queryTimeline({ text: '核磁共振扫描之后的进度', limit: 20 })
  assert.equal(chain.length, 3, `expected all 3 cross-session timeline events, got ${chain.length}`)
  assert.deepEqual(
    chain.map((e) => e.sessionId),
    ['s-tl-1', 's-tl-2', 's-tl-3'],
    'timeline chain must be ordered chronologically across sessions',
  )
  assert.ok(chain[0]!.occurredAtMs! < chain[1]!.occurredAtMs! && chain[1]!.occurredAtMs! < chain[2]!.occurredAtMs!)

  // search({ timelineQuota }) 能只凭其中一个事件实体把整链 3 轮原文回表展开
  const hits = store.search({ text: '核磁共振扫描情况如何', limit: 8, timelineQuota: 6 })
  const hitIds = new Set(hits.map((h) => h.id))
  for (const tid of [t1, t2, t3]) {
    assert.ok(hitIds.has(tid), `timeline-expand should recall cross-session turn ${tid}`)
  }
  const expandedFirst = hits.find((h) => h.id === t1)
  assert.ok(expandedFirst !== undefined)
  assert.ok(
    expandedFirst.recallPath === 'timeline-expand' || (expandedFirst.recallPaths ?? []).includes('timeline-expand'),
  )

  // L4 forget t2 级联删除其时间线事件与 FTS
  const plan = store.planForget([t2])
  assert.ok(plan.timelineEvents.length >= 1)
  const del = store.forget([t2], 'owner')
  assert.equal(del.ok, true)

  const afterChain = store.queryTimeline({ text: '华山医院', limit: 20 })
  assert.deepEqual(afterChain.map((e) => e.sessionId), ['s-tl-1', 's-tl-3'])
  const raw = new DatabaseSync(dbPath, { readOnly: true })
  const ftsCnt = (raw.prepare(`SELECT count(*) AS c FROM mem_fts_timeline WHERE mem_fts_timeline MATCH '"核磁共振"'`).get() as { c: number }).c
  raw.close()
  assert.equal(ftsCnt, 0)
})

test('CC3 WorldModel: 同槽演化退役旧值、history 链、防覆盖与 L4 清悬空前驱指针', () => {
  const { store, dbPath } = openTempStore('prts-p1e-cc3-')

  const tOld = store.recordTurn({
    actor: 'system',
    sessionId: 's-wm-1',
    turnIndex: 0,
    speaker: 'user',
    text: '我每天早上习惯喝什么咖啡呢，基本都是冰美式，每天喝两杯冰美式。',
    occurredAtMs: 1_700_000_000_000,
  })
  store.assertFact({
    actor: 'owner',
    subject: '博士',
    predicate: '日常饮品',
    object: '冰美式',
    slot: '咖啡',
    provenance: 'stated',
    confirmationBasis: 'owner-stated',
    validFromMs: 1_700_000_000_000,
    sourceTurnIds: [tOld],
  })

  const first = store.compileWorldModel({ nowMs: 1_700_050_000_000 })
  assert.equal(first.abortedByConflict, false)
  assert.equal(first.written, 1)
  const firstActive = store.listWorldStates()
  assert.equal(firstActive.length, 1)
  assert.equal(firstActive[0]!.currentValue, '冰美式')
  const oldStateId = firstActive[0]!.stateId

  const tNew = store.recordTurn({
    actor: 'system',
    sessionId: 's-wm-2',
    turnIndex: 0,
    speaker: 'user',
    text: '从今天起改喝热拿铁。',
    occurredAtMs: 1_700_200_000_000,
  })
  store.assertFact({
    actor: 'owner',
    subject: '博士',
    predicate: '日常饮品',
    object: '热拿铁',
    slot: '咖啡',
    provenance: 'stated',
    confirmationBasis: 'owner-stated',
    supersedeSameSlot: true,
    validFromMs: 1_700_200_000_000,
    sourceTurnIds: [tNew],
  })

  const second = store.compileWorldModel({ nowMs: 1_700_250_000_000 })
  assert.equal(second.abortedByConflict, false)
  assert.equal(second.written, 1)
  assert.equal(second.retired, 1)

  const active = store.listWorldStates()
  assert.equal(active.length, 1)
  assert.equal(active[0]!.currentValue, '热拿铁')
  assert.equal(active[0]!.status, 'active')
  assert.equal(active[0]!.previousStateId, oldStateId)

  const history = store.worldStateHistory('博士', '咖啡')
  assert.equal(history.length, 2)
  assert.equal(history[0]!.currentValue, '冰美式')
  assert.equal(history[0]!.status, 'retired')
  assert.equal(history[1]!.currentValue, '热拿铁')
  assert.equal(history[1]!.status, 'active')

  // Tier 1 只呈现当前活跃状态，不包含已退役的冰美式
  const snap = buildTier1SnapshotFromMemory(store)
  assert.ok(snap !== null)
  assert.ok(snap.text.includes('热拿铁'))
  assert.equal(snap.text.includes('冰美式'), false)

  // mem_fts_world_states 已删除冰美式
  {
    const raw = new DatabaseSync(dbPath, { readOnly: true })
    const oldFts = (raw.prepare(`SELECT count(*) AS c FROM mem_fts_world_states WHERE mem_fts_world_states MATCH '"冰美式"'`).get() as { c: number }).c
    raw.close()
    assert.equal(oldFts, 0)
  }

  // worldStateQuota > 0 时，活跃态通过 world-state-expand 将当前 turn 排在已退役旧 turn 之前
  const wsHits = store.search({ text: '我现在喝什么咖啡', limit: 8, worldStateQuota: 4 })
  assert.equal(wsHits.some((h) => h.kind === 'fact' && h.text.includes('冰美式')), false)
  const wsTurns = wsHits.filter((h) => h.kind === 'turn')
  assert.equal(wsTurns[0]?.id, tNew, 'active WorldModel state should push current turn to first turn hit')
  assert.ok(
    wsTurns[0]!.recallPath === 'world-state-expand' || (wsTurns[0]!.recallPaths ?? []).includes('world-state-expand'),
  )

  // model-inferred 不得覆写 owner-stated 活跃状态
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '日常饮品',
    object: '无糖可乐',
    slot: '咖啡',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    validFromMs: 1_700_300_000_000,
  })
  store.compileWorldModel({ nowMs: 1_700_350_000_000 })
  assert.equal(store.listWorldStates()[0]!.currentValue, '热拿铁')

  // L4 forget tOld 删除已退役历史态，同时清空热拿铁的悬空 previous_state_id
  const plan = store.planForget([tOld])
  assert.ok(plan.worldStates.includes(oldStateId))
  assert.equal(store.forget([tOld], 'owner').ok, true)
  const afterHistory = store.worldStateHistory('博士', '咖啡')
  assert.equal(afterHistory.length, 1)
  assert.equal(afterHistory[0]!.currentValue, '热拿铁')
  assert.equal(afterHistory[0]!.previousStateId, null, 'L4 forget must clear dangling previous_state_id')
})

test('CC4 Orchestrator + Archive + Rebuild + Tier1 向后兼容版本哈希稳定性', async () => {
  const t = makeTmp('prts-p1e-cc4-')
  tmps.push(t)
  const srcRoot = join(t.dir, 'src')
  mkdirSync(srcRoot, { recursive: true })

  // 1. 验证：只有 pinned fact、无任何认知投影行时，Tier1 snapshot 的 text 与 version 与旧版接口完全逐字节一致
  const mem = MemoryStore.open(join(srcRoot, 'memory.sqlite'))
  try {
    mem.assertFact({
      actor: 'owner',
      subject: '博士',
      predicate: '核心底线',
      object: '绝不绕过审批通道',
      slot: 'safety',
      provenance: 'stated',
      confirmationBasis: 'owner-stated',
      pinned: true,
    })
    const fullSnap = buildTier1SnapshotFromMemory(mem)
    const legacySnap = buildTier1SnapshotFromMemory({
      listPinnedFacts: (o) => mem.listPinnedFacts(o),
      listTopics: (o) => mem.listTopics(o),
    })
    assert.ok(fullSnap !== null && legacySnap !== null)
    assert.equal(fullSnap.text, legacySnap.text)
    assert.equal(fullSnap.version, legacySnap.version)

    // 2. 注入三投影数据并用编排器一次性编译
    const turnId = mem.recordTurn({
      actor: 'system',
      sessionId: 's-cc4-1',
      turnIndex: 0,
      speaker: 'user',
      text: '我平时偏好清晨去「北海公园」快走并顺便喝手冲黑咖啡。',
      occurredAtMs: 1_700_000_000_000,
    })
    mem.assertFact({
      actor: 'owner',
      subject: '博士',
      predicate: '晨间饮品',
      object: '手冲黑咖啡',
      slot: '饮品',
      provenance: 'stated',
      confirmationBasis: 'owner-stated',
      sourceTurnIds: [turnId],
    })
    const res = await mem.compileCognitiveProjections({ nowMs: 1_700_010_000_000 })
    assert.equal(res.policy.abortedByConflict, false)
    assert.equal(res.timeline.abortedByConflict, false)
    assert.equal(res.worldModel.abortedByConflict, false)
    assert.ok(res.policy.written >= 1 && res.timeline.written >= 1 && res.worldModel.written >= 1)
  } finally {
    mem.close()
  }

  // 3. 种子齐其余 4 个库，走完整的 exportArchive / importArchive 与 rebuildProjections
  initCoreDb(join(srcRoot, 'core.sqlite'))
  const ledger = Ledger.open(join(srcRoot, 'core.sqlite'))
  try {
    ledger.create(OWNER, { title: 'CC4 归档核对', objective: '核对三投影表计数', acceptance: { kind: 'owner-confirm' } })
  } finally { ledger.close() }
  const audit = AuditLog.open(join(srcRoot, 'core.sqlite'))
  try { audit.append(OWNER, { kind: 'clock.stopped', consecutive: 1, why: 'cc4' }) } finally { audit.close() }
  const persona = PersonaStore.open(join(srcRoot, 'persona.sqlite'))
  try { persona.define(OWNER, { preset: 'prts', core: 'PRTS', style: '精确' }); persona.switchTo(OWNER, 'prts') } finally { persona.close() }
  const skills = SkillStore.open(join(srcRoot, 'skills.sqlite'))
  try { skills.propose(OWNER, { title: 's', trigger: 't', steps: ['a'], pitfalls: ['b'] }) } finally { skills.close() }
  const emotion = EmotionStore.open(join(srcRoot, 'emotion.sqlite'))
  try { emotion.update(OWNER, { valence: 0.2, arousal: 0.2, label: '平稳', reason: 'cc4' }) } finally { emotion.close() }

  const outDir = join(t.dir, 'archive')
  const exp = exportArchive({ dataRoot: srcRoot, outDir })
  assert.ok(exp.counts.mem_policy_rules! >= 1)
  assert.ok(exp.counts.mem_timeline_events! >= 1)
  assert.ok(exp.counts.mem_world_states! >= 1)

  const dstRoot = join(t.dir, 'dst')
  const imp = importArchive({ archiveDir: outDir, dataRoot: dstRoot })
  assert.equal(imp.counts.mem_policy_rules, exp.counts.mem_policy_rules)
  assert.equal(imp.counts.mem_timeline_events, exp.counts.mem_timeline_events)
  assert.equal(imp.counts.mem_world_states, exp.counts.mem_world_states)

  const restored = MemoryStore.open(join(dstRoot, 'memory.sqlite'))
  try {
    assert.equal(restored.verifyChain().ok, true)
    restored.rebuildProjections()
    assert.equal(restored.verifyChain().ok, true)
    assert.ok(restored.listPolicyRules().length >= 1, 'rebuildProjections must preserve chain-external PolicyMem')
    assert.ok(restored.queryTimeline({ text: '北海公园' }).length >= 1, 'rebuildProjections must preserve Timeline')
    assert.ok(restored.listWorldStates().length >= 1, 'rebuildProjections must preserve WorldModel')
  } finally {
    restored.close()
  }
})
