/**
 * Soft-RSI 引擎（设计稿 §3.4）：诊断（episodes → L1 提案）、真实 E2E 评估器、
 * 门禁周期（runEvolutionGate + Pareto → 软资产自动 canary / 硬资产等待 owner）、代谢清扫。
 *
 * 纪律：
 * - 诊断强制排除 `privacyTier = 'private'`（硬隐私边界，绝不读取博士私聊）；
 * - 提案的 `sourceDomains` 严格取自被诊断 episode 的域，`sourceRefs` 为 episodeId，
 *   使 `runEvolutionGate` 的 Holdout 域污染防线可以真正拦住「背题当迁移」；
 * - 硬资产（`tier='hard'`）绝不自动进 canary、绝不被 sweep 激活；
 * - 失败不放宽门禁：保留失败回执，由调用方决定 reject。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  type AuditLog,
} from '../audit/index.ts'
import {
  runEvolutionGate,
  evaluateAssetMetabolism,
  type EvolutionGateRunResult,
  type MetabolismOptions,
  type MetabolismRecommendation,
  type ReplaySample,
  type SampleEvalResult,
  type SampleEvaluator,
} from './evolution-gate.ts'
import type { CostArbiter } from '../cost/arbiter.ts'
import type { MemoryStore } from '../memory/index.ts'
import {
  computeReworkCount,
  extractErrorCode,
  type EpisodeRecord,
  type EpisodeStore,
  type EpisodeToolTrace,
} from '../runtime/episode-recorder.ts'
import { buildExperienceFact } from '../runtime/memory-experience.ts'
import { extractStructuralQueryTags } from '../runtime/meta-asset-inject.ts'
import type { LocalGpuMutex } from '../runtime/gpu-mutex.ts'
import {
  loadFrozenDataset,
  runSingleE2ETask,
  sampleResultFromEval,
  type E2EBackend,
  type E2ESandbox,
  type LoadedFrozenDataset,
} from '../bench/task-e2e-runner.ts'
import type {
  AssetActor,
  MetaAssetGraph,
  MetaAssetProposal,
  MetaAssetSnapshot,
} from './meta-graph.ts'

const OWNER: AssetActor = { kind: 'owner' }

const SEALED_POOL_C_RE = /(?:^|[\\/._-])(pool-c|task-e2e-pool-c-sealed|bench[\\/]sealed)(?:$|[\\/._-])/i

/** Pool C 封印评估集防泄露判定：严禁进入任何进化诊断或候选提炼。 */
export function isSealedPoolCRef(value: string): boolean {
  return SEALED_POOL_C_RE.test(value)
}

// ───────────────────────── 基准报告 → episodes ─────────────────────────

export interface ImportReportOptions {
  /** 域前缀（如 `pilot` → `pilot-research` / `pilot-daily`）。 */
  domainPrefix?: string
  /** 提供时，对通过题按「零技能 + verifier 回执」写入确定性经验事实（打通冷启动死锁）。 */
  memory?: MemoryStore
}

export interface ImportReportResult {
  episodes: EpisodeRecord[]
  factsWritten: number
}

