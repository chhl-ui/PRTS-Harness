/**
 * 后台 Actor 池与非阻塞挂起调度器（ADR-04 / P1-f，Stage E0 加固）：
 *
 * 与前台同步子任务（`subtask.ts`）互补，负责异步后台长任务：
 * - 非阻塞入队（`submit` 立刻返回），受 `maxConcurrent`、`arbiter`（`background-task` 桶）
 *   与本机 `gpuMutex`（后台队列让路前台）三重约束；
 * - 派生目录与授权边界完全沿用 `planSubtask` / `authority.registerSessionRoots`，
 *   统一经 `createWorkerAgent` / `resumeWorkerAgent` 挂载工具白名单与思考强度（F2）；
 * - 遇到未授权动作时不弹出阻塞前台的审批提示，而是通过 `handleUnauthorized` 将对应
 *   Ledger 任务置 `blocked`、生成 `action.card` 推送给所有者端、立即中止当前后台回合挂起等待裁定，
 *   并**保留子会话身份**（不调用 `releaseSession`，修复 F1），以便 `resume()` 同一会话恢复；
 * - 接入可选 `ExplorationStore`（`<dataRoot>/exploration.sqlite`）持久化作业状态：进程重启时
 *   将崩溃前 `queued`/`running` 翻转为 `interrupted`（绝不自动重放），`blocked` 保持原样待裁定；
 * - 支持按父任务整批取消（`cancelByTask`，预算超限自动止损）、循环检测自动止损（`handleLoopSuspected`）、
 *   以及为 `ledger-wiring` 与 `evolution-scheduler` 提供 `taskIdForSession` / `hasActiveWork`。
 */
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Authority, Capability } from '../authority/index.ts'
import { assistantAfterSeq, resolveTurnTimeoutMs, waitIdle } from './agent-turn.ts'
import type { CostArbiter } from '../cost/index.ts'
import type { ExplorationStore, PersistedBackgroundJob } from '../exploration/index.ts'
import type { Ledger, TaskId } from '../ledger/index.ts'
import { acquireWorkerResources, type WorkerResourceLease } from './execution/resource-broker.ts'
import type { LocalGpuMutex } from './gpu-mutex.ts'
import type { ActionCardPush } from './owner-protocol.ts'
import { ensureSubtaskDir, planSubtask } from './subtask.ts'
import type { SuspectEvent } from './tool-loop-guard.ts'
import {
  createWorkerAgent,
  resumeWorkerAgent,
  type WorkerAgentHandle,
  type WorkerAgentsService,
} from './worker-agent.ts'
import type { WorkerRouteResolver } from './worker-routing.ts'

export type BackgroundActionCard = Omit<ActionCardPush, 'type'>

export type BackgroundJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'blocked'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export interface SubmitBackgroundJobInput {
  taskId: TaskId
  prompt: string
  parentSessionId: string
  jobId?: string
}

export interface ResumeBackgroundJobOptions {
  prompt?: string
  approveActionCard?: boolean
  /** 批准 actionCard 签发的会话级 grant 有效期（ms），默认 30 分钟；null 为会话生命周期内有效。 */
  grantTtlMs?: number | null
  /** 父任务处于 blocked 时是否自动以 owner 解除阻塞，默认 true。 */
  unblockTask?: boolean
}

export interface BackgroundJob {
  jobId: string
  taskId: TaskId
  sessionId: string
  parentSessionId: string
  workDir: string
  prompt: string
  status: BackgroundJobStatus
  summary?: string
  error?: string
  actionCard?: BackgroundActionCard
  createdAtMs: number
  startedAtMs?: number
  finishedAtMs?: number
}

export interface BackgroundUnauthorizedEvent {
  sessionId: string
  callId: string
  tool: string
  capabilities: readonly string[]
  reason: string
  decisionKind: 'ask' | 'deny'
}

