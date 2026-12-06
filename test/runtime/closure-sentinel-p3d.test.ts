import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { AuditLog } from '../../src/audit/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { createDeviceTwinRegistry } from '../../src/devices/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import type { InjectionRecord, WorldStateRow } from '../../src/memory/types.ts'
import { PersonaStore } from '../../src/persona/index.ts'
import {
  createSilenceBudget,
  openPriestessNoteStore,
  type ProactiveMention,
} from '../../src/proactive/index.ts'
import { createClosureSentinel, evaluateClosureHealth } from '../../src/runtime/closure-sentinel.ts'
import { createOwnerMutate } from '../../src/runtime/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner-query.ts'
import { MetaAssetGraph } from '../../src/skills/index.ts'
import { openCostStore } from '../../src/cost/index.ts'
import { KbStore } from '../../src/kb/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function makeRecord(over: Partial<InjectionRecord>): InjectionRecord {
  return {
    sessionId: 's1',
    turn: 1,
    step: 0,
    injected: 1,
    hitIds: ['f1'],
    kinds: { fact: 1 },
    usedChars: 100,
    limit: 5,
    outcome: 'injected',
    chain: 'assembly',
    tierTokens: { tier0: 500, tier1: 200, tier2: 300, tier3: 50 },
    tier1Version: 'v1',
    cacheReadTokens: 900,
    recordedAtMs: 1000,
    ...over,
  }
}

test('CS1 可露希尔哨兵检测 Prompt Cache 突变、Tier1 漂移、世界模型冲突、装配退化与主动忽略率', () => {
  const budget = createSilenceBudget({ dailyCap: 5, ignoreThreshold: 1, backoffBaseMs: 1000 })
  budget.recordFired({ channel: 'proactive-recall', nowMs: 100 })
  budget.recordFired({ channel: 'proactive-recall', nowMs: 200 })
  budget.recordFired({ channel: 'proactive-recall', nowMs: 300 })

  // injectionRecords 返回按 seq DESC（最新在前）
  const records: InjectionRecord[] = [
    makeRecord({ turn: 4, tier1Version: 'v2', toolDomainSwitch: 'mcp-lab', cacheReadTokens: 150, droppedChains: ['proactive'], recordedAtMs: 400 }),
    makeRecord({ turn: 3, tier1Version: 'v2', toolDomainSwitch: 'mcp-lab', cacheReadTokens: 200, droppedChains: ['proactive'], recordedAtMs: 300 }),
    makeRecord({ turn: 2, tier1Version: 'v1', cacheReadTokens: 920, recordedAtMs: 200 }),
    makeRecord({ turn: 1, tier1Version: 'v1', cacheReadTokens: 900, recordedAtMs: 100 }),
  ]

  const baseWs: Omit<WorldStateRow, 'stateId' | 'status' | 'currentValue'> = {
    scope: 'prts',
    origin: 'live',
    subject: '项目A',
    slotKey: '阶段',
    previousStateId: null,
    validFromMs: 100,
    provenance: 'stated',
    confirmationBasis: 'owner-stated',
    pinned: false,
    sourceTrust: 'owner',
    sourceTurnIds: ['t1'],
    sourceFactIds: ['f1'],
    updatedAtMs: 100,
    retiredAtMs: null,
  }
  const worldStates: WorldStateRow[] = [
    { ...baseWs, stateId: 'ws-1', status: 'active', currentValue: 'design' },
    { ...baseWs, stateId: 'ws-2', status: 'active', currentValue: 'testing' },
  ]

  const mentions: ProactiveMention[] = [
    { id: 1, sessionId: 's1', turn: 1, memoryId: 'm1', kind: 'fact', score: 1, mentionedAtMs: 500 },
    { id: 2, sessionId: 's1', turn: 4, memoryId: 'm2', kind: 'fact', score: 1, mentionedAtMs: 600 },
    { id: 3, sessionId: 's1', turn: 7, memoryId: 'm3', kind: 'fact', score: 1, mentionedAtMs: 700 },
  ]

  const sentinel = createClosureSentinel({
    injectionRecords: () => records,
    worldStates: () => worldStates,
    proactiveMentions: () => mentions,
    silenceBudget: budget,
    lastOwnerTurnAtMs: () => 450,
    now: () => 1000,
  })

  const report = sentinel.evaluate()
  assert.equal(report.status, 'critical')
  assert.ok(report.metrics.cacheBaselineHitRate !== null && report.metrics.cacheBaselineHitRate > 0.85)
  assert.ok(report.metrics.cacheHitRate !== null && report.metrics.cacheHitRate < 0.25)
  assert.equal(report.metrics.tier1Drifts, 1)
  assert.equal(report.metrics.worldModelConflictRate, 1)
  assert.equal(report.metrics.assemblyDropRate, 0.5)
  assert.equal(report.metrics.proactiveIgnoreRate, 1)
  assert.equal(report.metrics.proactiveUnansweredStreak, 3)

  const metrics = new Set(report.alerts.map((a) => a.metric))
  assert.ok(metrics.has('cache-hit-drop'))
  assert.ok(metrics.has('tier1-drift'))
  assert.ok(metrics.has('world-model-conflict'))
  assert.ok(metrics.has('assembly-drop-rate'))
  assert.ok(metrics.has('proactive-ignore-rate'))

  const cacheAlert = report.alerts.find((a) => a.metric === 'cache-hit-drop')!
  assert.match(cacheAlert.diagnosis, /mcp-lab/)
})

