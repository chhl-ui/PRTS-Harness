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
import { MemoryStore, buildFactPrompt } from '../../src/memory/index.ts'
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

test('CC5 主语别名归一化、无validFromMs时间回填、防淹没权重、相关检索与 Tier1 trustedOnly', async () => {
  const { store } = openTempStore('prts-p1e-cc5-')

  // 1. 主语别名（'user' 与 '博士'）+ 省略 validFromMs（靠 mem_turns.occurred_at_ms 排定先后）
  const tOld = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc5-old',
    turnIndex: 0,
    speaker: 'user',
    text: 'I usually do yoga twice a week at the downtown studio.',
    occurredAtMs: 1_700_000_000_000,
  })
  store.assertFact({
    actor: 'system',
    subject: 'user',
    predicate: 'schedule',
    object: 'twice a week',
    slot: '瑜伽练习',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tOld],
  })

  // 先写入一条较晚的对话，但故意让 facts 记录顺序倒过来检验时间戳排序
  const tNew = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc5-new',
    turnIndex: 0,
    speaker: 'user',
    text: 'Actually I upgraded my routine and do yoga three times a week now.',
    occurredAtMs: 1_700_500_000_000,
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: 'schedule',
    object: 'three times a week',
    slot: '瑜伽练习',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tNew],
  })

  // 无关噪音：一条高权重的偏好/时间线上下文 + 一条 owner-stated/pinned 核心约束 + 一条 model-inferred 杂项约束
  const tNoisePref = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc5-noise-1',
    turnIndex: 0,
    speaker: 'user',
    text: 'I prefer table-top board games for weekend evenings.',
    occurredAtMs: 1_700_100_000_000,
  })
  const tNoiseTimeline = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc5-noise-2',
    turnIndex: 0,
    speaker: 'user',
    text: 'At 「Bluebottle Cafe」 I discussed weekend travel and bought roasted beans.',
    occurredAtMs: 1_700_200_000_000,
  })
  const tTarget = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc5-target',
    turnIndex: 0,
    speaker: 'user',
    text: 'My weekend standup comedy club recommendation is Punch Line in San Francisco.',
    occurredAtMs: 1_700_300_000_000,
  })
  store.assertFact({
    actor: 'owner',
    subject: '博士',
    predicate: '通信规范',
    object: '所有回答使用中文并给出精确路径',
    slot: 'response-format',
    provenance: 'stated',
    confirmationBasis: 'owner-stated',
    pinned: true,
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '兴趣标签',
    object: 'table-top board games fan',
    slot: 'board-game',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tNoisePref],
  })

  await store.compileCognitiveProjections({ nowMs: 1_700_600_000_000 })

  // 1a. 同槽主语别名折叠为 1 条活跃态，旧值退役，双方查询都看到 2 步历史
  const activeYoga = store.listWorldStates({ limit: 50 }).filter((w) => w.slotKey === '瑜伽练习')
  assert.equal(activeYoga.length, 1, 'user and 博士 in same slot must collapse into 1 active state')
  assert.equal(activeYoga[0]!.currentValue, 'three times a week')
  assert.equal(activeYoga[0]!.validFromMs, 1_700_500_000_000, 'validFromMs must backfill from turn occurred_at_ms')

  const histByDr = store.worldStateHistory('博士', '瑜伽练习')
  const histByUser = store.worldStateHistory('user', '瑜伽练习')
  assert.equal(histByDr.length, 2)
  assert.equal(histByUser.length, 2)
  assert.equal(histByDr[0]!.status, 'retired')
  assert.equal(histByDr[0]!.currentValue, 'twice a week')
  assert.equal(histByDr[1]!.status, 'active')
  assert.equal(histByDr[1]!.currentValue, 'three times a week')

  // 2. 防淹没：无关 PolicyMem / Timeline 不得把直达字面命中挤出 #1
  const hits = store.search({
    text: 'standup comedy club recommendation Punch Line',
    limit: 8,
    policyQuota: 4,
    timelineQuota: 4,
    worldStateQuota: 4,
  })
  const turnHits = hits.filter((h) => h.kind === 'turn')
  assert.equal(turnHits[0]?.id, tTarget, 'direct FTS turn hit must rank #1 ahead of unrelated cognitive expansions')
  assert.ok(tNoisePref !== tTarget && tNoiseTimeline !== tTarget)

  // 3. searchPolicyRules / searchWorldStates 相关检索 + Tier 1 trustedOnly 隔离推断噪声
  const relRules = store.searchPolicyRules({ text: 'board games evenings', limit: 5 })
  assert.ok(relRules.some((r) => r.ruleText.includes('board games')), 'searchPolicyRules should retrieve relevant rule')

  const relStates = store.searchWorldStates({ text: '瑜伽练习', limit: 5 })
  assert.equal(relStates.length, 1)
  assert.equal(relStates[0]!.currentValue, 'three times a week')

  const fullTier1 = buildTier1SnapshotFromMemory(store)
  assert.ok(fullTier1 !== null && fullTier1.text.includes('twice a week') === false)
  assert.ok(fullTier1.text.includes('three times a week'), 'default Tier1 includes model-inferred states for compat')

  const trustedTier1 = buildTier1SnapshotFromMemory(store, { trustedOnly: true })
  assert.ok(trustedTier1 !== null)
  assert.ok(trustedTier1.text.includes('所有回答使用中文'), 'trustedOnly Tier1 keeps owner-stated/pinned')
  assert.equal(trustedTier1.text.includes('three times a week'), false, 'trustedOnly Tier1 must exclude model-inferred WorldModel')
  assert.equal(trustedTier1.text.includes('board games'), false, 'trustedOnly Tier1 must exclude model-inferred PolicyMem')
})