export interface BackgroundActorPoolDeps {
  ctx: { get(name: string): unknown }
  authority: Authority
  ledger: Ledger
  workspace: string
  dataRoot: string
  provider: string
  model: string
  resolveWorkerRoute?: WorkerRouteResolver
  onSessionRoute?: (sessionId: string, provider: string, model: string) => void
  /** 最大并发后台 Actor 数，默认 2。 */
  maxConcurrent?: number
  arbiter?: CostArbiter
  gpuMutex?: LocalGpuMutex
  /** 持久化作业存储（`<dataRoot>/exploration.sqlite`）。 */
  store?: ExplorationStore
  /** 子会话工具白名单（与 PolicyBundle 同源，修复 F2）。 */
  allowedTools?: readonly string[]
  /** 单次后台回合等待收敛上限（ms），默认 120s。 */
  timeoutMs?: number
  /** 收敛后读盘摘要等待上限（ms），默认 2s。 */
  summaryWaitMs?: number
  onActionCard?: (card: BackgroundActionCard) => void
  log?: (msg: string) => void
}

export interface BackgroundActorPool {
  submit(input: SubmitBackgroundJobInput): BackgroundJob
  resume(jobId: string, opts?: ResumeBackgroundJobOptions): BackgroundJob
  handleUnauthorized(req: BackgroundUnauthorizedEvent): boolean
  handleLoopSuspected(e: SuspectEvent): boolean
  cancelByTask(taskId: TaskId, reason?: string): number
  taskIdForSession(sessionId: string): TaskId | undefined
  hasActiveWork(): boolean
  isBackgroundSession(sessionId: string): boolean
  get(jobId: string): BackgroundJob | undefined
  list(): BackgroundJob[]
  waitFor(jobId: string): Promise<BackgroundJob>
  onActionCard(fn: (card: BackgroundActionCard) => void): () => void
  cancel(jobId: string): boolean
  dispose(): Promise<void>
}

interface InternalJob extends BackgroundJob {
  donePromise: Promise<BackgroundJob>
  resolveDone: (snap: BackgroundJob) => void
  abortController: AbortController
  handle?: WorkerAgentHandle
  stoppedEarly: boolean
  signalStop?: () => void
  hadSessionCreated: boolean
  needsResume: boolean
  resumePrompt?: string
}

const DEFAULT_MAX_CONCURRENT = 2
const DEFAULT_SUMMARY_WAIT_MS = 2_000
const DISPOSE_WAIT_MS = 5_000
const DEFAULT_GRANT_TTL_MS = 30 * 60_000
const GRANTABLE_PREFIXES = ['fs.write:', 'net:', 'exec:', 'tool:'] as const
const DEFAULT_RESUME_PROMPT = '先前挂起或中断的后台步骤已获所有者恢复，请基于已有上下文继续完成任务并输出精炼结论。'

function isTerminalStatus(st: BackgroundJobStatus): boolean {
  return st === 'completed' || st === 'failed' || st === 'cancelled'
}

function isGrantableCapability(capStr: string): boolean {
  return GRANTABLE_PREFIXES.some((p) => capStr.startsWith(p))
}

function cloneJob(j: InternalJob): BackgroundJob {
  return {
    jobId: j.jobId,
    taskId: j.taskId,
    sessionId: j.sessionId,
    parentSessionId: j.parentSessionId,
    workDir: j.workDir,
    prompt: j.prompt,
    status: j.status,
    ...(j.summary === undefined ? {} : { summary: j.summary }),
    ...(j.error === undefined ? {} : { error: j.error }),
    ...(j.actionCard === undefined ? {} : { actionCard: j.actionCard }),
    createdAtMs: j.createdAtMs,
    ...(j.startedAtMs === undefined ? {} : { startedAtMs: j.startedAtMs }),
    ...(j.finishedAtMs === undefined ? {} : { finishedAtMs: j.finishedAtMs }),
  }
}

function parseActionCard(raw: string | null | undefined): BackgroundActionCard | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    return JSON.parse(raw) as BackgroundActionCard
  } catch {
    return undefined
  }
}