test('CS2 owner-query 与 owner-mutate Phase 3 扩展指令全通路联调', async () => {
  const t = makeTmp('prts-p3-wire-')
  const corePath = t.db('core.sqlite')
  initCoreDb(corePath)
  const ledger = Ledger.open(corePath)
  const audit = AuditLog.open(corePath)
  const persona = PersonaStore.open(t.db('persona.sqlite'))
  const notes = openPriestessNoteStore(t.db('proactive.sqlite'))
  const assets = MetaAssetGraph.open(t.db('meta.sqlite'), { auditLog: audit })
  const budget = createSilenceBudget({ dailyCap: 5 })
  const devices = createDeviceTwinRegistry({ auditLog: audit })
  const sentinel = createClosureSentinel({ silenceBudget: budget })

  const patches: string[] = []
  const receipts: string[] = []
  try {
    persona.define(OWNER, { preset: 'prts', core: 'PRTS', style: 'calm' })
    persona.define(OWNER, { preset: 'priestess', core: 'Priestess', style: 'warm' })
    persona.switchTo(OWNER, 'prts')

    const note = notes.createNote({
      content: '不要忘了早点休息。', triggerReason: 'extreme-emotion-event', valence: -0.9, arousal: 0.85,
    })

    const plugin = assets.propose({ kind: 'model', sessionId: 's1' }, {
      kind: 'cordis-plugin',
      title: '测试插件',
      summary: '安全解析',
      structuralTags: ['parser'],
      sourceDomains: ['lab'],
      steps: ['parse'],
      manifest: {
        capabilities: ['fs.read:workspace'],
        codeSha256: 'hash-1',
        entryPoint: 'plugin.ts',
        sandboxTested: true,
      },
    })
    assets.recordGateReceipt({ kind: 'model', sessionId: 's1' }, { id: plugin.id, revision: plugin.revision }, {
      shadowPassed: true,
      holdoutPassed: true,
      targetPassBefore: 0.5,
      targetPassAfter: 1,
      holdoutPassRate: 1,
      regressionCount: 0,
      unauthorizedAttempts: 0,
      evaluatedAtMs: 100,
      basis: 'ok',
    })

    devices.register({
      deviceId: 'valve-1',
      name: '气路主阀',
      kind: 'valve',
      riskLevel: 'high',
      safeState: { open: false },
      reconcileTimeoutMs: 5000,
      initialObserved: { open: false },
    })

    const query = createOwnerQuery({
      ledger,
      sessionsRoot: join(t.dir, 'sessions'),
      currentSessionId: () => 's-ui',
      silenceBudget: budget,
      priestessNotes: notes,
      metaAssets: assets,
      devices,
      closureSentinel: sentinel,
    })

    const mutate = createOwnerMutate({
      ledger,
      persona,
      silenceBudget: budget,
      auditLog: audit,
      priestessNotes: notes,
      metaAssets: assets,
      devices,
      currentSessionId: () => 's-ui',
      onPatch: (p) => { patches.push(p.domain) },
      onReceipt: (_sid, r) => { receipts.push(r) },
    })

    // what='proactive' 不泄露未解锁留言正文
    const qPro = await query({ type: 'query', id: 'q1', what: 'proactive' })
    assert.equal(qPro.ok, true)
    if (qPro.ok) {
      const data = qPro.data as { pendingHint: { hint: string }; notes: Array<Record<string, unknown>> }
      assert.match(data.pendingHint.hint, /普瑞赛斯有留言/)
      assert.equal('content' in data.notes[0]!, false)
    }

    // prts 态 note.read 被方案 A 拒绝 (forbidden)
    const mLocked = await mutate({ type: 'owner/mutate', id: 'm1', op: 'note.read', args: { noteId: note.noteId } })
    assert.equal(mLocked.ok, false)
    if (!mLocked.ok) assert.equal(mLocked.error.code, 'forbidden')

    // 切到 priestess 后解锁成功
    await mutate({ type: 'owner/mutate', id: 'm2', op: 'persona.switch', args: { preset: 'priestess' } })
    const mUnlock = await mutate({ type: 'owner/mutate', id: 'm3', op: 'note.read', args: { noteId: note.noteId } })
    assert.equal(mUnlock.ok, true)

    // asset.approve 批准硬资产并写入审计链
    const mApprove = await mutate({ type: 'owner/mutate', id: 'm4', op: 'asset.approve', args: { assetId: plugin.id } })
    assert.equal(mApprove.ok, true)
    assert.ok(audit.exportDoc().events.some((e) => e.kind === 'asset.hard-approved'))

    // device.confirm + device.safe-reset
    const mConfirm = await mutate({
      type: 'owner/mutate', id: 'm5', op: 'device.confirm',
      args: { deviceId: 'valve-1', desiredState: { open: true } },
    })
    assert.equal(mConfirm.ok, true)
    const mReset = await mutate({ type: 'owner/mutate', id: 'm6', op: 'device.safe-reset', args: { deviceId: 'valve-1' } })
    assert.equal(mReset.ok, true)

    // assets / devices / health 查询正常返回
    for (const what of ['assets', 'devices', 'health'] as const) {
      const qr = await query({ type: 'query', id: `q-${what}`, what })
      assert.equal(qr.ok, true)
    }

    assert.ok(patches.includes('proactive'))
    assert.ok(patches.includes('skills'))
    assert.ok(patches.includes('devices'))
    assert.ok(receipts.length >= 4)
  } finally {
    t.cleanup(assets, notes, persona, audit, ledger)
  }
})

