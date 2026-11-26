/**
 * RSI Stage 1 · rsi-runner：
 * RSI1 Pareto 多目标门禁、RSI2 导入+诊断（隐私/域隔离）、RSI3 门禁周期与代谢清扫、
 * RSI4 `prts evolve` CLI 端到端（scripted 后端，零模型成本）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { evolveCommand } from '../../src/cli/evolve.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { EpisodeStore } from '../../src/runtime/episode-recorder.ts'
import {
  evaluateParetoDominance,
  MetaAssetGraph,
  runEvolutionGate,
  summarizeParetoMetrics,
  type MetaAssetProposal,
  type ReplaySample,
  type SampleEvalResult,
} from '../../src/skills/index.ts'
import {
  diagnoseEpisodes,
  importBenchmarkReportAsEpisodes,
  proposeDiagnosisAssets,
  runRsiEvolutionCycle,
  sweepMetaAssetMetabolism,
} from '../../src/skills/rsi-runner.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

const ASSET = { id: 'ast-1', sourceDomains: ['pilot-research'], structuralTags: ['x'] }
const SAMPLES: ReplaySample[] = [
  { id: 't1', domain: 'pilot-research', kind: 'target', input: 'a' },
  { id: 't2', domain: 'pilot-research', kind: 'target', input: 'b' },
  { id: 'h1', domain: 'batch2-daily', kind: 'holdout', input: 'c' },
]

/** base/cand 各给一份观测；passed 缺省全通过。 */
function evalWith(
  base: Partial<SampleEvalResult>,
  cand: Partial<SampleEvalResult>,
  passOverride?: (id: string, withAsset: boolean) => boolean,
) {
  return (s: ReplaySample, withAsset: boolean): SampleEvalResult => ({
    passed: passOverride?.(s.id, withAsset) ?? true,
    ...(withAsset ? cand : base),
  })
}

test('RSI1 Pareto：打平时需显著改善且无>10%退化；提升时容忍 ≤25%；旧口径 100% 兼容', async () => {
  const run = async (e: ReturnType<typeof evalWith>) => (await runEvolutionGate({ asset: ASSET, samples: SAMPLES, evaluator: e })).receipt

  // 打平 + p95 耗时降 30% → 通过
  const win = await run(evalWith({ wallMs: 100_000 }, { wallMs: 70_000 }))
  assert.equal(win.paretoPassed, true)
  assert.equal(win.shadowPassed, true)
  assert.ok(win.baselineMetrics && win.candidateMetrics)
  assert.equal(win.baselineMetrics.p95WallMs, 100_000)

  // 打平 + 无改善 → Pareto 否决，shadowPassed=false
  const flat = await run(evalWith({ wallMs: 100_000 }, { wallMs: 100_000 }))
  assert.equal(flat.paretoPassed, false)
  assert.equal(flat.shadowPassed, false)
  assert.match(flat.paretoReason ?? '', /无显著改善/)

  // 打平 + 工具错误 4→2（-50%）→ 通过
  const errs = await run(evalWith({ toolErrors: 4, wallMs: 1000 }, { toolErrors: 2, wallMs: 1000 }))
  assert.equal(errs.paretoPassed, true)

  // 基线 0 错误、候选出现错误 → 退化否决
  const newErr = await run(evalWith({ toolErrors: 0, wallMs: 100_000 }, { toolErrors: 1, wallMs: 50_000 }))
  assert.equal(newErr.paretoPassed, false)

  // 打平 + token 降 20% 但耗时 +20% → 退化>10% 否决
  const mixed = await run(evalWith({ wallMs: 100_000, tokensUsed: 1000 }, { wallMs: 120_000, tokensUsed: 800 }))
  assert.equal(mixed.paretoPassed, false)
  assert.match(mixed.paretoReason ?? '', /退化超 \+10%/)

  // 通过率提升（t1 由败转胜）+ 耗时 +20%（≤25%）→ 通过；+30% → 否决
  const lift = (cand: number) => run(evalWith({ wallMs: 100_000 }, { wallMs: cand }, (id, w) => (id === 't1' ? w : true)))
  assert.equal((await lift(120_000)).paretoPassed, true)
  const costly = await lift(130_000)
  assert.equal(costly.paretoPassed, false)
  assert.equal(costly.shadowPassed, false)

  // 旧口径：无任何观测字段（仅 costUsd 不触发）→ 不出现 pareto 字段，行为不变
  const legacy = await run(evalWith({ costUsd: 0.01 }, { costUsd: 0.01 }))
  assert.equal(legacy.paretoPassed, undefined)
  assert.equal(legacy.shadowPassed, true)

  // 汇总函数：P95 最近秩、token 回退为 prompt+completion
  const m = summarizeParetoMetrics([
    { passed: true, wallMs: 10, promptTokens: 3, completionTokens: 2, toolErrors: 1 },
    { passed: false, wallMs: 30, tokensUsed: 7, toolErrors: 2 },
  ])
  assert.equal(m.passRate, 0.5)
  assert.equal(m.p95WallMs, 30)
  assert.equal(m.avgTokens, 6)
  assert.equal(m.totalToolErrors, 3)
  assert.equal(evaluateParetoDominance(m, { ...m, passRate: 0.25 }).passed, false)
})

