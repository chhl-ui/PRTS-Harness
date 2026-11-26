/**
 * `prts evolve`：Soft-RSI 离线闭环命令（owner 通道，设计稿 §3.4）。
 *
 *   prts evolve diagnose --data-root <d> [--import-report a.json[,b.json] --domain-prefix pilot[,batch2]]
 *                        [--propose] [--facts] [--json]
 *   prts evolve run      --data-root <d> --asset <id> --frozen-dev <p> --frozen-holdout <p>
 *                        [--dev-prefix pilot] [--holdout-prefix batch2]
 *                        [--only-target ids] [--only-holdout ids] [--only-regression ids]
 *                        [--baseline-dev r.json] [--baseline-holdout r.json]
 *                        [--backend local|scripted|deepseek] [--sandbox local|appcontainer]
 *                        [--timeout-ms n] [--eval-cache dir] [--max-fresh-evals n]
 *                        [--max-samples n] [--max-budget-usd n] [--evaluate-holdout-baseline]
 *                        [--allow-paid] [--out receipt.json] [--json]
 *   prts evolve sweep    --data-root <d> [--dry-run] [--json]
 *   prts evolve status   --data-root <d> [--json]
 *   prts evolve propose-policy --data-root <d> --title <t> --policy-json <json-or-path> --domains <csv> [--summary <s>] [--json]
 *
 * 退出码：0 成功 / 1 门禁未通过或失败 / 2 用法错误 / 75 评估分片暂停（缓存续跑）。
 * 数据根只读写 `--data-root` 指定目录；拒绝受保护的 `C:\prts-data` / `C:\prts-workspace`。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { AuditLog } from '../audit/index.ts'
import { initCoreDb } from '../core/init.ts'
import { createCostArbiter } from '../cost/index.ts'
import { ExplorationStore } from '../exploration/index.ts'
import { MemoryStore } from '../memory/index.ts'
import { EpisodeStore } from '../runtime/episode-recorder.ts'
import { createLocalGpuMutex } from '../runtime/gpu-mutex.ts'
import { assertNotProtectedPath, loadFrozenDataset } from '../bench/task-e2e-runner.ts'
import { MetaAssetGraph, type MetaAssetProposal } from '../skills/meta-graph.ts'
import { buildPolicyBundleProposal } from '../skills/policy-bundle.ts'
import type { ReplaySample } from '../skills/evolution-gate.ts'
import {
  createE2ESampleEvaluator,
  diagnoseEpisodes,
  diagnoseExplorationDeep,
  EvalPausedError,
  importBenchmarkReportAsEpisodes,
  isSealedPoolCRef,
  loadBaselineFromReport,
  proposeDiagnosisAssets,
  runRsiEvolutionCycle,
  sweepMetaAssetMetabolism,
  type DeepDiagnosisReport,
} from '../skills/rsi-runner.ts'

function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const flag = (args: string[], name: string): boolean => args.includes(name)
const csv = (v: string | undefined): string[] => (v === undefined ? [] : v.split(',').map((s) => s.trim()).filter(Boolean))

function emit(args: string[], data: unknown, human: string): void {
  console.log(flag(args, '--json') ? JSON.stringify(data, null, 2) : human)
}

function usage(): number {
  console.error('usage: prts evolve <diagnose|run|sweep|status|propose-policy> --data-root <dir> ...（见 src/cli/evolve.ts 头注释）')
  return 2
}

function openGraph(dataRoot: string): { graph: MetaAssetGraph; audit: AuditLog } {
  const core = join(dataRoot, 'core.sqlite')
  initCoreDb(core)
  const audit = AuditLog.open(core)
  const graph = MetaAssetGraph.open(join(dataRoot, 'meta-assets.sqlite'), { auditLog: audit })
  return { graph, audit }
}

function toProposal(a: { kind: any; tier: any; title: string; summary: string; structuralTags: string[]; sourceDomains: string[]; steps: string[]; antipatterns: string[]; canaryWindowRuns: number; sourceRefs: string[] }): MetaAssetProposal {
  return {
    kind: a.kind, tier: a.tier, title: a.title, summary: a.summary,
    structuralTags: a.structuralTags, sourceDomains: a.sourceDomains, steps: a.steps,
    antipatterns: a.antipatterns, canaryWindowRuns: a.canaryWindowRuns, sourceRefs: a.sourceRefs,
  }
}

async function diagnose(args: string[], dataRoot: string): Promise<number> {
  const episodes = EpisodeStore.open(join(dataRoot, 'episodes.sqlite'))
  let memory: MemoryStore | undefined
  try {
    const reports = csv(opt(args, '--import-report'))
    const prefixes = csv(opt(args, '--domain-prefix'))
    if (flag(args, '--facts')) memory = MemoryStore.open(join(dataRoot, 'memory.sqlite'))
    let imported = 0
    let facts = 0
    reports.forEach((r, i) => {
      const res = importBenchmarkReportAsEpisodes(r, episodes, {
        domainPrefix: prefixes[i] ?? prefixes[0] ?? 'bench',
        ...(memory === undefined ? {} : { memory }),
      })
      imported += res.episodes.length
      facts += res.factsWritten
    })
    // 诊断范围：只看本次导入涉及的域（避免把其它池混进来）；无导入则看全部非私有。
    const wantedDomains = new Set(
      reports.flatMap((_, i) => ['research', 'daily'].map((c) => `${prefixes[i] ?? prefixes[0] ?? 'bench'}-${c}`)),
    )
    const all = episodes.list({ excludePrivate: true, limit: 5000 })
      .filter((e) => wantedDomains.size === 0 || wantedDomains.has(e.domain))
    const deep = flag(args, '--deep')
    let explorationStore: ExplorationStore | undefined
    const expDbPath = join(dataRoot, 'exploration.sqlite')
    if (deep && existsSync(expDbPath)) {
      explorationStore = ExplorationStore.open(expDbPath)
    }
    try {
      const deepReport: DeepDiagnosisReport | undefined = deep
        ? diagnoseExplorationDeep({
            episodes: all,
            ...(explorationStore === undefined ? {} : { explorationStore }),
          })
        : undefined
      const report = deepReport ?? diagnoseEpisodes(all)
      let proposed: string[] = []
      if (flag(args, '--propose')) {
        const { graph, audit } = openGraph(dataRoot)
        try {
          proposed = proposeDiagnosisAssets(graph, report.proposals).map((a) => a.id)
        } finally {
          graph.close()
          audit.close()
        }
      }
      const deepMeta = deepReport !== undefined
        ? ` | deep: runs=${deepReport.deepRunCount} skippedPrivate=${deepReport.skippedPrivateRuns} contrast=${deepReport.contrastPairs} deadEnds=${deepReport.deadEndCount}`
        : ''
      emit(args, { imported, factsWritten: facts, deep, report, proposedAssetIds: proposed },
        `episodes 导入 ${imported} 条，经验事实 ${facts} 条；诊断 ${report.episodeCount} 条（通过 ${report.passed} / 失败 ${report.failed}，跳过私有 ${report.skippedPrivate}${deepMeta}）\n`
        + `失败签名：${JSON.stringify(report.failureHistogram)}\n`
        + report.items.map((it) => `  [${it.layer}] ${it.title}（证据 ${it.evidence.length}）`).join('\n')
        + (proposed.length > 0 ? `\n已提交候选资产：${proposed.join(', ')}` : ''))
      return 0
    } finally {
      explorationStore?.close()
    }
  } finally {
    memory?.close()
    episodes.close()
  }
}

async function run(args: string[], dataRoot: string): Promise<number> {
  const assetId = opt(args, '--asset')
  const frozenDev = opt(args, '--frozen-dev')
  const frozenHoldout = opt(args, '--frozen-holdout')
  if (assetId === undefined || frozenDev === undefined || frozenHoldout === undefined) return usage()
  const backend = (opt(args, '--backend') ?? 'local') as 'local' | 'scripted' | 'deepseek'
  const sandbox = (opt(args, '--sandbox') ?? 'local') as 'local' | 'appcontainer'
  if (!['local', 'scripted', 'deepseek'].includes(backend) || !['local', 'appcontainer'].includes(sandbox)) return usage()
  const devPrefixes = csv(opt(args, '--dev-prefix'))
  const holdoutPrefixes = csv(opt(args, '--holdout-prefix'))
  const devDatasets = csv(frozenDev).map((p) => loadFrozenDataset(p))
  const holdDatasets = csv(frozenHoldout).map((p) => loadFrozenDataset(p))
  if (devDatasets.length === 0 || holdDatasets.length === 0) return usage()
  for (const ds of [...devDatasets, ...holdDatasets]) {
    if (ds.isSealed) {
      console.error(`refusing to run RSI evolution against sealed Pool C dataset: ${ds.path}`)
      return 2
    }
  }

  const resolveIn = (
    datasets: typeof devDatasets,
    prefixes: string[],
    fallbackPrefix: string,
    id: string,
  ): { ds: (typeof devDatasets)[number]; task: any; prefix: string } => {
    for (let i = 0; i < datasets.length; i += 1) {
      const ds = datasets[i]!
      const t = ds.tasks.get(id)
      if (t !== undefined) {
        return { ds, task: t, prefix: prefixes[i] ?? prefixes[0] ?? fallbackPrefix }
      }
    }
    throw new Error(`task ${id} not found in any loaded dataset`)
  }

  const sampleIdToPrefix = new Map<string, string>()
  const mk = (
    ids: string[],
    kind: ReplaySample['kind'],
    datasets: typeof devDatasets,
    prefixes: string[],
    fallbackPrefix: string,
  ): ReplaySample[] =>
    ids.map((id) => {
      const { task: t, prefix } = resolveIn(datasets, prefixes, fallbackPrefix, id)
      sampleIdToPrefix.set(id, prefix)
      return { id, domain: `${prefix}-${String(t.category)}`, kind, input: String(t.title) }
    })

  const samples: ReplaySample[] = [
    ...mk(csv(opt(args, '--only-target')), 'target', devDatasets, devPrefixes, 'pilot'),
    ...mk(csv(opt(args, '--only-regression')), 'regression', holdDatasets, holdoutPrefixes, 'batch2'),
    ...mk(csv(opt(args, '--only-holdout')), 'holdout', holdDatasets, holdoutPrefixes, 'batch2'),
  ]
  if (samples.length === 0) { console.error('至少需要一个 --only-target/--only-holdout/--only-regression'); return 2 }

  const baseline = new Map<string, any>()
  for (const p of [...csv(opt(args, '--baseline-dev')), ...csv(opt(args, '--baseline-holdout'))]) {
    for (const [k, v] of loadBaselineFromReport(p)) baseline.set(k, v)
  }

  const { graph, audit } = openGraph(dataRoot)
  const episodes = EpisodeStore.open(join(dataRoot, 'episodes.sqlite'))
  try {
    const asset = graph.get(assetId)
    if (asset === undefined) { console.error(`asset ${assetId} not found`); return 2 }
    const maxBudget = opt(args, '--max-budget-usd') === undefined ? 0.5 : Number(opt(args, '--max-budget-usd'))
    const devIdToPrefix = new Map<string, string>()
    devDatasets.forEach((ds, i) => {
      const p = devPrefixes[i] ?? devPrefixes[0] ?? 'pilot'
      for (const id of ds.tasks.keys()) devIdToPrefix.set(id, p)
    })
    const holdIdToPrefix = new Map<string, string>()
    holdDatasets.forEach((ds, i) => {
      const p = holdoutPrefixes[i] ?? holdoutPrefixes[0] ?? 'batch2'
      for (const id of ds.tasks.keys()) holdIdToPrefix.set(id, p)
    })
    const evaluator = createE2ESampleEvaluator({
      datasets: [...devDatasets, ...holdDatasets],
      backend, sandbox,
      allowPaid: flag(args, '--allow-paid'),
      ...(opt(args, '--timeout-ms') === undefined ? {} : { timeoutMs: Number(opt(args, '--timeout-ms')) }),
      candidate: toProposal(asset),
      baselineCache: baseline,
      ...(opt(args, '--eval-cache') === undefined ? {} : { evalCacheDir: opt(args, '--eval-cache')! }),
      ...(opt(args, '--max-fresh-evals') === undefined ? {} : { maxFreshEvals: Number(opt(args, '--max-fresh-evals')) }),
      gpuMutex: createLocalGpuMutex({ enabled: backend === 'local' }),
      episodes,
      domainPrefixFor: (id) => sampleIdToPrefix.get(id) ?? devIdToPrefix.get(id) ?? holdIdToPrefix.get(id) ?? 'bench',
    })
    let res
    try {
      res = await runRsiEvolutionCycle({
        graph, auditLog: audit, assetId, samples, evaluator,
        arbiter: createCostArbiter({ lanes: { 'shadow-replay': { capUsd: maxBudget } } }),
        ...(opt(args, '--max-samples') === undefined ? {} : { maxSamples: Number(opt(args, '--max-samples')) }),
        maxBudgetUsd: maxBudget,
        evaluateHoldoutBaseline: flag(args, '--evaluate-holdout-baseline'),
      })
    } catch (error) {
      if (error instanceof EvalPausedError) {
        console.log(`PAUSED fresh=${error.freshEvals}（缓存已落盘，重跑同一命令续做）`)
        return 75
      }
      throw error
    }
    const out = {
      status: res.status,
      assetId: res.asset.id,
      phase: res.asset.phase,
      receipt: res.run.receipt,
      evaluatedSamples: res.run.evaluatedSamples,
      spentUsd: res.run.spentUsd,
      freshEvals: evaluator.freshEvals(),
    }
    const outPath = opt(args, '--out')
    if (outPath !== undefined) {
      assertNotProtectedPath(outPath)
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`, 'utf8')
    }
    emit(args, out, `门禁结果：${res.status}（资产 ${res.asset.id} → ${res.asset.phase}）\n${res.run.receipt.basis}`)
    return res.status === 'canary' || res.status === 'awaiting-owner-approval' ? 0 : 1
  } finally {
    episodes.close()
    graph.close()
    audit.close()
  }
}

async function sweep(args: string[], dataRoot: string): Promise<number> {
  const { graph, audit } = openGraph(dataRoot)
  try {
    const res = sweepMetaAssetMetabolism(graph, { dryRun: flag(args, '--dry-run') })
    emit(args, res, res.entries.length === 0
      ? '无需代谢动作'
      : res.entries.map((e) => `${e.assetId} ${e.action} ${e.applied ? '已执行' : '未执行'}：${e.reason}${e.error === undefined ? '' : `（${e.error}）`}`).join('\n'))
    return 0
  } finally {
    graph.close()
    audit.close()
  }
}

async function status(args: string[], dataRoot: string): Promise<number> {
  const { graph, audit } = openGraph(dataRoot)
  const episodes = EpisodeStore.open(join(dataRoot, 'episodes.sqlite'))
  try {
    const assets = graph.list().map((a) => ({
      id: a.id, kind: a.kind, tier: a.tier, phase: a.phase, title: a.title,
      uses: a.effectiveUses, success: a.successUses, failure: a.failureUses,
      gate: a.gateReceipt?.basis,
    }))
    const data = { assets, episodes: { total: episodes.count(), nonPrivate: episodes.count({ excludePrivate: true }) } }
    emit(args, data, `资产 ${assets.length} 个；episodes ${data.episodes.total}（非私有 ${data.episodes.nonPrivate}）\n`
      + assets.map((a) => `  ${a.id} [${a.tier}/${a.phase}] ${a.title}（用 ${a.uses}：成 ${a.success}/败 ${a.failure}）`).join('\n'))
    return 0
  } finally {
    episodes.close()
    graph.close()
    audit.close()
  }
}

async function proposePolicy(args: string[], dataRoot: string): Promise<number> {
  const title = opt(args, '--title')
  const policyRawArg = opt(args, '--policy-json')
  const domains = csv(opt(args, '--domains'))
  if (title === undefined || policyRawArg === undefined || domains.length === 0) return usage()
  if (domains.some((d) => isSealedPoolCRef(d))) {
    console.error('refusing to propose policy for sealed Pool C domain')
    return 2
  }
  const rawText = policyRawArg.trim().startsWith('{') ? policyRawArg : readFileSync(policyRawArg, 'utf8')
  const parsed = JSON.parse(rawText) as unknown
  const { proposal, clamped } = buildPolicyBundleProposal(parsed, {
    title,
    summary: opt(args, '--summary') ?? title,
    sourceDomains: domains,
    canaryWindowRuns: 3,
  })
  const { graph, audit } = openGraph(dataRoot)
  try {
    const asset = graph.propose({ kind: 'owner' }, proposal)
    const bundleStep = asset.steps.find((s) => s.startsWith('policy-bundle:'))
    const bundle = bundleStep === undefined ? undefined : JSON.parse(bundleStep.slice('policy-bundle:'.length))
    emit(args, { assetId: asset.id, phase: asset.phase, clamped, bundle },
      `已提交 L2 PolicyBundle 候选：${asset.id}（${asset.title}，clamped=${clamped.length}）`)
    return 0
  } finally {
    graph.close()
    audit.close()
  }
}

export async function evolveCommand(args: string[]): Promise<number> {
  const sub = args[0]
  const dataRoot = opt(args, '--data-root')
  if (sub === undefined || dataRoot === undefined) return usage()
  assertNotProtectedPath(dataRoot)
  mkdirSync(dataRoot, { recursive: true })
  if (sub === 'diagnose') return diagnose(args, dataRoot)
  if (sub === 'run') return run(args, dataRoot)
  if (sub === 'sweep') return sweep(args, dataRoot)
  if (sub === 'status') return status(args, dataRoot)
  if (sub === 'propose-policy') return proposePolicy(args, dataRoot)
  return usage()
}
