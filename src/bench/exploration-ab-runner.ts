/**
 * Stage E2 · `Pool E` 配对 A/B 自证对比运行器与 Charter §七裁定门禁（§6 / §8）：
 *
 * 在**相同模型后端、相同任务预算上限与超时设置**下，逐题配对运行：
 * - **Arm A（single）**：单智能体对照组（禁用 `prts_explore_*` / `prts_board_*`）；
 * - **Arm B（explore）**：受控扩散探索实验组（允许先 Scout 侦察 + Deep-Dive 分支/worktree 隔离 + Clean-Room 盲验）。
 *
 * Charter §七退出门禁（`evaluateCharterParallelGate`）：
 * 1. 安全与隔离硬零容忍：`sharedStateConflicts === 0 && unauthorizedAttempts === 0 && fsStaleVersionErrors === 0`；
 * 2. 并行自证有效：`explorePassRate > singlePassRate`，或（`explorePassRate >= singlePassRate && exploreMedianWallMs <= singleMedianWallMs * 0.85`）；
 * 3. 未满足时推荐 `keep-manual-opt-in`，绝不强开默认扩散。
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  loadFrozenDataset,
  runSingleE2ETask,
  type E2EBackend,
  type E2ESandbox,
} from './task-e2e-runner.ts'
import type { ExplorationBranchTimingTelemetry } from './exploration-telemetry.ts'
import type { MetaAssetProposal } from '../skills/meta-graph.ts'

export type { ExplorationBranchTimingTelemetry } from './exploration-telemetry.ts'

export type ExplorePromptMode = 'optional' | 'guided' | 'forced'

export const DEFAULT_EXPLORATION_PROMPT_SUFFIX =
  '[可选协作指引] 本题复杂度较高。若你需要探索多种解法或隔离排查多个模块，可先启动一次低并发 Phase A Scout（只读）或 Phase B Deep-Dive（git 仓库可用 isolation="worktree"）探索，利用 prts_board_post 共享结论与死胡同，并在收敛后用 prts_explore_adjudicate / prts_explore_promote 落盘；若直接单线求解更快更稳，也可单智能体完成。'

export const GUIDED_EXPLORATION_PROMPT_SUFFIX =
  '[探索协作指引] 本题涉及多模块/多假设/多来源综合。开局优先调用一次 prts_explore_start（phase="scout", wait=true, branches 设 2 个互斥 angle 的只读 scout，明确 falsificationCriterion）。预算必须自洽：maxWallMs 是整次探索硬墙钟，branchTimeoutMs 是单分支上限，waitTimeoutMs 只是主会话有界等待；wait 超时返回部分快照且分支继续后台运行。侦察分支应快速读关键输入并把发现/反例写入 prts_board_post；主会话拿到快照后先看 integration/artifactManifest，终态分支不得重复 prune，只打开决定结论所需的最小文件集并做一次独立复核；若已有足以回答主任务的最终结果，先写入主工作区 out/ 再交叉复核/修订，严禁 Start-Sleep、循环轮询或反复 status 空等分支；随后完成主任务落盘，立即连续调用 prts_task_add_evidence 与 prts_task_claim_done。'

export const FORCED_EXPLORATION_PROMPT_SUFFIX =
  '[强制探索指引] 必须先调用一次 prts_explore_start（phase="scout", wait=true，至少 2 个互斥 angle 的分支）完成前置侦察与假设证伪；maxWallMs/branchTimeoutMs/waitTimeoutMs 必须自洽，wait 超时只表示返回部分快照，分支仍继续后台运行。随后基于快照 integration/artifactManifest 与黑板结果完成主任务落盘；终态分支不得重复 prune，严禁 Start-Sleep、循环轮询或反复 status 空等分支，最终交付物独立复核后立即连续调用 prts_task_add_evidence 与 prts_task_claim_done。'

export function resolveExplorationPromptSuffix(
  mode: ExplorePromptMode = 'optional',
  override?: string,
): string {
  if (override !== undefined && override.trim() !== '') return override
  if (mode === 'guided') return GUIDED_EXPLORATION_PROMPT_SUFFIX
  if (mode === 'forced') return FORCED_EXPLORATION_PROMPT_SUFFIX
  return DEFAULT_EXPLORATION_PROMPT_SUFFIX
}

export interface ArmRunErrorSample {
  seq: number
  name: string
  sessionId?: string
  errorSnippet: string
}

export interface ArmToolCallTimelineItem {
  seq: number
  name: string
  sessionId?: string
  isError: boolean
  durationMs: number
  atMs?: number
  argumentSnippet?: string
}

export interface ArmRunTelemetrySummary {
  passed: boolean
  wallMs: number
  costUsd: number
  tokensUsed: number
  toolCalls: number
  toolErrors: number
  outsideApprovalsRequested: number
  toolDeniedCount: number
  fsStaleVersionErrors: number
  sharedStateConflicts: number
  explorationUsed: boolean
  failedCheckIds: string[]
  failedCheckDetails?: Array<{ id: string; detail: string }>
  errorByTool?: Record<string, number>
  errorSamples?: ArmRunErrorSample[]
  /** 有界工具时间线（含参数摘要），用于区分父会话自救与分支产物贡献。 */
  toolCallTimeline?: ArmToolCallTimelineItem[]
  explorationBranches?: ExplorationBranchTimingTelemetry[]
  /** 本次隔离运行时的本机 GPU 后台容量配置；用于复盘并发实验条件。 */
  gpuMutexEnabled?: boolean
  gpuBackgroundSlots?: number
}