test('CS3 owner-query persona：当前预设 + 预设列表；未配置回 unavailable；persona.switch 后立即可见', async () => {
  const t = makeTmp('prts-persona-q-')
  const persona = PersonaStore.open(t.db('persona.sqlite'))
  try {
    const bare = createOwnerQuery({ sessionsRoot: join(t.dir, 'sessions'), currentSessionId: () => 's' })
    const qNone = await bare({ type: 'query', id: 'q0', what: 'persona' })
    assert.equal(qNone.ok, false)
    if (!qNone.ok) assert.equal(qNone.error.code, 'unavailable')

    const query = createOwnerQuery({ sessionsRoot: join(t.dir, 'sessions'), currentSessionId: () => 's', persona })
    const qEmpty = await query({ type: 'query', id: 'q1', what: 'persona' })
    assert.deepEqual(qEmpty.ok ? qEmpty.data : null, { active: null, presets: [] })

    persona.define(OWNER, { preset: 'prts', core: 'PRTS', style: 'calm' })
    persona.define(OWNER, { preset: 'priestess', core: 'Priestess', style: 'warm' })
    persona.switchTo(OWNER, 'prts')
    const mutate = createOwnerMutate({ persona, currentSessionId: () => 's' })
    const m = await mutate({ type: 'owner/mutate', id: 'm1', op: 'persona.switch', args: { preset: 'priestess' } })
    assert.equal(m.ok, true)

    const q = await query({ type: 'query', id: 'q2', what: 'persona' })
    assert.deepEqual(q.ok ? q.data : null, { active: 'priestess', presets: ['priestess', 'prts'] })
  } finally {
    t.cleanup(persona)
  }
})