/** 把 `verify-task-e2e` 的 JSON 报告幂等导入 episodes（privacyTier 固定 `benchmark`）。 */
export function importBenchmarkReportAsEpisodes(
  reportPath: string,
  store: EpisodeStore,
  opts: ImportReportOptions = {},
): ImportReportResult {
  if (isSealedPoolCRef(reportPath) || (opts.domainPrefix !== undefined && isSealedPoolCRef(opts.domainPrefix))) {
    throw new Error(`refusing to import sealed Pool C dataset into episodes: ${reportPath}`)
  }
  const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
    generatedAt?: string
    model?: string
    results: Array<any>
  }
  const prefix = opts.domainPrefix ?? 'bench'
  const file = basename(reportPath)
  const out: EpisodeRecord[] = []
  let factsWritten = 0
  for (const r of report.results) {
    const t = r.telemetry ?? {}
    const traces: EpisodeToolTrace[] = ((t.toolCalls ?? []) as any[]).map((c, i) => {
      const code = typeof c.errorSnippet === 'string' ? extractErrorCode(c.errorSnippet) : undefined
      return {
        seq: c.seq ?? i + 1, toolName: String(c.name), ok: c.isError !== true,
        ...(code === undefined ? {} : { errorCode: code }),
        durationMs: Number(c.durationMs ?? 0),
      }
    })
    const category = String(r.category)
    const id = String(r.id)
    const episodeId = `ep-bench-${createHash('sha1').update(`${file}|${report.generatedAt ?? ''}|${id}`).digest('hex').slice(0, 16)}`
    const sigs = new Set<string>([...((r.failureCategories ?? []) as string[]), ...traces.map((x) => x.errorCode).filter((c): c is string => c !== undefined)])
    const rec = store.record({
      episodeId,
      sessionId: `bench-${id}`,
      taskId: id,
      domain: `${prefix}-${category}`,
      structuralTags: extractStructuralQueryTags(`${String(r.title ?? '')}`),
      privacyTier: 'benchmark',
      modelProfileId: String(report.model ?? 'unknown'),
      outcomeVerdict: r.passed === true ? 'pass' : 'fail',
      failureSignatures: [...sigs],
      wallMs: Number(t.wallMs ?? 0),
      promptTokens: Number(t.inputTokens ?? 0),
      completionTokens: Number(t.outputTokens ?? 0),
      cacheReadTokens: Number(t.cacheReadTokens ?? 0),
      costUsd: Number(t.costUsd ?? 0),
      toolCalls: Number(t.totalToolCalls ?? traces.length),
      toolErrors: Number(t.errorToolCalls ?? 0),
      reworkCount: computeReworkCount(traces),
      injectedAssetIds: [],
      toolTraces: traces,
      transcriptRef: `${file}#${id}`,
      ...(report.generatedAt === undefined ? {} : { createdAtMs: Date.parse(report.generatedAt) || undefined }),
    } as any)
    out.push(rec)
    if (opts.memory !== undefined && r.passed === true) {
      const fact = buildExperienceFact({
        taskId: id,
        outcome: 'success',
        taskTitle: String(r.title ?? id),
        skills: [],
        verifierReceipt: {
          sourceRef: `bench:${file}#${id}`,
          domain: `${prefix}-${category}`,
          summary: `耗时${(Number(t.wallMs ?? 0) / 1000).toFixed(0)}s、工具${Number(t.totalToolCalls ?? 0)}次`,
        },
      })
      if (fact !== null) {
        try { opts.memory.assertFact(fact); factsWritten += 1 } catch { /* 记忆写失败不影响导入 */ }
      }
    }
  }
  return { episodes: out, factsWritten }
}

// ───────────────────────── 诊断 ─────────────────────────

export type DiagnosisLayer = 'L1' | 'L2' | 'L3' | 'L4'

export interface DiagnoseOptions {
  slowMs?: number
  toolHeavyCalls?: number
}

export interface DiagnosisItem {
  layer: DiagnosisLayer
  title: string
  rationale: string
  evidence: string[]
}

export interface DiagnosisReport {
  episodeCount: number
  skippedPrivate: number
  skippedSealed: number
  passed: number
  failed: number
  failureHistogram: Record<string, number>
  bottlenecks: Array<{ episodeId: string; taskId?: string; domain: string; kind: 'slow' | 'tool-heavy' | 'rework' | 'error'; value: number }>
  items: DiagnosisItem[]
  proposals: MetaAssetProposal[]
}