test('RSI1b evaluateHoldoutBaseline：holdout 基线通过而候选失败计入 regression', async () => {
  const r = await runEvolutionGate({
    asset: ASSET, samples: SAMPLES, evaluateHoldoutBaseline: true,
    evaluator: (s, w) => ({ passed: s.id === 'h1' ? !w : true }),
  })
  assert.equal(r.receipt.regressionCount, 1)
  assert.equal(r.receipt.shadowPassed, false)
})

function writeReport(path: string, results: unknown[]): void {
  writeFileSync(path, JSON.stringify({ generatedAt: '2026-11-26T00:00:00.000Z', model: 'sage', results }))
}
const R = (id: string, category: string, passed: boolean, over: Record<string, unknown> = {}) => ({
  id, category, title: `任务${id}`, passed,
  failureCategories: passed ? [] : ['TIMEOUT_OR_UNSETTLED'],
  telemetry: {
    wallMs: passed ? 30_000 : 150_000, totalToolCalls: passed ? 5 : 22, errorToolCalls: 0,
    inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, costUsd: 0,
    toolCalls: Array.from({ length: passed ? 5 : 22 }, (_, i) => ({ seq: i + 1, name: i % 2 ? 'pwsh' : 'write', isError: false, durationMs: 10 })),
  },
  ...over,
})

test('RSI2 导入基准报告幂等 + 诊断排除 private + 提案域/证据隔离 + 零技能经验事实', () => {
  const t = makeTmp('prts-rsi-2-')
  const store = EpisodeStore.open(t.db('episodes.sqlite'))
  const memory = MemoryStore.open(t.db('memory.sqlite'))
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    const rp = t.db('pilot.json')
    writeReport(rp, [R('R01', 'research', false), R('D02', 'daily', true), R('D03', 'daily', true)])
    const first = importBenchmarkReportAsEpisodes(rp, store, { domainPrefix: 'pilot', memory })
    assert.equal(first.episodes.length, 3)
    assert.equal(first.factsWritten, 2, '两条通过题 → 两条零技能经验事实')
    importBenchmarkReportAsEpisodes(rp, store, { domainPrefix: 'pilot' })
    assert.equal(store.count(), 3, '重复导入幂等')
    assert.ok(first.episodes.every((e) => e.privacyTier === 'benchmark'))
    const facts = memory.search({ text: '任务D02' }).filter((h) => h.kind === 'fact')
    assert.ok(facts.length >= 1, '经验事实可召回')

    // 私有 episode 带着自己的域与失败签名，必须被诊断完全忽略
    store.record({
      sessionId: 'priv', domain: 'secret-domain', structuralTags: [], privacyTier: 'private',
      modelProfileId: 'm', outcomeVerdict: 'fail', failureSignatures: ['WRONG_COMPUTATION_OR_DATA'],
      wallMs: 1, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, costUsd: 0, toolCalls: 0,
      toolErrors: 0, reworkCount: 0, injectedAssetIds: [], toolTraces: [], transcriptRef: 'p',
    })
    const rep = diagnoseEpisodes(store.list({ limit: 1000 }))
    assert.equal(rep.skippedPrivate, 1)
    assert.equal(rep.episodeCount, 3)
    assert.ok(!('WRONG_COMPUTATION_OR_DATA' in rep.failureHistogram))
    assert.equal(rep.failureHistogram.TIMEOUT_OR_UNSETTLED, 1)
    const p = rep.proposals.find((x) => x.title === '时间预算内先落交付物再精修')
    assert.ok(p !== undefined)
    assert.deepEqual([...p.sourceDomains], ['pilot-research'])
    assert.ok(p.sourceRefs!.length >= 1 && p.sourceRefs!.every((r) => r.startsWith('ep-bench-')))
    assert.ok(!rep.proposals.some((x) => x.sourceDomains.includes('secret-domain')))

    const created = proposeDiagnosisAssets(graph, rep.proposals)
    assert.ok(created.length >= 1)
    assert.ok(created.every((a) => a.phase === 'candidate' && a.tier === 'soft'))
    assert.equal(proposeDiagnosisAssets(graph, rep.proposals).length, 0, '同标题不重复提交')
  } finally { t.cleanup(store, memory, graph) }
})

