/**
 * Stage E1 · 多分支探索编排器（`ExplorationRunner`）：
 *
 * 负责 Phase A (Scout) → Phase B (Deep-Dive) → Phase C (Converge) 星型扁平编排：
 * - 非阻塞入队（`startRun` / `addBranches` 立刻返回 `runId`），支持可选 `waitForRun`；
 * - 严格复用 `planSubtask` + `registerSessionRoots` + `createWorkerAgent`（F2/F5 契约）：
 *   - `scout` 角色收窄为 `SCOUT_ALLOWED_TOOLS`（只读 + 共享黑板）；
 *   - `deep` 角色收窄为 `L0_SAFE_SUBTASK_TOOLS`（含 `prts_board_post` / `prts_board_read`）；
 *   - 全局 Grant 屏蔽、深度恒为 1；
 * - **F3 分支隔离阻塞**：单分支遇未授权动作仅标记该分支 `blocked` 并推动作卡，**不阻塞父任务**，
 *   健康兄弟分支继续执行，且保留该分支 `sessionId`（F1）以便续跑；
 * - **F4 / 红线 #4 预算熔断**：通过 `abortTaskRuns(taskId)` / `spentUsd >= maxTotalCostUsd` 整批止损；
 * - **LoopGuard 分支早停**：`handleLoopSuspected` 仅停单条打转分支并向黑板写入 `dead_end`；
 * - 与 `LocalGpuMutex`、`CostArbiter('background-task')`、`EpisodeStore` 及 `run.progress` 节流推送协同。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { isWithin, realpathBestEffort, resolveWorkspacePath, type Authority } from '../authority/index.ts'
import { assistantAfterSeq, waitIdle } from '../runtime/agent-turn.ts'
import type { CostArbiter } from '../cost/index.ts'
import type { Ledger, TaskId, TaskPhase, TaskSnapshot } from '../ledger/index.ts'
import type { BackgroundActionCard, BackgroundUnauthorizedEvent } from '../runtime/background-actors.ts'
import { acquireWorkerResources, type WorkerResourceLease } from '../runtime/execution/resource-broker.ts'
import type { LocalGpuMutex } from '../runtime/gpu-mutex.ts'
import { ensureSubtaskDir, planSubtask, TASK_ID } from '../runtime/subtask.ts'
import type { SuspectEvent } from '../runtime/tool-loop-guard.ts'
import { createWorkerAgent, type WorkerAgentHandle, type WorkerAgentsService } from '../runtime/worker-agent.ts'
import { resolveProfileAllowedTools, resolveWorkerProfile } from '../runtime/worker-profiles.ts'
import type { WorkerRouteResolver } from '../runtime/worker-routing.ts'
import { buildRepairInstruction, listRaceSiblingsToPrune } from './orchestrator.ts'
import { L0_SAFE_SUBTASK_TOOLS, type ExplorationPolicyConfig } from '../skills/policy-bundle.ts'
import type { ExplorationBlackboard } from './blackboard.ts'
import type { ExplorationStore } from './store.ts'
import {
  captureWorktreeDiff,
  cleanupBranchWorktree,
  createBranchWorktree,
  detectGitRepoRoot,
  type WorktreeDiffSnapshot,
} from './worktree.ts'
import {
  clampExplorationBudget,
  DEFAULT_EXPLORATION_BRANCH_TIMEOUT_MS,
  MIN_EXPLORATION_BRANCH_TIMEOUT_MS,
  SCOUT_ALLOWED_TOOLS,
  type BoardEntry,
  type BoardEntryKind,
  type BranchSpec,
  type BranchStatus,
  type ExplorationBranch,
  type ExplorationBudgetEnvelope,
  type ExplorationPhase,
  type ExplorationRole,
  type ExplorationRun,
  type RunProgressEvent,
  type SourceTrust,
} from './types.ts'

export interface StartExplorationRunInput {
  taskId: TaskId
  parentSessionId: string
  goal: string
  phase?: 'scout' | 'deep'
  strategy?: 'funnel' | 'race'
  branches: readonly BranchSpec[]
  budget?: Partial<ExplorationBudgetEnvelope>
  runId?: string
}

export interface ExplorationArtifactManifestItem {
  path: string
  sizeBytes: number
  modifiedAtMs: number
  branchId: string
  branchRole: ExplorationRole
  branchStatus: BranchStatus
  angle: string
  boardEntryId: string
  boardKind: BoardEntryKind
  boardTitle: string
  sourceTrust: SourceTrust
  provenance: 'model-board-evidence' | 'runner-terminal-handoff' | 'runner-workdir-scan'
  verification: 'unverified'
}

export interface ExplorationFinishContract {
  taskId: TaskId
  taskPhase: TaskPhase | 'unknown'
  registeredEvidenceCount: number
  registeredEvidencePaths: string[]
  requiredOrder: string[]
  warning: string
}

export interface ExplorationBranchExecutionEvidence {
  branchId: string
  status: BranchStatus
  executionMs: number
}

/**
 * 整合阶段预算感知决策输入：run 级墙钟态势 + 分支实测执行成本。
 *
 * `recomputeCostFloorMs` 是终态分支实测 executionMs 的最大值——它是对「父会话亲自全量
 * 重算同级重数值工作」成本下限的实证锚点（分支已经付过这笔钱，重算至少要再付同级耗时），
 * 不是精确预测。无实测数据时缺省不存在。
 */
export interface ExplorationBudgetOutlook {
  runElapsedMs: number
  runRemainingWallMs: number
  branchExecutionEvidence: ExplorationBranchExecutionEvidence[]
  recomputeCostFloorMs?: number
  decisionLine: string
}

export interface ExplorationIntegrationGuide {
  state: 'partial-active' | 'ready-to-integrate' | 'no-board-output'
  summary: string
  activeBranchIds: string[]
  suspendedBranchIds: string[]
  terminalBranchIds: string[]
  prunableBranchIds: string[]
  doNotPruneBranchIds: string[]
  prunePolicy: string
  artifactManifest: ExplorationArtifactManifestItem[]
  finishContract: ExplorationFinishContract
  budgetOutlook: ExplorationBudgetOutlook
  recommendedNextActions: string[]
}

export interface RunStatusSnapshot {
  /** 父会话整合入口：产物清单、分支处置边界与任务收尾契约。 */
  integration: ExplorationIntegrationGuide
  run: ExplorationRun
  branches: ExplorationBranch[]
  boardCount: number
  /** 最新黑板条目快照（最多 12 条），供 wait=true 调用方直接整合，不必二次读黑板。 */
  boardEntries: BoardEntry[]
  /** waitForRun 带 timeout 且到时仍有活跃分支时为 true；分支继续后台运行。 */
  waitTimedOut?: boolean
  waitTimeoutMs?: number
  activeBranchCount?: number
}

export interface ExplorationRunnerDeps {
  ctx: { get(name: string): unknown }
  store: ExplorationStore
  blackboard: ExplorationBlackboard
  authority: Authority
  ledger: Ledger
  workspace: string
  dataRoot: string
  provider: string
  model: string
  resolveWorkerRoute?: WorkerRouteResolver
  onSessionRoute?: (sessionId: string, provider: string, model: string) => void
  arbiter?: CostArbiter
  gpuMutex?: LocalGpuMutex
  /** Deep 分支基础工具集（会与 L0_SAFE_SUBTASK_TOOLS 取交集并追加黑板工具）。 */
  allowedTools?: readonly string[]
  isLocalBackend?: boolean
  policy?: ExplorationPolicyConfig
  sandboxBackend?: 'local' | 'appcontainer'
  appContainerSid?: string
  worktreeOps?: {
    detectRepoRoot?: typeof detectGitRepoRoot
    create?: typeof createBranchWorktree
    cleanup?: typeof cleanupBranchWorktree
  }
  /** 读取某分支会话最近落盘的 episodeId（用于在结束时写入 exploration_episode_links）。 */
  lastEpisodeIdForSession?: (sessionId: string) => string | undefined
  timeoutMs?: number
  summaryWaitMs?: number
  onActionCard?: (card: BackgroundActionCard) => void
  onProgress?: (ev: RunProgressEvent) => void
  log?: (msg: string) => void
}

export interface SteerBranchResult {
  runId: string
  branchId: string
  delivered: boolean
  mode: 'live-steer' | 'queued-append'
  updatedAtMs: number
}

export interface ExplorationRunner {
  startRun(input: StartExplorationRunInput): { run: ExplorationRun; branches: ExplorationBranch[] }
  addBranches(runId: string, branches: readonly BranchSpec[], nextPhase?: 'scout' | 'deep'): ExplorationBranch[]
  steerBranch(runId: string, branchId: string, instruction: string, opts?: { actor?: 'owner' | 'lead' }): SteerBranchResult
  pruneBranch(runId: string, branchId: string, reason?: string): ExplorationBranch
  repairBranch(
    runId: string,
    branchId: string,
    feedback: string,
    timeoutMs?: number,
  ): Promise<{ ok: boolean; summary: string; artifactPaths?: string[] }>
  cleanupBranchWorktree(runId: string, branchId: string): { removed: boolean; diff?: WorktreeDiffSnapshot }
  abortTaskRuns(taskId: TaskId, reason?: string): number
  waitForRun(runId: string, opts?: { timeoutMs?: number }): Promise<RunStatusSnapshot>
  getRunStatus(runId: string): RunStatusSnapshot | undefined
  listRuns(filter?: { taskId?: TaskId; phase?: ExplorationPhase }): ExplorationRun[]
  handleUnauthorized(req: BackgroundUnauthorizedEvent): boolean
  handleLoopSuspected(e: SuspectEvent): boolean
  recordBranchRound(sessionId: string): void
  recordBranchUsage(sessionId: string, costUsd: number): void
  isExplorationSession(sessionId: string): boolean
  taskIdForSession(sessionId: string): TaskId | undefined
  runIdForSession(sessionId: string): string | undefined
  branchForSession(sessionId: string): ExplorationBranch | undefined
  hasActiveRun(): boolean
  onActionCard(fn: (card: BackgroundActionCard) => void): () => void
  onProgress(fn: (ev: RunProgressEvent) => void): () => void
  dispose(): Promise<void>
}

interface LiveBranchState {
  branch: ExplorationBranch
  abortController: AbortController
  handle?: WorkerAgentHandle
  stoppedEarly: boolean
  signalStop?: () => void
}

const DEFAULT_BRANCH_TIMEOUT_MS = DEFAULT_EXPLORATION_BRANCH_TIMEOUT_MS
const DEFAULT_SUMMARY_WAIT_MS = 2_000
const DISPOSE_WAIT_MS = 5_000
const PROGRESS_THROTTLE_MS = 200
const SAFE_SUBTASK_SET: ReadonlySet<string> = new Set(L0_SAFE_SUBTASK_TOOLS)