test('CC6 PolicyMem 本地向量召回、minSim 门控与 L4 vectors 级联清理', async () => {
  const { store, dbPath } = openTempStore('prts-p1e-cc6-')

  const tComedy = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc6-comedy',
    turnIndex: 0,
    speaker: 'user',
    text: "I prefer stand-up comedy specials like John Mulaney's Kid Gorgeous on weekends.",
    occurredAtMs: 1_700_000_000_000,
    sourceTrust: 'owner',
  })
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc6-chore',
    turnIndex: 0,
    speaker: 'user',
    text: 'Yesterday I washed the car and reorganized garage storage bins.',
    occurredAtMs: 1_700_100_000_000,
  })

  await store.compilePolicyRules({ nowMs: 1_700_200_000_000 })

  const mockEmbedder = {
    model: 'mock-bge-m3',
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((txt) => (
        /stand-up comedy|mulaney/i.test(txt) ? [1, 0, 0, 0] : [0, 0, 1, 0]
      ))
    },
  }
  const embRes = await store.embedPending({
    embedder: mockEmbedder,
    kinds: ['policy_rule'],
    limit: 50,
  })
  assert.ok(embRes.embedded >= 1 && embRes.failed === 0)

  // 1. 零字面重叠提问 + 对齐向量 -> 命中 PolicyMem 并召回源 turn
  const hitRules = store.searchPolicyRules({
    text: 'Can you recommend a show or movie tonight?',
    queryVector: [0.95, 0.05, 0, 0],
    minSim: 0.45,
    limit: 5,
  })
  assert.ok(hitRules.some((r) => /stand-up comedy/i.test(r.ruleText)), 'semantic searchPolicyRules should match zero-overlap preference')

  const hits = store.search({
    text: 'Can you recommend a show or movie tonight?',
    queryVector: [0.95, 0.05, 0, 0],
    policyQuota: 4,
    policyMinSim: 0.45,
    limit: 8,
  })
  const recalled = hits.find((h) => h.id === tComedy)
  assert.ok(recalled !== undefined, 'PolicyMem semantic recall must surface zero-overlap source turn')
  assert.ok(
    recalled.recallPath === 'policy-expand' || (recalled.recallPaths ?? []).includes('policy-expand'),
  )

  // 2. 正交向量（sim < 0.45）且无 FTS 命中 -> 严格门控返回空，不得退化到兜底灌噪声
  const missRules = store.searchPolicyRules({
    text: 'Should I repaint the garage shelving units?',
    queryVector: [0, 1, 0, 0],
    minSim: 0.45,
    limit: 5,
  })
  assert.equal(missRules.length, 0, 'orthogonal queryVector below minSim must return empty rules')

  // 3. L4 forget() 级联清理 policy_rule 对应的 mem_vectors
  const plan = store.planForget([tComedy])
  assert.ok(plan.vectors >= 1, 'ForgetPlan must count derived policy_rule vector')
  const fRes = store.forget([tComedy], 'owner')
  assert.equal(fRes.ok, true)

  const raw = new DatabaseSync(dbPath, { readOnly: true })
  const vecCnt = (raw.prepare(`SELECT count(*) AS c FROM mem_vectors WHERE owner_kind = 'policy_rule'`).get() as { c: number }).c
  raw.close()
  assert.equal(vecCnt, 0, 'L4 forget must delete policy_rule vectors from mem_vectors')

  // 4. 同域 model-inferred 规则共存不互相退役 + 闲聊寒暄句不进 PolicyMem + WorldModel 语义向量入 Top-8
  const { store: s2 } = openTempStore('prts-p1e-cc6-b-')
  const tPool = s2.recordTurn({
    actor: 'system',
    sessionId: 's-cc6b-1',
    turnIndex: 0,
    speaker: 'user',
    text: 'I like hotels with a rooftop pool and great skyline view.',
    occurredAtMs: 1_700_000_000_000,
  })
  s2.recordTurn({
    actor: 'system',
    sessionId: 's-cc6b-2',
    turnIndex: 0,
    speaker: 'user',
    text: 'I like these ideas! Also I prefer rooms with a fireplace.',
    occurredAtMs: 1_700_050_000_000,
  })
  s2.assertFact({
    actor: 'system',
    subject: 'user',
    predicate: '偏好',
    object: '带屋顶泳池和城市夜景',
    slot: '酒店设施偏好',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tPool],
  })
  s2.assertFact({
    actor: 'system',
    subject: 'user',
    predicate: '偏好',
    object: '带壁炉的房间',
    slot: '酒店设施偏好',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
  })

  // WorldModel 装备事实（无 literal 重叠提问 "accessories for my photography setup"）+ 9 条弱字面 FTS 干扰轮
  const tGear = s2.recordTurn({
    actor: 'system',
    sessionId: 's-cc6b-gear',
    turnIndex: 0,
    speaker: 'user',
    text: 'I just upgraded to a Sony A7R IV full-frame body for mountain trips.',
    occurredAtMs: 1_700_080_000_000,
  })
  s2.assertFact({
    actor: 'system',
    subject: 'user',
    predicate: '设备型号',
    object: 'Sony A7R IV',
    slot: '相机型号',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tGear],
  })
  const tDirectFts = s2.recordTurn({
    actor: 'system',
    sessionId: 's-cc6b-direct',
    turnIndex: 0,
    speaker: 'user',
    text: 'Here are several camera accessories that complement a current photography setup cleanly.',
    occurredAtMs: 1_700_090_000_000,
  })
  let tWeakOverlap = ''
  for (let i = 0; i < 8; i++) {
    const tid = s2.recordTurn({
      actor: 'system',
      sessionId: `s-cc6b-weak-${i}`,
      turnIndex: 0,
      speaker: 'user',
      text: `Note #${i}: looking for photography setup tips or random accessory note.`,
      occurredAtMs: 1_700_010_000_000 + i * 1000,
    })
    if (i === 0) tWeakOverlap = tid
  }
  s2.assertFact({
    actor: 'system',
    subject: 'user',
    predicate: '摄影辅助',
    object: 'photography setup generic strap',
    slot: '相机配件杂项',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tWeakOverlap],
  })

  await s2.compilePolicyRules({ nowMs: 1_700_100_000_000 })
  s2.compileWorldModel({ nowMs: 1_700_100_000_000 })

  const activeHotelRules = s2.listPolicyRules({ limit: 50 }).filter((r) => r.domain === '酒店设施偏好')
  assert.equal(activeHotelRules.length, 2, 'non-exclusive model-inferred rules in same domain must coexist')
  assert.equal(
    s2.listPolicyRules({ limit: 50 }).some((r) => /^I like these ideas!?$/i.test(r.ruleText)),
    false,
    'chitchat filler must be excluded from PolicyMem',
  )

  const wsEmbedder = {
    model: 'mock-bge-m3-ws',
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((txt) => (
        /Sony A7R IV|相机型号|photography setup/i.test(txt) ? [1, 0, 0, 0] : [0, 0, 1, 0]
      ))
    },
  }
  await s2.embedPending({ embedder: wsEmbedder, kinds: ['policy_rule', 'world_state'], limit: 100 })
  const wsHits = s2.searchWorldStates({
    text: 'accessories for my photography setup',
    queryVector: [0.95, 0.05, 0, 0],
    minSim: 0.52,
    limit: 5,
  })
  assert.ok(wsHits.some((w) => w.currentValue === 'Sony A7R IV'))

  const top8 = s2.search({
    text: 'accessories for my photography setup',
    queryVector: [0.95, 0.05, 0, 0],
    policyQuota: 4,
    worldStateQuota: 4,
    worldStateMinSim: 0.52,
    limit: 8,
  })
  const turnIdsTop8 = top8.filter((h) => h.kind === 'turn').map((h) => h.id)
  assert.equal(turnIdsTop8[0], tDirectFts, 'direct rank-1 FTS turn must stay #1 ahead of semantic WorldModel boost (rankFloor prevents stacking)')
  assert.ok(turnIdsTop8.includes(tGear), 'semantic WorldModel equipment turn must enter top-8 ahead of weak FTS noise')
})

