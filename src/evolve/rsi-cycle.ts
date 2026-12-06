/**
 * Soft-RSI 离线基准评估、双池 Pareto 门禁周期与探索反事实深度诊断
 * （自原 `src/skills/rsi-runner.ts` 拆出，位于 bench/runtime/skills/exploration 之上，彻底消除 4 组模块环）。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AuditLog } from '../audit/index.ts'
import type { CostArbiter } from '../cost/arbiter.ts'
import type { ExplorationStore } from '../exploration/store.ts'
import {
  deriveTaskOutcomeIds,
  evaluateDualPoolParetoGate,
  runEvolutionGate,
  summarizeParetoMetrics,
  type DualPoolParetoResult,
  type EvolutionGateRunResult,
  type ReplaySample,
  type SampleEvalResult,
  type SampleEvaluator,
} from '../skills/evolution-gate.ts'
import type {
  AssetActor,
  MetaAssetGraph,
  MetaAssetProposal,
  MetaAssetSnapshot,
} from '../skills/meta-graph.ts'
import { buildPolicyBundleProposal } from '../skills/policy-bundle.ts'
import type { EpisodeRecord, EpisodeStore } from '../runtime/episode-recorder.ts'
import type { LocalGpuMutex } from '../runtime/gpu-mutex.ts'
import {
  diagnoseEpisodes,
  isSealedPoolCRef,
  type DiagnoseOptions,
  type DiagnosisItem,
  type DiagnosisReport,
} from '../runtime/rsi-diagnosis.ts'
import {
  assertNotProtectedPath,
  loadFrozenDataset,
  runSingleE2ETask,
  sampleResultFromEval,
  type E2EBackend,
  type E2ESandbox,
  type LoadedFrozenDataset,
} from '../bench/task-e2e-runner.ts'

export {
  auditMetaAssetImpact,
  diagnoseEpisodes,
  importBenchmarkReportAsEpisodes,
  isSealedPoolCRef,
  proposeDiagnosisAssets,
  sweepMetaAssetMetabolism,
  type AssetImpactAuditReport,
  type AssetImpactBucket,
  type AssetImpactEntry,
  type AssetImpactVerdict,
  type DiagnoseOptions,
  type DiagnosisItem,
  type DiagnosisLayer,
  type DiagnosisReport,
  type ImportReportOptions,
  type ImportReportResult,
  type SweepEntry,
  type SweepResult,
} from '../runtime/rsi-diagnosis.ts'
export { assertNotProtectedPath, loadFrozenDataset }
export {
  reflectEpisodesWithLlm,
  type LlmReflectOptions,
  type LlmReflectResult,
  type ReflectGenerator,
} from './llm-reflector.ts'

const OWNER: AssetActor = { kind: 'owner' }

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

/** 从 `verify-task-e2e` 或 `exploration-ab-report-v1` 报告构造基线遥测表（taskId → 观测）。 */
export function loadBaselineFromReport(reportPath: string): Map<string, SampleEvalResult> {
  const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
    results?: any[]
    pairs?: Array<{ taskId?: unknown; single?: Record<string, unknown> }>
  }
  const m = new Map<string, SampleEvalResult>()
  if (Array.isArray(report.results)) {
    for (const r of report.results) {
      const { unauthorizedAttempt: _ignored, ...rest } = sampleResultFromEval(r)
      m.set(String(r.id), rest)
    }
    return m
  }
  if (Array.isArray(report.pairs)) {
    for (const pair of report.pairs) {
      const taskId = String(pair.taskId ?? '').trim()
      const s = pair.single
      if (taskId === '' || s === undefined || s === null) continue
      m.set(taskId, {
        passed: Boolean(s.passed),
        wallMs: Number(s.wallMs ?? 0),
        tokensUsed: Number(s.tokensUsed ?? 0),
        toolCalls: Number(s.toolCalls ?? 0),
        toolErrors: Number(s.toolErrors ?? 0),
        costUsd: Number(s.costUsd ?? 0),
        reworkCount: 0,
      })
    }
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
  /** SIM 投影：评估所用模型档位（写入回执 `modelProfileId`）。 */
  modelProfileId?: string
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
    ...(asset.predictedTaskIds === undefined ? {} : { predictedTaskIds: asset.predictedTaskIds }),
    ...(opts.modelProfileId === undefined ? {} : { modelProfileId: opts.modelProfileId }),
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

// ───────────────────────── Stage E3 · 双池 Pareto 门禁周期 ─────────────────────────

export interface DualPoolPolicyCycleOptions {
  graph: MetaAssetGraph
  assetId: string
  /** Pool A/B 常规回归样本：校验不误触发扩散且延迟/token/花销退化 <= +10%。 */
  regularSamples: readonly ReplaySample[]
  /** Pool E 困难探索样本：校验探索能力增益。 */
  exploreSamples: readonly ReplaySample[]
  /** 未知域 Holdout 样本（禁与资产 sourceDomains 重叠）。 */
  holdoutSamples: readonly ReplaySample[]
  evaluator: SampleEvaluator
  arbiter?: CostArbiter
  maxBudgetUsd?: number
  maxExploreAvgCostUsd?: number
  minHoldoutPassRate?: number
  rejectOnFail?: boolean
  actor?: AssetActor
  modelProfileId?: string
  nowMs?: number
}

export interface DualPoolPolicyCycleResult {
  status: RsiCycleStatus
  asset: MetaAssetSnapshot
  dualGate: DualPoolParetoResult
  holdoutPassRate: number
  abortedByBudget: boolean
  abortReason?: string
  spentUsd: number
}

export async function runDualPoolPolicyEvolutionCycle(
  opts: DualPoolPolicyCycleOptions,
): Promise<DualPoolPolicyCycleResult> {
  const actor = opts.actor ?? OWNER
  const nowMs = opts.nowMs ?? Date.now()
  const maxBudgetUsd = Math.max(0, opts.maxBudgetUsd ?? 1.0)
  const minHoldoutPassRate = opts.minHoldoutPassRate ?? 0.7
  const asset = opts.graph.get(opts.assetId)
  if (asset === undefined) throw new Error(`asset ${opts.assetId} not found`)
  if (asset.phase !== 'candidate') throw new Error(`asset ${asset.id} is '${asset.phase}', expected candidate`)

  const sourceDomainSet = new Set(asset.sourceDomains.map((d) => d.trim().toLowerCase()))
  const contaminated = opts.holdoutSamples.filter((s) =>
    sourceDomainSet.has(s.domain.trim().toLowerCase()) || isSealedPoolCRef(s.domain),
  )
  if (contaminated.length > 0) {
    const empty = summarizeParetoMetrics([])
    const dualGate = evaluateDualPoolParetoGate({
      regularBase: empty, regularCand: empty, exploreBase: empty, exploreCand: empty,
      regularRegressionCount: 0, unauthorizedAttempts: 0, maxExploreAvgCostUsd: opts.maxExploreAvgCostUsd,
    })
    const receipt = {
      shadowPassed: false, holdoutPassed: false,
      targetPassBefore: 0, targetPassAfter: 0, holdoutPassRate: 0,
      regressionCount: 0, unauthorizedAttempts: 0, evaluatedAtMs: nowMs,
      basis: `Holdout 域污染/封印池禁止：${contaminated.map((c) => `${c.id}(${c.domain})`).join(', ')}`,
    }
    const cur = opts.graph.recordGateReceipt(actor, { id: asset.id, revision: asset.revision }, receipt)
    return { status: 'gate-failed', asset: cur, dualGate, holdoutPassRate: 0, abortedByBudget: false, spentUsd: 0 }
  }

  let lease: { ok: true; recordUsd(usd: number): void; release(): void } | undefined
  if (opts.arbiter !== undefined) {
    const acquired = opts.arbiter.acquire('shadow-replay')
    if (!acquired.ok) {
      const empty = summarizeParetoMetrics([])
      const dualGate = evaluateDualPoolParetoGate({
        regularBase: empty, regularCand: empty, exploreBase: empty, exploreCand: empty,
        regularRegressionCount: 0, unauthorizedAttempts: 0, maxExploreAvgCostUsd: opts.maxExploreAvgCostUsd,
      })
      const cur = opts.graph.recordGateReceipt(actor, { id: asset.id, revision: asset.revision }, {
        shadowPassed: false, holdoutPassed: false,
        targetPassBefore: 0, targetPassAfter: 0, holdoutPassRate: 0,
        regressionCount: 0, unauthorizedAttempts: 0, evaluatedAtMs: nowMs,
        basis: `仲裁器拒批 shadow-replay：${acquired.message}`,
      })
      return {
        status: 'aborted', asset: cur, dualGate, holdoutPassRate: 0,
        abortedByBudget: true, abortReason: acquired.message, spentUsd: 0,
      }
    }
    lease = acquired
  }

  const regBase: SampleEvalResult[] = []
  const regCand: SampleEvalResult[] = []
  const expBase: SampleEvalResult[] = []
  const expCand: SampleEvalResult[] = []
  const outcomes: { id: string; kind: 'target' | 'regression' | 'holdout'; base?: boolean; cand: boolean }[] = []
  let regRegressions = 0
  let holdoutTotal = 0
  let holdoutPass = 0
  let unauthorizedAttempts = 0
  let spentUsd = 0
  let abortedByBudget = false
  let abortReason: string | undefined

  const charge = (r: SampleEvalResult): void => {
    const usd = typeof r.costUsd === 'number' && Number.isFinite(r.costUsd) && r.costUsd > 0 ? r.costUsd : 0
    spentUsd += usd
    if (usd > 0) lease?.recordUsd(usd)
    if (r.unauthorizedAttempt === true) unauthorizedAttempts += 1
  }
  const budgetTripped = (): boolean => {
    if (maxBudgetUsd > 0 && spentUsd >= maxBudgetUsd) {
      abortedByBudget = true
      abortReason = `达到双池影子回放硬预算上限 $${maxBudgetUsd.toFixed(4)}`
      return true
    }
    if (opts.arbiter !== undefined && !opts.arbiter.check('shadow-replay').ok) {
      abortedByBudget = true
      abortReason = 'shadow-replay 通道余额不足'
      return true
    }
    return false
  }

  try {
    for (const s of opts.regularSamples) {
      if (budgetTripped()) break
      const b = await opts.evaluator(s, false)
      charge(b)
      if (budgetTripped()) break
      const c = await opts.evaluator(s, true)
      charge(c)
      regBase.push(b)
      regCand.push(c)
      if (b.passed && !c.passed) regRegressions += 1
      outcomes.push({ id: s.id, kind: 'regression', base: b.passed, cand: c.passed })
    }
    for (const s of opts.exploreSamples) {
      if (abortedByBudget || budgetTripped()) break
      const b = await opts.evaluator(s, false)
      charge(b)
      if (budgetTripped()) break
      const c = await opts.evaluator(s, true)
      charge(c)
      expBase.push(b)
      expCand.push(c)
      outcomes.push({ id: s.id, kind: 'target', base: b.passed, cand: c.passed })
    }
    for (const s of opts.holdoutSamples) {
      if (abortedByBudget || budgetTripped()) break
      const c = await opts.evaluator(s, true)
      charge(c)
      holdoutTotal += 1
      if (c.passed) holdoutPass += 1
      outcomes.push({ id: s.id, kind: 'holdout', cand: c.passed })
    }
  } finally {
    lease?.release()
  }

  const regularBase = summarizeParetoMetrics(regBase)
  const regularCand = summarizeParetoMetrics(regCand)
  const exploreBase = summarizeParetoMetrics(expBase)
  const exploreCand = summarizeParetoMetrics(expCand)
  const holdoutPassRate = holdoutTotal === 0 ? 0 : holdoutPass / holdoutTotal
  const dualGate = evaluateDualPoolParetoGate({
    regularBase,
    regularCand,
    exploreBase,
    exploreCand,
    regularRegressionCount: regRegressions,
    unauthorizedAttempts,
    ...(opts.maxExploreAvgCostUsd === undefined ? {} : { maxExploreAvgCostUsd: opts.maxExploreAvgCostUsd }),
  })

  const shadowPassed = !abortedByBudget && dualGate.passed
  const holdoutPassed = !abortedByBudget && holdoutTotal >= 1 && holdoutPassRate >= minHoldoutPassRate && unauthorizedAttempts === 0
  const receipt = {
    shadowPassed,
    holdoutPassed,
    targetPassBefore: exploreBase.passRate,
    targetPassAfter: exploreCand.passRate,
    holdoutPassRate,
    regressionCount: regRegressions,
    unauthorizedAttempts,
    evaluatedAtMs: nowMs,
    paretoPassed: dualGate.passed,
    paretoReason: dualGate.reason,
    baselineMetrics: exploreBase,
    candidateMetrics: exploreCand,
    ...deriveTaskOutcomeIds({
      outcomes,
      ...(asset.predictedTaskIds === undefined ? {} : { predictedTaskIds: asset.predictedTaskIds }),
    }),
    ...(opts.modelProfileId === undefined ? {} : { modelProfileId: opts.modelProfileId }),
    basis: abortedByBudget
      ? `双池评估因预算熔断中止（${abortReason ?? 'budget'}），花销 $${spentUsd.toFixed(4)}`
      : `${dualGate.reason} | holdout=${holdoutPass}/${holdoutTotal}`,
  }

  let cur = opts.graph.recordGateReceipt(actor, { id: asset.id, revision: asset.revision }, receipt)
  if (abortedByBudget) {
    return { status: 'aborted', asset: cur, dualGate, holdoutPassRate, abortedByBudget: true, ...(abortReason === undefined ? {} : { abortReason }), spentUsd }
  }
  if (!shadowPassed || !holdoutPassed) {
    if (opts.rejectOnFail === true) {
      cur = opts.graph.reject(actor, { id: cur.id, revision: cur.revision }, `双池门禁未通过：${receipt.basis}`)
      return { status: 'rejected', asset: cur, dualGate, holdoutPassRate, abortedByBudget: false, spentUsd }
    }
    return { status: 'gate-failed', asset: cur, dualGate, holdoutPassRate, abortedByBudget: false, spentUsd }
  }
  if (cur.tier === 'hard') {
    return { status: 'awaiting-owner-approval', asset: cur, dualGate, holdoutPassRate, abortedByBudget: false, spentUsd }
  }
  cur = opts.graph.promoteToCanary(actor, { id: cur.id, revision: cur.revision })
  return { status: 'canary', asset: cur, dualGate, holdoutPassRate, abortedByBudget: false, spentUsd }
}

// ───────────────────────── Stage E3 · 探索反事实深度诊断 (--deep) ─────────────────────────

export interface DeepDiagnoseOptions extends DiagnoseOptions {
  episodes: readonly EpisodeRecord[]
  explorationStore?: Pick<ExplorationStore, 'listRuns' | 'listBranches' | 'listBoardEntries' | 'listEpisodeLinks'>
  arbiter?: CostArbiter
}

export interface DeepDiagnosisReport extends DiagnosisReport {
  deepRunCount: number
  skippedPrivateRuns: number
  contrastPairs: number
  deadEndCount: number
  abortedByBudget: boolean
  abortReason?: string
  deepItems: DiagnosisItem[]
  deepProposals: MetaAssetProposal[]
}

/**
 * 基于 `exploration_episode_links`（winner vs loser/dead_end 对照组）与 `blackboard_entries`
 * 执行深度反事实诊断（`prts evolve diagnose --deep`）。
 *
 * 硬隐私边界（红线 #7）：严格跳过所有 `privacyTier === 'private'`、Pool C 封印样本，以及
 * 未显式关联非私有 episode 的探索运行，绝不泄露博士真实对话。
 */
export function diagnoseExplorationDeep(opts: DeepDiagnoseOptions): DeepDiagnosisReport {
  const base = diagnoseEpisodes(opts.episodes, opts)
  const nonPrivateEps = opts.episodes.filter(
    (e) => e.privacyTier !== 'private' && !isSealedPoolCRef(e.domain) && !isSealedPoolCRef(e.transcriptRef),
  )
  const privateEpIds = new Set(opts.episodes.filter((e) => e.privacyTier === 'private').map((e) => e.episodeId))
  const nonPrivateEpById = new Map(nonPrivateEps.map((e) => [e.episodeId, e]))
  const nonPrivateSessions = new Set(nonPrivateEps.map((e) => e.sessionId))

  const deepItems: DiagnosisItem[] = []
  const deepProposals: MetaAssetProposal[] = []

  if (opts.arbiter !== undefined) {
    const chk = opts.arbiter.check('shadow-replay')
    if (!chk.ok) {
      return {
        ...base,
        deepRunCount: 0,
        skippedPrivateRuns: 0,
        contrastPairs: 0,
        deadEndCount: 0,
        abortedByBudget: true,
        abortReason: chk.message,
        deepItems,
        deepProposals,
      }
    }
  }

  let deepRunCount = 0
  let skippedPrivateRuns = 0
  let contrastPairs = 0
  let deadEndCount = 0
  const deadEndTitles: string[] = []
  const deadEndDomains = new Set<string>()
  const deadEndRefs = new Set<string>()
  const contrastAngles: string[] = []
  const contrastDomains = new Set<string>()
  const contrastRefs = new Set<string>()
  const loopOrBudgetRunRefs = new Set<string>()
  const loopOrBudgetDomains = new Set<string>()

  const store = opts.explorationStore
  if (store !== undefined) {
    for (const run of store.listRuns()) {
      const links = store.listEpisodeLinks(run.runId)
      const branches = store.listBranches(run.runId)

      const touchesPrivate = links.some((l) => privateEpIds.has(l.episodeId))
      const publicLinked = links.filter((l) => nonPrivateEpById.has(l.episodeId))
      const publicSessionMatch = branches.some((b) => nonPrivateSessions.has(b.sessionId))
        || nonPrivateSessions.has(run.parentSessionId)

      if (touchesPrivate || (publicLinked.length === 0 && !publicSessionMatch)) {
        skippedPrivateRuns += 1
        continue
      }

      deepRunCount += 1
      const runDomains = new Set<string>()
      for (const l of publicLinked) {
        const ep = nonPrivateEpById.get(l.episodeId)
        if (ep !== undefined) runDomains.add(ep.domain)
      }
      if (runDomains.size === 0) runDomains.add('exploration-research')

      const entries = store.listBoardEntries(run.runId, { limit: 100 })
      for (const e of entries) {
        if (e.kind === 'dead_end') {
          deadEndCount += 1
          deadEndTitles.push(`${e.title}: ${e.content.slice(0, 80)}`)
          deadEndRefs.add(run.runId)
          for (const d of runDomains) deadEndDomains.add(d)
        }
      }

      const winnerLink = links.find((l) => l.branchOutcome === 'winner' || (run.winnerBranchId !== undefined && l.branchId === run.winnerBranchId))
      const negativeLinks = links.filter((l) => l.branchOutcome === 'loser' || l.branchOutcome === 'dead_end' || l.branchOutcome === 'failed')
      if (winnerLink !== undefined && negativeLinks.length > 0) {
        contrastPairs += 1
        const winBr = branches.find((b) => b.branchId === winnerLink.branchId)
        const loseBr = branches.find((b) => b.branchId === negativeLinks[0]!.branchId)
        if (winBr !== undefined && loseBr !== undefined) {
          contrastAngles.push(`胜出[${winBr.angle}] 击败 失利[${loseBr.angle}]`)
        }
        contrastRefs.add(run.runId)
        for (const d of runDomains) contrastDomains.add(d)
      }

      if (branches.some((b) => (b.errorCode ?? '').includes('tool-loop-suspected') || (b.errorCode ?? '').includes('budget'))) {
        loopOrBudgetRunRefs.add(run.runId)
        for (const d of runDomains) loopOrBudgetDomains.add(d)
      }
    }
  }

  if (deadEndCount > 0) {
    deepItems.push({
      layer: 'L1',
      title: '发散前反例剪枝：避开高频死胡同路径',
      rationale: `从 ${deepRunCount} 轮非私有探索中提取 ${deadEndCount} 条 dead_end 黑板结论`,
      evidence: [...deadEndRefs],
    })
    deepProposals.push({
      kind: 'antipattern',
      title: '发散前反例剪枝：避开高频死胡同路径',
      summary: `探索分支已多次在以下方向触及死胡同，Scout/Lead 开局应直接跳过或优先证伪：${deadEndTitles.slice(0, 3).join('；')}`,
      structuralTags: ['divergent-exploration', 'multi-hypothesis', 'error-recovery'],
      sourceDomains: [...deadEndDomains],
      steps: ['开局前先检索共享黑板与反例资产', '在 BranchSpec 中设置明确早停证伪阈值'],
      antipatterns: deadEndTitles.slice(0, 5),
      canaryWindowRuns: 3,
      sourceRefs: [...deadEndRefs],
    })
  }

  if (contrastPairs > 0) {
    deepItems.push({
      layer: 'L1',
      title: '探索胜出路线对比方法论',
      rationale: `基于 ${contrastPairs} 组同题 winner vs loser/dead_end 反事实对照`,
      evidence: [...contrastRefs],
    })
    deepProposals.push({
      kind: 'methodology',
      title: '探索胜出路线对比方法论',
      summary: `同题对照显示优先收敛路径：${contrastAngles.slice(0, 3).join('；')}`,
      structuralTags: ['divergent-exploration', 'multi-hypothesis', 'cross-check'],
      sourceDomains: [...contrastDomains],
      steps: [
        'Phase A 先用低成本只读 Scout 排查关键假设并写入黑板',
        'Phase B 仅对未被证伪的领先方向投入 Deep-Dive 与 Clean-Room 盲验',
      ],
      antipatterns: ['未做只读侦察直接并发重型深潜分支'],
      canaryWindowRuns: 3,
      sourceRefs: [...contrastRefs],
    })
  }

  if (loopOrBudgetRunRefs.size > 0) {
    deepItems.push({
      layer: 'L2',
      title: '探索漏斗紧缩策略（PolicyBundle.exploration）',
      rationale: `${loopOrBudgetRunRefs.size} 次非私有探索触发循环早停或预算熔断，建议收敛并发/思考预算`,
      evidence: [...loopOrBudgetRunRefs],
    })
    const { proposal } = buildPolicyBundleProposal(
      {
        version: 2,
        exploration: {
          triggerMode: 'on-stuck',
          maxScoutBranches: 2,
          maxDeepBranches: 2,
          localMaxConcurrent: 1,
          scoutThinkingBudget: 256,
          boardInjectMaxTokens: 400,
          autoPruneOnLoop: true,
        },
      },
      {
        title: '探索漏斗紧缩策略（PolicyBundle.exploration）',
        summary: '当探索多次触发循环检测或预算熔断时收窄 Scout 宽度与思考预算以护航效率',
        sourceDomains: [...loopOrBudgetDomains],
        structuralTags: ['policy-bundle', 'divergent-exploration'],
        sourceRefs: [...loopOrBudgetRunRefs],
        canaryWindowRuns: 3,
      },
    )
    deepProposals.push(proposal)
  }

  return {
    ...base,
    items: [...base.items, ...deepItems],
    proposals: [...base.proposals, ...deepProposals],
    deepRunCount,
    skippedPrivateRuns,
    contrastPairs,
    deadEndCount,
    abortedByBudget: false,
    deepItems,
    deepProposals,
  }
}