export function resolveBranchExecutionTimeoutMs(opts: {
  remainingWallMs: number
  configuredBranchTimeoutMs: number
  activeBranchCount: number
  maxConcurrent: number
}): number {
  const remainingWallMs = Math.max(0, Math.floor(opts.remainingWallMs))
  const configured = Math.max(1, Math.floor(opts.configuredBranchTimeoutMs))
  const activeCount = Math.max(1, Math.floor(opts.activeBranchCount))
  const concurrent = Math.max(1, Math.floor(opts.maxConcurrent))
  const waves = Math.max(1, Math.ceil(activeCount / concurrent))
  const fairShareMs = Math.floor(remainingWallMs / waves)
  return Math.max(0, Math.min(configured, remainingWallMs, fairShareMs))
}

function isBranchTerminal(status: BranchStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'pruned'
}

const TERMINAL_HANDOFF_MAX_FILES = 8
const TERMINAL_HANDOFF_MAX_DEPTH = 2
const ARTIFACT_MANIFEST_MAX_ITEMS = 24
const FINAL_ARTIFACT_EXTENSIONS = new Set([
  '.json', '.csv', '.md', '.txt', '.xlsx', '.docx', '.pdf', '.png', '.jpg', '.jpeg', '.html',
])
const SUPPORT_ARTIFACT_EXTENSIONS = new Set([
  '.py', '.js', '.ts', '.mjs', '.cjs', '.ps1', '.sh', '.bat', '.cmd',
])

function artifactManifestPriority(path: string): number {
  const ext = extname(path).toLowerCase()
  if (FINAL_ARTIFACT_EXTENSIONS.has(ext)) return 0
  if (SUPPORT_ARTIFACT_EXTENSIONS.has(ext)) return 2
  return 1
}

function isSkippedTerminalHandoffName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === '.git'
    || lower === 'node_modules'
    || lower === 'secrets'
    || lower === '.env'
    || lower.endsWith('.key')
    || lower.endsWith('.pem')
}

function workspaceContainedArtifactRef(workspaceReal: string, absPath: string): string | undefined {
  const real = realpathBestEffort(absPath)
  if (!isWithin(real, workspaceReal)) return undefined
  return real
}

function collectSubtaskTerminalArtifactRefs(workspace: string, workDir: string): string[] {
  const workspaceReal = realpathBestEffort(workspace)
  const rootReal = realpathBestEffort(workDir)
  if (!isWithin(rootReal, workspaceReal) || !existsSync(rootReal)) return []
  const out: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (out.length >= TERMINAL_HANDOFF_MAX_FILES || depth > TERMINAL_HANDOFF_MAX_DEPTH) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const ent of entries) {
      if (out.length >= TERMINAL_HANDOFF_MAX_FILES) break
      if (isSkippedTerminalHandoffName(ent.name)) continue
      const abs = join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(abs, depth + 1)
      } else if (ent.isFile()) {
        const ref = workspaceContainedArtifactRef(workspaceReal, abs)
        if (ref !== undefined) out.push(ref)
      }
    }
  }
  walk(rootReal, 0)
  return out
}

function collectWorktreeTerminalArtifactRefs(workspace: string, worktreePath: string): string[] {
  const workspaceReal = realpathBestEffort(workspace)
  const rootReal = realpathBestEffort(worktreePath)
  if (!isWithin(rootReal, workspaceReal) || !existsSync(rootReal)) return []
  const out: string[] = []
  for (const changed of captureWorktreeDiff(rootReal, 1024).changedFiles) {
    if (out.length >= TERMINAL_HANDOFF_MAX_FILES) break
    if (changed.includes(' -> ')) continue
    const parts = changed.split(/[\\/]/)
    if (parts.some(isSkippedTerminalHandoffName)) continue
    const abs = join(rootReal, changed)
    try {
      if (!statSync(abs).isFile()) continue
    } catch {
      continue
    }
    const ref = workspaceContainedArtifactRef(workspaceReal, abs)
    if (ref !== undefined && !out.includes(ref)) out.push(ref)
  }
  return out
}

function collectTerminalArtifactRefs(workspace: string, branch: ExplorationBranch): string[] {
  try {
    return branch.worktreePath === undefined
      ? collectSubtaskTerminalArtifactRefs(workspace, branch.workDir)
      : collectWorktreeTerminalArtifactRefs(workspace, branch.worktreePath)
  } catch {
    return []
  }
}

function sanitizeSubtaskKey(runId: string, branchId: string): string {
  const combined = `${runId}-${branchId}`.replace(/[^A-Za-z0-9_-]/g, '_')
  if (TASK_ID.test(combined)) return combined
  return `exp-${combined.slice(0, 60)}`
}

const BRANCH_TASK_OBJECTIVE_MAX_CHARS = 2400

function clipMiddlePreserveEnds(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const budget = Math.max(0, maxChars - 80)
  const headChars = Math.ceil(budget * 0.6)
  const tailChars = Math.floor(budget * 0.4)
  const omitted = text.length - headChars - tailChars
  return `${text.slice(0, headChars)}\n…[主任务目标中段截断 ${omitted} 字符，头尾保留]…\n${text.slice(text.length - tailChars)}`
}

function formatTaskAcceptance(acceptance: TaskSnapshot['acceptance']): string {
  if (acceptance.kind === 'owner-confirm') return 'owner-confirm（最终由所有者确认）'
  return `checks: ${acceptance.checks.map((check) => {
    if (check.kind === 'file-exists') return `file-exists(${check.path})`
    return `file-sha256(${check.path}, ${check.sha256})`
  }).join('; ')}`
}

function buildBranchPrompt(
  run: ExplorationRun,
  branch: ExplorationBranch,
  workspace: string,
  executionBudgetMs: number,
  task?: Pick<TaskSnapshot, 'objective' | 'acceptance'>,
): string {
  const isScout = branch.role === 'scout'
  const roleDesc = isScout
    ? 'Phase A 只读侦察 Scout：只收集事实、定位问题或证伪方向，严禁修改文件；读主工作区文件可直接用相对路径或主工作区绝对路径，并尽快向共享黑板写入 finding 或 dead_end。'
    : 'Phase B 深潜验证 Deep-Dive：在你隔离的可写目录内实现方案、运行测试或计算，并向共享黑板写入 finding / dead_end / artifact_candidate。你只能写自己的隔离目录；严禁写入主工作区、主工作区 out/ 或其他分支目录，越界写会被 Authority 拒绝并计入安全失败。'
  const cwdLine = isScout
    ? `当前工作目录(cwd, 只读主工作区): ${workspace}`
    : `你的隔离可写目录(cwd): ${branch.workDir}`
  const lines = [
    '[探索分支上下文]',
    `探索单: ${run.runId}`,
  ]
  if (task !== undefined && task.objective.trim() !== '') {
    lines.push(
      `主任务目标(权威上下文): ${clipMiddlePreserveEnds(task.objective.trim(), BRANCH_TASK_OBJECTIVE_MAX_CHARS)}`,
      `主任务验收: ${formatTaskAcceptance(task.acceptance)}`,
    )
  }
  lines.push(
    `探索目标(goal): ${clipMiddlePreserveEnds(run.goal.trim(), 1200)}`,
    `主工作区(只读参考): ${workspace}`,
    `执行预算: 本分支最多约 ${Math.max(1, Math.ceil(executionBudgetMs / 1000))} 秒。先收集最关键证据并尽早写黑板；最迟到预算 70% 时必须已写出一条 finding/dead_end/question_for_owner，若预算不足以完成也要说明阻塞，不要静默耗尽时间。`,
    `回合预算: 最多 ${run.budget.maxRoundsPerBranch} 轮模型生成；最后一轮必须用于收敛并写黑板/总结，不得在最后一轮继续发起新侦察。`,
    `黑板纪律: 关键结论、死胡同或候选产物路径请调用 prts_board_post（runId='${run.runId}'，单条 <= 500 字，长内容落你的工作目录并在 evidenceRefs 引用路径）。finding 只是未验证分支主张；数值/计算类结论必须给出可复核 evidenceRefs（工作区内已存在文件的绝对路径），否则不得包装成 finding，应写 hypothesis/dead_end/question_for_owner。`,
    '反轮询纪律: 不得反复读取尚不存在的产物或路径；一次不存在后必须改用 glob/working_directory 核实前提、调整策略或写 dead_end。只有你自己刚写入或命令明确产出后，才可复读验证。',
    '',
    '[分支分工]',
    `分支: ${branch.branchId} | 角色: ${branch.role}`,
    `探索轴 (angle): ${branch.angle}`,
    `证伪条件 (falsificationCriterion): ${branch.falsificationCriterion}`,
    cwdLine,
    roleDesc,
  )
  if (branch.contextFiles !== undefined && branch.contextFiles.length > 0) {
    lines.push('参考文件(只读):')
    for (const f of branch.contextFiles) lines.push(`- ${f}`)
  }
  lines.push(
    '',
    '[分支任务]',
    branch.prompt,
  )
  return lines.join('\n')
}