test('CC7 P1 实体级提示词约束与 WorldModel 多值并存槽/单值覆盖槽分化', () => {
  const { store, dbPath } = openTempStore('prts-p1e-cc7-')

  // 1. 多值并存槽（课程、酒店设施偏好）的 model-inferred 事实并存活跃不互相退役，且均在 FTS 中可检
  const tCocktail = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc7-1',
    turnIndex: 0,
    speaker: 'user',
    text: 'I take a cocktail-making class on Fridays.',
    occurredAtMs: 1_700_000_000_000,
  })
  const tJapanese = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc7-2',
    turnIndex: 0,
    speaker: 'user',
    text: 'Started Japanese language classes this month.',
    occurredAtMs: 1_700_100_000_000,
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '正在学习',
    object: 'cocktail-making class on Fridays',
    slot: '课程',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tCocktail],
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '正在学习',
    object: 'Japanese language classes',
    slot: '课程',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tJapanese],
  })

  const tPool = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc7-3',
    turnIndex: 0,
    speaker: 'user',
    text: 'Prefer hotels with a rooftop pool.',
    occurredAtMs: 1_700_050_000_000,
  })
  const tFireplace = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc7-4',
    turnIndex: 0,
    speaker: 'user',
    text: 'Also love rooms with a fireplace.',
    occurredAtMs: 1_700_150_000_000,
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '偏好',
    object: '带屋顶泳池',
    slot: '酒店设施偏好',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tPool],
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '偏好',
    object: '带壁炉',
    slot: '酒店设施偏好',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tFireplace],
  })

  // 2. 标量单值覆盖槽（居住地、5K个人最好成绩）仍正确退役旧值并保留演进链
  const tCityOld = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc7-5',
    turnIndex: 0,
    speaker: 'user',
    text: 'I live in Chicago.',
    occurredAtMs: 1_700_000_000_000,
  })
  const tCityNew = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc7-6',
    turnIndex: 0,
    speaker: 'user',
    text: 'Moved to Melbourne.',
    occurredAtMs: 1_700_200_000_000,
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '居住在',
    object: 'Chicago',
    slot: '居住地',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tCityOld],
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '居住在',
    object: 'Melbourne',
    slot: '居住地',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tCityNew],
  })

  const first = store.compileWorldModel({ nowMs: 1_700_300_000_000 })
  assert.equal(first.abortedByConflict, false)

  const activeCourses = store.listWorldStates({ limit: 50 }).filter((w) => w.slotKey === '课程')
  assert.equal(activeCourses.length, 2, 'additive slot 课程 must keep both inferred courses active')
  assert.ok(activeCourses.some((w) => w.currentValue.includes('cocktail-making')))
  assert.ok(activeCourses.some((w) => w.currentValue.includes('Japanese')))

  const activeHotel = store.listWorldStates({ limit: 50 }).filter((w) => w.slotKey === '酒店设施偏好')
  assert.equal(activeHotel.length, 2, 'additive slot 酒店设施偏好 must keep rooftop pool and fireplace coexisting')

  const raw = new DatabaseSync(dbPath, { readOnly: true })
  const ftsCocktail = (raw.prepare(`SELECT count(*) AS c FROM mem_fts_world_states WHERE mem_fts_world_states MATCH '"cocktail"'`).get() as { c: number }).c
  raw.close()
  assert.equal(ftsCocktail, 1, 'coexisting additive state must remain indexed in mem_fts_world_states')

  const cityHist = store.worldStateHistory('博士', '居住地')
  assert.equal(cityHist.length, 2)
  assert.equal(cityHist[0]!.status, 'retired')
  assert.equal(cityHist[0]!.currentValue, 'Chicago')
  assert.equal(cityHist[1]!.status, 'active')
  assert.equal(cityHist[1]!.currentValue, 'Melbourne')
  assert.equal(cityHist[1]!.previousStateId, cityHist[0]!.stateId)

  // 3. 多值并存槽幂等重跑不重复插入
  const second = store.compileWorldModel({ nowMs: 1_700_350_000_000 })
  assert.equal(second.written, 0)
  assert.equal(second.retired, 0)
  assert.equal(store.listWorldStates({ limit: 50 }).filter((w) => w.slotKey === '课程').length, 2)

  // 4. buildFactPrompt 包含统一主语「博士」约束与禁止泛槽提示
  const prompt = buildFactPrompt([{ index: 0, speaker: 'user', text: 'I like stand-up comedy.' }])
  assert.ok(prompt.includes('用户本人统一写「博士」'))
  for (const banned of ['课程', '活动', '兴趣爱好']) {
    assert.ok(prompt.includes(banned), `fact prompt must mention banned coarse slot ${banned}`)
  }
})

