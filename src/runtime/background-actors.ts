/**
 * 后台 Actor 池与非阻塞挂起调度器（ADR-04 / P1-f）：
 *
 * 与前台同步子任务（`subtask.ts`）互补，负责异步后台长任务：
 * - 非阻塞入队（`submit` 立刻返回），受 `maxConcurrent`、`arbiter`（`background-task` 桶）
 *   与本机 `gpuMutex`（后台队列让路前台）三重约束；
 * - 派生目录与授权边界完全沿用 `planSubtask` / `authority.registerSessionRoots`，
 *   保留「先注册后创建」与「子会话不可再派生」硬闸；
 * - 遇到未授权动作时不弹出阻塞前台的审批提示，而是通过 `handleUnauthorized` 将对应
 *   Ledger 任务经固定 `system/authority` 通道置 `blocked`（`blocked.by = 'system'`，模型
 *   不可自解），生成 `action.card` 推送给所有者端，并立即中止当前后台回合挂起等待裁定。
 */
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Authority } from '../authority/index.ts'
import { assistantAfterSeq, waitIdle } from '../cli/chat.ts'
import type { CostArbiter } from '../cost/index.ts'
import type { Ledger, TaskId } from '../ledger/index.ts'
import type { LocalGpuMutex } from './gpu-mutex.ts'
import type { ActionCardPush } from './owner-protocol.ts'
import { ensureSubtaskDir, planSubtask } from './subtask.ts'

export type BackgroundActionCard = Omit<ActionCardPush, 'type'>

export type BackgroundJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'blocked'
  | 'failed'
  | 'cancelled'

export interface SubmitBackgroundJobInput {
  taskId: TaskId
  prompt: string
  parentSessionId: string
  jobId?: string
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
  /** 最大并发后台 Actor 数，默认 2。 */
  maxConcurrent?: number
  arbiter?: CostArbiter
  gpuMutex?: LocalGpuMutex
  /** 单次后台回合等待收敛上限（ms），默认 120s。 */
  timeoutMs?: number
  /** 收敛后读盘摘要等待上限（ms），默认 2s。 */
  summaryWaitMs?: number
  onActionCard?: (card: BackgroundActionCard) => void
  log?: (msg: string) => void
}

export interface BackgroundActorPool {
  submit(input: SubmitBackgroundJobInput): BackgroundJob
  handleUnauthorized(req: BackgroundUnauthorizedEvent): boolean
  isBackgroundSession(sessionId: string): boolean
  get(jobId: string): BackgroundJob | undefined
  list(): BackgroundJob[]
  waitFor(jobId: string): Promise<BackgroundJob>
  onActionCard(fn: (card: BackgroundActionCard) => void): () => void
  cancel(jobId: string): boolean
  dispose(): Promise<void>
}

interface AgentLike {
  status: string
  followup(m: unknown): void | Promise<void>
  cancel?(actor?: unknown): void
}

interface AgentHandleLike {
  agent: AgentLike
  dispose(): Promise<void>
}

interface InternalJob extends BackgroundJob {
  donePromise: Promise<BackgroundJob>
  resolveDone: (snap: BackgroundJob) => void
  abortController: AbortController
  handle?: AgentHandleLike
  stoppedEarly: boolean
  signalStop?: () => void
}

const DEFAULT_MAX_CONCURRENT = 2
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_SUMMARY_WAIT_MS = 2_000
const DISPOSE_WAIT_MS = 5_000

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