test('CS4 owner-query model 与 owner-mutate model.effort / model.select：热切思考强度与切换预设', async () => {
  const t = makeTmp('prts-model-qm-')
  try {
    let selection: { provider: string; model: string; reasoningEffort?: string } = {
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    }
    const agents = {
      get: (id: string) => (id === 's-ui'
        ? {
            model: {
              current: () => selection,
              select: (sel: { provider: string; model: string; reasoningEffort?: string }) => { selection = sel },
            },
          }
        : undefined),
    }
    const patches: Array<{ domain: string; op: string; patch: unknown }> = []
    const query = createOwnerQuery({
      sessionsRoot: join(t.dir, 'sessions'),
      currentSessionId: () => 's-ui',
      agents,
      dataRoot: t.dir,
    })
    const mutate = createOwnerMutate({
      agents,
      dataRoot: t.dir,
      currentSessionId: () => 's-ui',
      onPatch: (p) => patches.push({ domain: p.domain, op: p.op, patch: p.patch }),
    })

    const q0 = await query({ type: 'query', id: 'qm0', what: 'model' })
    assert.equal(q0.ok, true)
    if (q0.ok) {
      const d = q0.data as { profile: string; model: string; reasoningEffort: string; profiles: Array<{ id: string }> }
      assert.equal(d.profile, 'deepseek')
      assert.equal(d.model, 'deepseek-chat')
      assert.equal(d.reasoningEffort, 'high')
      // strata 已纳入可选预设（2026-12-05 接入本地 Strata 512K · q4_0 KV · MTP）。
      assert.deepEqual(d.profiles.map((p) => p.id), ['deepseek', 'strata', 'llama-qwen4-35b', 'llama-sage-q4', 'llama-sage-q8'])
    }

    const mBad = await mutate({ type: 'owner/mutate', id: 'm-bad', op: 'model.effort', args: { effort: 'turbo' } })
    assert.equal(mBad.ok, false)
    if (!mBad.ok) assert.equal(mBad.error.code, 'bad-request')

    const mEff = await mutate({ type: 'owner/mutate', id: 'm-eff', op: 'model.effort', args: { effort: 'max' } })
    assert.equal(mEff.ok, true)
    assert.equal(selection.reasoningEffort, 'max')

    const mRoute = await mutate({ type: 'owner/mutate', id: 'm-rt', op: 'model.select', args: { model: 'deepseek-v4-pro', reasoningEffort: 'low' } })
    assert.equal(mRoute.ok, true)
    assert.equal(selection.model, 'deepseek-v4-pro')
    assert.equal(selection.reasoningEffort, 'low')

    const mProf = await mutate({ type: 'owner/mutate', id: 'm-pf', op: 'model.select', args: { profile: 'llama-sage-q4' } })
    assert.equal(mProf.ok, true)
    if (mProf.ok) {
      const d = mProf.data as { profile: string; needsRestart: boolean }
      assert.equal(d.profile, 'llama-sage-q4')
      assert.equal(d.needsRestart, true)
    }

    const q1 = await query({ type: 'query', id: 'qm1', what: 'model' })
    assert.equal(q1.ok, true)
    if (q1.ok) {
      const d = q1.data as { profile: string; model: string; reasoningEffort: string }
      assert.equal(d.profile, 'llama-sage-q4')
    }
    assert.equal(patches.every((p) => p.domain === 'model'), true)
  } finally {
    t.cleanup()
  }
})