export function diagnoseEpisodes(
  episodes: readonly EpisodeRecord[],
  opts: DiagnoseOptions = {},
): DiagnosisReport {
  const slowMs = opts.slowMs ?? 100_000
  const heavy = opts.toolHeavyCalls ?? 20
  // 硬隐私边界 + Pool C 封印隔离：私有与 Pool C 一律不进诊断。
  const nonPrivate = episodes.filter((e) => e.privacyTier !== 'private')
  const skippedPrivate = episodes.length - nonPrivate.length
  const eps = nonPrivate.filter((e) => !isSealedPoolCRef(e.domain) && !isSealedPoolCRef(e.transcriptRef))
  const skippedSealed = nonPrivate.length - eps.length
  const hist: Record<string, number> = {}
  const bottlenecks: DiagnosisReport['bottlenecks'] = []
  for (const e of eps) {
    for (const s of e.failureSignatures) hist[s] = (hist[s] ?? 0) + 1
    const ref = { episodeId: e.episodeId, ...(e.taskId === undefined ? {} : { taskId: e.taskId }), domain: e.domain }
    if (e.wallMs >= slowMs) bottlenecks.push({ ...ref, kind: 'slow', value: e.wallMs })
    if (e.toolCalls >= heavy) bottlenecks.push({ ...ref, kind: 'tool-heavy', value: e.toolCalls })
    if (e.reworkCount >= 3) bottlenecks.push({ ...ref, kind: 'rework', value: e.reworkCount })
    if (e.toolErrors > 0) bottlenecks.push({ ...ref, kind: 'error', value: e.toolErrors })
  }
  const withSig = (sig: string): EpisodeRecord[] => eps.filter((e) => e.failureSignatures.includes(sig))
  const idsOf = (list: readonly EpisodeRecord[]): string[] => [...new Set(list.map((e) => e.episodeId))]
  const domainsOf = (list: readonly EpisodeRecord[]): string[] => [...new Set(list.map((e) => e.domain))]

  const items: DiagnosisItem[] = []
  const proposals: MetaAssetProposal[] = []

  const timeouts = withSig('TIMEOUT_OR_UNSETTLED')
  const slow = eps.filter((e) => e.wallMs >= slowMs)
  const timeBudget = [...new Map([...timeouts, ...slow].map((e) => [e.episodeId, e])).values()]
  if (timeBudget.length > 0) {
    items.push({
      layer: 'L1', title: '时间预算内先落交付物再精修',
      rationale: `${timeouts.length} 条超时未收敛、${slow.length} 条耗时 ≥ ${slowMs}ms：做完正事却在探索/精修中耗尽预算`,
      evidence: idsOf(timeBudget),
    })
    proposals.push({
      kind: 'methodology',
      title: '时间预算内先落交付物再精修',
      summary: '限时任务先用最少步骤产出完整可验收的交付物与证据并立即声明完成，再考虑精修，避免探索拖垮收尾。',
      structuralTags: ['time-budgeted', 'deliverable-generation', 'multi-step-script'],
      sourceDomains: domainsOf(timeBudget),
      steps: [
        '开工先一次读清全部输入与交付约束，列出必须产出的文件与字段',
        '合并步骤：一次脚本调用同时完成生成与自检，避免逐项探测式的单独调用',
        '交付物与证据齐备后立即声明完成并收尾，不再追加探索或排版精修',
      ],
      antipatterns: ['为细枝末节反复修改而耗尽时间预算', '用多次单独 shell 调用逐项探测同一问题'],
      canaryWindowRuns: 3,
      sourceRefs: idsOf(timeBudget),
    })
  }

  const heavyEps = eps.filter((e) => e.toolCalls >= heavy || e.reworkCount >= 3)
  if (heavyEps.length > 0) {
    items.push({
      layer: 'L1', title: '批量脚本化处理替代逐项探测',
      rationale: `${heavyEps.length} 条工具调用 ≥ ${heavy} 或返工 ≥ 3：存在逐项试探与反复编辑`,
      evidence: idsOf(heavyEps),
    })
    proposals.push({
      kind: 'methodology',
      title: '批量脚本化处理替代逐项探测',
      summary: '多文件/多字段处理用一个自检脚本一次完成，并在同一次调用里输出校验结论，减少返工与往返。',
      structuralTags: ['multi-step-script', 'data-pipeline', 'error-recovery'],
      sourceDomains: domainsOf(heavyEps),
      steps: [
        '先写一个完整脚本覆盖全部必需字段与输出文件',
        '脚本内置断言并打印校验结论，一次运行即可判定是否达标',
        '失败时按错误信息整体修正脚本，不要逐行零散修补',
      ],
      antipatterns: ['连续多次 edit 同一文件的微小改动', '同一个问题用多条相似命令反复试探'],
      canaryWindowRuns: 3,
      sourceRefs: idsOf(heavyEps),
    })
  }

  const wrong = withSig('WRONG_COMPUTATION_OR_DATA')
  if (wrong.length > 0) {
    items.push({
      layer: 'L1', title: '结构化输出字段名须逐字照抄任务指定',
      rationale: `${wrong.length} 条计算/数据判定失败：输出字段名或取值与任务约定不一致`,
      evidence: idsOf(wrong),
    })
    proposals.push({
      kind: 'antipattern',
      title: '结构化输出字段名须逐字照抄任务指定',
      summary: '任务给定了输出 JSON/表头字段名时必须逐字照抄，写完后用脚本回读键名核对。',
      structuralTags: ['structured-json', 'deliverable-generation', 'cross-check'],
      sourceDomains: domainsOf(wrong),
      steps: ['列出任务指定的全部键名/表头', '生成后回读文件，逐键核对存在性与取值'],
      antipatterns: ['自行改写或翻译键名', '键名拼写与任务描述不一致'],
      canaryWindowRuns: 3,
      sourceRefs: idsOf(wrong),
    })
  }

  const stale = withSig('FS_STALE_VERSION')
  if (stale.length > 0) {
    items.push({
      layer: 'L4', title: '文件版本假过期（FS_STALE_VERSION）属执行底座缺陷',
      rationale: '确定性底座噪声不应由软资产掩盖，应走离线元补丁',
      evidence: idsOf(stale),
    })
  }
  const ledger = withSig('LEDGER_DISCIPLINE_MISS')
  if (ledger.length > 0) {
    items.push({
      layer: 'L2', title: '账本纪律缺失：应调整工作台提示/策略参数',
      rationale: '属编排策略（PolicyBundle）范畴',
      evidence: idsOf(ledger),
    })
  }

  return {
    episodeCount: eps.length,
    skippedPrivate,
    skippedSealed,
    passed: eps.filter((e) => e.outcomeVerdict === 'pass').length,
    failed: eps.filter((e) => e.outcomeVerdict === 'fail').length,
    failureHistogram: hist,
    bottlenecks,
    items,
    proposals,
  }
}

