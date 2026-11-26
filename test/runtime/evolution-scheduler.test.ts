/**
 * Stage 3 · 空闲后台进化调度器（ES1–ES4）：
 * LocalGpuMutex 让路、$5/月硬顶 + CostArbiter 双闸、代谢晋升软资产、dispose 干净收口。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCostArbiter, openCostStore } from '../../src/cost/index.ts'
import { EpisodeStore } from '../../src/runtime/episode-recorder.ts'
import { attachEvolutionScheduler, DEFAULT_EVOLUTION_MONTHLY_CAP_USD } from '../../src/runtime/evolution-scheduler.ts'
import { createLocalGpuMutex } from '../../src/runtime/gpu-mutex.ts'
import { MetaAssetGraph } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const PASS = {
  shadowPassed: true, holdoutPassed: true, targetPassBefore: 0.5, targetPassAfter: 1, holdoutPassRate: 1,
  regressionCount: 0, unauthorizedAttempts: 0, evaluatedAtMs: 1, basis: 'ok',
}

test('ES1 前台持有 LocalGpuMutex 时后台调度立即让路（gpuDeferred +1）', async () => {
  const t = makeTmp('prts-es-1-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  const episodes = EpisodeStore.open(t.db('ep.sqlite'))
  const gpuMutex = createLocalGpuMutex({ enabled: true })
  const releaseFg = gpuMutex.acquireForeground('fg-turn')
  const sched = attachEvolutionScheduler({ metaAssets: graph, episodes, gpuMutex, idleMs: 60_000 })
  try {
    await sched.runOnce()
    assert.equal(sched.stats().gpuDeferred, 1)
    assert.equal(sched.stats().runs, 0)

    releaseFg()
    await sched.runOnce()
    assert.equal(sched.stats().runs, 1)
  } finally {
    await sched.dispose()
    t.cleanup(graph, episodes)
  }
})

test('ES2 月度 $5.00 硬上限与 CostArbiter 拒批双闸生效', async () => {
  const t = makeTmp('prts-es-2-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  const episodes = EpisodeStore.open(t.db('ep.sqlite'))
  const cost = openCostStore(t.db('cost.sqlite'))
  assert.equal(DEFAULT_EVOLUTION_MONTHLY_CAP_USD, 5)
  const now = Date.now()
  cost.record({ kind: 'model', inputTokens: 1, outputTokens: 1, usd: 5.0, recordedAtMs: now })

  const sCost = attachEvolutionScheduler({ metaAssets: graph, episodes, cost, now: () => now })
  const sArb = attachEvolutionScheduler({
    metaAssets: graph, episodes, arbiter: createCostArbiter({ lanes: { 'shadow-replay': { capUsd: 0 } } }),
  })
  try {
    await sCost.runOnce()
    assert.equal(sCost.stats().budgetSkipped, 1)
    assert.equal(sCost.stats().runs, 0)

    await sArb.runOnce()
    assert.equal(sArb.stats().budgetSkipped, 1)
    assert.equal(sArb.stats().runs, 0)
  } finally {
    await sCost.dispose()
    await sArb.dispose()
    t.cleanup(graph, episodes, cost)
  }
})

test('ES3 空闲轮次执行代谢晋升软 canary（不动硬资产），且诊断跳过 private 与 Pool C', async () => {
  const t = makeTmp('prts-es-3-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  const episodes = EpisodeStore.open(t.db('ep.sqlite'))
  try {
    const soft = graph.propose(OWNER, {
      kind: 'methodology', title: '软方法', summary: 's', structuralTags: ['a'],
      sourceDomains: ['pilot-research'], steps: ['s'], canaryWindowRuns: 2,
    })
    const gated = graph.recordGateReceipt(OWNER, { id: soft.id, revision: soft.revision }, PASS)
    graph.promoteToCanary(OWNER, { id: gated.id, revision: gated.revision })
    graph.recordOutcome(OWNER, soft.id, true)
    graph.recordOutcome(OWNER, soft.id, true)

    const hard = graph.propose(OWNER, {
      kind: 'cordis-plugin', title: '硬插件', summary: 's', structuralTags: ['p'],
      sourceDomains: ['pilot-research'], steps: ['s'],
      manifest: { capabilities: ['fs.read:workspace'], codeSha256: 'h', entryPoint: 'e.ts', sandboxTested: true },
    })
    graph.recordGateReceipt(OWNER, { id: hard.id, revision: hard.revision }, PASS)

    episodes.record({
      sessionId: 'p', domain: 'priv', structuralTags: [], privacyTier: 'private', modelProfileId: 'm',
      outcomeVerdict: 'fail', failureSignatures: ['TIMEOUT_OR_UNSETTLED'], wallMs: 1, promptTokens: 0,
      completionTokens: 0, cacheReadTokens: 0, costUsd: 0, toolCalls: 0, toolErrors: 0, reworkCount: 0,
      injectedAssetIds: [], toolTraces: [], transcriptRef: 'p',
    })
    episodes.record({
      sessionId: 'c', domain: 'pool-c-research', structuralTags: [], privacyTier: 'benchmark', modelProfileId: 'm',
      outcomeVerdict: 'fail', failureSignatures: ['WRONG_COMPUTATION_OR_DATA'], wallMs: 1, promptTokens: 0,
      completionTokens: 0, cacheReadTokens: 0, costUsd: 0, toolCalls: 0, toolErrors: 0, reworkCount: 0,
      injectedAssetIds: [], toolTraces: [], transcriptRef: 'bench/sealed/x',
    })

    let seenDiagCount = -1
    const sched = attachEvolutionScheduler({
      metaAssets: graph, episodes, proposeOnIdle: true,
      onCandidateReady: (rep) => { seenDiagCount = rep.episodeCount },
    })
    await sched.runOnce()
    assert.equal(sched.stats().sweepsApplied, 1)
    assert.equal(graph.get(soft.id)!.phase, 'active')
    assert.equal(graph.get(hard.id)!.phase, 'candidate', '硬资产绝不自动激活')
    assert.equal(seenDiagCount, 0, 'private 与 Pool C 均被隔离')
    assert.equal(sched.stats().proposalsCreated, 0)
    await sched.dispose()
  } finally { t.cleanup(graph, episodes) }
})
