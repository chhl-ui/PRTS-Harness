/**
 * Stage E1 · 多分支探索引擎、共享黑板与晋升门禁核心契约（§4.2）。
 *
 * 严格使用可擦除 TypeScript 语法（Node 24 直接执行 `.ts`）。
 */
import type { ReproCapsule, TaskId } from '../ledger/index.ts'
import type { BackgroundActionCard } from '../runtime/background-actors.ts'
import type { WorkerProfileId } from '../runtime/worker-profiles.ts'
import type { WorkerRouteRequest } from '../runtime/worker-routing.ts'

export type ExplorationRole = 'scout' | 'deep' | 'verify'
export type ExplorationStrategy = 'funnel' | 'race'
export type ExplorationPhase = 'scout' | 'deep' | 'converge' | 'done' | 'cancelled' | 'interrupted'
export type BranchStatus = 'queued' | 'running' | 'blocked' | 'interrupted' | 'completed' | 'failed' | 'pruned'
export type BoardEntryKind = 'hypothesis' | 'finding' | 'dead_end' | 'artifact_candidate' | 'question_for_owner'
export type SourceTrust = 'owner' | 'local' | 'external'
export type ExplorationEpisodeOutcome = 'winner' | 'loser' | 'dead_end' | 'pruned' | 'failed' | 'completed'

export interface ExplorationBudgetEnvelope {
  /** 单次探索最多创建分支总数（L0 硬边界：1..8）。 */
  maxBranches: number
  /** 最大并发执行数（L0 硬边界：1..5；本地回环默认 1）。 */
  maxConcurrent: number
  /** 单分支最大回合数（L0 硬边界：1..20）。 */
  maxRoundsPerBranch: number
  /** 本次探索硬费用上限（受父任务与 CostArbiter 共同制约）。 */
  maxTotalCostUsd: number
  /** 整次探索总墙钟上限（ms）。 */
  maxWallMs: number
  /** 单分支执行上限（ms）；缺省由 runner 默认或兼容旧记录回填。 */
  branchTimeoutMs?: number
}

export interface BranchSpec {
  branchId?: string
  role: 'scout' | 'deep'
  /** 可选专才角色蓝图（默认 scout->researcher, deep->analyst）。 */
  profile?: WorkerProfileId
  /** 可选路由偏好（auto / local / cloud）。 */
  route?: WorkerRouteRequest
  /** 互斥探索轴，防止同质化伪发散。 */
  angle: string
  /** 明确证伪条件，满足即写 dead_end 退出。 */
  falsificationCriterion: string
  prompt: string
  contextFiles?: readonly string[]
  /** 仅 role='deep' 且工作区为 git 仓库时可用（Stage E2 实装 worktree）。 */
  isolation?: 'subtask-dir' | 'worktree'
}

export interface BoardEntry {
  seq: number
  entryId: string
  runId: string
  branchId: string
  kind: BoardEntryKind
  title: string
  /** 硬限 500 字符；长内容落 spill 或工作区文件并放进 evidenceRefs。 */
  content: string
  evidenceRefs: readonly string[]
  sourceTrust: SourceTrust
  createdAtMs: number
}

export interface ExplorationRun {
  runId: string
  taskId: TaskId
  parentSessionId: string
  goal: string
  phase: ExplorationPhase
  strategy?: ExplorationStrategy
  budget: ExplorationBudgetEnvelope
  spentUsd: number
  winnerBranchId?: string
  createdAtMs: number
  updatedAtMs: number
}

export interface ExplorationBranch {
  branchId: string
  runId: string
  role: ExplorationRole
  profile?: WorkerProfileId
  requestedRoute?: WorkerRouteRequest
  routeTarget?: 'local' | 'cloud'
  resolvedModel?: string
  repairRound?: number
  sessionId: string
  workDir: string
  worktreePath?: string
  angle: string
  falsificationCriterion: string
  prompt: string
  contextFiles?: readonly string[]
  status: BranchStatus
  actionCard?: BackgroundActionCard
  summary?: string
  errorCode?: string
  createdAtMs: number
  startedAtMs?: number
  finishedAtMs?: number
  updatedAtMs: number
  /** 从入队到被调度器接纳的耗时（不含 GPU/预算资源等待）。 */
  queueWaitMs?: number
  /** 接纳后等待 GPU 与预算资源租约的耗时。 */
  resourceWaitMs?: number
  /** 资源到手后创建隔离目录/会话/worker 的准备耗时。 */
  setupMs?: number
  /** worker 首轮 followup 后到回合收敛/停止的执行耗时。 */
  executionMs?: number
}

