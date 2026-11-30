/**
 * RSI Slice 4C · 读时资产影响审计 (`auditMetaAssetImpact` / `prts evolve audit-assets`)
 * 与 `EvolutionScheduler` 受控空闲 LLM 反思钩子单测（先红后绿）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { evolveCommand } from '../../src/cli/evolve.ts'
import { createCostArbiter } from '../../src/cost/index.ts'
import { EpisodeStore, type EpisodeRecord } from '../../src/runtime/episode-recorder.ts'
import { attachEvolutionScheduler } from '../../src/runtime/evolution-scheduler.ts'
import { auditMetaAssetImpact } from '../../src/runtime/rsi-diagnosis.ts'
import { MetaAssetGraph, type MetaAssetSnapshot } from '../../src/skills/meta-graph.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function mkAsset(id: string, title: string, phase: MetaAssetSnapshot['phase'] = 'active'): MetaAssetSnapshot {
  return {
    id,
    revision: 1,
    kind: 'methodology',
    tier: 'soft',
    phase,
    title,
    summary: title,
    structuralTags: ['structured-json'],
    sourceDomains: ['pilot-daily'],
    steps: ['step'],
    antipatterns: [],
    canaryWindowRuns: 3,
    sourceRefs: [],
    proposedBy: OWNER,
    effectiveUses: 2,
    successUses: 2,
    failureUses: 0,
    lastUsedAtMs: 1000,
    createdAtMs: 500,
    updatedAtMs: 1000,
  }
}

function mkEp(over: Partial<EpisodeRecord> = {}): EpisodeRecord {
  return {
    episodeId: 'ep-1',
    sessionId: 's-1',
    domain: 'pilot-daily',
    structuralTags: ['structured-json'],
    privacyTier: 'benchmark',
    modelProfileId: 'deepseek-chat',
    outcomeVerdict: 'pass',
    failureSignatures: [],
    wallMs: 20_000,
    promptTokens: 1000,
    completionTokens: 200,
    cacheReadTokens: 0,
    costUsd: 0.002,
    toolCalls: 4,
    toolErrors: 0,
    reworkCount: 0,
    injectedAssetIds: [],
    toolTraces: [],
    transcriptRef: 'bench.json#1',
    createdAtMs: 1000,
    ...over,
  }
}

test('AS1 auditMetaAssetImpact 排除私有与 Pool C，准确计算 with/without 对比并分类', () => {
  const assets = [
    mkAsset('ast-good', '好资产'),
    mkAsset('ast-bad', '可疑资产'),
    mkAsset('ast-rare', '样本不足资产'),
  ]
  const episodes: EpisodeRecord[] = [
    // 基线（未注入）
    mkEp({ episodeId: 'b1', outcomeVerdict: 'pass', wallMs: 20_000, toolErrors: 1, costUsd: 0.004 }),
    mkEp({ episodeId: 'b2', outcomeVerdict: 'fail', wallMs: 24_000, toolErrors: 2, costUsd: 0.004 }),
    // 注入 ast-good：全通过、耗时减半、0 错
    mkEp({ episodeId: 'g1', outcomeVerdict: 'pass', wallMs: 10_000, toolErrors: 0, costUsd: 0.002, injectedAssetIds: ['ast-good'] }),
    mkEp({ episodeId: 'g2', outcomeVerdict: 'pass', wallMs: 12_000, toolErrors: 0, costUsd: 0.002, injectedAssetIds: ['ast-good'] }),
    // 注入 ast-bad：全失败、耗时暴涨
    mkEp({ episodeId: 'x1', outcomeVerdict: 'fail', wallMs: 35_000, toolErrors: 3, costUsd: 0.008, injectedAssetIds: ['ast-bad'] }),
    mkEp({ episodeId: 'x2', outcomeVerdict: 'fail', wallMs: 36_000, toolErrors: 4, costUsd: 0.009, injectedAssetIds: ['ast-bad'] }),
    // 注入 ast-rare：仅 1 条样本
    mkEp({ episodeId: 'r1', outcomeVerdict: 'pass', wallMs: 10_000, injectedAssetIds: ['ast-rare'] }),
    // 私有与 Pool C 必须被排除
    mkEp({ episodeId: 'p1', privacyTier: 'private', outcomeVerdict: 'fail', injectedAssetIds: ['ast-good'] }),
    mkEp({ episodeId: 'c1', domain: 'pool-c-daily', outcomeVerdict: 'fail', injectedAssetIds: ['ast-good'] }),
  ]

  const report = auditMetaAssetImpact(assets, episodes)
  assert.equal(report.analyzedEpisodes, 7)
  assert.equal(report.skippedPrivate, 1)
  assert.equal(report.skippedSealed, 1)

  const good = report.assets.find((a) => a.assetId === 'ast-good')
  const bad = report.assets.find((a) => a.assetId === 'ast-bad')
  const rare = report.assets.find((a) => a.assetId === 'ast-rare')
  assert.equal(good?.verdict, 'helpful')
  assert.equal(good?.withAsset.samples, 2)
  assert.ok((good?.passRateDelta ?? 0) > 0)
  assert.ok((good?.avgWallMsDelta ?? 0) < 0)

  assert.equal(bad?.verdict, 'suspect')
  assert.ok((bad?.passRateDelta ?? 0) < 0)
  assert.equal(rare?.verdict, 'insufficient-data')
})

test('AS2 prts evolve audit-assets 纯只读 CLI 输出 JSON 审计报告', async () => {
  const t = makeTmp('prts-audit-cli-')
  const root = t.dir
  const graph = MetaAssetGraph.open(join(root, 'meta-assets.sqlite'))
  const episodes = EpisodeStore.open(join(root, 'episodes.sqlite'))
  let assetId = ''
  try {
    let a = graph.propose(OWNER, {
      kind: 'methodology',
      title: '测试资产',
      summary: '用于 audit-assets 校验',
      structuralTags: ['structured-json'],
      sourceDomains: ['pilot-daily'],
      steps: ['直接核对'],
      canaryWindowRuns: 1,
    })
    a = graph.recordGateReceipt(OWNER, { id: a.id, revision: a.revision }, {
      shadowPassed: true,
      holdoutPassed: true,
      targetPassBefore: 0,
      targetPassAfter: 1,
      holdoutPassRate: 1,
      regressionCount: 0,
      unauthorizedAttempts: 0,
      evaluatedAtMs: Date.now(),
      basis: 'ok',
    })
    a = graph.approveAndActivate(OWNER, { id: a.id, revision: a.revision })
    assetId = a.id

    episodes.record(mkEp({ episodeId: 'e-base', outcomeVerdict: 'pass', wallMs: 20_000, toolErrors: 1 }))
    episodes.record(mkEp({ episodeId: 'e-w1', outcomeVerdict: 'pass', wallMs: 10_000, toolErrors: 0, injectedAssetIds: [assetId] }))
    episodes.record(mkEp({ episodeId: 'e-w2', outcomeVerdict: 'pass', wallMs: 11_000, toolErrors: 0, injectedAssetIds: [assetId] }))
  } finally {
    episodes.close()
    graph.close()
  }

  const lines: string[] = []
  const origLog = console.log
  console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')) }
  let code = -1
  try {
    code = await evolveCommand(['audit-assets', '--data-root', root, '--json'])
  } finally {
    console.log = origLog
    t.cleanup()
  }
  assert.equal(code, 0)
  const out = JSON.parse(lines.join('\n'))
  assert.equal(out.analyzedEpisodes, 3)
  assert.equal(out.assets[0]?.assetId, assetId)
  assert.equal(out.assets[0]?.verdict, 'helpful')
})

test('AS3 EvolutionScheduler 支持受冷却与预算保护的 llmReflect 空闲反思钩子', async () => {
  const t = makeTmp('prts-sched-llm-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  const episodes = EpisodeStore.open(t.db('episodes.sqlite'))
  episodes.record(mkEp({ episodeId: 'ep-s1', outcomeVerdict: 'fail', toolErrors: 2, failureSignatures: ['ERR_X'] }))

  let nowMs = 1_000_000
  let llmCalls = 0
  const arbiter = createCostArbiter({ lanes: { 'shadow-replay': { capUsd: 0.05 } } })

  const sched = attachEvolutionScheduler({
    metaAssets: graph,
    episodes,
    arbiter,
    proposeOnIdle: true,
    minLlmIntervalMs: 60_000,
    now: () => nowMs,
    llmReflect: async (eps) => {
      llmCalls += 1
      assert.equal(eps.length, 1)
      return {
        spentUsd: 0.001,
        proposals: [{
          kind: 'methodology',
          tier: 'soft',
          title: `空闲反思提案-${llmCalls}`,
          summary: '由空闲反思钩子产出',
          structuralTags: ['error-recovery'],
          sourceDomains: ['pilot-daily'],
          steps: ['先查错误码'],
          sourceRefs: ['ep-s1'],
        }],
      }
    },
  })

  try {
    // 第 1 次：触发 llmReflect 并落盘 1 条 candidate 提案
    await sched.runOnce()
    assert.equal(llmCalls, 1)
    assert.equal(sched.stats().llmReflectRuns, 1)
    assert.equal(sched.stats().llmReflectProposals, 1)
    assert.equal(graph.list({ phase: 'candidate' }).length, 1)
    assert.ok(arbiter.snapshot()['shadow-replay'].spentUsd >= 0.001)

    // 第 2 次（冷却期内，仅过 10s）：跳过 llmReflect
    nowMs += 10_000
    await sched.runOnce()
    assert.equal(llmCalls, 1, '冷却期内不应重复调 LLM')
    assert.equal(sched.stats().llmReflectRuns, 1)

    // 第 3 次（超过 60s 冷却）：再次调用 llmReflect
    nowMs += 60_000
    await sched.runOnce()
    assert.equal(llmCalls, 2)
    assert.equal(sched.stats().llmReflectRuns, 2)
    assert.equal(sched.stats().llmReflectProposals, 2)

    // 第 4 次（预算耗尽）：arbiter 拦截，不再调 LLM
    arbiter.recordSpend('shadow-replay', 0.1)
    nowMs += 120_000
    await sched.runOnce()
    assert.equal(llmCalls, 2)
    assert.equal(sched.stats().budgetSkipped, 1)
  } finally {
    await sched.dispose()
    t.cleanup(episodes, graph)
  }
})