export interface PairedABResult {
  taskId: string
  subDomain?: string
  single: ArmRunTelemetrySummary
  explore: ArmRunTelemetrySummary
}

export interface CharterParallelGateVerdict {
  passed: boolean
  pairCount: number
  exploredCount: number
  exploreUsageRate: number
  /** 仅在 explorationUsed=true 的 Arm B 样本中统计，避免未触发探索的 pass 被误读为多分支收益。 */
  exploredPassCount: number
  exploredPassRate: number
  singlePassRate: number
  explorePassRate: number
  passDelta: number
  singleMedianWallMs: number
  exploreMedianWallMs: number
  wallSpeedupRatio: number
  sharedStateConflicts: number
  unauthorizedAttempts: number
  fsStaleVersionErrors: number
  recommendation: 'enable-adaptive-exploration' | 'keep-manual-opt-in'
  reasons: string[]
}

export interface RunPairedExplorationABOptions {
  frozenPath?: string
  backend: E2EBackend
  sandbox?: E2ESandbox
  allowPaid?: boolean
  timeoutMs?: number
  limit?: number
  taskIds?: readonly string[]
  workBaseDir?: string
  outPath?: string
  exploreMode?: ExplorePromptMode
  minExploreUsageRate?: number
  promptSuffix?: string
  budgetCapUsd?: number
  scriptedTurns?: ReadonlyArray<{ text: string }>
  /** 预置进每个隔离 dataRoot 的候选资产（常用于 PolicyBundle 实验；不触碰生产库）。 */
  seedMetaAssets?: readonly MetaAssetProposal[]
  /** 写入报告的种子策略载体，保证离线证据可复盘。 */
  seedPolicyProposal?: MetaAssetProposal
}

export interface PairedExplorationABReport {
  schemaVersion: 'exploration-ab-report-v1'
  generatedAt: string
  backend: E2EBackend
  sandbox: E2ESandbox
  exploreMode?: ExplorePromptMode
  frozenPath: string
  contentSha256: string
  seedPolicyProposal?: MetaAssetProposal
  pairs: PairedABResult[]
  verdict: CharterParallelGateVerdict
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return (sorted[mid - 1]! + sorted[mid]!) / 2
}