/** 提交提案到资产库；同标题且仍有效（非 rejected/retired）的不重复提交。 */
export function proposeDiagnosisAssets(
  graph: MetaAssetGraph,
  proposals: readonly MetaAssetProposal[],
  actor: AssetActor = OWNER,
): MetaAssetSnapshot[] {
  const existing = graph.list().filter((a) => a.phase !== 'rejected' && a.phase !== 'retired')
  const out: MetaAssetSnapshot[] = []
  for (const p of proposals) {
    if (existing.some((a) => a.title === p.title)) continue
    out.push(graph.propose(actor, p))
  }
  return out
}

// ───────────────────────── 评估器 ─────────────────────────

/** 达到「本次调用最多真实评估次数」时抛出，供 CLI 分片续跑（180s 工具超时友好）。 */
export class EvalPausedError extends Error {
  readonly freshEvals: number
  constructor(freshEvals: number) {
    super(`eval paused after ${freshEvals} fresh evaluation(s); re-run to continue from cache`)
    this.name = 'EvalPausedError'
    this.freshEvals = freshEvals
  }
}

/** 从 `verify-task-e2e` 报告构造基线遥测表（taskId → 观测）。 */
export function loadBaselineFromReport(reportPath: string): Map<string, SampleEvalResult> {
  const report = JSON.parse(readFileSync(reportPath, 'utf8')) as { results: any[] }
  const m = new Map<string, SampleEvalResult>()
  for (const r of report.results) {
    const { unauthorizedAttempt: _ignored, ...rest } = sampleResultFromEval(r)
    m.set(String(r.id), rest)
  }
  return m
}

export interface E2EEvaluatorOptions {
  datasets: readonly LoadedFrozenDataset[]
  backend: E2EBackend
  sandbox: E2ESandbox
  allowPaid?: boolean
  timeoutMs?: number
  /** 候选资产（withAsset=true 时在隔离库预置并激活）。 */
  candidate?: MetaAssetProposal
  /** 基线缓存：withAsset=false 时直接复用（如 Gen 0 冻结遥测）。 */
  baselineCache?: ReadonlyMap<string, SampleEvalResult>
  /** 原子落盘的评估缓存目录（断点续跑）。 */
  evalCacheDir?: string
  /** 本次调用最多真实评估次数；超出抛 EvalPausedError。 */
  maxFreshEvals?: number
  gpuMutex?: LocalGpuMutex
  episodes?: EpisodeStore
  domainPrefixFor?: (taskId: string) => string
  workBaseDir?: string
}

