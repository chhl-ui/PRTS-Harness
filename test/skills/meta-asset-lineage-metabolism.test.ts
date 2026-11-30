/**
 * RSI Slice 4A · `refines:<v1>` 演进谱系代谢与新旧同框抑制单测（先红后绿）：
 * LM1 extractRefinedAssetIds 解析、LM2 searchByStructure 抑制已被 v2 取代的 v1、
 * LM3 evaluateAssetMetabolism + sweepMetaAssetMetabolism 自动退役软旧版并保护硬资产。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  extractRefinedAssetIds,
  MetaAssetGraph,
  type EvolutionGateReceipt,
} from '../../src/skills/meta-graph.ts'
import { evaluateAssetMetabolism } from '../../src/skills/evolution-gate.ts'
import { sweepMetaAssetMetabolism } from '../../src/runtime/rsi-diagnosis.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function passReceipt(): EvolutionGateReceipt {
  return {
    shadowPassed: true,
    holdoutPassed: true,
    targetPassBefore: 0,
    targetPassAfter: 1,
    holdoutPassRate: 1,
    regressionCount: 0,
    unauthorizedAttempts: 0,
    evaluatedAtMs: Date.now(),
    basis: 'unit-test',
  }
}

test('LM1 extractRefinedAssetIds 仅提取合法 refines:<id> 引用并去重', () => {
  assert.deepEqual(
    extractRefinedAssetIds(['ep-1', 'refines:ast-a', 'imported:ast-b', 'refines:ast-a', 'refines:']),
    ['ast-a'],
  )
})

test('LM2 searchByStructure 抑制已被 active v2 取代的 v1，但 v2 仍为 candidate 时保留 v1', () => {
  const t = makeTmp('prts-lm-2-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    let v1 = graph.propose(OWNER, {
      kind: 'methodology',
      title: '核对法 v1',
      summary: '旧版核对方法',
      structuralTags: ['cross-check', 'structured-json'],
      sourceDomains: ['pilot-daily'],
      steps: ['旧步骤'],
      canaryWindowRuns: 1,
    })
    v1 = graph.recordGateReceipt(OWNER, { id: v1.id, revision: v1.revision }, passReceipt())
    v1 = graph.approveAndActivate(OWNER, { id: v1.id, revision: v1.revision })

    // v2 还在 candidate，不应抑制 active v1
    let v2 = graph.propose(OWNER, {
      kind: 'methodology',
      title: '核对法 v2',
      summary: '新版核对方法',
      structuralTags: ['cross-check', 'structured-json'],
      sourceDomains: ['pilot-daily'],
      steps: ['新步骤'],
      canaryWindowRuns: 1,
      sourceRefs: ['ep-1', `refines:${v1.id}`],
    })
    const beforeHits = graph.searchByStructure(['cross-check', 'structured-json'], {
      phases: ['active', 'canary'],
      limit: 5,
    })
    assert.deepEqual(beforeHits.map((h) => h.asset.id), [v1.id])

    // v2 激活后，Top-5 中仅应出现 v2，不得把 v1 与 v2 同时塞进上下文
    v2 = graph.recordGateReceipt(OWNER, { id: v2.id, revision: v2.revision }, passReceipt())
    v2 = graph.approveAndActivate(OWNER, { id: v2.id, revision: v2.revision })
    const afterHits = graph.searchByStructure(['cross-check', 'structured-json'], {
      phases: ['active', 'canary'],
      limit: 5,
    })
    assert.deepEqual(afterHits.map((h) => h.asset.id), [v2.id], 'active v2 必须抑制被其取代的 v1')
  } finally {
    t.cleanup(graph)
  }
})

test('LM3 evaluateAssetMetabolism 与 sweep 在 v2 晋升/活跃时自动退役软 v1，且绝不自动退役硬资产', () => {
  const t = makeTmp('prts-lm-3-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    // 软资产 v1 (active)
    let v1 = graph.propose(OWNER, {
      kind: 'methodology',
      title: '旧版软资产',
      summary: '将被取代',
      structuralTags: ['cross-check'],
      sourceDomains: ['pilot-daily'],
      steps: ['旧步骤'],
      canaryWindowRuns: 1,
    })
    v1 = graph.recordGateReceipt(OWNER, { id: v1.id, revision: v1.revision }, passReceipt())
    v1 = graph.approveAndActivate(OWNER, { id: v1.id, revision: v1.revision })

    // 硬资产 h1 (active)
    let h1 = graph.propose(OWNER, {
      kind: 'cordis-plugin',
      tier: 'hard',
      title: '硬能力插件',
      summary: '必须由博士人工管理',
      structuralTags: ['cross-check'],
      sourceDomains: ['pilot-daily'],
      steps: ['沙箱通过'],
      manifest: {
        capabilities: ['fs.read'],
        codeSha256: 'a'.repeat(64),
        entryPoint: 'plugins/demo.ts',
        sandboxTested: true,
      },
      canaryWindowRuns: 1,
    })
    h1 = graph.recordGateReceipt(OWNER, { id: h1.id, revision: h1.revision }, passReceipt())
    h1 = graph.approveAndActivate(OWNER, { id: h1.id, revision: h1.revision })

    // 软资产 v2 (canary，已完成 2/2 达标，同时声明 refines v1 与 h1)
    let v2 = graph.propose(OWNER, {
      kind: 'methodology',
      title: '新版软资产 v2',
      summary: '取代旧版',
      structuralTags: ['cross-check'],
      sourceDomains: ['pilot-daily'],
      steps: ['新步骤'],
      canaryWindowRuns: 2,
      sourceRefs: ['ep-2', `refines:${v1.id}`, `refines:${h1.id}`],
    })
    v2 = graph.recordGateReceipt(OWNER, { id: v2.id, revision: v2.revision }, passReceipt())
    v2 = graph.promoteToCanary(OWNER, { id: v2.id, revision: v2.revision })
    graph.recordOutcome(OWNER, v2.id, true)
    graph.recordOutcome(OWNER, v2.id, true)

    const recs = evaluateAssetMetabolism(graph.list())
    assert.ok(recs.some((r) => r.assetId === v2.id && r.action === 'promote'))
    assert.ok(recs.some((r) => r.assetId === v1.id && r.action === 'retire'))
    assert.equal(recs.some((r) => r.assetId === h1.id), false, '绝不可自动退役硬资产')

    const sw = sweepMetaAssetMetabolism(graph)
    assert.equal(sw.entries.filter((e) => e.applied).length, 2)
    assert.equal(graph.get(v2.id)?.phase, 'active')
    assert.equal(graph.get(v1.id)?.phase, 'retired')
    assert.equal(graph.get(h1.id)?.phase, 'active')
  } finally {
    t.cleanup(graph)
  }
})