test('CC8 P2 Timeline: 锚定实体优先直取与多词共现/停用时间词去噪', () => {
  const { store } = openTempStore('prts-p1e-cc8-')

  // 1. 目标跨会话实体 Nordstrom（2 条不同时间事件）+ 3 条含泛时间词的无关干扰实体
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-n1',
    turnIndex: 0,
    speaker: 'user',
    text: 'I stopped by Nordstrom and picked up a pair of running shoes.',
    occurredAtMs: 1_700_000_000_000,
  })
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-n2',
    turnIndex: 0,
    speaker: 'user',
    text: 'Went back to Nordstrom during their anniversary sale for winter jackets.',
    occurredAtMs: 1_700_800_000_000,
  })

  // 3 个含 last/months/ago/recent/visited 泛词的无关实体事件
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-noise1',
    turnIndex: 0,
    speaker: 'user',
    text: 'I visited "Science Museum" last week and saw a planetarium show.',
    occurredAtMs: 1_699_000_000_000,
  })
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-noise2',
    turnIndex: 0,
    speaker: 'user',
    text: 'Started "Meal Prep Sunday" several months ago to save weekday time.',
    occurredAtMs: 1_699_100_000_000,
  })
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-noise3',
    turnIndex: 0,
    speaker: 'user',
    text: 'My friend recommended "Blue Bottle" during a recent coffee chat.',
    occurredAtMs: 1_699_200_000_000,
  })

  // 2. FTS 纯多词共现场景（无专名/引号实体）：多词命中实体压倒单词干扰实体
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-pottery',
    turnIndex: 0,
    speaker: 'user',
    text: 'signed up for a beginner pottery wheel glazing workshop on the weekend.',
    occurredAtMs: 1_700_500_000_000,
  })
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-wheel-noise',
    turnIndex: 0,
    speaker: 'user',
    text: 'replaced the squeaky steering wheel cover on my bike months ago.',
    occurredAtMs: 1_699_300_000_000,
  })

  const compiled = store.compileTimeline({ nowMs: 1_701_000_000_000 })
  assert.equal(compiled.abortedByConflict, false)
  assert.ok(compiled.written >= 7)

  const nordstromChain = store.queryTimeline({
    text: 'How many months have passed since my last Nordstrom sale visit?',
    limit: 8,
  })
  assert.equal(nordstromChain.length, 2, `expected only 2 Nordstrom events, got ${nordstromChain.length}`)
  assert.deepEqual(nordstromChain.map((e) => e.sessionId), ['s-cc8-n1', 's-cc8-n2'])
  assert.ok(nordstromChain.every((e) => e.entityKey === 'nordstrom'))

  const ftsMulti = store.queryTimeline({
    text: 'pottery wheel glazing workshop',
    limit: 8,
  })
  assert.equal(ftsMulti.length, 1, `expected only multi-token matching event, got ${ftsMulti.length}`)
  assert.equal(ftsMulti[0]!.sessionId, 's-cc8-pottery')

  // 3. GENERIC_SUBJECTS（博士/user）桶不整体展开，只返回实际多词命中的单条事件
  const tLaundry = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-gen-1',
    turnIndex: 0,
    speaker: 'user',
    text: 'sorting my weekly laundry colors and detergent schedule.',
    occurredAtMs: 1_698_000_000_000,
  })
  const tFishing = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-gen-2',
    turnIndex: 0,
    speaker: 'user',
    text: 'packed fly fishing flies and river waders for the weekend.',
    occurredAtMs: 1_698_100_000_000,
  })
  const tBaking = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-gen-3',
    turnIndex: 0,
    speaker: 'user',
    text: 'attended a baking class at a culinary school to make a birthday cake.',
    occurredAtMs: 1_700_900_000_000,
  })
  for (const [tid, obj] of [
    [tLaundry, 'weekly laundry schedule'],
    [tFishing, 'fly fishing gear'],
    [tBaking, 'baking class birthday cake'],
  ] as const) {
    store.assertFact({
      actor: 'system',
      subject: '博士',
      predicate: '事件',
      object: obj,
      slot: `slot-${tid}`,
      provenance: 'inferred',
      confirmationBasis: 'model-inferred',
      sourceTurnIds: [tid],
    })
  }
  store.compileTimeline({ nowMs: 1_701_100_000_000 })

  const genericRes = store.queryTimeline({
    text: 'baking class culinary school birthday cake',
    limit: 8,
  })
  assert.equal(genericRes.length, 1, `expected only matching generic-subject baking turn, got ${genericRes.length}`)
  assert.equal(genericRes[0]!.sessionId, 's-cc8-gen-3')
})