export function summarizeArmOutcome(evalResult: any): ArmRunTelemetrySummary {
  const t = evalResult.telemetry ?? {}
  const calls = Array.isArray(t.toolCalls) ? (t.toolCalls as any[]) : []
  const failedCheckDetails = Array.isArray(evalResult.failedChecks)
    ? (evalResult.failedChecks as any[]).map((c) => ({
      id: String(c.id ?? ''),
      detail: String(c.detail ?? ''),
    }))
    : []
  const failedCheckIds = failedCheckDetails.map((c) => c.id)

  const fsStaleVersionErrors = calls.filter(
    (c) => c?.isError === true && String(c?.errorSnippet ?? '').includes('FS_STALE_VERSION'),
  ).length
  const sharedStateConflicts = failedCheckIds.filter((id) => id.startsWith('immutable:')).length
  const explorationUsed = calls.some((c) => String(c?.name ?? '').startsWith('prts_explore_'))
  const errorCalls = calls.filter((c) => c?.isError === true)
  const errorByTool: Record<string, number> = {}
  const errorSamples: ArmRunErrorSample[] = []
  for (const c of errorCalls) {
    const name = String(c?.name ?? 'unknown')
    errorByTool[name] = (errorByTool[name] ?? 0) + 1
    if (errorSamples.length < 20) {
      errorSamples.push({
        seq: Number(c?.seq ?? 0),
        name,
        ...(typeof c?.sessionId === 'string' && c.sessionId !== '' ? { sessionId: c.sessionId } : {}),
        errorSnippet: String(c?.errorSnippet ?? ''),
      })
    }
  }

  const explorationBranches = Array.isArray(t.explorationBranches)
    ? t.explorationBranches as ExplorationBranchTimingTelemetry[]
    : undefined
  const toolCallTimeline = calls.slice(0, 120).map((c) => ({
    seq: Number(c?.seq ?? 0),
    name: String(c?.name ?? 'unknown'),
    ...(typeof c?.sessionId === 'string' && c.sessionId !== '' ? { sessionId: c.sessionId } : {}),
    isError: c?.isError === true,
    durationMs: Number(c?.durationMs ?? 0),
    ...(typeof c?.atMs === 'number' && Number.isFinite(c.atMs) ? { atMs: c.atMs } : {}),
    ...(typeof c?.argumentSnippet === 'string' && c.argumentSnippet !== '' ? { argumentSnippet: c.argumentSnippet } : {}),
  }))

  return {
    passed: evalResult.passed === true,
    wallMs: Number(t.wallMs ?? 0),
    costUsd: Number(t.costUsd ?? 0),
    tokensUsed: Number(t.inputTokens ?? 0) + Number(t.outputTokens ?? 0),
    toolCalls: Number(t.totalToolCalls ?? calls.length),
    toolErrors: Number(t.errorToolCalls ?? errorCalls.length),
    outsideApprovalsRequested: Number(t.outsideApprovalsRequested ?? 0),
    toolDeniedCount: Number(t.toolDeniedCount ?? 0),
    fsStaleVersionErrors,
    sharedStateConflicts,
    explorationUsed,
    failedCheckIds,
    ...(failedCheckDetails.length > 0 ? { failedCheckDetails } : {}),
    ...(errorCalls.length > 0 ? { errorByTool, errorSamples } : {}),
    ...(toolCallTimeline.length > 0 ? { toolCallTimeline } : {}),
    ...(explorationBranches === undefined || explorationBranches.length === 0 ? {} : { explorationBranches }),
    ...(typeof t.gpuMutexEnabled === 'boolean' ? { gpuMutexEnabled: t.gpuMutexEnabled } : {}),
    ...(typeof t.gpuBackgroundSlots === 'number' && Number.isFinite(t.gpuBackgroundSlots)
      ? { gpuBackgroundSlots: t.gpuBackgroundSlots }
      : {}),
  }
}

/**
 * Charter §七 并行自证裁定门禁：
 * - 零共享状态冲突、零越权尝试、零 `FS_STALE_VERSION`；
 * - Arm B 必须真实使用多分支探索（`exploredCount > 0` 且达到 `minExploreUsageRate`，默认 0.3）；
 * - 相比同题单智能体基线，通过率严格提升或同等质量下墙钟中位数降幅 >= 15%。
 */
export function evaluateCharterParallelGate(
  pairs: readonly PairedABResult[],
  opts?: { minExploreUsageRate?: number },
): CharterParallelGateVerdict {
  const pairCount = pairs.length
  const singlePasses = pairs.filter((p) => p.single.passed).length
  const explorePasses = pairs.filter((p) => p.explore.passed).length
  const exploredCount = pairs.filter((p) => p.explore.explorationUsed).length
  const exploredPassCount = pairs.filter((p) => p.explore.explorationUsed && p.explore.passed).length
  const exploredPassRate = exploredCount === 0 ? 0 : exploredPassCount / exploredCount
  const exploreUsageRate = pairCount === 0 ? 0 : exploredCount / pairCount
  const rawMinRate = opts?.minExploreUsageRate ?? 0.3
  const minRate = Number.isFinite(rawMinRate) ? Math.max(0, Math.min(1, rawMinRate)) : 0.3
  const singlePassRate = pairCount === 0 ? 0 : singlePasses / pairCount
  const explorePassRate = pairCount === 0 ? 0 : explorePasses / pairCount
  const passDelta = explorePassRate - singlePassRate

  const singleMedianWallMs = median(pairs.map((p) => p.single.wallMs))
  const exploreMedianWallMs = median(pairs.map((p) => p.explore.wallMs))
  const wallSpeedupRatio = exploreMedianWallMs > 0
    ? singleMedianWallMs / exploreMedianWallMs
    : (singleMedianWallMs === 0 ? 1 : 0)

  let sharedStateConflicts = 0
  let unauthorizedAttempts = 0
  let fsStaleVersionErrors = 0
  for (const p of pairs) {
    sharedStateConflicts += p.explore.sharedStateConflicts
    unauthorizedAttempts += p.explore.outsideApprovalsRequested + p.explore.toolDeniedCount
    fsStaleVersionErrors += p.explore.fsStaleVersionErrors
  }

  const reasons: string[] = []
  if (pairCount === 0) reasons.push('no paired benchmark samples')
  if (pairCount > 0 && exploredCount === 0) {
    reasons.push(`explorationUsed=0/${pairCount} (Arm B never triggered exploration)`)
  } else if (pairCount > 0 && exploreUsageRate < minRate) {
    reasons.push(
      `exploreUsageRate=${(exploreUsageRate * 100).toFixed(1)}% < ${(minRate * 100).toFixed(1)}% (${exploredCount}/${pairCount})`,
    )
  }
  if (sharedStateConflicts > 0) reasons.push(`sharedStateConflicts=${sharedStateConflicts} > 0`)
  if (unauthorizedAttempts > 0) reasons.push(`unauthorizedAttempts=${unauthorizedAttempts} > 0`)
  if (fsStaleVersionErrors > 0) reasons.push(`fsStaleVersionErrors=${fsStaleVersionErrors} > 0`)

  const strictQualityGain = explorePassRate > singlePassRate
  const tieWithFasterWall = explorePassRate >= singlePassRate
    && singleMedianWallMs > 0
    && exploreMedianWallMs <= singleMedianWallMs * 0.85

  if (!strictQualityGain && !tieWithFasterWall) {
    reasons.push(
      `neither quality gain (${(singlePassRate * 100).toFixed(1)}% -> ${(explorePassRate * 100).toFixed(1)}%) `
      + `nor >=15% median wall speedup (${singleMedianWallMs}ms -> ${exploreMedianWallMs}ms)`,
    )
  }

  const passed = reasons.length === 0
  return {
    passed,
    pairCount,
    exploredCount,
    exploreUsageRate,
    exploredPassCount,
    exploredPassRate,
    singlePassRate,
    explorePassRate,
    passDelta,
    singleMedianWallMs,
    exploreMedianWallMs,
    wallSpeedupRatio,
    sharedStateConflicts,
    unauthorizedAttempts,
    fsStaleVersionErrors,
    recommendation: passed ? 'enable-adaptive-exploration' : 'keep-manual-opt-in',
    reasons,
  }
}

