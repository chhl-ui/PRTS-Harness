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
import { createClosureSentinel } from '../../src/runtime/closure-sentinel.ts'
import { createOwnerMutate } from '../../src/runtime/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner-query.ts'
import { MetaAssetGraph } from '../../src/skills/index.ts'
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