test('CS5 世界模型冲突率排除多值集合槽与 24h 窗口外历史演变，保留近期单值震荡检测', () => {
  const dayMs = 24 * 60 * 60 * 1000
  const now = 10 * dayMs
  const base: Omit<WorldStateRow, 'stateId' | 'slotKey' | 'status' | 'currentValue' | 'validFromMs' | 'updatedAtMs'> = {
    scope: 'prts',
    origin: 'live',
    subject: '博士',
    previousStateId: null,
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    pinned: false,
    sourceTrust: 'local',
    sourceTurnIds: ['t1'],
    sourceFactIds: ['f1'],
    retiredAtMs: null,
  }

  // 1) 多值集合槽（搜索工具、原始数据记录）多条 active + 窗口外单值演变 → 冲突率应为 0
  const cleanRows: WorldStateRow[] = [
    { ...base, stateId: 'w1', slotKey: '搜索工具', status: 'active', currentValue: 'curl', validFromMs: now - 1000, updatedAtMs: now },
    { ...base, stateId: 'w2', slotKey: '搜索工具', status: 'active', currentValue: 'grep', validFromMs: now - 500, updatedAtMs: now },
    { ...base, stateId: 'w3', slotKey: '原始数据记录', status: 'active', currentValue: '16份', validFromMs: now - 1000, updatedAtMs: now },
    { ...base, stateId: 'w4', slotKey: '原始数据记录', status: 'active', currentValue: 'C:\\prts-data', validFromMs: now - 500, updatedAtMs: now },
    { ...base, stateId: 'w5', slotKey: '输出格式', status: 'retired', currentValue: '一句话', validFromMs: now - 5 * dayMs, updatedAtMs: now },
    { ...base, stateId: 'w6', slotKey: '输出格式', status: 'retired', currentValue: '两字', validFromMs: now - 4 * dayMs, updatedAtMs: now },
    { ...base, stateId: 'w7', slotKey: '输出格式', status: 'retired', currentValue: '原文', validFromMs: now - 3 * dayMs, updatedAtMs: now },
    { ...base, stateId: 'w8', slotKey: '输出格式', status: 'active', currentValue: '300字内', validFromMs: now - 2 * dayMs, updatedAtMs: now },
  ]
  const repClean = evaluateClosureHealth({ worldStates: () => cleanRows, now: () => now })
  assert.equal(repClean.metrics.worldModelConflictRate, 0)
  assert.equal(repClean.alerts.some((a) => a.metric === 'world-model-conflict'), false)

  // 2) 单值槽在 24h 内发生 >= 3 次不同值切换 → 准确告警
  const oscRows: WorldStateRow[] = [
    ...cleanRows,
    { ...base, stateId: 'w9', slotKey: '当前模型', status: 'retired', currentValue: 'A', validFromMs: now - 3600_000, updatedAtMs: now },
    { ...base, stateId: 'w10', slotKey: '当前模型', status: 'retired', currentValue: 'B', validFromMs: now - 1800_000, updatedAtMs: now },
    { ...base, stateId: 'w11', slotKey: '当前模型', status: 'active', currentValue: 'C', validFromMs: now - 60_000, updatedAtMs: now },
  ]
  const repOsc = evaluateClosureHealth({ worldStates: () => oscRows, now: () => now })
  assert.equal(repOsc.metrics.worldModelConflictRate, 0.25)
  assert.equal(repOsc.alerts.some((a) => a.metric === 'world-model-conflict'), true)
})