function softProposal(over: Partial<MetaAssetProposal> = {}): MetaAssetProposal {
  return {
    kind: 'methodology', title: '候选', summary: 's', structuralTags: ['deliverable-generation'],
    sourceDomains: ['pilot-research', 'pilot-daily'], steps: ['a'], canaryWindowRuns: 2, ...over,
  }
}

test('RSI3 门禁周期：软资产→canary；硬资产等 owner；域污染/失败不放行；sweep 晋升且 dryRun 不改', async () => {
  const t = makeTmp('prts-rsi-3-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    const target: ReplaySample = { id: 'T', domain: 'pilot-research', kind: 'target', input: 'i' }
    const holdout: ReplaySample = { id: 'H', domain: 'batch2-research', kind: 'holdout', input: 'i' }
    const good = (s: ReplaySample, w: boolean): SampleEvalResult =>
      ({ passed: s.kind === 'target' ? w : true, wallMs: w ? 50 : 100 })

    const soft = graph.propose(OWNER, softProposal())
    const res = await runRsiEvolutionCycle({ graph, assetId: soft.id, samples: [target, holdout], evaluator: good })
    assert.equal(res.status, 'canary')
    assert.equal(res.asset.phase, 'canary')
    assert.equal(res.asset.gateReceipt?.paretoPassed, true)

    // 硬资产：过门禁也绝不自动进 canary
    const hard = graph.propose(OWNER, {
      kind: 'cordis-plugin', title: '插件', summary: 's', structuralTags: ['p'], sourceDomains: ['pilot-research'],
      steps: ['s'], manifest: { capabilities: ['fs.read:workspace'], codeSha256: 'h', entryPoint: 'e.ts', sandboxTested: true },
    })
    const hres = await runRsiEvolutionCycle({ graph, assetId: hard.id, samples: [target, holdout], evaluator: good })
    assert.equal(hres.status, 'awaiting-owner-approval')
    assert.equal(hres.asset.phase, 'candidate')

    // Holdout 域污染：直接拒判
    const polluted = graph.propose(OWNER, softProposal({ title: '污染候选' }))
    const pres = await runRsiEvolutionCycle({
      graph, assetId: polluted.id, evaluator: good,
      samples: [target, { ...holdout, domain: 'pilot-research' }],
    })
    assert.equal(pres.status, 'gate-failed')
    assert.match(pres.run.receipt.basis, /域污染/)
    assert.equal(graph.get(polluted.id)!.phase, 'candidate')

    // 候选使目标变差 → gate-failed；rejectOnFail 时 → rejected
    const bad = graph.propose(OWNER, softProposal({ title: '劣化候选' }))
    const bres = await runRsiEvolutionCycle({
      graph, assetId: bad.id, samples: [target, holdout], rejectOnFail: true,
      evaluator: (s, w) => ({ passed: s.kind === 'target' ? !w : true }),
    })
    assert.equal(bres.status, 'rejected')

    // sweep：canary 满窗口且全成功 → 晋升 active；dryRun 不动
    for (let i = 0; i < 2; i += 1) graph.recordOutcome({ kind: 'model', sessionId: 's' }, soft.id, true)
    const dry = sweepMetaAssetMetabolism(graph, { dryRun: true })
    assert.deepEqual(dry.entries.map((e) => [e.action, e.applied]), [['promote', false]])
    assert.equal(graph.get(soft.id)!.phase, 'canary')
    const real = sweepMetaAssetMetabolism(graph)
    assert.deepEqual(real.entries.map((e) => [e.action, e.applied]), [['promote', true]])
    assert.equal(graph.get(soft.id)!.phase, 'active')
    assert.equal(graph.get(hard.id)!.phase, 'candidate', '硬资产不被 sweep 激活')
    assert.equal(graph.verifyChain().ok, true)
  } finally { t.cleanup(graph) }
})