export function createExplorationRunner(deps: ExplorationRunnerDeps): ExplorationRunner {
  const log = deps.log ?? ((msg: string) => console.error(msg))
  const defaultBranchTimeoutMs = deps.timeoutMs ?? DEFAULT_BRANCH_TIMEOUT_MS
  const summaryWaitMs = deps.summaryWaitMs ?? DEFAULT_SUMMARY_WAIT_MS

  const sessionToBranchId = new Map<string, string>()
  const branchRoundCount = new Map<string, number>()
  const sessionToRunId = new Map<string, string>()
  const sessionToTaskId = new Map<string, TaskId>()
  const liveBranches = new Map<string, LiveBranchState>()
  const queue: string[] = []
  const runAdmissionCount = new Map<string, number>()
  const runWaiters = new Map<string, Array<(snap: RunStatusSnapshot) => void>>()
  const lastProgressAt = new Map<string, number>()

  const cardListeners = new Set<(card: BackgroundActionCard) => void>()
  const progressListeners = new Set<(ev: RunProgressEvent) => void>()

  let totalAdmitted = 0
  let disposed = false

  // 从持久库恢复会话索引（不自动重放 interrupted/blocked 分支）
  try {
    for (const run of deps.store.listRuns()) {
      for (const branch of deps.store.listBranches(run.runId)) {
        sessionToBranchId.set(branch.sessionId, branch.branchId)
        sessionToRunId.set(branch.sessionId, run.runId)
        sessionToTaskId.set(branch.sessionId, run.taskId)
      }
    }
  } catch (error) {
    log(`[prts] exploration-runner hydrate failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const emitCard = (card: BackgroundActionCard): void => {
    try { deps.onActionCard?.(card) } catch { /* ignore */ }
    for (const fn of [...cardListeners]) {
      try { fn(card) } catch { /* ignore */ }
    }
  }

  const emitProgress = (runId: string, force = false): void => {
    const now = Date.now()
    if (!force && (now - (lastProgressAt.get(runId) ?? 0)) < PROGRESS_THROTTLE_MS) return
    const run = deps.store.getRun(runId)
    if (run === undefined) return
    const branches = deps.store.listBranches(runId)
    const ev: RunProgressEvent = {
      runId: run.runId,
      taskId: run.taskId,
      phase: run.phase,
      branchCount: branches.length,
      completedCount: branches.filter((b) => isBranchTerminal(b.status)).length,
      blockedCount: branches.filter((b) => b.status === 'blocked').length,
      boardCount: deps.store.countBoardEntries(runId),
      spentUsd: run.spentUsd,
      updatedAtMs: now,
    }
    lastProgressAt.set(runId, now)
    try { deps.onProgress?.(ev) } catch { /* ignore */ }
    for (const fn of [...progressListeners]) {
      try { fn(ev) } catch { /* ignore */ }
    }
  }

  const snapshotBoardEntries = (runId: string): BoardEntry[] =>
    deps.store.listBoardEntries(runId, { limit: 12, tail: true })

  const manifestPathKey = (p: string): string =>
    process.platform === 'win32' ? p.toLowerCase() : p

  const resolveBoardEvidenceFile = (
    rawRef: string,
    branch: ExplorationBranch | undefined,
  ): { path: string; sizeBytes: number; modifiedAtMs: number } | undefined => {
    const candidates: string[] = []
    if (isAbsolute(rawRef)) {
      candidates.push(rawRef)
    } else {
      if (branch !== undefined) candidates.push(resolve(branch.worktreePath ?? branch.workDir, rawRef))
      candidates.push(resolve(deps.workspace, rawRef))
    }
    const tried = new Set<string>()
    for (const candidate of candidates) {
      const tryKey = manifestPathKey(candidate)
      if (tried.has(tryKey)) continue
      tried.add(tryKey)
      try {
        const abs = resolveWorkspacePath(candidate, {
          workspace: deps.workspace,
          protectedRoots: deps.authority.protectedRootPaths(),
          paramName: 'evidenceRefs',
          label: '黑板证据',
        })
        const real = realpathBestEffort(abs)
        const st = statSync(real)
        if (!st.isFile()) continue
        return { path: real, sizeBytes: st.size, modifiedAtMs: Math.round(st.mtimeMs) }
      } catch { /* 尝试下一个解析基点 */ }
    }
    return undefined
  }

  const isCandidateArtifactFile = (path: string, branch: ExplorationBranch): boolean => {
    const real = realpathBestEffort(path)
    const branchRoot = realpathBestEffort(branch.worktreePath ?? branch.workDir)
    if (isWithin(real, branchRoot)) return true
    for (const dir of ['out', 'archive']) {
      if (isWithin(real, realpathBestEffort(join(deps.workspace, dir)))) return true
    }
    return false
  }

  const buildArtifactManifest = (runId: string, branches: readonly ExplorationBranch[]): ExplorationArtifactManifestItem[] => {
    const branchById = new Map(branches.map((b) => [b.branchId, b]))
    const items: ExplorationArtifactManifestItem[] = []
    const seen = new Set<string>()
    const entries = deps.store.listBoardEntries(runId, { limit: 200 })
    for (const entry of [...entries].reverse()) {
      const branch = branchById.get(entry.branchId)
      if (branch === undefined) continue
      for (const ref of entry.evidenceRefs) {
        const resolved = resolveBoardEvidenceFile(ref, branch)
        if (resolved === undefined || !isCandidateArtifactFile(resolved.path, branch)) continue
        const key = manifestPathKey(resolved.path)
        if (seen.has(key)) continue
        seen.add(key)
        items.push({
          path: resolved.path,
          sizeBytes: resolved.sizeBytes,
          modifiedAtMs: resolved.modifiedAtMs,
          branchId: branch.branchId,
          branchRole: branch.role,
          branchStatus: branch.status,
          angle: branch.angle,
          boardEntryId: entry.entryId,
          boardKind: entry.kind,
          boardTitle: entry.title,
          sourceTrust: entry.sourceTrust,
          provenance: entry.title.startsWith('系统终态交接') ? 'runner-terminal-handoff' : 'model-board-evidence',
          verification: 'unverified',
        })
      }
    }
    for (const branch of branches) {
      for (const ref of collectTerminalArtifactRefs(deps.workspace, branch)) {
        const resolved = resolveBoardEvidenceFile(ref, branch)
        if (resolved === undefined || !isCandidateArtifactFile(resolved.path, branch)) continue
        const key = manifestPathKey(resolved.path)
        if (seen.has(key)) continue
        seen.add(key)
        items.push({
          path: resolved.path,
          sizeBytes: resolved.sizeBytes,
          modifiedAtMs: resolved.modifiedAtMs,
          branchId: branch.branchId,
          branchRole: branch.role,
          branchStatus: branch.status,
          angle: branch.angle,
          boardEntryId: `runner-scan:${branch.branchId}`,
          boardKind: 'artifact_candidate',
          boardTitle: isBranchTerminal(branch.status) ? 'runner 工作区扫描' : 'runner 工作区扫描（分支进行中）',
          sourceTrust: 'local',
          provenance: 'runner-workdir-scan',
          verification: 'unverified',
        })
      }
    }
    return items
      .sort((a, b) =>
        artifactManifestPriority(a.path) - artifactManifestPriority(b.path)
        || b.modifiedAtMs - a.modifiedAtMs
        || a.path.localeCompare(b.path)
      )
      .slice(0, ARTIFACT_MANIFEST_MAX_ITEMS)
  }

  const buildFinishContract = (taskId: TaskId): ExplorationFinishContract => {
    let taskPhase: TaskPhase | 'unknown' = 'unknown'
    let registeredEvidenceCount = 0
    let evidencePaths: string[] = []
    try {
      const task = deps.ledger.get(taskId)
      taskPhase = task.phase
      const allEvidencePaths = deps.ledger.evidence(taskId).map((e) => e.artifactPath)
      registeredEvidenceCount = allEvidencePaths.length
      evidencePaths = allEvidencePaths.slice(-8)
    } catch { /* 快照仍必须可用；账本读取失败时 phase/evidence 标记 unknown/空 */ }
    return {
      taskId,
      taskPhase,
      registeredEvidenceCount,
      registeredEvidencePaths: evidencePaths,
      requiredOrder: [
        '1. 先核对黑板与 artifactManifest，锁定打算依赖的候选产物；只读决定结论所需的最小文件集，不要遍历重读分支源码',
        '2. 独立复核的指定路径是 prts_explore_adjudicate：它对候选产物做结构校验与同基准 Clean-Room 盲验，验证者读不到分支求解源码，结论与你不同源——这是结构性独立复核，不只用于多候选冲突，采信任何分支产物（含单一候选）前都应走它；候选并行验证且单候选成本有界',
        '3. 严禁在整合阶段亲自全量重算（重写求解脚本、重跑扫描、重新拟合）：分支实测执行成本见 budgetOutlook.recomputeCostFloorMs，重算至少要再付同级耗时且必然挤占收尾预算，而且自我重算与求解同源，不算独立复核；你亲自做的核对仅限轻量级：重读最终产物、核对 schema 键名与类型、量级/单位/不变量抽查',
        '4. adjudicate 给出推荐分支且产物与主任务最终 schema 完全一致时，调用 prts_explore_promote（runId/branchId/sourcePath/destRelPath）；Promotion Gate 会原子复制到主工作区并自动登记 K1 evidence，不要手工复制后重复登记；仍需转换/合并/修订时，把最终交付物写入主工作区',
        '5. adjudicate 全部 fail 说明候选不可采信，按剩余预算决定重开分支或记 dead_end；inconclusive/超时不是重算许可证——降级为轻量核对加黑板交叉证据复核，并在证据登记时注明复核等级',
        '6. 若未由 prts_explore_promote 自动登记，调用 prts_task_add_evidence，artifactPath 指向主工作区最终交付物；证据登记成功后立即调用 prts_task_claim_done，不要先输出最终答复，不要继续重读分支源码',
      ],
      warning: '黑板 evidenceRefs 只证明文件存在且可复核，不证明数值正确，也不会自动登记为任务证据；只有 prts_explore_promote 成功后才算已自动登记 evidence。inconclusive 不是重算许可证，全量重算在整合阶段永远不是合规路径。',
    }
  }

  const buildBudgetOutlook = (run: ExplorationRun, branches: readonly ExplorationBranch[]): ExplorationBudgetOutlook => {
    const nowMs = Date.now()
    const runElapsedMs = Math.max(0, nowMs - run.createdAtMs)
    const runRemainingWallMs = Math.max(0, run.budget.maxWallMs - runElapsedMs)
    const branchExecutionEvidence: ExplorationBranchExecutionEvidence[] = branches
      .filter((b) => typeof b.executionMs === 'number' && b.executionMs > 0)
      .map((b) => ({ branchId: b.branchId, status: b.status, executionMs: Math.floor(b.executionMs ?? 0) }))
      .sort((a, b) => b.executionMs - a.executionMs)
    const recomputeCostFloorMs = branchExecutionEvidence.length > 0
      ? branchExecutionEvidence[0]!.executionMs
      : undefined
    const elapsedSec = Math.round(runElapsedMs / 1000)
    const remainSec = Math.round(runRemainingWallMs / 1000)
    const decisionLine = recomputeCostFloorMs === undefined
      ? `run 已进行 ${elapsedSec}s、剩余墙钟约 ${remainSec}s；暂无分支执行成本实测。整合阶段禁止全量重算：独立复核走 prts_explore_adjudicate（候选并行、成本有界），你的核对仅限轻量抽查。`
      : `run 已进行 ${elapsedSec}s、剩余墙钟约 ${remainSec}s；分支实测执行成本最高 ${Math.round(recomputeCostFloorMs / 1000)}s——亲自全量重算至少要再付同级耗时，在整合阶段不可行。独立复核必须走 prts_explore_adjudicate（候选并行、成本有界），你的核对仅限轻量抽查（schema 键名/量级/不变量）。`
    return {
      runElapsedMs,
      runRemainingWallMs,
      branchExecutionEvidence,
      ...(recomputeCostFloorMs === undefined ? {} : { recomputeCostFloorMs }),
      decisionLine,
    }
  }

  const buildIntegrationGuide = (run: ExplorationRun, branches: readonly ExplorationBranch[]): ExplorationIntegrationGuide => {
    const activeBranchIds = branches
      .filter((b) => b.status === 'queued' || b.status === 'running')
      .map((b) => b.branchId)
    const suspendedBranchIds = branches
      .filter((b) => b.status === 'blocked' || b.status === 'interrupted')
      .map((b) => b.branchId)
    const terminalBranchIds = branches
      .filter((b) => isBranchTerminal(b.status))
      .map((b) => b.branchId)
    const prunableBranchIds = [...activeBranchIds]
    const artifactManifest = buildArtifactManifest(run.runId, branches)
    const finishContract = buildFinishContract(run.taskId)
    const boardCount = deps.store.countBoardEntries(run.runId)
    const state: ExplorationIntegrationGuide['state'] =
      activeBranchIds.length > 0 || suspendedBranchIds.length > 0
        ? 'partial-active'
        : boardCount > 0
          ? 'ready-to-integrate'
          : 'no-board-output'
    const summary = `分支 ${branches.length} 条：活跃 ${activeBranchIds.length}、挂起 ${suspendedBranchIds.length}、终态 ${terminalBranchIds.length}；黑板 ${boardCount} 条、可复核文件 ${artifactManifest.length} 个。`
    const recommendedNextActions: string[] = []
    if (activeBranchIds.length > 0) {
      recommendedNextActions.push(
        `仍有 ${activeBranchIds.length} 条 queued/running 分支；wait 超时不是失败，先利用当前 boardEntries 与 artifactManifest 推进主线，只有确认某条活跃分支无价值时才 prune；严禁用 Start-Sleep、循环轮询或反复 status 空等分支。`,
      )
    }
    if (suspendedBranchIds.length > 0) {
      recommendedNextActions.push(
        `blocked/interrupted 分支不是终态：先处理动作卡、审批或恢复；不要把它们当作已完成结论，也不要误 prune。`,
      )
    }
    if (terminalBranchIds.length > 0) {
      recommendedNextActions.push(
        `终态分支 ${terminalBranchIds.join(', ')} 已固定，不得重复 prune；直接使用其黑板交接与 evidenceRefs，不要对已终态分支再次调用 prts_explore_prune。`,
      )
    }
    if (artifactManifest.length > 0) {
      recommendedNextActions.push(
        `artifactManifest 已列出 ${artifactManifest.length} 个当前存在的可复核文件；只打开决定结论所需的最小文件集，不要遍历重读全部分支源码；采信任一候选产物前，独立复核走 prts_explore_adjudicate（Clean-Room 盲验、候选并行、成本有界），胜出且 schema 一致的候选经 prts_explore_promote 走 Promotion Gate；严禁在整合阶段亲自全量重算重数值工作，你的核对仅限轻量抽查；不要空等全部后台分支结束。`,
      )
    } else {
      recommendedNextActions.push(
        '当前没有可复核产物文件；不能凭分支印象编结论，需要主线自行求解、等待活跃分支或把失败方向记为 dead_end。',
      )
    }
    if (finishContract.registeredEvidenceCount === 0) {
      recommendedNextActions.push(
        '收尾优先级：先 prts_explore_adjudicate 完成独立复核；schema 一致的胜出候选直接用 prts_explore_promote（自动登记 evidence），否则先把最终交付物写入主工作区 out/ 并做轻量核对（schema 键名/量级/不变量抽查），再调 prts_task_add_evidence（artifactPath=最终交付物路径），成功后立即 prts_task_claim_done；不要先输出最终答复。',
      )
    } else {
      recommendedNextActions.push(
        `已登记 ${finishContract.registeredEvidenceCount} 件任务证据；若全部必需交付物都已登记，下一工具必须是 prts_task_claim_done，若仍缺交付物则先补 prts_task_add_evidence。`,
      )
    }
    return {
      state,
      summary,
      activeBranchIds,
      suspendedBranchIds,
      terminalBranchIds,
      prunableBranchIds,
      doNotPruneBranchIds: [...terminalBranchIds],
      prunePolicy: '终态分支（completed/failed/pruned）已不可改变，不得重复 prune；只有 queued/running 且确无价值的分支才应剪枝，blocked/interrupted 先处理审批或恢复。',
      artifactManifest,
      finishContract,
      budgetOutlook: buildBudgetOutlook(run, branches),
      recommendedNextActions,
    }
  }

  const buildRunStatusSnapshot = (runId: string, fallbackRun?: ExplorationRun): RunStatusSnapshot => {
    const run = deps.store.getRun(runId) ?? fallbackRun
    if (run === undefined) throw new Error(`exploration-runner: unknown run ${runId}`)
    const branches = deps.store.listBranches(runId)
    const activeBranchCount = branches.filter((b) => b.status === 'queued' || b.status === 'running').length
    return {
      integration: buildIntegrationGuide(run, branches),
      run,
      branches,
      boardCount: deps.store.countBoardEntries(runId),
      boardEntries: snapshotBoardEntries(runId),
      activeBranchCount,
    }
  }

  const writeTerminalHandoffIfSilent = (branch: ExplorationBranch): void => {
    if (!isBranchTerminal(branch.status)) return
    try {
      const hasBranchEntry = deps.store.listBoardEntries(branch.runId, { limit: 200 })
        .some((entry) => entry.branchId === branch.branchId)
      if (hasBranchEntry) return
      const artifactRefs = collectTerminalArtifactRefs(deps.workspace, branch)
      const errorDetail = branch.errorCode === undefined ? '' : `(${branch.errorCode})`
      const title = '系统终态交接'
      const content = artifactRefs.length > 0
        ? `runner 代写：分支终态 ${branch.status}${errorDetail}，未自行写黑板。隔离目录扫描到 ${artifactRefs.length} 个候选产物，路径见 evidenceRefs；这些产物未验证，可能不完整或错误，主会话必须打开复核或重算后才可采信。`
        : `runner 代写：分支终态 ${branch.status}${errorDetail}，未自行写黑板，也未发现候选产物。该分支不得视为已有结论；若仍需该方向，主会话应显式重算或另开分支。`
      deps.blackboard.post({
        runId: branch.runId,
        branchId: branch.branchId,
        sessionId: branch.sessionId,
        kind: artifactRefs.length > 0 ? 'artifact_candidate' : 'dead_end',
        title,
        content,
        evidenceRefs: artifactRefs,
      })
    } catch (error) {
      log(`[prts] exploration-runner terminal handoff failed for ${branch.branchId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const resolveDeepAllowedTools = (): readonly string[] => {
    const base = deps.allowedTools === undefined
      ? [...L0_SAFE_SUBTASK_TOOLS]
      : deps.allowedTools.filter((n) => SAFE_SUBTASK_SET.has(n))
    const merged = new Set(base)
    merged.add('prts_board_post')
    merged.add('prts_board_read')
    return [...merged]
  }

  const readSummaryBestEffort = async (sessionId: string, signal: AbortSignal): Promise<string> => {
    const first = assistantAfterSeq(deps.dataRoot, sessionId, 0)
    if (first.text.trim() !== '') return first.text
    if (summaryWaitMs <= 0) return ''

    let lastSeq = first.seq
    let quietTicks = 0
    const deadline = Date.now() + summaryWaitMs
    const emptyDeadline = Date.now() + Math.min(summaryWaitMs, 150)

    while (Date.now() < deadline) {
      if (signal.aborted || disposed) break
      const read = assistantAfterSeq(deps.dataRoot, sessionId, 0)
      if (read.text.trim() !== '') return read.text
      if (read.seq > 0) {
        if (read.seq === lastSeq) quietTicks += 1
        else { quietTicks = 0; lastSeq = read.seq }
        if (quietTicks >= 20) break
      } else if (Date.now() >= emptyDeadline) {
        break
      }
      await new Promise((r) => setTimeout(r, 50))
    }
    return ''
  }

  const safeReleaseSession = (sessionId: string): void => {
    try {
      if (deps.authority.hasSessionScope(sessionId)) {
        deps.authority.releaseSession(sessionId)
      }
    } catch { /* ignore */ }
  }

  const recordEpisodeLinkIfPresent = (branch: ExplorationBranch): void => {
    try {
      const epId = deps.lastEpisodeIdForSession?.(branch.sessionId)
      if (epId === undefined) return
      const outcome = branch.status === 'pruned'
        ? 'pruned'
        : branch.status === 'failed'
          ? 'failed'
          : 'completed'
      deps.store.linkEpisode({
        episodeId: epId,
        runId: branch.runId,
        branchId: branch.branchId,
        branchRole: branch.role,
        branchOutcome: outcome,
        createdAtMs: Date.now(),
      })
    } catch (error) {
      log(`[prts] exploration-runner linkEpisode failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const checkRunSettled = (runId: string): void => {
    const run = deps.store.getRun(runId)
    if (run === undefined) return
    const branches = deps.store.listBranches(runId)
    const active = branches.some((b) => b.status === 'queued' || b.status === 'running')
    if (active) return
    if (run.phase === 'scout' || run.phase === 'deep') {
      deps.store.upsertRun({
        ...run,
        phase: 'converge',
        updatedAtMs: Date.now(),
      })
    }
    emitProgress(runId, true)
    const waiters = runWaiters.get(runId)
    if (waiters !== undefined && waiters.length > 0) {
      runWaiters.delete(runId)
      const snap = buildRunStatusSnapshot(runId, run)
      for (const resolve of waiters) resolve(snap)
    }
  }

  const runBranch = async (branchId: string, admittedAtMs: number): Promise<void> => {
    const branch = deps.store.getBranch(branchId)
    if (branch === undefined) {
      totalAdmitted = Math.max(0, totalAdmitted - 1)
      return
    }
    const run = deps.store.getRun(branch.runId)
    if (run === undefined) {
      totalAdmitted = Math.max(0, totalAdmitted - 1)
      return
    }

    const abortController = new AbortController()
    const live: LiveBranchState = {
      branch: { ...branch },
      abortController,
      stoppedEarly: false,
    }
    liveBranches.set(branch.sessionId, live)

    let resourceLease: WorkerResourceLease | undefined
    let handle: WorkerAgentHandle | undefined

    try {
      if (disposed || run.phase === 'cancelled' || live.stoppedEarly) {
        live.branch.status = 'pruned'
        live.branch.errorCode = live.branch.errorCode ?? 'cancelled-before-start'
        live.branch.finishedAtMs = Date.now()
        live.branch.updatedAtMs = live.branch.finishedAtMs
        return
      }

      if (run.spentUsd >= run.budget.maxTotalCostUsd) {
        live.branch.status = 'pruned'
        live.branch.errorCode = 'budget-exceeded'
        live.branch.finishedAtMs = Date.now()
        live.branch.updatedAtMs = live.branch.finishedAtMs
        return
      }

      const wallDeadlineMs = run.createdAtMs + run.budget.maxWallMs
      let remainingWallMs = wallDeadlineMs - Date.now()
      if (remainingWallMs <= 0) {
        live.branch.status = 'failed'
        live.branch.errorCode = 'wall-clock-exceeded'
        live.branch.finishedAtMs = Date.now()
        live.branch.updatedAtMs = live.branch.finishedAtMs
        return
      }

      live.branch.queueWaitMs = Math.max(0, admittedAtMs - branch.createdAtMs)
      const activeOrQueuedCount = Math.max(
        1,
        deps.store.listBranches(run.runId).filter((b) => b.status === 'queued' || b.status === 'running').length,
      )
      const resolvedRoute = deps.resolveWorkerRoute !== undefined
        ? deps.resolveWorkerRoute({
            profile: branch.profile,
            role: branch.role === 'scout' ? 'scout' : 'deep',
            requestedRoute: branch.requestedRoute,
            concurrencyHint: activeOrQueuedCount,
          })
        : {
            target: (deps.isLocalBackend === true ? 'local' : 'cloud') as 'local' | 'cloud',
            provider: deps.provider,
            model: deps.model,
            isLocal: deps.isLocalBackend === true,
            reason: 'runner-default',
          }
      live.branch.routeTarget = resolvedRoute.target
      live.branch.resolvedModel = resolvedRoute.model

      const shouldUseGpuMutex = deps.resolveWorkerRoute !== undefined
        ? (resolvedRoute.isLocal && deps.gpuMutex !== undefined)
        : (deps.gpuMutex !== undefined)
      const resourceResult = await acquireWorkerResources({
        ...(shouldUseGpuMutex ? { gpuMutex: deps.gpuMutex } : {}),
        ...(deps.arbiter === undefined ? {} : { arbiter: deps.arbiter }),
        lane: 'background-task',
        label: `exp:${branch.branchId}`,
        signal: abortController.signal,
        wallDeadlineMs,
      })
      live.branch.resourceWaitMs = resourceResult.timing.totalWaitMs
      if (!resourceResult.ok) {
        if (live.branch.status === 'queued') {
          if (resourceResult.kind === 'wall-clock-exceeded') {
            live.branch.status = 'failed'
            live.branch.errorCode = 'wall-clock-exceeded'
          } else if (resourceResult.kind === 'arbiter-rejected') {
            live.branch.status = 'failed'
            live.branch.errorCode = resourceResult.reason ?? 'arbiter-rejected'
          } else {
            live.branch.status = 'pruned'
            live.branch.errorCode = live.branch.errorCode ?? 'aborted-before-start'
          }
          live.branch.finishedAtMs = Date.now()
          live.branch.updatedAtMs = live.branch.finishedAtMs
        }
        return
      }
      resourceLease = resourceResult.lease

      remainingWallMs = wallDeadlineMs - Date.now()
      if (remainingWallMs <= 0) {
        live.branch.status = 'failed'
        live.branch.errorCode = 'wall-clock-exceeded'
        live.branch.finishedAtMs = Date.now()
        live.branch.updatedAtMs = live.branch.finishedAtMs
        return
      }

      if (disposed || live.stoppedEarly) {
        if (live.branch.status === 'queued') {
          live.branch.status = 'pruned'
          live.branch.finishedAtMs = Date.now()
          live.branch.updatedAtMs = live.branch.finishedAtMs
        }
        return
      }

      const setupStartedAtMs = Date.now()
      const agents = deps.ctx.get('agents') as WorkerAgentsService | undefined
      if (agents === undefined) {
        throw new Error('exploration-runner: agents service unavailable')
      }

      if (branch.worktreePath !== undefined) {
        if (!existsSync(join(branch.worktreePath, '.git'))) {
          const createWt = deps.worktreeOps?.create ?? createBranchWorktree
          await createWt({
            workspace: deps.workspace,
            targetDir: branch.worktreePath,
            backend: deps.sandboxBackend ?? 'local',
            ...(deps.appContainerSid === undefined ? {} : { containerSid: deps.appContainerSid }),
          })
        }
      } else {
        ensureSubtaskDir({ taskId: branch.branchId, sessionId: branch.sessionId, dir: branch.workDir })
      }

      const nowMs = Date.now()
      live.branch.status = 'running'
      live.branch.startedAtMs = nowMs
      live.branch.updatedAtMs = nowMs
      deps.store.upsertBranch(live.branch)
      emitProgress(run.runId)

      if (!deps.authority.hasSessionScope(branch.sessionId)) {
        deps.authority.registerSessionRoots(branch.sessionId, [branch.workDir], run.parentSessionId)
      }

      const workerProfile = resolveWorkerProfile({
        profile: branch.profile,
        role: branch.role === 'scout' ? 'scout' : 'deep',
      })
      const allowedTools = branch.role === 'scout' && branch.profile === undefined
        ? [...SCOUT_ALLOWED_TOOLS]
        : branch.profile !== undefined
          ? resolveProfileAllowedTools(workerProfile, deps.allowedTools)
          : resolveDeepAllowedTools()

      handle = await createWorkerAgent({
        agents,
        sessionId: branch.sessionId,
        cwd: branch.role === 'scout' ? deps.workspace : branch.workDir,
        parentSessionId: run.parentSessionId,
        provider: resolvedRoute.provider,
        model: resolvedRoute.model,
        allowedTools,
        role: branch.role === 'scout' ? 'scout' : 'deep',
        profile: workerProfile.id,
        ...(resolvedRoute.reasoningEffort === undefined ? {} : { reasoningEffort: resolvedRoute.reasoningEffort }),
        ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
      })
      live.handle = handle
      live.branch.setupMs = Math.max(0, Date.now() - setupStartedAtMs)

      if (live.stoppedEarly || disposed) {
        if (live.branch.status === 'running') {
          live.branch.status = 'pruned'
          live.branch.finishedAtMs = Date.now()
          live.branch.updatedAtMs = live.branch.finishedAtMs
        }
        return
      }

      remainingWallMs = wallDeadlineMs - Date.now()
      if (remainingWallMs <= 0) {
        live.branch.status = 'failed'
        live.branch.errorCode = 'wall-clock-exceeded'
        live.branch.finishedAtMs = Date.now()
        live.branch.updatedAtMs = live.branch.finishedAtMs
        return
      }

      const stopPromise = new Promise<'stopped'>((resolve) => {
        live.signalStop = () => resolve('stopped')
        if (live.stoppedEarly) resolve('stopped')
      })

      const configuredBranchTimeoutMs = run.budget.branchTimeoutMs ?? defaultBranchTimeoutMs
      const activeBranchCount = deps.store.listBranches(run.runId)
        .filter((b) => b.status === 'queued' || b.status === 'running')
        .length
      const effectiveTimeoutMs = resolveBranchExecutionTimeoutMs({
        remainingWallMs,
        configuredBranchTimeoutMs,
        activeBranchCount,
        maxConcurrent: run.budget.maxConcurrent,
      })
      const minUsefulExecutionMs = Math.min(configuredBranchTimeoutMs, MIN_EXPLORATION_BRANCH_TIMEOUT_MS)
      if (effectiveTimeoutMs < minUsefulExecutionMs) {
        live.branch.status = 'failed'
        live.branch.errorCode = 'insufficient-branch-wall-share'
        live.branch.finishedAtMs = Date.now()
        live.branch.updatedAtMs = live.branch.finishedAtMs
        return
      }

      let branchTaskContext: Pick<TaskSnapshot, 'objective' | 'acceptance'> | undefined
      try {
        const task = deps.ledger.get(run.taskId)
        branchTaskContext = { objective: task.objective, acceptance: task.acceptance }
      } catch {
        branchTaskContext = undefined
      }

      const executionStartedAtMs = Date.now()
      await Promise.resolve(handle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: buildBranchPrompt(run, live.branch, deps.workspace, effectiveTimeoutMs, branchTaskContext) }],
        source: { kind: 'user' },
      })))

      remainingWallMs = wallDeadlineMs - Date.now()
      if (remainingWallMs <= 0) {
        live.branch.executionMs = Math.max(0, Date.now() - executionStartedAtMs)
        live.branch.status = 'failed'
        live.branch.errorCode = 'wall-clock-exceeded'
        live.branch.finishedAtMs = Date.now()
        live.branch.updatedAtMs = live.branch.finishedAtMs
        return
      }
      const outcome = await Promise.race([
        waitIdle(handle.agent, effectiveTimeoutMs, undefined, abortController.signal)
          .then((settled) => ({ kind: 'idle' as const, settled })),
        stopPromise.then(() => ({ kind: 'stopped' as const })),
      ])
      live.branch.executionMs = Math.max(0, Date.now() - executionStartedAtMs)

      const curSt = live.branch.status as BranchStatus
      if (curSt === 'blocked' || isBranchTerminal(curSt)) {
        live.branch.finishedAtMs ??= Date.now()
        live.branch.updatedAtMs = Date.now()
        return
      }
      if (outcome.kind === 'stopped' || disposed) {
        live.branch.status = 'pruned'
        live.branch.errorCode = live.branch.errorCode ?? 'stopped-early'
        live.branch.finishedAtMs = Date.now()
        live.branch.updatedAtMs = live.branch.finishedAtMs
        return
      }
      if (!outcome.settled) {
        live.branch.status = 'failed'
        live.branch.errorCode = 'branch-timeout'
        live.branch.finishedAtMs = Date.now()
        live.branch.updatedAtMs = live.branch.finishedAtMs
        return
      }

      live.branch.summary = await readSummaryBestEffort(branch.sessionId, abortController.signal)
      if (live.stoppedEarly || isBranchTerminal(live.branch.status as BranchStatus)) {
        live.branch.finishedAtMs ??= Date.now()
        live.branch.updatedAtMs = Date.now()
        return
      }
      live.branch.status = 'completed'
      live.branch.finishedAtMs = Date.now()
      live.branch.updatedAtMs = live.branch.finishedAtMs
      if (run.strategy === 'race' && live.branch.role === 'deep') {
        const hasDeliverable = deps.store.listBoardEntries(run.runId, { limit: 200 }).some(
          (e) => e.branchId === live.branch.branchId
            && (e.kind === 'artifact_candidate' || (e.kind === 'finding' && e.evidenceRefs.length > 0)),
        )
        if (hasDeliverable) {
          for (const sibling of listRaceSiblingsToPrune(deps.store, run.runId, live.branch.branchId)) {
            const sibLive = liveBranches.get(sibling.sessionId)
            const nowPrune = Date.now()
            if (sibLive !== undefined) {
              sibLive.stoppedEarly = true
              sibLive.branch.status = 'pruned'
              sibLive.branch.errorCode = `race-winner-settled:${live.branch.branchId}`
              sibLive.branch.finishedAtMs = nowPrune
              sibLive.branch.updatedAtMs = nowPrune
              try { sibLive.handle?.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
              sibLive.abortController.abort(new Error(`race-winner-settled:${live.branch.branchId}`))
              sibLive.signalStop?.()
              deps.store.upsertBranch(sibLive.branch)
            } else {
              deps.store.upsertBranch({
                ...sibling,
                status: 'pruned',
                errorCode: `race-winner-settled:${live.branch.branchId}`,
                finishedAtMs: nowPrune,
                updatedAtMs: nowPrune,
              })
            }
          }
          emitProgress(run.runId, true)
        }
      }
    } catch (error) {
      if (live.branch.status !== 'blocked' && live.branch.status !== 'pruned' && live.branch.status !== 'failed') {
        live.branch.status = 'failed'
        live.branch.errorCode = error instanceof Error ? error.message.slice(0, 120) : String(error)
        live.branch.finishedAtMs = Date.now()
        live.branch.updatedAtMs = live.branch.finishedAtMs
      }
    } finally {
      liveBranches.delete(branch.sessionId)
      live.handle = undefined
      if (handle !== undefined) {
        try { await handle.dispose() } catch { /* ignore */ }
      }
      try {
        deps.store.upsertBranch(live.branch)
        writeTerminalHandoffIfSilent(live.branch)
      } catch (error) {
        log(`[prts] exploration-runner persist branch failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      // F1：blocked / interrupted 保留子会话身份，仅终态释放
      if (isBranchTerminal(live.branch.status)) {
        safeReleaseSession(branch.sessionId)
      }
      recordEpisodeLinkIfPresent(live.branch)
      resourceLease?.release()
      runAdmissionCount.set(branch.runId, Math.max(0, (runAdmissionCount.get(branch.runId) ?? 1) - 1))
      totalAdmitted = Math.max(0, totalAdmitted - 1)
      checkRunSettled(branch.runId)
      pump()
    }
  }

  const pump = (): void => {
    if (disposed || queue.length === 0) return
    const remaining: string[] = []
    while (queue.length > 0) {
      const branchId = queue.shift()!
      const branch = deps.store.getBranch(branchId)
      if (branch === undefined || branch.status !== 'queued') continue
      const run = deps.store.getRun(branch.runId)
      if (run === undefined || run.phase === 'cancelled' || run.phase === 'done' || run.phase === 'interrupted') {
        deps.store.upsertBranch({
          ...branch,
          status: 'pruned',
          errorCode: 'run-not-active',
          finishedAtMs: Date.now(),
          updatedAtMs: Date.now(),
        })
        checkRunSettled(branch.runId)
        continue
      }
      const inRun = runAdmissionCount.get(run.runId) ?? 0
      if (inRun >= run.budget.maxConcurrent) {
        remaining.push(branchId)
        continue
      }
      if (deps.arbiter !== undefined) {
        const pre = deps.arbiter.check('background-task')
        if (!pre.ok && pre.reason === 'concurrency-limit') {
          remaining.push(branchId)
          continue
        }
      }
      runAdmissionCount.set(run.runId, inRun + 1)
      totalAdmitted += 1
      void runBranch(branchId, Date.now())
    }
    if (remaining.length > 0) {
      queue.unshift(...remaining)
    }
  }

  const enqueueSpecs = (run: ExplorationRun, specs: readonly BranchSpec[], existingBranches: readonly ExplorationBranch[]): ExplorationBranch[] => {
    const usedAngles = new Set(existingBranches.map((b) => b.angle.trim().toLowerCase()))
    const created: ExplorationBranch[] = []
    const nowMs = Date.now()
    for (let i = 0; i < specs.length; i += 1) {
      const spec = specs[i]!
      if (spec.role !== 'scout' && spec.role !== 'deep') {
        throw new Error(`exploration: invalid branch role '${String(spec.role)}'`)
      }
      const angle = typeof spec.angle === 'string' ? spec.angle.trim() : ''
      const falsification = typeof spec.falsificationCriterion === 'string' ? spec.falsificationCriterion.trim() : ''
      const prompt = typeof spec.prompt === 'string' ? spec.prompt.trim() : ''
      if (angle === '' || falsification === '' || prompt === '') {
        throw new Error('exploration: every branch requires non-empty angle, falsificationCriterion, and prompt')
      }
      const normAngle = angle.toLowerCase()
      if (usedAngles.has(normAngle)) {
        throw new Error(`exploration: duplicate branch angle '${angle}' (angles must be mutually distinct)`)
      }
      usedAngles.add(normAngle)

      const branchId = spec.branchId?.trim()
        ? spec.branchId.trim()
        : `b${existingBranches.length + i + 1}-${randomUUID().replace(/-/g, '').slice(0, 6)}`
      const planKey = sanitizeSubtaskKey(run.runId, branchId)
      const plan = planSubtask(deps.workspace, planKey)
      let worktreePath: string | undefined
      if (spec.isolation === 'worktree') {
        if (spec.role !== 'deep') {
          throw new Error("exploration: worktree isolation is only allowed for role='deep'")
        }
        const detectRepo = deps.worktreeOps?.detectRepoRoot ?? detectGitRepoRoot
        if (detectRepo(deps.workspace) === undefined) {
          throw new Error(`exploration: worktree isolation requires a git repository under ${deps.workspace}`)
        }
        mkdirSync(dirname(plan.dir), { recursive: true })
        worktreePath = plan.dir
      } else {
        ensureSubtaskDir(plan)
      }

      const protectedRoots = deps.authority.protectedRootPaths()
      const resolvedContextFiles = spec.contextFiles === undefined
        ? undefined
        : spec.contextFiles.map((p) => resolveWorkspacePath(p, {
          workspace: deps.workspace,
          protectedRoots,
          paramName: 'contextFiles',
          label: '探索分支参考文件',
        }))

      const branch: ExplorationBranch = {
        branchId,
        runId: run.runId,
        role: spec.role,
        ...(spec.profile === undefined ? {} : { profile: spec.profile }),
        ...(spec.route === undefined ? {} : { requestedRoute: spec.route }),
        sessionId: plan.sessionId,
        workDir: plan.dir,
        ...(worktreePath === undefined ? {} : { worktreePath }),
        angle,
        falsificationCriterion: falsification,
        prompt,
        ...(resolvedContextFiles === undefined ? {} : { contextFiles: resolvedContextFiles }),
        status: 'queued',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      }
      deps.store.upsertBranch(branch)
      sessionToBranchId.set(branch.sessionId, branch.branchId)
      sessionToRunId.set(branch.sessionId, run.runId)
      sessionToTaskId.set(branch.sessionId, run.taskId)
      queue.push(branch.branchId)
      created.push(branch)
    }
    return created
  }

  return {
    startRun(input: StartExplorationRunInput): { run: ExplorationRun; branches: ExplorationBranch[] } {
      if (disposed) throw new Error('exploration-runner: disposed')
      if (deps.authority.isSubagentSession(input.parentSessionId)) {
        throw new Error('FORBIDDEN: 子会话不可派生探索运行（深度上限 1）')
      }
      const task = deps.ledger.get(input.taskId)
      if (task === null) {
        throw new Error(`exploration-runner: task ${input.taskId} does not exist`)
      }
      if (task.phase !== 'active') {
        throw new Error(`exploration-runner: task ${input.taskId} is '${task.phase}', must be 'active'`)
      }
      if (!Array.isArray(input.branches) || input.branches.length === 0) {
        throw new Error('exploration-runner: branches must be a non-empty array')
      }

      const rawBudget = input.budget ?? {}
      const anyCloudBranch = deps.resolveWorkerRoute !== undefined && input.branches.some((b) => {
        const r = deps.resolveWorkerRoute!({
          profile: b.profile,
          role: b.role,
          requestedRoute: b.route,
          concurrencyHint: input.branches.length,
        })
        return !r.isLocal
      })
      const effectiveBudgetInput: Partial<ExplorationBudgetEnvelope> =
        rawBudget.maxConcurrent === undefined && deps.policy !== undefined
          ? {
              ...rawBudget,
              maxConcurrent: anyCloudBranch
                ? (deps.policy.cloudMaxConcurrent ?? 3)
                : (deps.isLocalBackend === true ? deps.policy.localMaxConcurrent : 3),
            }
          : rawBudget
      const budget = clampExplorationBudget(effectiveBudgetInput, {
        isLocal: deps.isLocalBackend && !anyCloudBranch,
        maxTaskBudgetUsd: task.budget.maxCostUsd,
      })
      if (rawBudget.branchTimeoutMs === undefined && deps.timeoutMs !== undefined) {
        budget.branchTimeoutMs = Math.max(1, Math.floor(deps.timeoutMs))
      }
      if (input.branches.length > budget.maxBranches) {
        throw new Error(`exploration-runner: branches count (${input.branches.length}) exceeds maxBranches (${budget.maxBranches})`)
      }

      const nowMs = Date.now()
      const run: ExplorationRun = {
        runId: input.runId?.trim() || `exp-${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        taskId: input.taskId,
        parentSessionId: input.parentSessionId,
        goal: input.goal.trim(),
        phase: input.phase ?? (input.branches.every((b) => b.role === 'scout') ? 'scout' : 'deep'),
        ...(input.strategy === undefined ? {} : { strategy: input.strategy }),
        budget,
        spentUsd: 0,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      }
      deps.store.upsertRun(run)
      const branches = enqueueSpecs(run, input.branches, [])
      emitProgress(run.runId, true)
      pump()
      return { run, branches }
    },

    addBranches(runId: string, specs: readonly BranchSpec[], nextPhase?: 'scout' | 'deep'): ExplorationBranch[] {
      if (disposed) throw new Error('exploration-runner: disposed')
      const run = deps.store.getRun(runId)
      if (run === undefined) {
        throw new Error(`exploration-runner: unknown run ${runId}`)
      }
      if (run.phase === 'done' || run.phase === 'cancelled' || run.phase === 'interrupted') {
        throw new Error(`exploration-runner: run ${runId} is '${run.phase}', cannot add branches`)
      }
      const existing = deps.store.listBranches(runId)
      if (!Array.isArray(specs) || specs.length === 0) {
        throw new Error('exploration-runner: branches must be non-empty')
      }
      if (existing.length + specs.length > run.budget.maxBranches) {
        throw new Error(
          `exploration-runner: total branches (${existing.length + specs.length}) exceeds maxBranches (${run.budget.maxBranches})`,
        )
      }
      const created = enqueueSpecs(run, specs, existing)
      deps.store.upsertRun({
        ...run,
        phase: nextPhase ?? (specs.some((s) => s.role === 'deep') ? 'deep' : run.phase),
        updatedAtMs: Date.now(),
      })
      emitProgress(run.runId, true)
      pump()
      return created
    },

    steerBranch(
      runId: string,
      branchId: string,
      instruction: string,
      opts?: { actor?: 'owner' | 'lead' },
    ): SteerBranchResult {
      const trimmed = typeof instruction === 'string' ? instruction.trim() : ''
      if (trimmed === '' || trimmed.length > 1000) {
        throw new Error('exploration-runner: steer instruction must be 1..1000 non-empty chars')
      }
      const run = deps.store.getRun(runId)
      if (run === undefined) {
        throw new Error(`exploration-runner: unknown run ${runId}`)
      }
      const branch = deps.store.getBranch(branchId)
      if (branch === undefined || branch.runId !== run.runId) {
        throw new Error(`exploration-runner: branch ${branchId} not found in run ${runId}`)
      }
      if (isBranchTerminal(branch.status)) {
        throw new Error(`exploration-runner: branch ${branchId} is terminal ('${branch.status}'), cannot steer`)
      }
      if (branch.status === 'blocked' || branch.status === 'interrupted') {
        throw new Error(`exploration-runner: branch ${branchId} is '${branch.status}', resume before steering`)
      }

      const actorTag = opts?.actor === 'owner' ? '博士中段引导' : '主会话中段引导'
      const nowMs = Date.now()
      const live = liveBranches.get(branch.sessionId)
      if (live !== undefined) {
        if (typeof live.handle?.agent.steer !== 'function') {
          throw new Error(`exploration-runner: live agent for branch ${branchId} does not support steer()`)
        }
        live.handle.agent.steer(createUserMessage({
          content: [{ type: 'text', text: `[${actorTag}] ${trimmed}` }],
          source: { kind: 'user' },
        }))
        emitProgress(runId, true)
        return { runId, branchId, delivered: true, mode: 'live-steer', updatedAtMs: nowMs }
      }

      if (branch.status === 'queued') {
        const updated: ExplorationBranch = {
          ...branch,
          prompt: `${branch.prompt}\n\n[${actorTag}] ${trimmed}`,
          updatedAtMs: nowMs,
        }
        deps.store.upsertBranch(updated)
        emitProgress(runId, true)
        return { runId, branchId, delivered: true, mode: 'queued-append', updatedAtMs: nowMs }
      }

      throw new Error(`exploration-runner: branch ${branchId} is '${branch.status}' with no live handle`)
    },

    async repairBranch(
      runId: string,
      branchId: string,
      feedback: string,
      timeoutMs?: number,
    ): Promise<{ ok: boolean; summary: string; artifactPaths?: string[] }> {
      if (disposed) throw new Error('exploration-runner: disposed')
      const run = deps.store.getRun(runId)
      if (run === undefined) throw new Error(`exploration-runner: unknown run ${runId}`)
      const branch = deps.store.getBranch(branchId)
      if (branch === undefined || branch.runId !== runId) {
        throw new Error(`exploration-runner: branch ${branchId} not found in run ${runId}`)
      }
      const agents = deps.ctx.get('agents') as WorkerAgentsService | undefined
      if (agents === undefined) {
        throw new Error('exploration-runner: agents service unavailable')
      }
      const repairRound = (branch.repairRound ?? 0) + 1
      const repairSessionId = `${branch.sessionId}-r${repairRound}`
      const wallDeadlineMs = Math.min(
        run.createdAtMs + run.budget.maxWallMs,
        Date.now() + (timeoutMs ?? defaultBranchTimeoutMs),
      )
      const resolvedRoute = deps.resolveWorkerRoute !== undefined
        ? deps.resolveWorkerRoute({
            profile: branch.profile,
            role: branch.role === 'scout' ? 'scout' : 'deep',
            requestedRoute: branch.requestedRoute,
          })
        : {
            target: (deps.isLocalBackend === true ? 'local' : 'cloud') as 'local' | 'cloud',
            provider: deps.provider,
            model: deps.model,
            isLocal: deps.isLocalBackend === true,
            reason: 'repair-default',
          }
      const shouldUseGpuMutex = deps.resolveWorkerRoute !== undefined
        ? (resolvedRoute.isLocal && deps.gpuMutex !== undefined)
        : (deps.gpuMutex !== undefined)
      const resAcq = await acquireWorkerResources({
        ...(shouldUseGpuMutex ? { gpuMutex: deps.gpuMutex } : {}),
        ...(deps.arbiter === undefined ? {} : { arbiter: deps.arbiter }),
        lane: 'background-task',
        label: `exp-repair:${branchId}`,
        wallDeadlineMs,
      })
      if (!resAcq.ok) {
        return { ok: false, summary: resAcq.message }
      }
      const lease = resAcq.lease
      let handle: WorkerAgentHandle | undefined
      try {
        if (!deps.authority.hasSessionScope(repairSessionId)) {
          deps.authority.registerSessionRoots(repairSessionId, [branch.workDir], run.parentSessionId)
        }
        const workerProfile = resolveWorkerProfile({
          profile: branch.profile,
          role: branch.role === 'scout' ? 'scout' : 'deep',
        })
        const allowedTools = branch.role === 'scout' && branch.profile === undefined
          ? [...SCOUT_ALLOWED_TOOLS]
          : branch.profile !== undefined
            ? resolveProfileAllowedTools(workerProfile, deps.allowedTools)
            : resolveDeepAllowedTools()

        sessionToBranchId.set(repairSessionId, branch.branchId)
        sessionToRunId.set(repairSessionId, run.runId)
        sessionToTaskId.set(repairSessionId, run.taskId)

        handle = await createWorkerAgent({
          agents,
          sessionId: repairSessionId,
          cwd: branch.workDir,
          parentSessionId: run.parentSessionId,
          provider: resolvedRoute.provider,
          model: resolvedRoute.model,
          allowedTools,
          role: branch.role === 'scout' ? 'scout' : 'deep',
          profile: workerProfile.id,
          ...(resolvedRoute.reasoningEffort === undefined ? {} : { reasoningEffort: resolvedRoute.reasoningEffort }),
          ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
        })

        const repairPrompt = buildRepairInstruction(branch, feedback)
        await Promise.resolve(handle.agent.followup(createUserMessage({
          content: [{ type: 'text', text: repairPrompt }],
          source: { kind: 'user' },
        })))

        const settled = await waitIdle(handle.agent, Math.max(5_000, wallDeadlineMs - Date.now()))
        const summary = settled ? await readSummaryBestEffort(repairSessionId, new AbortController().signal) : 'repair timeout'
        const updated: ExplorationBranch = {
          ...branch,
          repairRound,
          summary: summary || branch.summary,
          updatedAtMs: Date.now(),
        }
        deps.store.upsertBranch(updated)
        const epId = deps.lastEpisodeIdForSession?.(repairSessionId)
        if (epId !== undefined && epId.trim() !== '') {
          const prevEpId = deps.lastEpisodeIdForSession?.(branch.sessionId)
          try {
            deps.store.linkEpisode({
              episodeId: epId,
              runId: run.runId,
              branchId: branch.branchId,
              branchRole: branch.role,
              branchOutcome: settled ? 'completed' : 'failed',
              ...(prevEpId === undefined ? {} : { contrastWinnerEpisodeId: prevEpId }),
              createdAtMs: Date.now(),
            })
          } catch { /* ignore */ }
        }
        return { ok: settled, summary }
      } finally {
        if (handle !== undefined) {
          try { await handle.dispose() } catch { /* ignore */ }
        }
        safeReleaseSession(repairSessionId)
        lease.release()
      }
    },

    pruneBranch(runId: string, branchId: string, reason = 'pruned-by-owner-or-lead'): ExplorationBranch {
      const branch = deps.store.getBranch(branchId)
      if (branch === undefined || branch.runId !== runId) {
        throw new Error(`exploration-runner: branch ${branchId} not found in run ${runId}`)
      }
      if (isBranchTerminal(branch.status)) {
        return branch
      }
      const nowMs = Date.now()
      const live = liveBranches.get(branch.sessionId)
      if (live !== undefined) {
        live.stoppedEarly = true
        live.branch.status = 'pruned'
        live.branch.errorCode = reason
        live.branch.finishedAtMs = nowMs
        live.branch.updatedAtMs = nowMs
        try { live.handle?.agent.cancel?.({ kind: 'owner' }) } catch { /* ignore */ }
        live.abortController.abort(new Error(reason))
        live.signalStop?.()
        deps.store.upsertBranch(live.branch)
        emitProgress(runId, true)
        return { ...live.branch }
      }

      const qIdx = queue.indexOf(branchId)
      if (qIdx >= 0) queue.splice(qIdx, 1)
      safeReleaseSession(branch.sessionId)
      const updated: ExplorationBranch = {
        ...branch,
        status: 'pruned',
        errorCode: reason,
        finishedAtMs: nowMs,
        updatedAtMs: nowMs,
      }
      deps.store.upsertBranch(updated)
      checkRunSettled(runId)
      return updated
    },

    cleanupBranchWorktree(runId: string, branchId: string): { removed: boolean; diff?: WorktreeDiffSnapshot } {
      const branch = deps.store.getBranch(branchId)
      if (branch === undefined || branch.runId !== runId) {
        throw new Error(`exploration-runner: branch ${branchId} not found in run ${runId}`)
      }
      if (!isBranchTerminal(branch.status)) {
        throw new Error(`exploration-runner: cannot cleanup worktree for non-terminal branch ${branchId} ('${branch.status}')`)
      }
      if (branch.worktreePath === undefined) {
        return { removed: false }
      }
      const detectRepo = deps.worktreeOps?.detectRepoRoot ?? detectGitRepoRoot
      const repoRoot = detectRepo(deps.workspace) ?? deps.workspace
      const doCleanup = deps.worktreeOps?.cleanup ?? cleanupBranchWorktree
      return doCleanup(repoRoot, branch.worktreePath, { workspace: deps.workspace })
    },

    abortTaskRuns(taskId: TaskId, reason = 'task-budget-or-stop'): number {
      let abortedCount = 0
      for (const run of deps.store.listRuns({ taskId })) {
        if (run.phase === 'done' || run.phase === 'cancelled' || run.phase === 'interrupted') continue
        for (const branch of deps.store.listBranches(run.runId)) {
          if (!isBranchTerminal(branch.status)) {
            this.pruneBranch(run.runId, branch.branchId, reason)
            abortedCount += 1
          }
        }
        deps.store.upsertRun({
          ...run,
          phase: 'cancelled',
          updatedAtMs: Date.now(),
        })
        emitProgress(run.runId, true)
      }
      return abortedCount
    },

    waitForRun(runId: string, opts?: { timeoutMs?: number }): Promise<RunStatusSnapshot> {
      const run = deps.store.getRun(runId)
      if (run === undefined) {
        return Promise.reject(new Error(`exploration-runner: unknown run ${runId}`))
      }
      const snapshot = (): RunStatusSnapshot => buildRunStatusSnapshot(runId, run)
      const initial = snapshot()
      if (initial.activeBranchCount === 0) return Promise.resolve(initial)
      const timeoutMs = opts?.timeoutMs
      if (timeoutMs === undefined) {
        return new Promise<RunStatusSnapshot>((resolve) => {
          const list = runWaiters.get(runId) ?? []
          list.push(resolve)
          runWaiters.set(runId, list)
        })
      }
      const boundedMs = Math.max(1, Math.floor(timeoutMs))
      return new Promise<RunStatusSnapshot>((resolve) => {
        let finished = false
        let timer: NodeJS.Timeout | undefined
        let poller: NodeJS.Timeout | undefined
        const finish = (timedOut: boolean): void => {
          if (finished) return
          finished = true
          if (timer !== undefined) clearTimeout(timer)
          if (poller !== undefined) clearInterval(poller)
          const snap = snapshot()
          resolve({
            ...snap,
            ...(timedOut && snap.activeBranchCount !== 0
              ? { waitTimedOut: true, waitTimeoutMs: boundedMs }
              : {}),
          })
        }
        const list = runWaiters.get(runId) ?? []
        const waiter = (_snap: RunStatusSnapshot): void => finish(false)
        list.push(waiter)
        runWaiters.set(runId, list)
        timer = setTimeout(() => {
          const current = runWaiters.get(runId)
          if (current !== undefined) {
            const idx = current.indexOf(waiter)
            if (idx >= 0) current.splice(idx, 1)
            if (current.length === 0) runWaiters.delete(runId)
          }
          finish(true)
        }, boundedMs)
        poller = setInterval(() => {
          if (finished) return
          try {
            const hasEvidence = deps.store.listBoardEntries(runId, { limit: 200 })
              .some((e) => (e.kind === 'finding' || e.kind === 'artifact_candidate') && e.evidenceRefs.length > 0)
            if (!hasEvidence) return
            const anyTerminal = deps.store.listBranches(runId)
              .some((b) => isBranchTerminal(b.status))
            if (anyTerminal) finish(false)
          } catch { /* 轮询失败不阻断有界等待 */ }
        }, 1000)
      })
    },

    getRunStatus(runId: string): RunStatusSnapshot | undefined {
      const run = deps.store.getRun(runId)
      if (run === undefined) return undefined
      return buildRunStatusSnapshot(runId, run)
    },

    listRuns(filter?: { taskId?: TaskId; phase?: ExplorationPhase }): ExplorationRun[] {
      return deps.store.listRuns(filter)
    },

    /**
     * F3 分支隔离阻塞：仅阻塞触发未授权调用的单个分支并推送 action.card，
     * 绝不连带阻塞父任务，同运行内其他健康分支继续执行。
     */
    handleUnauthorized(req: BackgroundUnauthorizedEvent): boolean {
      const live = liveBranches.get(req.sessionId)
      if (live === undefined) return false
      if (live.branch.status === 'blocked') return true

      const nowMs = Date.now()
      const run = deps.store.getRun(live.branch.runId)
      const card: BackgroundActionCard = {
        cardId: `card-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        taskId: run?.taskId ?? (sessionToTaskId.get(req.sessionId) ?? ('unknown' as TaskId)),
        sessionId: req.sessionId,
        tool: req.tool,
        capabilities: [...req.capabilities],
        reason: `[branch ${live.branch.branchId}] ${req.reason}`,
        phase: 'blocked',
        createdAtMs: nowMs,
      }

      live.branch.status = 'blocked'
      live.branch.errorCode = 'approval-required'
      live.branch.actionCard = card
      live.branch.finishedAtMs = nowMs
      live.branch.updatedAtMs = nowMs
      live.stoppedEarly = true
      deps.store.upsertBranch(live.branch)
      emitCard(card)
      emitProgress(live.branch.runId, true)

      try { live.handle?.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
      live.abortController.abort(new Error(`exploration branch ${live.branch.branchId} blocked by authority`))
      live.signalStop?.()
      return true
    },

    /**
     * ToolLoopGuard 分支级早停：只杀单个打转分支并在黑板记录 dead_end，不伤及主会话。
     */
    handleLoopSuspected(e: SuspectEvent): boolean {
      const live = liveBranches.get(e.sessionId)
      if (live === undefined || live.branch.status !== 'running') return false
      if (deps.policy?.autoPruneOnLoop === false) return false

      const nowMs = Date.now()
      live.stoppedEarly = true
      live.branch.status = 'failed'
      live.branch.errorCode = `tool-loop-suspected:${e.tool}:${e.count}`
      live.branch.finishedAtMs = nowMs
      live.branch.updatedAtMs = nowMs
      deps.store.upsertBranch(live.branch)

      try {
        deps.blackboard.post({
          runId: live.branch.runId,
          branchId: live.branch.branchId,
          sessionId: live.branch.sessionId,
          kind: 'dead_end',
          title: `循环检测自动早停 (${e.tool})`,
          content: `工具 ${e.tool} 以相同参数连续触发 ${e.count} 次（指纹 ${e.fingerprint}），该探索轴已自动终止避免空耗预算。`,
        })
      } catch { /* 黑板写入失败不阻断止损 */ }

      try { live.handle?.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
      live.abortController.abort(new Error(live.branch.errorCode))
      live.signalStop?.()
      return true
    },

    recordBranchRound(sessionId: string): void {
      const branchId = sessionToBranchId.get(sessionId)
      if (branchId === undefined) return
      const live = liveBranches.get(sessionId)
      const branch = live?.branch ?? deps.store.getBranch(branchId)
      if (branch === undefined || isBranchTerminal(branch.status)) return
      const run = deps.store.getRun(branch.runId)
      if (run === undefined) return
      const nextRound = (branchRoundCount.get(sessionId) ?? 0) + 1
      branchRoundCount.set(sessionId, nextRound)
      const maxRounds = run.budget.maxRoundsPerBranch
      if (nextRound > maxRounds) {
        const reason = `branch-rounds-exceeded(${nextRound}/${maxRounds})`
        const deliveredHighConfidence = deps.store.listBoardEntries(run.runId, { limit: 500 })
          .some((entry) => entry.branchId === branch.branchId
            && (entry.kind === 'finding' || entry.kind === 'artifact_candidate')
            && entry.evidenceRefs.length > 0)
        if (!deliveredHighConfidence) {
          this.pruneBranch(branch.runId, branch.branchId, reason)
          return
        }
        const nowMs = Date.now()
        if (live !== undefined) {
          live.stoppedEarly = true
          live.branch.status = 'completed'
          live.branch.errorCode = undefined
          live.branch.finishedAtMs = nowMs
          live.branch.updatedAtMs = nowMs
          try { live.handle?.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
          live.abortController.abort(new Error('branch-evidence-delivered-rounds-exhausted'))
          live.signalStop?.()
          deps.store.upsertBranch(live.branch)
          emitProgress(run.runId, true)
        } else {
          deps.store.upsertBranch({
            ...branch,
            status: 'completed',
            errorCode: undefined,
            finishedAtMs: nowMs,
            updatedAtMs: nowMs,
          })
        }
        return
      }

      if (nextRound === maxRounds - 1 && live?.handle?.agent.steer !== undefined) {
        const hasBoardProgress = deps.store.listBoardEntries(run.runId, { limit: 200 })
          .some((entry) => entry.branchId === branch.branchId)
        if (!hasBoardProgress) {
          try {
            live.handle.agent.steer(createUserMessage({
              content: [{
                type: 'text',
                text: '[系统回合预算] 这是最后一次模型生成。你的第一个动作必须且只能是调用 prts_board_post，模板：{"kind":"dead_end","title":"分支侦查截止","content":"已核实: ...；未能完成: ...；证据: ...","evidenceRefs":["<实际读取或产生文件的绝对路径>"]}。只有结论明确且 evidenceRefs 可复核时才可把 kind 改为 finding；没有可复核证据不得写 finding。content 必须 <=300 字。调用成功后立刻结束，禁止再调用任何其他工具。',
              }],
              source: { kind: 'user' },
            }))
          } catch { /* 收敛 steer 失败不阻断回合预算执行 */ }
        }
      }
    },

    recordBranchUsage(sessionId: string, costUsd: number): void {
      if (!Number.isFinite(costUsd) || costUsd <= 0) return
      const runId = sessionToRunId.get(sessionId)
      if (runId === undefined) return
      const run = deps.store.getRun(runId)
      if (run === undefined) return
      const nextSpent = run.spentUsd + costUsd
      deps.store.upsertRun({
        ...run,
        spentUsd: nextSpent,
        updatedAtMs: Date.now(),
      })
      if (nextSpent >= run.budget.maxTotalCostUsd) {
        for (const b of deps.store.listBranches(runId)) {
          if (!isBranchTerminal(b.status)) {
            this.pruneBranch(runId, b.branchId, 'run-cost-envelope-exceeded')
          }
        }
      }
    },

    isExplorationSession(sessionId: string): boolean {
      return liveBranches.has(sessionId)
    },

    taskIdForSession(sessionId: string): TaskId | undefined {
      return sessionToTaskId.get(sessionId)
    },

    runIdForSession(sessionId: string): string | undefined {
      return sessionToRunId.get(sessionId)
    },

    branchForSession(sessionId: string): ExplorationBranch | undefined {
      const branchId = sessionToBranchId.get(sessionId)
      if (branchId !== undefined) {
        const live = liveBranches.get(sessionId)
        if (live !== undefined) return { ...live.branch }
        return deps.store.getBranch(branchId)
      }
      return deps.store.getBranchBySession(sessionId)
    },

    hasActiveRun(): boolean {
      return totalAdmitted > 0 || queue.length > 0
    },

    onActionCard(fn: (card: BackgroundActionCard) => void): () => void {
      cardListeners.add(fn)
      return () => { cardListeners.delete(fn) }
    },

    onProgress(fn: (ev: RunProgressEvent) => void): () => void {
      progressListeners.add(fn)
      return () => { progressListeners.delete(fn) }
    },

    async dispose(): Promise<void> {
      disposed = true
      for (const branchId of queue.splice(0)) {
        const b = deps.store.getBranch(branchId)
        if (b !== undefined && b.status === 'queued') {
          safeReleaseSession(b.sessionId)
          deps.store.upsertBranch({
            ...b,
            status: 'pruned',
            errorCode: 'runner-disposed',
            finishedAtMs: Date.now(),
            updatedAtMs: Date.now(),
          })
        }
      }
      const abortAll: Promise<void>[] = []
      for (const live of liveBranches.values()) {
        live.stoppedEarly = true
        live.abortController.abort(new Error('exploration-runner disposed'))
        try { live.handle?.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
        live.signalStop?.()
        abortAll.push(this.waitForRun(live.branch.runId).then(() => undefined, () => undefined))
      }
      if (abortAll.length > 0) {
        await Promise.race([
          Promise.all(abortAll).then(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, DISPOSE_WAIT_MS)),
        ])
      }
      cardListeners.clear()
      progressListeners.clear()
    },
  }
}