test('CC9 E1b 发现修复：客观时间/计数回溯查询不得被 PolicyMem 擦边向量 0.94 强插挤掉第 8 名直接字面命中', async () => {
  const { store } = openTempStore('prts-p1e-cc9-')

  // 8 条客观历史记录（第 8 条是排在末尾的真实目标命中）
  const literalIds: string[] = []
  for (let i = 1; i <= 8; i++) {
    literalIds.push(store.recordTurn({
      actor: 'system',
      sessionId: `s-cc9-lit-${i}`,
      turnIndex: 0,
      speaker: 'user',
      text: `Hardware store receipt #${i}: purchased bolts and brackets${i < 8 ? ' hardware store' : ''}.`,
      occurredAtMs: 1_700_000_000_000 + (9 - i) * 10_000,
    }))
  }
  const eighthTarget = literalIds[7]!

  // 1 条无关偏好规则，但在 bge-m3 各向异性空间中擦边越过 minSim=0.50（sim ≈ 0.56）
  const tPrefNoise = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc9-pref',
    turnIndex: 0,
    speaker: 'user',
    text: 'I prefer stainless steel kitchenware over plastic containers.',
    occurredAtMs: 1_700_200_000_000,
  })
  await store.compilePolicyRules({ nowMs: 1_700_300_000_000 })

  const mockEmb = {
    model: 'mock-bge-m3',
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((s) => (/stainless steel/i.test(s) ? [0.6, 0.8, 0, 0] : [0, 0, 1, 0]))
    },
  }
  await store.embedPending({ embedder: mockEmb, kinds: ['policy_rule'], limit: 20 })

  // 1) 纯客观过去回溯问题（sim = 0.6*1 + 0 = 0.60 >= 0.50）：不得用 0.94 强插挤走第 8 名直接 FTS 命中
  const factualHits = store.search({
    text: 'How many days passed since I visited the hardware store?',
    queryVector: [1, 0, 0, 0],
    policyQuota: 4,
    policyMinSim: 0.50,
    limit: 8,
  }).filter((h) => h.kind === 'turn')
  const factualIds = factualHits.map((h) => h.id)
  assert.ok(factualIds.includes(eighthTarget), '客观计数/时间回溯查询不得被擦边偏好强插挤掉第 8 名字面命中')
  assert.equal(factualIds.includes(tPrefNoise), false, '擦边偏好在客观查询下不应盖过 8 条真实字面命中')

  // 2) 对照：显式推荐/建议查询依然触发 0.94 强插，召回零字面重叠偏好源 turn
  const recHits = store.search({
    text: 'Can you recommend containers for my hardware store parts?',
    queryVector: [1, 0, 0, 0],
    policyQuota: 4,
    policyMinSim: 0.50,
    limit: 8,
  }).filter((h) => h.kind === 'turn')
  assert.ok(recHits.some((h) => h.id === tPrefNoise), '推荐/建议类查询必须保留 PolicyMem 0.94 语义强插召回')
})