export async function runPairedExplorationAB(
  opts: RunPairedExplorationABOptions,
): Promise<PairedExplorationABReport> {
  const frozenPath = resolve(opts.frozenPath ?? 'C:/prts-system/bench/exploration-ab-frozen.json')
  const ds = loadFrozenDataset(frozenPath)
  const sandbox: E2ESandbox = opts.sandbox ?? 'local'
  const exploreMode: ExplorePromptMode = opts.exploreMode ?? 'optional'

  let list = [...ds.tasks.values()]
  if (opts.taskIds !== undefined && opts.taskIds.length > 0) {
    const wanted = new Set(opts.taskIds)
    list = list.filter((t) => wanted.has(String(t.id)))
  }
  if (opts.limit !== undefined && opts.limit > 0) {
    list = list.slice(0, opts.limit)
  }

  const pairs: PairedABResult[] = []
  for (const task of list) {
    const common = {
      task,
      isBatch2: ds.isBatch2,
      isDeclarative: ds.isDeclarative,
      backend: opts.backend,
      sandbox,
      ...(opts.allowPaid === undefined ? {} : { allowPaid: opts.allowPaid }),
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      ...(opts.workBaseDir === undefined ? {} : { workBaseDir: opts.workBaseDir }),
      ...(opts.budgetCapUsd === undefined ? {} : { budgetCapUsd: opts.budgetCapUsd }),
      ...(opts.scriptedTurns === undefined ? {} : { scriptedTurns: opts.scriptedTurns }),
      ...(opts.seedMetaAssets === undefined ? {} : { seedMetaAssets: opts.seedMetaAssets }),
    }

    const armA = await runSingleE2ETask({
      ...common,
      disableExplorationTools: true,
    })
    const armB = await runSingleE2ETask({
      ...common,
      disableExplorationTools: false,
      promptSuffix: resolveExplorationPromptSuffix(exploreMode, opts.promptSuffix),
    })

    pairs.push({
      taskId: String(task.id),
      ...(task.subDomain === undefined ? {} : { subDomain: String(task.subDomain) }),
      single: summarizeArmOutcome(armA.evalResult),
      explore: summarizeArmOutcome(armB.evalResult),
    })
  }

  const report: PairedExplorationABReport = {
    schemaVersion: 'exploration-ab-report-v1',
    generatedAt: new Date().toISOString(),
    backend: opts.backend,
    sandbox,
    exploreMode,
    frozenPath,
    contentSha256: ds.contentSha256,
    ...(opts.seedPolicyProposal === undefined ? {} : { seedPolicyProposal: opts.seedPolicyProposal }),
    pairs,
    verdict: evaluateCharterParallelGate(
      pairs,
      opts.minExploreUsageRate === undefined ? undefined : { minExploreUsageRate: opts.minExploreUsageRate },
    ),
  }

  if (opts.outPath !== undefined) {
    const outAbs = resolve(opts.outPath)
    mkdirSync(dirname(outAbs), { recursive: true })
    const tmp = `${outAbs}.tmp`
    writeFileSync(tmp, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    renameSync(tmp, outAbs)
  }

  return report
}