async function captureCli(args: string[]): Promise<{ code: number; out: string }> {
  const orig = console.log
  const lines: string[] = []
  console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')) }
  try {
    const code = await evolveCommand(args)
    return { code, out: lines.join('\n') }
  } finally { console.log = orig }
}

test('RSI4 prts evolve：diagnose / status / sweep / run（scripted 后端）端到端', { timeout: 170_000 }, async () => {
  const t = makeTmp('prts-rsi-4-')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(dataRoot, { recursive: true })
  try {
    const rp = t.db('pilot.json')
    writeReport(rp, [R('R01', 'research', false), R('D02', 'daily', true)])

    const d = await captureCli(['diagnose', '--data-root', dataRoot, '--import-report', rp, '--domain-prefix', 'pilot', '--propose', '--facts', '--json'])
    assert.equal(d.code, 0)
    const dj = JSON.parse(d.out) as { imported: number; factsWritten: number; proposedAssetIds: string[] }
    assert.equal(dj.imported, 2)
    assert.equal(dj.factsWritten, 1)
    assert.ok(dj.proposedAssetIds.length >= 1)

    const s = await captureCli(['status', '--data-root', dataRoot, '--json'])
    const sj = JSON.parse(s.out) as { assets: Array<{ id: string; phase: string }>; episodes: { total: number } }
    assert.equal(sj.episodes.total, 2)
    assert.ok(sj.assets.every((a) => a.phase === 'candidate'))

    const sw = await captureCli(['sweep', '--data-root', dataRoot, '--dry-run', '--json'])
    assert.equal(sw.code, 0)

    // scripted 模型不会完成任务：门禁必然 gate-failed（退出码 1），但整条 evolve run 管线要真跑通
    const run = await captureCli([
      'run', '--data-root', dataRoot, '--asset', dj.proposedAssetIds[0]!, '--backend', 'scripted',
      '--frozen-dev', 'C:/prts-system/bench/task-e2e-pilot-frozen.json',
      '--frozen-holdout', 'C:/prts-system/bench/task-e2e-batch2-frozen.json',
      '--only-target', 'R01', '--only-holdout', 'R07', '--timeout-ms', '30000', '--json',
    ])
    assert.equal(run.code, 1, run.out)
    const rj = JSON.parse(run.out) as { status: string; phase: string; receipt: { holdoutPassed: boolean }; freshEvals: number }
    assert.equal(rj.status, 'gate-failed')
    assert.equal(rj.phase, 'candidate')
    assert.equal(rj.receipt.holdoutPassed, false)
    assert.ok(rj.freshEvals >= 2)

    // 受保护路径被拒
    await assert.rejects(() => evolveCommand(['status', '--data-root', 'C:\\prts-data\\x']), /protected path/)
  } finally { t.cleanup() }
})