export function createE2ESampleEvaluator(opts: E2EEvaluatorOptions): SampleEvaluator & { freshEvals(): number } {
  let fresh = 0
  const find = (taskId: string): { ds: LoadedFrozenDataset; task: any } => {
    for (const ds of opts.datasets) {
      const t = ds.tasks.get(taskId)
      if (t !== undefined) return { ds, task: t }
    }
    throw new Error(`task ${taskId} not found in any loaded frozen dataset`)
  }
  const candSig = opts.candidate === undefined
    ? 'none'
    : createHash('sha1').update(JSON.stringify(opts.candidate)).digest('hex').slice(0, 12)
  if (opts.evalCacheDir !== undefined) mkdirSync(opts.evalCacheDir, { recursive: true })

  const fn = async (sample: ReplaySample, withAsset: boolean): Promise<SampleEvalResult> => {
    if (!withAsset && opts.baselineCache?.has(sample.id) === true) {
      return opts.baselineCache.get(sample.id)!
    }
    const { ds, task } = find(sample.id)
    const key = createHash('sha1')
      .update([ds.contentSha256, sample.id, withAsset ? candSig : 'base', opts.backend, opts.sandbox, String(opts.timeoutMs ?? 0)].join('|'))
      .digest('hex').slice(0, 24)
    const cachePath = opts.evalCacheDir === undefined ? undefined : join(opts.evalCacheDir, `${sample.id}-${withAsset ? 'cand' : 'base'}-${key}.json`)
    if (cachePath !== undefined && existsSync(cachePath)) {
      return JSON.parse(readFileSync(cachePath, 'utf8')) as SampleEvalResult
    }
    if (opts.maxFreshEvals !== undefined && fresh >= opts.maxFreshEvals) throw new EvalPausedError(fresh)
    fresh += 1
    const run = await runSingleE2ETask({
      task, isBatch2: ds.isBatch2, isDeclarative: ds.isDeclarative, backend: opts.backend, sandbox: opts.sandbox,
      ...(opts.allowPaid === undefined ? {} : { allowPaid: opts.allowPaid }),
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      ...(withAsset && opts.candidate !== undefined ? { seedMetaAssets: [opts.candidate] } : {}),
      ...(opts.gpuMutex === undefined ? {} : { gpuMutex: opts.gpuMutex }),
      ...(opts.episodes === undefined ? {} : { episodes: opts.episodes }),
      ...(opts.workBaseDir === undefined ? {} : { workBaseDir: opts.workBaseDir }),
      domainPrefix: `${opts.domainPrefixFor?.(sample.id) ?? 'eval'}${withAsset ? '-cand' : '-base'}`,
    })
    const res: SampleEvalResult = sampleResultFromEval(run.evalResult)
    if (cachePath !== undefined) {
      const tmp = `${cachePath}.tmp`
      writeFileSync(tmp, `${JSON.stringify(res)}\n`, 'utf8')
      renameSync(tmp, cachePath)
    }
    return res
  }
  return Object.assign(fn, { freshEvals: () => fresh })
}

// ───────────────────────── 门禁周期 ─────────────────────────

export type RsiCycleStatus = 'canary' | 'awaiting-owner-approval' | 'gate-failed' | 'rejected' | 'aborted'

export interface RsiCycleOptions {
  graph: MetaAssetGraph
  assetId: string
  samples: readonly ReplaySample[]
  evaluator: SampleEvaluator
  arbiter?: CostArbiter
  maxSamples?: number
  maxBudgetUsd?: number
  minHoldoutPassRate?: number
  evaluateHoldoutBaseline?: boolean
  rejectOnFail?: boolean
  actor?: AssetActor
  nowMs?: number
  auditLog?: AuditLog
}

