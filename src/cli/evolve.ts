/**
 * `prts evolve`：Soft-RSI 离线闭环命令（owner 通道，设计稿 §3.4）。
 *
 *   prts evolve diagnose --data-root <d> [--import-report a.json[,b.json] --domain-prefix pilot[,batch2]]
 *                        [--deep] [--llm [--backend local|deepseek] [--allow-paid] [--max-budget-usd 0.05]
 *                        [--max-proposals 3] [--base-url u] [--model m]] [--propose] [--facts] [--json]
 *   prts evolve capture-private --data-root <src> [--out-data-root <dst>]
 *                        [--only-repair-chains|--all-terminal] [--episode-ids a,b]
 *                        [--domain owner-captured] [--dry-run] [--in-place] [--allow-protected] [--json]
 *   prts evolve run      --data-root <d> --asset <id> --frozen-dev <p> --frozen-holdout <p>
 *                        [--dev-prefix pilot] [--holdout-prefix batch2]
 *                        [--only-target ids] [--only-holdout ids] [--only-regression ids]
 *                        [--baseline-dev r.json] [--baseline-holdout r.json]
 *                        [--backend local|scripted|deepseek] [--sandbox local|appcontainer]
 *                        [--timeout-ms n] [--eval-cache dir] [--max-fresh-evals n]
 *                        [--max-samples n] [--max-budget-usd n] [--evaluate-holdout-baseline]
 *                        [--allow-paid] [--out receipt.json] [--json]
 *   prts evolve run-dual --data-root <d> --asset <id> --frozen-regular <p> --frozen-explore <p> --frozen-holdout <p>
 *                        [--regular-prefix pilot] [--explore-prefix pool-e] [--holdout-prefix batch2]
 *                        [--only-regular ids] [--only-explore ids] [--only-holdout ids]
 *                        [--baseline-regular r.json] [--baseline-explore r.json]
 *                        [--backend local|scripted|deepseek] [--sandbox local|appcontainer]
 *                        [--timeout-ms n] [--eval-cache dir] [--max-fresh-evals n]
 *                        [--max-budget-usd n] [--max-explore-avg-cost-usd n] [--min-holdout-pass-rate n]
 *                        [--reject-on-fail] [--allow-paid] [--out receipt.json] [--json]
 *   prts evolve sweep    --data-root <d> [--dry-run] [--allow-protected] [--json]
 *   prts evolve status   --data-root <d> [--allow-protected] [--json]
 *   prts evolve audit-assets --data-root <d> [--min-samples 2] [--allow-protected] [--json]
 *   prts evolve import-asset --data-root <d> --from-db <src.sqlite> --asset <id> [--as-canary] [--allow-protected] [--json]
 *   prts evolve propose-policy --data-root <d> --title <t> --policy-json <json-or-path> --domains <csv> [--summary <s>] [--json]
 *
 * 退出码：0 成功 / 1 门禁未通过或失败 / 2 用法错误 / 75 评估分片暂停（缓存续跑）。
 * 数据根默认只读写 `--data-root` 指定隔离目录并拒绝 `C:\prts-data` / `C:\prts-workspace`；
 * 仅只读 `status` 与显式 owner 操作 `sweep` / `import-asset` 在传入 `--allow-protected` 时允许操作。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AuditLog } from '../audit/index.ts'
import { verifyChainRows } from '../chain/index.ts'
import { initCoreDb } from '../core/init.ts'
import { createCostArbiter, resolveActiveModelPrice } from '../cost/index.ts'
import { ExplorationStore } from '../exploration/index.ts'
import { MemoryStore, OpenAIGenerator } from '../memory/index.ts'
import { EpisodeStore } from '../runtime/episode-recorder.ts'
import { captureSanitizedPrivateEpisodes, DEFAULT_CAPTURED_DOMAIN } from '../runtime/episode-sanitize.ts'
import { createLocalGpuMutex, resolveLocalGpuBackgroundSlots } from '../runtime/gpu-mutex.ts'
import { loadApiKey } from './secret.ts'
import {
  MetaAssetGraph,
  type AssetKind,
  type AssetTier,
  type CapabilityManifest,
  type EvolutionGateReceipt,
  type MetaAssetProposal,
  type MetaAssetSnapshot,
  type ProblemAttemptLedger,
} from '../skills/meta-graph.ts'
import { buildPolicyBundleProposal } from '../skills/policy-bundle.ts'
import type { ReplaySample } from '../skills/evolution-gate.ts'
import {
  assertNotProtectedPath,
  auditMetaAssetImpact,
  createE2ESampleEvaluator,
  diagnoseEpisodes,
  diagnoseExplorationDeep,
  EvalPausedError,
  importBenchmarkReportAsEpisodes,
  isSealedPoolCRef,
  loadFrozenDataset,
  loadBaselineFromReport,
  proposeDiagnosisAssets,
  reflectEpisodesWithLlm,
  runDualPoolPolicyEvolutionCycle,
  runRsiEvolutionCycle,
  sweepMetaAssetMetabolism,
  type DeepDiagnosisReport,
  type LlmReflectResult,
} from '../evolve/rsi-cycle.ts'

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
  console.error('usage: prts evolve <diagnose|capture-private|audit-assets|run|run-dual|sweep|status|import-asset|propose-policy> --data-root <dir> ...（见 src/cli/evolve.ts 头注释）')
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
      let llmResult: LlmReflectResult | undefined
      if (flag(args, '--llm')) {
        const backend = (opt(args, '--backend') ?? 'local') as 'local' | 'deepseek'
        if (backend !== 'local' && backend !== 'deepseek') {
          console.error(`diagnose --llm: 不支持的 --backend=${backend}（仅支持 local|deepseek）`)
          return 2
        }
        if (backend === 'deepseek' && !flag(args, '--allow-paid')) {
          console.error('diagnose --llm: --backend deepseek 需要显式传入 --allow-paid')
          return 2
        }
        const maxBudgetRaw = opt(args, '--max-budget-usd')
        const maxBudgetUsd = maxBudgetRaw === undefined ? 0.05 : Number(maxBudgetRaw)
        const maxProposalsRaw = opt(args, '--max-proposals')
        const maxProposals = maxProposalsRaw === undefined ? 3 : Number(maxProposalsRaw)

        let apiKey: string | undefined
        if (backend === 'deepseek') {
          const loaded = loadApiKey({
            target: 'PRTS/DeepSeek',
            keyFile: 'C:/prts-data/secrets/deepseek.key',
            envName: 'DEEPSEEK_API_KEY',
          })
          if (loaded.key === undefined) {
            console.error('diagnose --llm: 缺少 DeepSeek API Key（凭据管理器 PRTS/DeepSeek、DEEPSEEK_API_KEY 或 C:/prts-data/secrets/deepseek.key）')
            return 1
          }
          apiKey = loaded.key
        }

        const baseUrl = opt(args, '--base-url')
          ?? (backend === 'deepseek'
            ? 'https://api.deepseek.com/v1'
            : (process.env.PRTS_SUMMARY_BASE ?? 'http://127.0.0.1:18080/v1'))
        const model = opt(args, '--model')
          ?? (backend === 'deepseek'
            ? 'deepseek-chat'
            : (process.env.PRTS_SUMMARY_MODEL ?? 'qwen4-35b-a3b'))
        const generator = new OpenAIGenerator({
          baseUrl,
          model,
          ...(apiKey === undefined ? {} : { apiKey }),
          timeoutMs: 90_000,
          maxTokens: 1200,
          disableThinking: backend === 'local',
        })

        let existingAssets: MetaAssetSnapshot[] = []
        let attemptLedgers: ProblemAttemptLedger[] = []
        if (existsSync(join(dataRoot, 'meta-assets.sqlite'))) {
          const { graph, audit } = openGraph(dataRoot)
          try {
            existingAssets = graph.list()
            attemptLedgers = graph.listAttemptLedgers({ limit: 8 })
          } finally { graph.close(); audit.close() }
        }

        const arbiter = createCostArbiter({ lanes: { 'shadow-replay': { capUsd: maxBudgetUsd } } })
        llmResult = await reflectEpisodesWithLlm({
          episodes: all,
          generator,
          existingAssets,
          attemptLedgers,
          excludeTitles: report.proposals.map((p) => p.title),
          arbiter,
          price: resolveActiveModelPrice(backend === 'local'),
          maxBudgetUsd,
          maxProposals,
        })
        if (llmResult.proposals.length > 0) {
          report.items = [...report.items, ...llmResult.items]
          report.proposals = [...report.proposals, ...llmResult.proposals]
        }
      }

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
      const llmMeta = llmResult !== undefined
        ? ` | llm(${llmResult.model}): called=${llmResult.llmCalled} pairs=${llmResult.contrastPairsAnalyzed} clusters=${llmResult.clustersAnalyzed} proposals=${llmResult.proposals.length} rejected=${llmResult.rejectedCount} tokens=${llmResult.inputTokens}/${llmResult.outputTokens} cost=$${llmResult.spentUsd.toFixed(4)}`
        : ''
      emit(args, {
        imported,
        factsWritten: facts,
        deep,
        ...(llmResult === undefined ? {} : { llm: llmResult }),
        report,
        proposedAssetIds: proposed,
      },
        `episodes 导入 ${imported} 条，经验事实 ${facts} 条；诊断 ${report.episodeCount} 条（通过 ${report.passed} / 失败 ${report.failed}，跳过私有 ${report.skippedPrivate}${deepMeta}${llmMeta}）\n`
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
      gpuMutex: createLocalGpuMutex({ enabled: backend === 'local', backgroundSlots: resolveLocalGpuBackgroundSlots() }),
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
  // 纯只读检查：绝不在目标目录创建或初始化 sqlite / WAL 文件。
  const assetsDbPath = join(dataRoot, 'meta-assets.sqlite')
  const episodesDbPath = join(dataRoot, 'episodes.sqlite')

  const assets: Array<{
    id: string
    kind: string
    tier: string
    phase: string
    title: string
    uses: number
    success: number
    failure: number
    gate?: string
  }> = []
  if (existsSync(assetsDbPath)) {
    const db = new DatabaseSync(assetsDbPath, { readOnly: true })
    try {
      const hasTable = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='meta_assets'").get()
      if (hasTable !== undefined) {
        const rows = db.prepare(
          'SELECT asset_id, kind, tier, phase, title, effective_uses, success_uses, failure_uses, gate_receipt_json FROM meta_assets ORDER BY created_at_ms ASC, asset_id ASC',
        ).all() as Array<{
          asset_id: string
          kind: string
          tier: string
          phase: string
          title: string
          effective_uses: number
          success_uses: number
          failure_uses: number
          gate_receipt_json: string | null
        }>
        for (const r of rows) {
          let gate: string | undefined
          if (r.gate_receipt_json !== null) {
            try { gate = (JSON.parse(r.gate_receipt_json) as { basis?: string }).basis } catch { /* ignore */ }
          }
          assets.push({
            id: r.asset_id,
            kind: r.kind,
            tier: r.tier,
            phase: r.phase,
            title: r.title,
            uses: r.effective_uses,
            success: r.success_uses,
            failure: r.failure_uses,
            ...(gate === undefined ? {} : { gate }),
          })
        }
      }
    } finally {
      db.close()
    }
  }

  let episodesSummary = { total: 0, nonPrivate: 0 }
  if (existsSync(episodesDbPath)) {
    const db = new DatabaseSync(episodesDbPath, { readOnly: true })
    try {
      const hasTable = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='episodes'").get()
      if (hasTable !== undefined) {
        const row = db.prepare(
          "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN privacy_tier <> 'private' THEN 1 ELSE 0 END), 0) AS nonPrivate FROM episodes",
        ).get() as { total: number; nonPrivate: number }
        episodesSummary = { total: Number(row.total ?? 0), nonPrivate: Number(row.nonPrivate ?? 0) }
      }
    } finally {
      db.close()
    }
  }

  const data = { assets, episodes: episodesSummary }
  emit(args, data, `资产 ${assets.length} 个；episodes ${data.episodes.total}（非私有 ${data.episodes.nonPrivate}）\n`
    + assets.map((a) => `  ${a.id} [${a.tier}/${a.phase}] ${a.title}（用 ${a.uses}：成 ${a.success}/败 ${a.failure}）`).join('\n'))
  return 0
}