export function createBackgroundActorPool(deps: BackgroundActorPoolDeps): BackgroundActorPool {
  const maxConcurrent = Math.max(1, deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT)
  const timeoutMs = deps.timeoutMs ?? resolveTurnTimeoutMs()
  const summaryWaitMs = deps.summaryWaitMs ?? DEFAULT_SUMMARY_WAIT_MS
  const log = deps.log ?? ((msg: string) => console.error(msg))

  const jobs = new Map<string, InternalJob>()
  const queue: string[] = []
  const sessionToJob = new Map<string, string>()
  const sessionToTaskId = new Map<string, TaskId>()
  const cardListeners = new Set<(card: BackgroundActionCard) => void>()

  let runningCount = 0
  let disposed = false

  const persistJob = (entry: InternalJob): void => {
    if (deps.store === undefined) return
    try {
      const row: PersistedBackgroundJob = {
        jobId: entry.jobId,
        taskId: entry.taskId,
        parentSessionId: entry.parentSessionId,
        sessionId: entry.sessionId,
        workDir: entry.workDir,
        prompt: entry.prompt,
        status: entry.status,
        actionCardJson: entry.actionCard === undefined ? null : JSON.stringify(entry.actionCard),
        summary: entry.summary ?? null,
        error: entry.error ?? null,
        createdAtMs: entry.createdAtMs,
        startedAtMs: entry.startedAtMs ?? null,
        finishedAtMs: entry.finishedAtMs ?? null,
        updatedAtMs: Date.now(),
      }
      deps.store.upsertJob(row)
    } catch (error) {
      log(`[prts] background-actor persist failed (${entry.jobId}): ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 启动恢复（A06 fail-closed）：把崩溃遗留的 queued/running 标记为 interrupted，绝不自动重放。
  if (deps.store !== undefined) {
    try {
      deps.store.recoverInterruptedOnStartup()
      for (const row of deps.store.listJobs()) {
        const actionCard = parseActionCard(row.actionCardJson)
        const restored: InternalJob = {
          jobId: row.jobId,
          taskId: row.taskId,
          sessionId: row.sessionId,
          parentSessionId: row.parentSessionId,
          workDir: row.workDir,
          prompt: row.prompt,
          status: row.status,
          ...(row.summary === null || row.summary === undefined ? {} : { summary: row.summary }),
          ...(row.error === null || row.error === undefined ? {} : { error: row.error }),
          ...(actionCard === undefined ? {} : { actionCard }),
          createdAtMs: row.createdAtMs,
          ...(row.startedAtMs === null || row.startedAtMs === undefined ? {} : { startedAtMs: row.startedAtMs }),
          ...(row.finishedAtMs === null || row.finishedAtMs === undefined ? {} : { finishedAtMs: row.finishedAtMs }),
          donePromise: Promise.resolve({
            jobId: row.jobId,
            taskId: row.taskId,
            sessionId: row.sessionId,
            parentSessionId: row.parentSessionId,
            workDir: row.workDir,
            prompt: row.prompt,
            status: row.status,
            ...(row.summary === null || row.summary === undefined ? {} : { summary: row.summary }),
            ...(row.error === null || row.error === undefined ? {} : { error: row.error }),
            ...(actionCard === undefined ? {} : { actionCard }),
            createdAtMs: row.createdAtMs,
            ...(row.startedAtMs === null || row.startedAtMs === undefined ? {} : { startedAtMs: row.startedAtMs }),
            ...(row.finishedAtMs === null || row.finishedAtMs === undefined ? {} : { finishedAtMs: row.finishedAtMs }),
          }),
          resolveDone: () => {},
          abortController: new AbortController(),
          stoppedEarly: false,
          hadSessionCreated: row.startedAtMs !== null && row.startedAtMs !== undefined,
          needsResume: false,
        }
        jobs.set(restored.jobId, restored)
        sessionToTaskId.set(restored.sessionId, restored.taskId)
      }
    } catch (error) {
      log(`[prts] background-actor startup recovery failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const emitCard = (card: BackgroundActionCard): void => {
    try { deps.onActionCard?.(card) } catch (error) {
      log(`[prts] background-actor card callback failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    for (const fn of [...cardListeners]) {
      try { fn(card) } catch (error) {
        log(`[prts] background-actor card listener failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  const readSummaryBestEffort = async (entry: InternalJob): Promise<string> => {
    const first = assistantAfterSeq(deps.dataRoot, entry.sessionId, 0)
    if (first.text.trim() !== '') return first.text
    if (summaryWaitMs <= 0) return ''

    let lastSeq = first.seq
    let quietTicks = 0
    const deadline = Date.now() + summaryWaitMs
    // 没有落盘事件时快速收手，避免假 agent 单测白等整个窗口
    const emptyDeadline = Date.now() + Math.min(summaryWaitMs, 150)

    while (Date.now() < deadline) {
      if (entry.stoppedEarly || disposed) break
      const read = assistantAfterSeq(deps.dataRoot, entry.sessionId, 0)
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
    } catch { /* 释放幂等兜底 */ }
  }

  const runJob = async (entry: InternalJob): Promise<void> => {
    let resourceLease: WorkerResourceLease | undefined
    let handle: WorkerAgentHandle | undefined

    try {
      if (disposed || entry.stoppedEarly) {
        if (entry.status !== 'cancelled' && entry.status !== 'blocked' && entry.status !== 'failed') {
          entry.status = 'cancelled'
          entry.finishedAtMs = Date.now()
        }
        return
      }

      const resolvedRoute = deps.resolveWorkerRoute?.({
        profile: 'analyst',
        role: 'background',
      }) ?? {
        target: 'local' as const,
        provider: deps.provider,
        model: deps.model,
        isLocal: true,
        reason: 'background-default',
      }
      const resourceResult = await acquireWorkerResources({
        ...(resolvedRoute.isLocal && deps.gpuMutex !== undefined ? { gpuMutex: deps.gpuMutex } : {}),
        ...(deps.arbiter === undefined ? {} : { arbiter: deps.arbiter }),
        lane: 'background-task',
        label: entry.jobId,
        signal: entry.abortController.signal,
      })
      if (!resourceResult.ok) {
        const st = entry.status as BackgroundJobStatus
        if (st !== 'cancelled' && st !== 'blocked' && st !== 'failed') {
          if (resourceResult.kind === 'arbiter-rejected') {
            entry.status = 'failed'
            entry.error = resourceResult.message
          } else {
            entry.status = 'cancelled'
            entry.error = resourceResult.message
          }
          entry.finishedAtMs = Date.now()
        }
        return
      }
      resourceLease = resourceResult.lease

      if (disposed || entry.stoppedEarly) {
        if (entry.status !== 'cancelled' && entry.status !== 'blocked' && entry.status !== 'failed') {
          entry.status = 'cancelled'
          entry.finishedAtMs = Date.now()
        }
        return
      }

      const agents = deps.ctx.get('agents') as WorkerAgentsService | undefined
      if (agents === undefined) {
        throw new Error('background-actors: agents service unavailable')
      }

      const plan = planSubtask(deps.workspace, entry.jobId)
      ensureSubtaskDir(plan)

      entry.status = 'running'
      entry.startedAtMs ??= Date.now()
      sessionToJob.set(entry.sessionId, entry.jobId)
      sessionToTaskId.set(entry.sessionId, entry.taskId)

      // F1：恢复同一会话时保留已有 audit_sessions 记录，避免重复 PK 写入。
      if (!deps.authority.hasSessionScope(entry.sessionId)) {
        deps.authority.registerSessionRoots(entry.sessionId, [plan.dir], entry.parentSessionId)
      }

      if (entry.needsResume && entry.hadSessionCreated && typeof agents.resume === 'function') {
        handle = await resumeWorkerAgent({
          agents,
          sessionId: entry.sessionId,
          provider: resolvedRoute.provider,
          model: resolvedRoute.model,
          allowedTools: deps.allowedTools,
          role: 'background',
          profile: 'analyst',
          ...(resolvedRoute.reasoningEffort === undefined ? {} : { reasoningEffort: resolvedRoute.reasoningEffort }),
          ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
        })
      } else {
        handle = await createWorkerAgent({
          agents,
          sessionId: entry.sessionId,
          cwd: plan.dir,
          parentSessionId: entry.parentSessionId,
          provider: resolvedRoute.provider,
          model: resolvedRoute.model,
          allowedTools: deps.allowedTools,
          role: 'background',
          profile: 'analyst',
          ...(resolvedRoute.reasoningEffort === undefined ? {} : { reasoningEffort: resolvedRoute.reasoningEffort }),
          ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
        })
      }

      entry.hadSessionCreated = true
      entry.needsResume = false
      entry.handle = handle
      persistJob(entry)

      if (entry.stoppedEarly || disposed) {
        if (entry.status === 'running') {
          entry.status = 'cancelled'
          entry.finishedAtMs = Date.now()
        }
        return
      }

      const stopPromise = new Promise<'stopped'>((resolve) => {
        entry.signalStop = () => resolve('stopped')
        if (entry.stoppedEarly) resolve('stopped')
      })

      const nextPrompt = entry.resumePrompt ?? entry.prompt
      entry.resumePrompt = undefined

      await Promise.resolve(handle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: nextPrompt }],
        source: { kind: 'user' },
      })))

      const outcome = await Promise.race([
        waitIdle(handle.agent, timeoutMs, undefined, entry.abortController.signal).then((settled) => ({ kind: 'idle' as const, settled })),
        stopPromise.then(() => ({ kind: 'stopped' as const })),
      ])

      const stAfterWait = entry.status as BackgroundJobStatus
      if (stAfterWait === 'blocked' || stAfterWait === 'cancelled' || stAfterWait === 'failed') {
        entry.finishedAtMs ??= Date.now()
        return
      }
      if (outcome.kind === 'stopped' || disposed) {
        if ((entry.status as BackgroundJobStatus) === 'running') {
          entry.status = 'cancelled'
          entry.finishedAtMs = Date.now()
        }
        return
      }
      if (!outcome.settled) {
        throw new Error(`background-actor ${entry.jobId}: timed out after ${timeoutMs}ms`)
      }

      entry.summary = await readSummaryBestEffort(entry)
      if ((entry.status as BackgroundJobStatus) === 'running') {
        entry.status = 'completed'
        entry.finishedAtMs = Date.now()
      }
    } catch (error) {
      const stErr = entry.status as BackgroundJobStatus
      if (stErr !== 'blocked' && stErr !== 'cancelled' && stErr !== 'failed') {
        entry.status = 'failed'
        entry.error = error instanceof Error ? error.message : String(error)
        entry.finishedAtMs = Date.now()
      }
    } finally {
      sessionToJob.delete(entry.sessionId)
      entry.handle = undefined
      if (handle !== undefined) {
        try { await handle.dispose() } catch { /* dispose 失败不掩盖主状态 */ }
      }
      // F1：blocked / interrupted 挂起态保留子会话身份，仅终态释放。
      if (isTerminalStatus(entry.status)) {
        safeReleaseSession(entry.sessionId)
      }
      persistJob(entry)
      resourceLease?.release()
      runningCount = Math.max(0, runningCount - 1)
      entry.resolveDone(cloneJob(entry))
      pump()
    }
  }

  const pump = (): void => {
    while (!disposed && runningCount < maxConcurrent && queue.length > 0) {
      if (deps.arbiter !== undefined) {
        const pre = deps.arbiter.check('background-task')
        if (!pre.ok && pre.reason === 'concurrency-limit') break
      }
      const nextId = queue.shift()!
      const entry = jobs.get(nextId)
      if (entry === undefined || entry.status !== 'queued') continue
      runningCount += 1
      void runJob(entry)
    }
  }

  const cancelInternal = (jobId: string, reason?: string): boolean => {
    const e = jobs.get(jobId)
    if (e === undefined) return false
    if (isTerminalStatus(e.status)) return false

    const wasParked = e.status === 'blocked' || e.status === 'interrupted'
    e.stoppedEarly = true
    e.status = 'cancelled'
    e.actionCard = undefined
    if (reason !== undefined && reason.trim() !== '') {
      e.error = reason
    }
    e.finishedAtMs = Date.now()
    e.abortController.abort(new Error(reason ?? `background-actor ${jobId} cancelled`))

    if (wasParked) {
      safeReleaseSession(e.sessionId)
      persistJob(e)
      e.resolveDone(cloneJob(e))
      return true
    }

    const qIdx = queue.indexOf(jobId)
    if (qIdx >= 0) {
      queue.splice(qIdx, 1)
      safeReleaseSession(e.sessionId)
      persistJob(e)
      e.resolveDone(cloneJob(e))
      return true
    }

    try { e.handle?.agent.cancel?.({ kind: 'owner' }) } catch { /* ignore */ }
    e.signalStop?.()
    return true
  }

  return {
    submit(input: SubmitBackgroundJobInput): BackgroundJob {
      if (disposed) {
        throw new Error('background-actors: pool has been disposed')
      }
      if (typeof input.prompt !== 'string' || input.prompt.trim() === '') {
        throw new Error('background-actors: prompt 必须是非空字符串')
      }
      if (deps.authority.isSubagentSession(input.parentSessionId)) {
        throw new Error('FORBIDDEN: 子会话不可派生后台任务（深度上限 1）')
      }
      const taskSnap = deps.ledger.get(input.taskId)
      if (taskSnap === null) {
        throw new Error(`background-actors: task ${input.taskId} does not exist`)
      }
      if (taskSnap.phase !== 'active') {
        throw new Error(`background-actors: task ${input.taskId} is '${taskSnap.phase}', must be 'active'`)
      }

      const rawJobId = input.jobId ?? `bg-${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const plan = planSubtask(deps.workspace, rawJobId)
      if (jobs.has(rawJobId)) {
        throw new Error(`background-actors: duplicate jobId ${rawJobId}`)
      }

      let resolveDone!: (snap: BackgroundJob) => void
      const donePromise = new Promise<BackgroundJob>((resolve) => { resolveDone = resolve })

      const entry: InternalJob = {
        jobId: rawJobId,
        taskId: input.taskId,
        sessionId: plan.sessionId,
        parentSessionId: input.parentSessionId,
        workDir: plan.dir,
        prompt: input.prompt,
        status: 'queued',
        createdAtMs: Date.now(),
        donePromise,
        resolveDone,
        abortController: new AbortController(),
        stoppedEarly: false,
        hadSessionCreated: false,
        needsResume: false,
      }
      jobs.set(rawJobId, entry)
      sessionToTaskId.set(entry.sessionId, entry.taskId)
      persistJob(entry)
      queue.push(rawJobId)
      pump()
      return cloneJob(entry)
    },

    resume(jobId: string, opts?: ResumeBackgroundJobOptions): BackgroundJob {
      if (disposed) {
        throw new Error('background-actors: pool has been disposed')
      }
      const entry = jobs.get(jobId)
      if (entry === undefined) {
        throw new Error(`background-actors: unknown jobId ${jobId}`)
      }
      if (entry.status !== 'blocked' && entry.status !== 'interrupted') {
        throw new Error(`background-actors: job ${jobId} is '${entry.status}', must be 'blocked' or 'interrupted' to resume`)
      }

      const taskSnap = deps.ledger.get(entry.taskId)
      if (taskSnap === null) {
        throw new Error(`background-actors: task ${entry.taskId} does not exist`)
      }
      if (taskSnap.phase === 'done' || taskSnap.phase === 'cancelled' || taskSnap.phase === 'stopped-by-owner') {
        throw new Error(`background-actors: task ${entry.taskId} is terminal '${taskSnap.phase}'`)
      }
      if (taskSnap.phase === 'blocked' && opts?.unblockTask !== false) {
        deps.ledger.unblock({ kind: 'owner' }, { id: taskSnap.id, revision: taskSnap.revision })
      }

      if (opts?.approveActionCard === true && entry.actionCard !== undefined) {
        if (!deps.authority.hasSessionScope(entry.sessionId)) {
          const plan = planSubtask(deps.workspace, entry.jobId)
          ensureSubtaskDir(plan)
          deps.authority.registerSessionRoots(entry.sessionId, [plan.dir], entry.parentSessionId)
        }
        const ttl = opts.grantTtlMs === undefined ? DEFAULT_GRANT_TTL_MS : opts.grantTtlMs
        const expiresAt = ttl === null ? null : Date.now() + Math.max(1_000, ttl)
        for (const capStr of entry.actionCard.capabilities) {
          if (!isGrantableCapability(capStr)) continue
          deps.authority.issueGrant({
            subject: 'model',
            capability: capStr as Capability,
            expiresAt,
            sessionId: entry.sessionId,
          })
        }
      }

      let resolveDone!: (snap: BackgroundJob) => void
      const donePromise = new Promise<BackgroundJob>((resolve) => { resolveDone = resolve })

      entry.status = 'queued'
      entry.stoppedEarly = false
      entry.error = undefined
      entry.actionCard = undefined
      entry.finishedAtMs = undefined
      entry.abortController = new AbortController()
      entry.needsResume = true
      entry.resumePrompt = opts?.prompt !== undefined && opts.prompt.trim() !== ''
        ? opts.prompt.trim()
        : DEFAULT_RESUME_PROMPT
      entry.donePromise = donePromise
      entry.resolveDone = resolveDone

      persistJob(entry)
      queue.push(jobId)
      pump()
      return cloneJob(entry)
    },

    handleUnauthorized(req: BackgroundUnauthorizedEvent): boolean {
      const jobId = sessionToJob.get(req.sessionId)
      if (jobId === undefined) return false
      const entry = jobs.get(jobId)
      if (entry === undefined) return false
      if (entry.status === 'blocked') return true

      entry.status = 'blocked'
      entry.stoppedEarly = true
      entry.finishedAtMs = Date.now()

      try {
        deps.ledger.blockForApproval(entry.taskId, {
          code: 'approval-required',
          message: `${req.tool}: ${req.reason}`,
        })
      } catch (error) {
        log(`[prts] background-actor blockForApproval failed: ${error instanceof Error ? error.message : String(error)}`)
      }

      const card: BackgroundActionCard = {
        cardId: `card-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        taskId: entry.taskId,
        sessionId: entry.sessionId,
        tool: req.tool,
        capabilities: [...req.capabilities],
        reason: req.reason,
        phase: 'blocked',
        createdAtMs: Date.now(),
      }
      entry.actionCard = card
      persistJob(entry)
      emitCard(card)

      try {
        entry.handle?.agent.cancel?.({ kind: 'system' })
      } catch { /* cancel 失败不阻断挂起收敛 */ }
      entry.abortController.abort(new Error('background-actor blocked by authority'))
      entry.signalStop?.()
      return true
    },

    handleLoopSuspected(e: SuspectEvent): boolean {
      const jobId = sessionToJob.get(e.sessionId)
      if (jobId === undefined) return false
      const entry = jobs.get(jobId)
      if (entry === undefined || entry.status !== 'running') return false

      entry.stoppedEarly = true
      entry.status = 'failed'
      entry.error = `tool loop suspected: ${e.tool} repeated ${e.count}x (${e.fingerprint})`
      entry.finishedAtMs = Date.now()
      persistJob(entry)

      try {
        entry.handle?.agent.cancel?.({ kind: 'system' })
      } catch { /* ignore */ }
      entry.abortController.abort(new Error(entry.error))
      entry.signalStop?.()
      return true
    },

    cancelByTask(taskId: TaskId, reason?: string): number {
      let count = 0
      for (const e of [...jobs.values()]) {
        if (e.taskId !== taskId) continue
        if (cancelInternal(e.jobId, reason)) count += 1
      }
      return count
    },

    taskIdForSession(sessionId: string): TaskId | undefined {
      return sessionToTaskId.get(sessionId)
    },

    hasActiveWork(): boolean {
      return runningCount > 0 || queue.length > 0
    },

    isBackgroundSession(sessionId: string): boolean {
      return sessionToJob.has(sessionId)
    },

    get(jobId: string): BackgroundJob | undefined {
      const e = jobs.get(jobId)
      return e === undefined ? undefined : cloneJob(e)
    },

    list(): BackgroundJob[] {
      return [...jobs.values()].map(cloneJob)
    },

    waitFor(jobId: string): Promise<BackgroundJob> {
      const e = jobs.get(jobId)
      if (e === undefined) {
        return Promise.reject(new Error(`background-actors: unknown jobId ${jobId}`))
      }
      return e.donePromise
    },

    onActionCard(fn: (card: BackgroundActionCard) => void): () => void {
      cardListeners.add(fn)
      return () => { cardListeners.delete(fn) }
    },

    cancel(jobId: string): boolean {
      return cancelInternal(jobId)
    },

    async dispose(): Promise<void> {
      disposed = true
      for (const jid of queue.splice(0)) {
        const e = jobs.get(jid)
        if (e !== undefined && e.status === 'queued') {
          e.stoppedEarly = true
          e.status = 'cancelled'
          e.finishedAtMs = Date.now()
          e.abortController.abort(new Error('background-actor pool disposed'))
          safeReleaseSession(e.sessionId)
          persistJob(e)
          e.resolveDone(cloneJob(e))
        }
      }
      const inflight: Promise<BackgroundJob>[] = []
      for (const e of jobs.values()) {
        if (e.status === 'running') {
          e.stoppedEarly = true
          e.abortController.abort(new Error('background-actor pool disposed'))
          try { e.handle?.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
          e.signalStop?.()
          inflight.push(e.donePromise)
        }
      }
      if (inflight.length > 0) {
        await Promise.race([
          Promise.all(inflight).then(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, DISPOSE_WAIT_MS)),
        ])
      }
      cardListeners.clear()
    },
  }
}