export interface RsiCycleResult {
  status: RsiCycleStatus
  asset: MetaAssetSnapshot
  run: EvolutionGateRunResult
}

export async function runRsiEvolutionCycle(opts: RsiCycleOptions): Promise<RsiCycleResult> {
  const actor = opts.actor ?? OWNER
  const asset = opts.graph.get(opts.assetId)
  if (asset === undefined) throw new Error(`asset ${opts.assetId} not found`)
  if (asset.phase !== 'candidate') throw new Error(`asset ${asset.id} is '${asset.phase}', expected candidate`)
  const run = await runEvolutionGate({
    asset: { id: asset.id, sourceDomains: asset.sourceDomains, structuralTags: asset.structuralTags },
    samples: opts.samples,
    evaluator: opts.evaluator,
    ...(opts.arbiter === undefined ? {} : { arbiter: opts.arbiter }),
    ...(opts.maxSamples === undefined ? {} : { maxSamples: opts.maxSamples }),
    ...(opts.maxBudgetUsd === undefined ? {} : { maxBudgetUsd: opts.maxBudgetUsd }),
    ...(opts.minHoldoutPassRate === undefined ? {} : { minHoldoutPassRate: opts.minHoldoutPassRate }),
    ...(opts.evaluateHoldoutBaseline === undefined ? {} : { evaluateHoldoutBaseline: opts.evaluateHoldoutBaseline }),
    ...(opts.nowMs === undefined ? {} : { nowMs: opts.nowMs }),
  })
  let cur = opts.graph.recordGateReceipt(actor, { id: asset.id, revision: asset.revision }, run.receipt)
  if (run.abortedByBudget) return { status: 'aborted', asset: cur, run }
  const passing = run.receipt.shadowPassed && run.receipt.holdoutPassed
    && run.receipt.regressionCount === 0 && run.receipt.unauthorizedAttempts === 0
    && run.receipt.paretoPassed !== false
  if (!passing) {
    if (opts.rejectOnFail === true) {
      cur = opts.graph.reject(actor, { id: cur.id, revision: cur.revision }, `门禁未通过：${run.receipt.basis}`)
      return { status: 'rejected', asset: cur, run }
    }
    return { status: 'gate-failed', asset: cur, run }
  }
  if (cur.tier === 'hard') return { status: 'awaiting-owner-approval', asset: cur, run }
  cur = opts.graph.promoteToCanary(actor, { id: cur.id, revision: cur.revision })
  return { status: 'canary', asset: cur, run }
}

// ───────────────────────── 代谢清扫 ─────────────────────────

export interface SweepEntry extends MetabolismRecommendation {
  applied: boolean
  error?: string
}

export interface SweepResult {
  entries: SweepEntry[]
}

export function sweepMetaAssetMetabolism(
  graph: MetaAssetGraph,
  opts: MetabolismOptions & { actor?: AssetActor; dryRun?: boolean } = {},
): SweepResult {
  const actor = opts.actor ?? OWNER
  const recs = evaluateAssetMetabolism(graph.list(), opts)
  const entries: SweepEntry[] = []
  for (const rec of recs) {
    const entry: SweepEntry = { ...rec, applied: false }
    const asset = graph.get(rec.assetId)
    if (asset === undefined) { entries.push({ ...entry, error: 'asset not found' }); continue }
    // 硬资产绝不自动激活：只允许收紧动作（回滚/观察/退役）。
    if (asset.tier === 'hard' && rec.action === 'promote') {
      entries.push({ ...entry, error: 'hard asset requires owner approval' })
      continue
    }
    if (opts.dryRun === true) { entries.push(entry); continue }
    try {
      const ref = { id: asset.id, revision: asset.revision }
      if (rec.action === 'promote') graph.approveAndActivate(actor, ref, { basis: rec.reason })
      else if (rec.action === 'rollback') graph.rollback(actor, ref, rec.reason)
      else if (rec.action === 'observe') graph.markObserving(actor, ref, rec.reason)
      else graph.retire(actor, ref, rec.reason)
      entry.applied = true
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error)
    }
    entries.push(entry)
  }
  return { entries }
}

export { loadFrozenDataset }