test('CC10 无向量时寒暄句不得触发 policy-expand 兜底污染；长会话展开优先取最新 turn', async () => {
  const { store } = openTempStore('prts-p1e-cc10-')
  const turnIds: string[] = []
  const baseMs = 1_796_250_000_000
  const texts = [
    '资料过大你分批次学习一下《应用光学》',
    '已提取 717 页文本，共 22 章',
    '按章节分批整理',
    '22 章已全部整理完毕',
    '先学习第一章',
    '第一章已学习完毕',
    '继续学习第二章',
    '第二章已学习完毕',
    '继续学习第三章',
    '第三章已学习完毕',
    '继续学习第四章',
    '已归档，前四章学习进度已保存，下次继续学习第五章',
  ]
  for (let i = 0; i < texts.length; i++) {
    turnIds.push(store.recordTurn({
      actor: 'system',
      sessionId: 's-cc10-optics',
      turnIndex: i,
      speaker: i % 2 === 0 ? 'user' : 'assistant',
      text: texts[i]!,
      occurredAtMs: baseMs + i * 60_000,
    }))
  }
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '偏好',
    object: '按章顺序学习光学教材',
    slot: '学习偏好',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: turnIds,
  })
  store.assertFact({
    actor: 'system',
    subject: 'app_optics_text',
    predicate: 'status',
    object: 'chapters 1-4 completed, chapter 5 pending',
    slot: 'project-status',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: turnIds,
  })
  await store.compileCognitiveProjections({ nowMs: baseMs + 20 * 60_000 })

  // 1) 无向量寒暄句零字面命中时，绝不得把无关偏好规则对应的早期对话灌进结果
  const greetHits = store.search({
    text: '嗨！普瑞赛斯。',
    limit: 5,
    policyQuota: 4,
    timelineQuota: 4,
    worldStateQuota: 4,
  })
  assert.equal(greetHits.length, 0, `寒暄句不应命中无关偏好兜底，实际返回 ${greetHits.length} 条`)

  // 2) 偏好/建议类查询触发 policy-expand 兜底时，必须优先展开最新进展（末尾 turn），而非从最早截断停在第一章
  const prefHits = store.search({
    text: '给我推荐接下来的安排',
    limit: 4,
    policyQuota: 2,
  })
  const prefTurnIds = prefHits.filter((h) => h.kind === 'turn').map((h) => h.id)
  assert.ok(
    prefTurnIds.includes(turnIds[turnIds.length - 1]!),
    `偏好兜底展开应优先包含最新归档 turn，实际仅含：${prefTurnIds.map((id) => turnIds.indexOf(id)).join(',')}`,
  )
  assert.equal(
    prefTurnIds.includes(turnIds[0]!),
    false,
    '最新优先截断后不应只保留最早的开场 turn',
  )

  // 3) world-state-expand 命中多源 turn 时同样优先展开最新 turn
  const wsHits = store.search({
    text: 'app_optics_text',
    limit: 4,
    worldStateQuota: 2,
  })
  const wsTurnIds = wsHits.filter((h) => h.kind === 'turn').map((h) => h.id)
  assert.ok(
    wsTurnIds.includes(turnIds[turnIds.length - 1]!),
    `world-state-expand 应优先包含最新 turn，实际：${wsTurnIds.map((id) => turnIds.indexOf(id)).join(',')}`,
  )
})