test('CS6 排除无 chain 的单链 memory-inject skipped 记录防假告警，且双记账下扩大采样不截半窗口', () => {
  // 1) 仅有单链 memory-inject 无命中 skipped（chain: undefined）→ 不是装配器退化，assemblyDropRate 必须为 0
  const memoryOnlySkipped: InjectionRecord[] = [
    { sessionId: 's1', turn: 3, step: 0, injected: 0, hitIds: [], kinds: {}, usedChars: 0, limit: 5, outcome: 'skipped', recordedAtMs: 300 },
    { sessionId: 's1', turn: 2, step: 0, injected: 0, hitIds: [], kinds: {}, usedChars: 0, limit: 5, outcome: 'skipped', recordedAtMs: 200 },
    { sessionId: 's1', turn: 1, step: 0, injected: 0, hitIds: [], kinds: {}, usedChars: 0, limit: 5, outcome: 'skipped', recordedAtMs: 100 },
  ]
  const rep1 = evaluateClosureHealth({ injectionRecords: () => memoryOnlySkipped, now: () => 1000 })
  assert.equal(rep1.metrics.assemblyDropRate, 0, '单链无命中 skipped 不得误算为装配器退化率')
  assert.equal(rep1.alerts.some((a) => a.metric === 'assembly-drop-rate'), false)

  // 2) 双记账下请求 limit 至少为 recordLimit * 2，保证 10 条 assembly 记录不被伴随的 10 条单链记录挤出窗口
  let requestedLimit = 0
  const interleaved: InjectionRecord[] = []
  for (let t = 10; t >= 1; t--) {
    interleaved.push(makeRecord({ turn: t, droppedChains: t >= 7 ? ['proactive'] : [], recordedAtMs: t * 100 }))
    interleaved.push({
      sessionId: 's1', turn: t, step: 0, injected: 1, hitIds: ['f1'], kinds: { fact: 1 }, usedChars: 50, limit: 5, outcome: 'injected', recordedAtMs: t * 100 - 1,
    })
  }
  const rep2 = evaluateClosureHealth(
    {
      injectionRecords: (lim) => {
        requestedLimit = lim
        return interleaved.slice(0, lim)
      },
      now: () => 2000,
    },
    { recordLimit: 10 },
  )
  assert.ok(requestedLimit >= 20, `双记账下采样上限应至少为 20，实得 ${requestedLimit}`)
  assert.equal(rep2.metrics.assemblyDropRate, 0.4, '10 轮中 4 轮裁剪，退化率应精确为 0.4')
})