export interface ExplorationEpisodeLink {
  episodeId: string
  runId: string
  branchId: string
  branchRole: ExplorationRole
  branchOutcome: ExplorationEpisodeOutcome
  contrastWinnerEpisodeId?: string
  createdAtMs: number
}

export interface RunProgressEvent {
  runId: string
  taskId: TaskId
  phase: ExplorationPhase
  branchCount: number
  completedCount: number
  blockedCount: number
  boardCount: number
  spentUsd: number
  updatedAtMs: number
}

export interface PromotionResult {
  runId: string
  branchId: string
  sourcePath: string
  destPath: string
  evidenceCount: number
  artifactCheck?: {
    ok: boolean
    kind: string
    stats: Record<string, unknown>
  }
  repro?: ReproCapsule
}

/** Phase A Scout 严格只读工具白名单（绝不含写/执行/账本/派生工具）。 */
export const SCOUT_ALLOWED_TOOLS = [
  'read',
  'glob',
  'grep',
  'prts_kb_search',
  'prts_kb_read_chunk',
  'prts_doc_inspect',
  'prts_board_post',
  'prts_board_read',
] as const

export const BOARD_ENTRY_KINDS: readonly BoardEntryKind[] = [
  'hypothesis',
  'finding',
  'dead_end',
  'artifact_candidate',
  'question_for_owner',
] as const

export const BOARD_TITLE_MAX_CHARS = 120
export const BOARD_CONTENT_MAX_CHARS = 500
export const DEFAULT_EXPLORATION_BRANCH_TIMEOUT_MS = 90_000
export const MIN_EXPLORATION_BRANCH_TIMEOUT_MS = 5_000
export const MAX_EXPLORATION_BRANCH_TIMEOUT_MS = 600_000

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.max(min, Math.min(max, Math.round(raw)))
}

function clampFloat(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.max(min, Math.min(max, raw))
}

/** 按 L0 不可变硬边界与父任务预算裁剪探索预算包络。 */
export function clampExplorationBudget(
  raw?: Partial<ExplorationBudgetEnvelope>,
  opts?: { isLocal?: boolean; maxTaskBudgetUsd?: number },
): ExplorationBudgetEnvelope {
  const maxConcCap = opts?.isLocal === true ? 2 : 5
  const defaultConc = opts?.isLocal === true ? 1 : 2
  let maxTotalCostUsd = clampFloat(raw?.maxTotalCostUsd, 0.5, 0.01, 5.0)
  if (
    opts?.maxTaskBudgetUsd !== undefined
    && Number.isFinite(opts.maxTaskBudgetUsd)
    && opts.maxTaskBudgetUsd > 0
  ) {
    maxTotalCostUsd = Math.min(maxTotalCostUsd, opts.maxTaskBudgetUsd)
  }
  return {
    maxBranches: clampInt(raw?.maxBranches, 4, 1, 8),
    maxConcurrent: clampInt(raw?.maxConcurrent, defaultConc, 1, maxConcCap),
    maxRoundsPerBranch: clampInt(raw?.maxRoundsPerBranch, 6, 1, 20),
    maxTotalCostUsd,
    maxWallMs: clampInt(raw?.maxWallMs, 300_000, 5_000, 1_800_000),
    branchTimeoutMs: clampInt(
      raw?.branchTimeoutMs,
      DEFAULT_EXPLORATION_BRANCH_TIMEOUT_MS,
      MIN_EXPLORATION_BRANCH_TIMEOUT_MS,
      MAX_EXPLORATION_BRANCH_TIMEOUT_MS,
    ),
  }
}
