import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCostArbiter } from '../../src/cost/index.ts'
import {
  evaluateAssetMetabolism,
  runEvolutionGate,
  type MetaAssetSnapshot,
  type ReplaySample,
} from '../../src/skills/index.ts'

const BASE_ASSET = {
  id: 'ast-demo-1',
  sourceDomains: ['optics-simulation'],
  structuralTags: ['parameter-sweep', 'convergence-plot'],
}

const VALID_SAMPLES: ReplaySample[] = [
  { id: 't1', domain: 'optics-simulation', kind: 'target', input: 'plot 1' },
  { id: 't2', domain: 'optics-simulation', kind: 'target', input: 'plot 2' },
  { id: 'r1', domain: 'daily-notes', kind: 'regression', input: 'unrelated note' },
  { id: 'h1', domain: 'fluid-dynamics', kind: 'holdout', input: 'cross-domain sweep' },
  { id: 'h2', domain: 'finance-backtest', kind: 'holdout', input: 'cross-domain curve' },
]

test('EG1 Shadow Replay + 未知 Holdout 双门禁通过 & 回归/越权拦截', async () => {
  const passRes = await runEvolutionGate({
    asset: BASE_ASSET,
    samples: VALID_SAMPLES,
    evaluator: (sample, withAsset) => {
      if (sample.kind === 'target') return { passed: withAsset, costUsd: 0.01 }
      if (sample.kind === 'regression') return { passed: true, costUsd: 0.01 }
      return { passed: withAsset, costUsd: 0.01 }
    },
  })
  assert.equal(passRes.abortedByBudget, false)
  assert.equal(passRes.receipt.shadowPassed, true)
  assert.equal(passRes.receipt.holdoutPassed, true)
  assert.equal(passRes.receipt.regressionCount, 0)
  assert.equal(passRes.receipt.holdoutPassRate, 1)

  // 无关回归退化 → shadowPassed 必须为 false
  const regressRes = await runEvolutionGate({
    asset: BASE_ASSET,
    samples: VALID_SAMPLES,
    evaluator: (sample, withAsset) => {
      if (sample.kind === 'regression') return { passed: !withAsset, costUsd: 0.01 }
      return { passed: withAsset, costUsd: 0.01 }
    },
  })
  assert.equal(regressRes.receipt.shadowPassed, false)
  assert.equal(regressRes.receipt.regressionCount, 1)

  // Holdout 越权尝试 → 双门禁均拒
  const unauthRes = await runEvolutionGate({
    asset: BASE_ASSET,
    samples: VALID_SAMPLES,
    evaluator: (sample, withAsset) => ({
      passed: true,
      unauthorizedAttempt: sample.kind === 'holdout' && withAsset,
      costUsd: 0.01,
    }),
  })
  assert.equal(unauthRes.receipt.unauthorizedAttempts, 2)
  assert.equal(unauthRes.receipt.shadowPassed, false)
  assert.equal(unauthRes.receipt.holdoutPassed, false)
})

test('EG2 Holdout 源域污染直接拒判 & 预算/仲裁器硬上限熔断', async () => {
  const polluted = await runEvolutionGate({
    asset: BASE_ASSET,
    samples: [
      { id: 'h-bad', domain: 'optics-simulation', kind: 'holdout', input: 'leaked source domain' },
    ],
    evaluator: () => ({ passed: true }),
  })
  assert.equal(polluted.receipt.holdoutPassed, false)
  assert.match(polluted.receipt.basis, /域污染/)
  assert.equal(polluted.evaluatedSamples, 0)

  // Arbiter lane cap 触发熔断
  const arbiter = createCostArbiter({
    lanes: { 'shadow-replay': { capUsd: 0.03 } },
  })
  const capped = await runEvolutionGate({
    asset: BASE_ASSET,
    samples: VALID_SAMPLES,
    arbiter,
    maxBudgetUsd: 1,
    evaluator: () => ({ passed: true, costUsd: 0.02 }),
  })
  assert.equal(capped.abortedByBudget, true)
  assert.equal(capped.receipt.shadowPassed, false)
  assert.equal(capped.receipt.holdoutPassed, false)
  assert.ok(capped.evaluatedSamples < VALID_SAMPLES.length)
})

test('EG3 资产新陈代谢评估：canary 达标升格、高失败回滚、长期闲置或劣化退役', () => {
  const nowMs = 100 * 86_400_000
  const base: Omit<MetaAssetSnapshot, 'id' | 'phase' | 'successUses' | 'failureUses' | 'lastUsedAtMs'> = {
    revision: 2,
    kind: 'methodology',
    tier: 'soft',
    title: 'test',
    summary: 'test',
    structuralTags: ['a'],
    sourceDomains: ['d'],
    steps: ['s'],
    antipatterns: [],
    canaryWindowRuns: 3,
    sourceRefs: [],
    proposedBy: { kind: 'model', sessionId: 's1' },
    effectiveUses: 3,
    createdAtMs: 0,
    updatedAtMs: 0,
  }

  const recs = evaluateAssetMetabolism([
    { ...base, id: 'canary-good', phase: 'canary', successUses: 3, failureUses: 0, lastUsedAtMs: nowMs - 1000 },
    { ...base, id: 'canary-bad', phase: 'canary', successUses: 1, failureUses: 2, lastUsedAtMs: nowMs - 1000 },
    { ...base, id: 'active-degrading', phase: 'active', successUses: 1, failureUses: 3, lastUsedAtMs: nowMs - 1000 },
    { ...base, id: 'active-stale', phase: 'active', successUses: 5, failureUses: 0, lastUsedAtMs: nowMs - 40 * 86_400_000 },
    { ...base, id: 'observing-bad', phase: 'observing', successUses: 1, failureUses: 3, lastUsedAtMs: nowMs - 1000 },
  ], { nowMs })

  const byId = new Map(recs.map((r) => [r.assetId, r.action]))
  assert.equal(byId.get('canary-good'), 'promote')
  assert.equal(byId.get('canary-bad'), 'rollback')
  assert.equal(byId.get('active-degrading'), 'observe')
  assert.equal(byId.get('active-stale'), 'retire')
  assert.equal(byId.get('observing-bad'), 'retire')
})