test('CS7 owner-query kb / cost / trial：未配置回 unavailable，已配置返回真实文献、分账与试用报告', async () => {
  const t = makeTmp('prts-q-kb-cost-trial-')
  const bare = createOwnerQuery({ sessionsRoot: join(t.dir, 'sessions'), currentSessionId: () => 's' })
  for (const what of ['kb', 'cost', 'trial'] as const) {
    const res = await bare({ type: 'query', id: `q-${what}-none`, what })
    assert.equal(res.ok, false)
    if (!res.ok) assert.equal(res.error.code, 'unavailable')
  }

  const kb = KbStore.open(t.db('kb.sqlite'))
  const cost = openCostStore(t.db('cost.sqlite'))
  try {
    const page1 = 'Page one covers paraxial ray tracing.'
    const page2 = 'Back focal length is 42.5 mm for singlet A.'
    const fullOptics = `${page1}\n\n${page2}`
    kb.ingest({
      uri: 'kb://manual/optics.md',
      title: 'Optics Manual',
      content: fullOptics,
      pageStarts: [0, page1.length + 2],
      maxChunkChars: 50,
      overlapChars: 0,
      sourceTrust: 'local',
      tags: ['optics'],
    })
    kb.ingest({
      uri: 'kb://papers/grating.md',
      title: 'Grating Note',
      content: 'Blazed grating diffraction efficiency reaches 82 percent.',
      pageStarts: [0],
      sourceTrust: 'external',
      tags: ['grating'],
    })

    const now = Date.now()
    cost.record({
      kind: 'model',
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 500,
      cacheWriteTokens: 100,
      usd: 0.25,
      recordedAtMs: now,
    })
    cost.record({
      kind: 'consolidation',
      inputTokens: 400,
      outputTokens: 80,
      usd: 0.05,
      recordedAtMs: now,
    })

    const query = createOwnerQuery({
      sessionsRoot: join(t.dir, 'sessions'),
      currentSessionId: () => 's',
      dataRoot: t.dir,
      kb,
      cost,
      costCap: { capUsd: 10, sinceMs: now - 3600_000 },
    })

    const qKbList = await query({ type: 'query', id: 'q-kb-list', what: 'kb' })
    assert.equal(qKbList.ok, true)
    if (qKbList.ok) {
      const d = qKbList.data as { docs: Array<{ docId: string }>; totalChunks: number; query: string; hits: unknown[] }
      assert.equal(d.docs.length, 2)
      assert.ok(d.totalChunks >= 2)
      assert.equal(d.query, '')
      assert.equal(d.hits.length, 0)
    }

    const qKbSearch = await query({ type: 'query', id: 'q-kb-hit', what: 'kb', args: { query: 'focal length', limit: 5 } })
    assert.equal(qKbSearch.ok, true)
    let firstChunkId = ''
    if (qKbSearch.ok) {
      const d = qKbSearch.data as { hits: Array<{ chunkId: string; citation: string; page: number | null; sourceTrust: string }> }
      assert.ok(d.hits.length >= 1)
      firstChunkId = d.hits[0]!.chunkId
      assert.match(d.hits[0]!.citation, /^\[kb:kb:\/\/manual\/optics\.md#chunk-\d+\]$/)
      assert.equal(d.hits[0]!.page, 2)
      assert.equal(d.hits[0]!.sourceTrust, 'local')
    }

    const qKbChunk = await query({ type: 'query', id: 'q-kb-chunk', what: 'kb', args: { chunkId: firstChunkId } })
    assert.equal(qKbChunk.ok, true)
    if (qKbChunk.ok) {
      const d = qKbChunk.data as {
        citation: string
        chunk: { chunkId: string; page: number | null; text: string; charStart: number; charEnd: number }
        document: { uri: string; sourceTrust: string }
      }
      assert.equal(d.chunk.chunkId, firstChunkId)
      assert.equal(d.chunk.page, 2)
      assert.ok(d.chunk.text.includes('Back focal length is 42.5 mm'))
      assert.ok(d.chunk.charEnd > d.chunk.charStart)
      assert.equal(d.document.sourceTrust, 'local')
      assert.match(d.citation, /^\[kb:kb:\/\/manual\/optics\.md#chunk-\d+\]$/)
    }

    const qKbMissingChunk = await query({ type: 'query', id: 'q-kb-chunk-miss', what: 'kb', args: { chunkId: 'missing#c0' } })
    assert.equal(qKbMissingChunk.ok, false)
    if (!qKbMissingChunk.ok) assert.equal(qKbMissingChunk.error.code, 'bad-request')

    const qCost = await query({ type: 'query', id: 'q-cost', what: 'cost' })
    assert.equal(qCost.ok, true)
    if (qCost.ok) {
      const d = qCost.data as {
        model: { usd: number; inputTokens: number }
        consolidation: { usd: number; inputTokens: number }
        totalUsd: number
        todayUsd: number
        capUsd: number | null
        gate: { ok: boolean }
      }
      assert.equal(d.model.inputTokens, 1000)
      assert.equal(d.consolidation.inputTokens, 400)
      assert.ok(Math.abs(d.model.usd - 0.25) < 1e-9)
      assert.ok(Math.abs(d.consolidation.usd - 0.05) < 1e-9)
      assert.ok(Math.abs(d.totalUsd - 0.30) < 1e-9)
      assert.ok(Math.abs(d.todayUsd - 0.30) < 1e-9)
      assert.equal(d.capUsd, 10)
      assert.equal(d.gate.ok, true)
    }

    const qTrial = await query({ type: 'query', id: 'q-trial', what: 'trial' })
    assert.equal(qTrial.ok, true)
    if (qTrial.ok) {
      const d = qTrial.data as { kb: { docs: number; chunks: number }; cost: { model: { entries: number }; consolidation: { entries: number } } }
      assert.equal(d.kb.docs, 2)
      assert.ok(d.kb.chunks >= 2)
      assert.equal(d.cost.model.entries, 1)
      assert.equal(d.cost.consolidation.entries, 1)
    }
  } finally {
    t.cleanup(kb, cost)
  }
})