async function importAsset(args: string[], dataRoot: string): Promise<number> {
  const fromDb = opt(args, '--from-db')
  const sourceAssetId = opt(args, '--asset')
  const asCanary = flag(args, '--as-canary')
  if (fromDb === undefined || sourceAssetId === undefined) return usage()
  if (!existsSync(fromDb)) {
    console.error(`import-asset: 源资产库不存在：${fromDb}`)
    return 1
  }

  const srcDb = new DatabaseSync(fromDb, { readOnly: true })
  let srcRow: {
    asset_id: string
    kind: AssetKind
    tier: AssetTier
    phase: string
    title: string
    summary: string
    structural_tags_json: string
    source_domains_json: string
    steps_json: string
    antipatterns_json: string
    canary_window_runs: number
    manifest_json: string | null
    gate_receipt_json: string | null
    source_refs_json: string
  } | undefined
  try {
    const evRows = srcDb.prepare(
      'SELECT seq, asset_id, revision, kind, actor_json, payload_json, ts, prev_hash, hash FROM meta_asset_events ORDER BY seq ASC',
    ).all() as Array<{
      seq: number
      asset_id: string
      revision: number
      kind: string
      actor_json: string
      payload_json: string
      ts: number
      prev_hash: string
      hash: string
    }>
    const chain = verifyChainRows(evRows, (r) => ({
      seq: r.seq,
      asset_id: r.asset_id,
      revision: r.revision,
      kind: r.kind,
      actor_json: r.actor_json,
      payload_json: r.payload_json,
      ts: r.ts,
    }))
    if (!chain.ok) {
      console.error(`import-asset: 源库哈希链校验失败（seq=${String(chain.brokenAtSeq)}），拒绝导入`)
      return 1
    }
    srcRow = srcDb.prepare('SELECT * FROM meta_assets WHERE asset_id = ?').get(sourceAssetId) as typeof srcRow
  } finally {
    srcDb.close()
  }

  if (srcRow === undefined) {
    console.error(`import-asset: 源库中未找到资产 ${sourceAssetId}`)
    return 1
  }
  if (srcRow.phase === 'rejected' || srcRow.phase === 'retired') {
    console.error(`import-asset: 源资产处于 '${srcRow.phase}' 终态，拒绝导入`)
    return 1
  }

  const structuralTags = JSON.parse(srcRow.structural_tags_json) as string[]
  const sourceDomains = JSON.parse(srcRow.source_domains_json) as string[]
  const steps = JSON.parse(srcRow.steps_json) as string[]
  const antipatterns = JSON.parse(srcRow.antipatterns_json) as string[]
  const sourceRefs = JSON.parse(srcRow.source_refs_json) as string[]
  const manifest = srcRow.manifest_json === null ? undefined : JSON.parse(srcRow.manifest_json) as CapabilityManifest
  const gateReceipt = srcRow.gate_receipt_json === null ? undefined : JSON.parse(srcRow.gate_receipt_json) as EvolutionGateReceipt

  const { graph, audit } = openGraph(dataRoot)
  try {
    const existing = graph.list().find((a) =>
      (a.phase === 'candidate' || a.phase === 'canary' || a.phase === 'active' || a.phase === 'observing')
      && ((a.title === srcRow!.title && JSON.stringify(a.steps) === JSON.stringify(steps))
        || a.sourceRefs.includes(`imported:${srcRow!.asset_id}`)))
    if (existing !== undefined) {
      const skippedOut = {
        skipped: true,
        existingAssetId: existing.id,
        phase: existing.phase,
        sourceAssetId: srcRow.asset_id,
      }
      emit(args, skippedOut, `跳过重复导入：目标库已存在等价资产 ${existing.id}（phase=${existing.phase}）`)
      return 0
    }

    const owner = { kind: 'owner' } as const
    let asset = graph.propose(owner, {
      kind: srcRow.kind,
      tier: srcRow.tier,
      title: srcRow.title,
      summary: srcRow.summary,
      structuralTags,
      sourceDomains,
      steps,
      antipatterns,
      canaryWindowRuns: srcRow.canary_window_runs,
      ...(manifest === undefined ? {} : { manifest }),
      sourceRefs: [...new Set([...sourceRefs, `imported:${srcRow.asset_id}`])],
    })
    if (gateReceipt !== undefined) {
      asset = graph.recordGateReceipt(owner, { id: asset.id, revision: asset.revision }, gateReceipt)
    }
    if (asCanary && asset.tier === 'soft' && gateReceipt !== undefined) {
      asset = graph.promoteToCanary(owner, { id: asset.id, revision: asset.revision })
    }
    const out = {
      skipped: false,
      assetId: asset.id,
      sourceAssetId: srcRow.asset_id,
      kind: asset.kind,
      tier: asset.tier,
      phase: asset.phase,
      canaryWindowRuns: asset.canaryWindowRuns,
    }
    emit(args, out, `已导入演进资产：${asset.id}（源 ${srcRow.asset_id}，phase=${asset.phase}，window=${asset.canaryWindowRuns}）`)
    return 0
  } finally {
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

async function runDual(args: string[], dataRoot: string): Promise<number> {
  const assetId = opt(args, '--asset')
  const frozenRegular = opt(args, '--frozen-regular')
  const frozenExplore = opt(args, '--frozen-explore')
  const frozenHoldout = opt(args, '--frozen-holdout')
  if (
    assetId === undefined
    || frozenRegular === undefined
    || frozenExplore === undefined
    || frozenHoldout === undefined
  ) return usage()

  const backend = (opt(args, '--backend') ?? 'local') as 'local' | 'scripted' | 'deepseek'
  const sandbox = (opt(args, '--sandbox') ?? 'local') as 'local' | 'appcontainer'
  if (!['local', 'scripted', 'deepseek'].includes(backend) || !['local', 'appcontainer'].includes(sandbox)) return usage()

  const regularPaths = csv(frozenRegular)
  const explorePaths = csv(frozenExplore)
  const holdoutPaths = csv(frozenHoldout)
  const regularPrefixes = csv(opt(args, '--regular-prefix'))
  const explorePrefixes = csv(opt(args, '--explore-prefix'))
  const holdoutPrefixes = csv(opt(args, '--holdout-prefix'))

  for (const p of [...regularPaths, ...explorePaths, ...holdoutPaths, ...regularPrefixes, ...explorePrefixes, ...holdoutPrefixes]) {
    if (isSealedPoolCRef(p)) {
      console.error(`refusing to run dual-pool RSI evolution against sealed Pool C ref: ${p}`)
      return 2
    }
  }

  const regularDatasets = regularPaths.map((p) => loadFrozenDataset(p))
  const exploreDatasets = explorePaths.map((p) => loadFrozenDataset(p))
  const holdoutDatasets = holdoutPaths.map((p) => loadFrozenDataset(p))
  if (regularDatasets.length === 0 || exploreDatasets.length === 0 || holdoutDatasets.length === 0) return usage()
  for (const ds of [...regularDatasets, ...exploreDatasets, ...holdoutDatasets]) {
    if (ds.isSealed || isSealedPoolCRef(ds.path)) {
      console.error(`refusing to run dual-pool RSI evolution against sealed Pool C dataset: ${ds.path}`)
      return 2
    }
  }

  const sampleIdToPrefix = new Map<string, string>()
  const collectPool = (
    datasets: typeof regularDatasets,
    prefixes: string[],
    fallbackPrefix: string,
    onlyIds: string[],
    kind: ReplaySample['kind'],
  ): ReplaySample[] => {
    const out: ReplaySample[] = []
    if (onlyIds.length > 0) {
      for (const id of onlyIds) {
        let matched: { task: any; prefix: string } | undefined
        for (let i = 0; i < datasets.length; i += 1) {
          const t = datasets[i]!.tasks.get(id)
          if (t !== undefined) {
            matched = { task: t, prefix: prefixes[i] ?? prefixes[0] ?? fallbackPrefix }
            break
          }
        }
        if (matched === undefined) throw new Error(`task ${id} not found in any loaded dataset`)
        sampleIdToPrefix.set(id, matched.prefix)
        out.push({
          id,
          domain: `${matched.prefix}-${String(matched.task.category ?? 'general')}`,
          kind,
          input: String(matched.task.title ?? id),
        })
      }
      return out
    }
    datasets.forEach((ds, i) => {
      const prefix = prefixes[i] ?? prefixes[0] ?? fallbackPrefix
      for (const [id, task] of ds.tasks.entries()) {
        sampleIdToPrefix.set(id, prefix)
        out.push({
          id,
          domain: `${prefix}-${String((task as any).category ?? 'general')}`,
          kind,
          input: String((task as any).title ?? id),
        })
      }
    })
    return out
  }

  const regularSamples = collectPool(regularDatasets, regularPrefixes, 'pilot', csv(opt(args, '--only-regular')), 'regression')
  const exploreSamples = collectPool(exploreDatasets, explorePrefixes, 'pool-e', csv(opt(args, '--only-explore')), 'target')
  const holdoutSamples = collectPool(holdoutDatasets, holdoutPrefixes, 'batch2', csv(opt(args, '--only-holdout')), 'holdout')
  if (regularSamples.length === 0 || exploreSamples.length === 0 || holdoutSamples.length === 0) {
    console.error('run-dual 需要非空的 regular / explore / holdout 样本集')
    return 2
  }

  const baseline = new Map<string, any>()
  for (const p of [...csv(opt(args, '--baseline-regular')), ...csv(opt(args, '--baseline-explore'))]) {
    for (const [k, v] of loadBaselineFromReport(p)) baseline.set(k, v)
  }

  const { graph, audit } = openGraph(dataRoot)
  const episodes = EpisodeStore.open(join(dataRoot, 'episodes.sqlite'))
  try {
    const asset = graph.get(assetId)
    if (asset === undefined) { console.error(`asset ${assetId} not found`); return 2 }
    const maxBudget = opt(args, '--max-budget-usd') === undefined ? 1.0 : Number(opt(args, '--max-budget-usd'))
    const maxExploreAvgCostRaw = opt(args, '--max-explore-avg-cost-usd')
    const minHoldoutPassRateRaw = opt(args, '--min-holdout-pass-rate')

    const allDatasets = [...regularDatasets, ...exploreDatasets, ...holdoutDatasets]
    const evaluator = createE2ESampleEvaluator({
      datasets: allDatasets,
      backend,
      sandbox,
      allowPaid: flag(args, '--allow-paid'),
      ...(opt(args, '--timeout-ms') === undefined ? {} : { timeoutMs: Number(opt(args, '--timeout-ms')) }),
      candidate: toProposal(asset),
      baselineCache: baseline,
      ...(opt(args, '--eval-cache') === undefined ? {} : { evalCacheDir: opt(args, '--eval-cache')! }),
      ...(opt(args, '--max-fresh-evals') === undefined ? {} : { maxFreshEvals: Number(opt(args, '--max-fresh-evals')) }),
      gpuMutex: createLocalGpuMutex({ enabled: backend === 'local', backgroundSlots: resolveLocalGpuBackgroundSlots() }),
      episodes,
      domainPrefixFor: (id) => sampleIdToPrefix.get(id) ?? 'bench',
    })

    let res
    try {
      res = await runDualPoolPolicyEvolutionCycle({
        graph,
        assetId,
        regularSamples,
        exploreSamples,
        holdoutSamples,
        evaluator,
        arbiter: createCostArbiter({ lanes: { 'shadow-replay': { capUsd: maxBudget } } }),
        maxBudgetUsd: maxBudget,
        ...(maxExploreAvgCostRaw === undefined ? {} : { maxExploreAvgCostUsd: Number(maxExploreAvgCostRaw) }),
        ...(minHoldoutPassRateRaw === undefined ? {} : { minHoldoutPassRate: Number(minHoldoutPassRateRaw) }),
        rejectOnFail: flag(args, '--reject-on-fail'),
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
      dualGate: res.dualGate,
      holdoutPassRate: res.holdoutPassRate,
      abortedByBudget: res.abortedByBudget,
      ...(res.abortReason === undefined ? {} : { abortReason: res.abortReason }),
      spentUsd: res.spentUsd,
      freshEvals: evaluator.freshEvals(),
    }
    const outPath = opt(args, '--out')
    if (outPath !== undefined) {
      assertNotProtectedPath(outPath)
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`, 'utf8')
    }
    emit(
      args,
      out,
      `双池门禁结果：${res.status}（资产 ${res.asset.id} → ${res.asset.phase}）\n`
      + `${res.dualGate.reason} | holdout=${(res.holdoutPassRate * 100).toFixed(1)}% | spent=$${res.spentUsd.toFixed(4)}`,
    )
    return res.status === 'canary' || res.status === 'awaiting-owner-approval' ? 0 : 1
  } finally {
    episodes.close()
    graph.close()
    audit.close()
  }
}

async function capturePrivate(args: string[], dataRoot: string): Promise<number> {
  const srcDbPath = join(dataRoot, 'episodes.sqlite')
  if (!existsSync(srcDbPath)) {
    emit(args, {
      domain: opt(args, '--domain') ?? DEFAULT_CAPTURED_DOMAIN,
      scannedPrivate: 0,
      selectedCount: 0,
      repairChainCount: 0,
      writtenCount: 0,
      skippedExisting: 0,
      dryRun: flag(args, '--dry-run'),
      captured: [],
    }, `未找到 episodes.sqlite（${srcDbPath}），无可采收记录`)
    return 0
  }

  const dryRun = flag(args, '--dry-run')
  const outRootArg = opt(args, '--out-data-root')
  if (outRootArg !== undefined) {
    assertNotProtectedPath(outRootArg)
  }
  const allowProtected = flag(args, '--allow-protected')
  const inPlace = flag(args, '--in-place')
  if (!dryRun && outRootArg === undefined && allowProtected && !inPlace) {
    console.error('capture-private: 从受保护数据根采收时请指定隔离的 --out-data-root <dir>（或显式加 --dry-run / --in-place）')
    return 2
  }

  const domain = opt(args, '--domain') ?? DEFAULT_CAPTURED_DOMAIN
  const allTerminal = flag(args, '--all-terminal')
  const episodeIds = csv(opt(args, '--episode-ids'))
  const onlyRepairChains = flag(args, '--only-repair-chains')
    ? true
    : (allTerminal || episodeIds.length > 0 ? false : true)

  const src = EpisodeStore.openReadOnly(srcDbPath)
  let dst: EpisodeStore | undefined
  try {
    if (!dryRun) {
      const targetDir = outRootArg ?? dataRoot
      mkdirSync(targetDir, { recursive: true })
      dst = EpisodeStore.open(join(targetDir, 'episodes.sqlite'))
    }
    const res = captureSanitizedPrivateEpisodes({
      source: src,
      ...(dst === undefined ? {} : { target: dst }),
      domain,
      onlyRepairChains,
      allTerminal,
      ...(episodeIds.length === 0 ? {} : { episodeIds }),
      dryRun,
    })
    emit(
      args,
      res,
      `私有脱敏采收（domain=${res.domain}, dryRun=${res.dryRun}）：扫描私有 ${res.scannedPrivate} 条，`
      + `选中 ${res.selectedCount} 条（修复链 ${res.repairChainCount} 条），写入 ${res.writtenCount} 条，跳过已存在 ${res.skippedExisting} 条`,
    )
    return 0
  } finally {
    dst?.close()
    src.close()
  }
}

async function auditAssets(args: string[], dataRoot: string): Promise<number> {
  // 纯只读审计：绝不在目标目录创建或修改 sqlite / WAL。
  const assetsDbPath = join(dataRoot, 'meta-assets.sqlite')
  const episodesDbPath = join(dataRoot, 'episodes.sqlite')
  const minSamplesRaw = opt(args, '--min-samples')
  const minSamples = minSamplesRaw === undefined ? 2 : Number(minSamplesRaw)

  const assets: MetaAssetSnapshot[] = []
  if (existsSync(assetsDbPath)) {
    const db = new DatabaseSync(assetsDbPath, { readOnly: true })
    try {
      const hasTable = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='meta_assets'").get()
      if (hasTable !== undefined) {
        const rows = db.prepare('SELECT * FROM meta_assets ORDER BY created_at_ms ASC, asset_id ASC').all() as Array<Record<string, any>>
        for (const r of rows) {
          assets.push({
            id: String(r.asset_id),
            revision: Number(r.revision),
            kind: r.kind as AssetKind,
            tier: r.tier as AssetTier,
            phase: r.phase,
            title: String(r.title),
            summary: String(r.summary),
            structuralTags: JSON.parse(String(r.structural_tags_json ?? '[]')),
            sourceDomains: JSON.parse(String(r.source_domains_json ?? '[]')),
            steps: JSON.parse(String(r.steps_json ?? '[]')),
            antipatterns: JSON.parse(String(r.antipatterns_json ?? '[]')),
            canaryWindowRuns: Number(r.canary_window_runs ?? 3),
            sourceRefs: JSON.parse(String(r.source_refs_json ?? '[]')),
            proposedBy: JSON.parse(String(r.proposed_by_json ?? '{"kind":"owner"}')),
            effectiveUses: Number(r.effective_uses ?? 0),
            successUses: Number(r.success_uses ?? 0),
            failureUses: Number(r.failure_uses ?? 0),
            lastUsedAtMs: r.last_used_at_ms === null ? null : Number(r.last_used_at_ms),
            createdAtMs: Number(r.created_at_ms ?? 0),
            updatedAtMs: Number(r.updated_at_ms ?? 0),
          })
        }
      }
    } finally {
      db.close()
    }
  }

  let eps: ReturnType<EpisodeStore['list']> = []
  if (existsSync(episodesDbPath)) {
    const db = new DatabaseSync(episodesDbPath, { readOnly: true })
    let hasTable = false
    try {
      hasTable = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='episodes'").get() !== undefined
    } finally {
      db.close()
    }
    if (hasTable) {
      const store = EpisodeStore.openReadOnly(episodesDbPath)
      try {
        eps = store.list({ limit: 5000 })
      } finally {
        store.close()
      }
    }
  }

  const report = auditMetaAssetImpact(assets, eps, {
    ...(Number.isFinite(minSamples) && minSamples >= 1 ? { minSamples } : {}),
  })
  emit(
    args,
    report,
    `资产影响审计（非私有样本 ${report.analyzedEpisodes}，跳过私有 ${report.skippedPrivate}，跳过封印 ${report.skippedSealed}）：\n`
    + (report.assets.length === 0
      ? '  （无资产）'
      : report.assets.map((a) =>
        `  ${a.assetId} [${a.phase}/${a.verdict}] ${a.title} | with=${a.withAsset.samples} without=${a.withoutAsset.samples} | ${a.reason}`,
      ).join('\n')),
  )
  return 0
}

export async function evolveCommand(args: string[]): Promise<number> {
  const sub = args[0]
  const dataRoot = opt(args, '--data-root')
  if (sub === undefined || dataRoot === undefined) return usage()
  const allowProtected = flag(args, '--allow-protected')
  const ownerSafeSub = sub === 'status' || sub === 'audit-assets' || sub === 'sweep' || sub === 'import-asset' || sub === 'capture-private'
  if (!(allowProtected && ownerSafeSub)) {
    assertNotProtectedPath(dataRoot)
  } else if (!existsSync(dataRoot)) {
    console.error(`evolve ${sub}: 目标数据根不存在：${dataRoot}`)
    return 1
  }
  if (sub === 'status') return status(args, dataRoot)
  if (sub === 'audit-assets') return auditAssets(args, dataRoot)
  if (sub === 'capture-private') return capturePrivate(args, dataRoot)
  if (!allowProtected) {
    mkdirSync(dataRoot, { recursive: true })
  }
  if (sub === 'diagnose') return diagnose(args, dataRoot)
  if (sub === 'run') return run(args, dataRoot)
  if (sub === 'run-dual') return runDual(args, dataRoot)
  if (sub === 'sweep') return sweep(args, dataRoot)
  if (sub === 'import-asset') return importAsset(args, dataRoot)
  if (sub === 'propose-policy') return proposePolicy(args, dataRoot)
  return usage()
}