export function createBackgroundActorPool(deps: BackgroundActorPoolDeps): BackgroundActorPool {
  const maxConcurrent = Math.max(1, deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT)
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const summaryWaitMs = deps.summaryWaitMs ?? DEFAULT_SUMMARY_WAIT_MS
  const log = deps.log ?? ((msg: string) => console.error(msg))

  const jobs = new Map<string, InternalJob>()
  const queue: string[] = []
  const sessionToJob = new Map<string, string>()
  const cardListeners = new Set<(card: BackgroundActionCard) => void>()

  let runningCount = 0
  let disposed = false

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

  const runJob = async (entry: InternalJob): Promise<void> => {
    let arbiterLease: { ok: true; release(): void } | undefined
    let gpuRelease: (() => void) | undefined
    let registered = false
    let handle: AgentHandleLike | undefined

    try {
      if (disposed || entry.stoppedEarly) {
        if (entry.status !== 'cancelled' && entry.status !== 'blocked') {
          entry.status = 'cancelled'
          entry.finishedAtMs = Date.now()
        }
        return
      }

      if (deps.arbiter !== undefined) {
        const lease = deps.arbiter.acquire('background-task')
        if (!lease.ok) {
          entry.status = 'failed'
          entry.error = lease.message
          entry.finishedAtMs = Date.now()
          return
        }
        arbiterLease = lease
      }

      if (deps.gpuMutex !== undefined) {
        gpuRelease = await deps.gpuMutex.acquireBackground(entry.jobId, entry.abortController.signal)
      }

      if (disposed || entry.stoppedEarly) {
        if (entry.status !== 'cancelled' && entry.status !== 'blocked') {
          entry.status = 'cancelled'
          entry.finishedAtMs = Date.now()
        }
        return
      }

      const agents = deps.ctx.get('agents') as { create(o: unknown): Promise<AgentHandleLike> } | undefined
      if (agents === undefined) {
        throw new Error('background-actors: agents service unavailable')
      }

      const plan = planSubtask(deps.workspace, entry.jobId)
      ensureSubtaskDir(plan)

      entry.status = 'running'
      entry.startedAtMs = Date.now()
      sessionToJob.set(entry.sessionId, entry.jobId)

      // 先注册后创建，消除未受控窗口
      deps.authority.registerSessionRoots(entry.sessionId, [plan.dir], entry.parentSessionId)
      registered = true

      handle = await agents.create({
        sessionId: entry.sessionId,
        meta: {
          cwd: plan.dir,
          origin: 'subagent',
          parentSession: entry.parentSessionId,
          delegationDepth: 1,
        },
        agentOptions: { provider: deps.provider, model: deps.model },
      })
      entry.handle = handle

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

      await Promise.resolve(handle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: entry.prompt }],
        source: { kind: 'user' },
      })))

      const outcome = await Promise.race([
        waitIdle(handle.agent, timeoutMs).then((settled) => ({ kind: 'idle' as const, settled })),
        stopPromise.then(() => ({ kind: 'stopped' as const })),
      ])

      const stAfterWait = entry.status as BackgroundJobStatus
      if (stAfterWait === 'blocked' || stAfterWait === 'cancelled') {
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
      if (stErr !== 'blocked' && stErr !== 'cancelled') {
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
      if (registered) {
        try { deps.authority.releaseSession(entry.sessionId) } catch { /* 释放幂等兜底 */ }
      }
      gpuRelease?.()
      arbiterLease?.release()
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
      }
      jobs.set(rawJobId, entry)
      queue.push(rawJobId)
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
      emitCard(card)

      try {
        entry.handle?.agent.cancel?.({ kind: 'system' })
      } catch { /* cancel 失败不阻断挂起收敛 */ }
      entry.abortController.abort(new Error('background-actor blocked by authority'))
      entry.signalStop?.()
      return true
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
      const e = jobs.get(jobId)
      if (e === undefined) return false
      if (e.status === 'completed' || e.status === 'blocked' || e.status === 'failed' || e.status === 'cancelled') {
        return false
      }
      e.stoppedEarly = true
      e.status = 'cancelled'
      e.finishedAtMs = Date.now()
      e.abortController.abort(new Error(`background-actor ${jobId} cancelled`))
      const qIdx = queue.indexOf(jobId)
      if (qIdx >= 0) {
        queue.splice(qIdx, 1)
        e.resolveDone(cloneJob(e))
        return true
      }
      try { e.handle?.agent.cancel?.({ kind: 'owner' }) } catch { /* ignore */ }
      e.signalStop?.()
      return true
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
