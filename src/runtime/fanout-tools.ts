/**
 * Chat/Task 全档可用的轻量并发专才扇出工具 `prts_fanout`（模型工具 #45）：
 *
 * 路径域收敛声明（严格遵守红线 #2）：
 * - 任何传入的 `contextFiles` 必须经过 `resolveWorkspacePath`（`isWithin(realpathBestEffort(...))`
 *   包含主工作区且排除 `protectedRoots` 与 `dataRoot`）；
 * - `researcher` 强制只读（`cwd = workspace`，工具白名单不含任何写/命令工具）；
 * - `coder` / `analyst` 写目录强制收敛在 `.prts-subtask/fanout-<id>/` 隔离目录，绝不写入主工作区；
 * - `verifier` 走 `registerVerifierSession` 源码读隔离。
 *
 * 安全不变量：
 * - 深度恒为 1：`authority.isSubagentSession(parentSid)` 为真时立即拒抛 `FORBIDDEN`；
 * - 污点单调传染：任一子会话结束后 `authority.isSessionTainted(childSid)` 为真，立即传染回父会话；
 * - 父任务预算归集：绑定了 `active` 父任务时，子会话用量归集至父任务并在超顶时联动中止。
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { resolveWorkspacePath, type Authority } from '../authority/index.ts'
import type { CostArbiter } from '../cost/arbiter.ts'
import type { Ledger, TaskId } from '../ledger/index.ts'
import { assistantAfterSeq, resolveTurnTimeoutMs, waitIdle } from './agent-turn.ts'
import { acquireWorkerResources, type WorkerResourceLease } from './execution/resource-broker.ts'
import type { LocalGpuMutex } from './gpu-mutex.ts'
import { ensureSubtaskDir, planSubtask, resolveSubtaskTimeoutMs } from './subtask.ts'
import { createWorkerAgent, type WorkerAgentHandle, type WorkerAgentsService } from './worker-agent.ts'
import {
  resolveProfileAllowedTools,
  resolveWorkerProfile,
  type WorkerProfileId,
} from './worker-profiles.ts'
import type { WorkerRouteRequest, WorkerRouteResolver } from './worker-routing.ts'

export type FanoutMode = 'parallel' | 'race'

export interface FanoutTaskSpec {
  id?: string
  profile: WorkerProfileId
  objective: string
  contextFiles?: readonly string[]
  route?: WorkerRouteRequest
}

export interface FanoutItemResult {
  id: string
  profile: WorkerProfileId
  routeTarget: 'local' | 'cloud'
  model: string
  status: 'completed' | 'failed' | 'cancelled' | 'timeout'
  durationMs: number
  summary: string
  artifacts: string[]
  tainted: boolean
  error?: string
}

export interface FanoutToolRegistry {
  register(definition: unknown): () => void
}

export interface FanoutToolsDeps {
  ctx: { get(name: string): unknown }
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
  allowedTools?: readonly string[]
  parentTurnStartedAtMs?: (sessionId: string) => number | undefined
  isLocalBackend?: boolean
  summaryWaitMs?: number
}

export interface FanoutTools {
  names: readonly string[]
  isFanoutSession(sessionId: string): boolean
  taskIdForSession(sessionId: string): TaskId | undefined
  abortTaskSessions(taskId: TaskId): number
  dispose(): void
}

const VALID_PROFILES: ReadonlySet<string> = new Set(['researcher', 'coder', 'analyst', 'verifier'])
const MAX_FANOUT_TASKS = 4
const MAX_SUMMARY_CHARS = 2_000
const DEFAULT_SUMMARY_WAIT_MS = 10_000

function collectDirArtifacts(dir: string): string[] {
  const out: string[] = []
  try {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isFile()) {
        const p = join(dir, ent.name)
        if (statSync(p).size > 0) out.push(p)
      }
    }
  } catch { /* ignore */ }
  return out.slice(0, 12)
}

function buildFanoutPrompt(
  workspace: string,
  workDir: string,
  profileId: WorkerProfileId,
  guidance: string,
  objective: string,
  contextFiles: readonly string[],
  timeoutMs: number,
): string {
  const lines = [
    `[专才并行子任务 · ${profileId}]`,
    `主工作区(只读参考): ${workspace}`,
    profileId === 'researcher'
      ? `工作目录(只读): ${workspace}`
      : `你的隔离可写目录(cwd): ${workDir}`,
    `执行预算: 约 ${Math.max(1, Math.ceil(timeoutMs / 1000))} 秒，请直奔重点并给出简洁结构化结论。`,
    `角色约束: ${guidance}`,
  ]
  if (contextFiles.length > 0) {
    lines.push('参考文件(只读):')
    for (const f of contextFiles) lines.push(`- ${f}`)
  }
  lines.push('', '[任务要求]', objective)
  return lines.join('\n')
}

export function createFanoutTools(
  tools: FanoutToolRegistry,
  deps: FanoutToolsDeps,
): FanoutTools {
  const names: string[] = []
  const disposers: Array<() => void> = []
  const activeSessions = new Set<string>()
  const sessionToTaskId = new Map<string, TaskId>()
  const sessionAbort = new Map<string, AbortController>()

  const reg = (def: Record<string, unknown> & { name: string }): void => {
    disposers.push(tools.register({
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args: unknown, r: unknown): { type: 'text'; text: string }[] => [
          { type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r) },
        ],
      },
      ...def,
    }))
    names.push(def.name)
  }

  reg({
    name: 'prts_fanout',
    description:
      '免建账本任务的轻量并行专才扇出（最多 4 个子任务，支持 parallel / race 竞速）。'
      + '可选专才：researcher（只读调研，本地优先）、analyst（数值脚本分析）、coder（隔离目录改码测试）、verifier（盲验）。'
      + '仅主会话可用（深度=1），子会话污点会自动传染回父会话。',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['parallel', 'race'],
          description: 'parallel=全部收集（默认）；race=首个有效完成即胜出并取消其余',
        },
        timeoutMs: {
          type: 'number',
          description: '整批等待超时 ms（受父回合剩余时间裁剪）',
        },
        tasks: {
          type: 'array',
          description: '1..4 个并发子任务（自动按 profile+objective 去重）',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              profile: { type: 'string', enum: ['researcher', 'coder', 'analyst', 'verifier'] },
              objective: { type: 'string' },
              contextFiles: { type: 'array', items: { type: 'string' } },
              route: { type: 'string', enum: ['auto', 'local', 'cloud'] },
            },
            required: ['profile', 'objective'],
          },
        },
      },
      required: ['tasks'],
      additionalProperties: false,
    },
    execute: async (args: unknown, exec: unknown) => {
      const parentSid = String((exec as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id ?? '').trim()
      if (parentSid === '') {
        throw new Error('prts: prts_fanout 无法确定当前会话')
      }
      if (deps.authority.isSubagentSession(parentSid)) {
        throw new Error('FORBIDDEN: 子会话禁止调用 prts_fanout（委托深度上限为 1）')
      }

      const a = (args ?? {}) as { mode?: unknown; timeoutMs?: unknown; tasks?: unknown }
      if (!Array.isArray(a.tasks) || a.tasks.length === 0) {
        throw new Error('prts: tasks 必须是非空数组（1..4 项）')
      }
      const mode: FanoutMode = a.mode === 'race' ? 'race' : 'parallel'
      const protectedRoots = deps.authority.protectedRootPaths()

      // 校验、路径收敛与按 (profile + normalizedObjective) 去重
      const unique: Array<FanoutTaskSpec & { resolvedContextFiles: string[] }> = []
      const seen = new Set<string>()
      let dedupedCount = 0
      for (let i = 0; i < Math.min(MAX_FANOUT_TASKS, a.tasks.length); i += 1) {
        const raw = a.tasks[i] as Record<string, unknown> | undefined
        if (!raw || typeof raw !== 'object') continue
        const profileRaw = typeof raw.profile === 'string' ? raw.profile.trim() : ''
        if (!VALID_PROFILES.has(profileRaw)) {
          throw new Error(`prts: 非法专才角色 '${profileRaw}'`)
        }
        const profile = profileRaw as WorkerProfileId
        const objective = typeof raw.objective === 'string' ? raw.objective.trim() : ''
        if (objective === '') {
          throw new Error('prts: fanout 子任务 objective 不能为空')
        }
        const contextFiles = Array.isArray(raw.contextFiles)
          ? raw.contextFiles.filter((f): f is string => typeof f === 'string' && f.trim() !== '')
          : []
        const resolvedContextFiles = contextFiles.map((p) => resolveWorkspacePath(p, {
          workspace: deps.workspace,
          protectedRoots,
          paramName: 'contextFiles',
          label: 'fanout 参考文件',
        }))
        const dedupeKey = `${profile}::${objective.toLowerCase().replace(/\s+/g, ' ')}`
        if (seen.has(dedupeKey)) {
          dedupedCount += 1
          continue
        }
        seen.add(dedupeKey)
        const id = typeof raw.id === 'string' && raw.id.trim() !== ''
          ? raw.id.trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 24)
          : `f${unique.length + 1}`
        const route: WorkerRouteRequest | undefined =
          raw.route === 'local' || raw.route === 'cloud' || raw.route === 'auto'
            ? raw.route
            : undefined
        unique.push({
          id,
          profile,
          objective,
          contextFiles,
          resolvedContextFiles,
          ...(route === undefined ? {} : { route }),
        })
      }

      if (unique.length === 0) {
        throw new Error('prts: fanout 去重后没有可执行的有效子任务')
      }

      const agents = deps.ctx.get('agents') as WorkerAgentsService | undefined
      if (agents === undefined) {
        throw new Error('prts_fanout: agents service unavailable')
      }

      const boundTask = deps.ledger.taskForSession(parentSid)
      const parentTaskId = boundTask !== undefined && boundTask.phase === 'active' ? boundTask.id : undefined
      const effectiveTimeoutMs = resolveSubtaskTimeoutMs({
        explicitTimeoutMs: typeof a.timeoutMs === 'number' && Number.isFinite(a.timeoutMs) && a.timeoutMs > 0
          ? Math.floor(a.timeoutMs)
          : undefined,
        parentTurnStartedAtMs: deps.parentTurnStartedAtMs?.(parentSid),
        parentTurnTimeoutMs: resolveTurnTimeoutMs(),
      })

      const batchAbort = new AbortController()
      const wallDeadlineMs = Date.now() + effectiveTimeoutMs
      let batchTainted = false
      let raceWinnerSettled = false
      const summaryWaitMs = deps.summaryWaitMs ?? DEFAULT_SUMMARY_WAIT_MS

      const runOne = async (spec: (typeof unique)[number]): Promise<FanoutItemResult> => {
        const startedAtMs = Date.now()
        const key = `fanout-${spec.id}-${randomUUID().replace(/-/g, '').slice(0, 8)}`
        const plan = planSubtask(deps.workspace, key)
        const profileDef = resolveWorkerProfile({ profile: spec.profile })
        const roleForRouting = spec.profile === 'researcher'
          ? 'scout'
          : spec.profile === 'verifier' ? 'verify' : 'deep'
        const resolvedRoute = deps.resolveWorkerRoute !== undefined
          ? deps.resolveWorkerRoute({
              profile: spec.profile,
              role: roleForRouting,
              requestedRoute: spec.route,
              concurrencyHint: unique.length,
            })
          : {
              target: (deps.isLocalBackend === true ? 'local' : 'cloud') as 'local' | 'cloud',
              provider: deps.provider,
              model: deps.model,
              isLocal: deps.isLocalBackend === true,
              reason: 'fanout-default',
            }

        const itemAbort = new AbortController()
        const onBatchAbort = (): void => { itemAbort.abort(batchAbort.signal.reason) }
        if (batchAbort.signal.aborted) itemAbort.abort()
        else batchAbort.signal.addEventListener('abort', onBatchAbort, { once: true })

        let lease: WorkerResourceLease | undefined
        let handle: WorkerAgentHandle | undefined
        let registered = false
        let itemTainted = false

        try {
          if (spec.profile === 'researcher') {
            mkdirSync(plan.dir, { recursive: true })
          } else {
            ensureSubtaskDir(plan)
          }

          if (spec.profile === 'verifier') {
            deps.authority.registerVerifierSession(plan.sessionId, {
              workDir: plan.dir,
              allowReadPaths: spec.resolvedContextFiles,
              denyReadPaths: [],
              parentSession: parentSid,
            })
          } else {
            deps.authority.registerSessionRoots(plan.sessionId, [plan.dir], parentSid)
          }
          registered = true
          activeSessions.add(plan.sessionId)
          sessionAbort.set(plan.sessionId, itemAbort)
          if (parentTaskId !== undefined) sessionToTaskId.set(plan.sessionId, parentTaskId)

          const shouldUseGpu = deps.resolveWorkerRoute !== undefined
            ? (resolvedRoute.isLocal && deps.gpuMutex !== undefined)
            : (deps.gpuMutex !== undefined)
          const resAcq = await acquireWorkerResources({
            ...(shouldUseGpu ? { gpuMutex: deps.gpuMutex } : {}),
            ...(deps.arbiter === undefined ? {} : { arbiter: deps.arbiter }),
            lane: 'background-task',
            label: `fanout:${spec.id}`,
            signal: itemAbort.signal,
            wallDeadlineMs,
          })
          if (!resAcq.ok) {
            return {
              id: spec.id ?? key,
              profile: spec.profile,
              routeTarget: resolvedRoute.target,
              model: resolvedRoute.model,
              status: resAcq.kind === 'wall-clock-exceeded' ? 'timeout' : 'cancelled',
              durationMs: Date.now() - startedAtMs,
              summary: '',
              artifacts: [],
              tainted: false,
              error: resAcq.message,
            }
          }
          lease = resAcq.lease

          if (itemAbort.signal.aborted) {
            return {
              id: spec.id ?? key,
              profile: spec.profile,
              routeTarget: resolvedRoute.target,
              model: resolvedRoute.model,
              status: 'cancelled',
              durationMs: Date.now() - startedAtMs,
              summary: '',
              artifacts: [],
              tainted: false,
            }
          }

          const allowedTools = resolveProfileAllowedTools(profileDef, deps.allowedTools)
          handle = await createWorkerAgent({
            agents,
            sessionId: plan.sessionId,
            cwd: spec.profile === 'researcher' ? deps.workspace : plan.dir,
            parentSessionId: parentSid,
            provider: resolvedRoute.provider,
            model: resolvedRoute.model,
            allowedTools,
            role: roleForRouting,
            profile: spec.profile,
            ...(resolvedRoute.reasoningEffort === undefined ? {} : { reasoningEffort: resolvedRoute.reasoningEffort }),
            ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
          })

          const prompt = buildFanoutPrompt(
            deps.workspace,
            plan.dir,
            spec.profile,
            profileDef.systemGuidance,
            spec.objective,
            spec.resolvedContextFiles,
            Math.max(5_000, wallDeadlineMs - Date.now()),
          )
          await Promise.resolve(handle.agent.followup(createUserMessage({
            content: [{ type: 'text', text: prompt }],
            source: { kind: 'user' },
          })))

          const waitMs = Math.max(1_000, wallDeadlineMs - Date.now())
          const settled = await waitIdle(handle.agent, waitMs, undefined, itemAbort.signal)
          if (!settled) {
            try { handle.agent.cancel?.({ kind: 'system' }) } catch { /* ignore */ }
            return {
              id: spec.id ?? key,
              profile: spec.profile,
              routeTarget: resolvedRoute.target,
              model: resolvedRoute.model,
              status: itemAbort.signal.aborted ? 'cancelled' : 'timeout',
              durationMs: Date.now() - startedAtMs,
              summary: '',
              artifacts: spec.profile === 'researcher' ? [] : collectDirArtifacts(plan.dir),
              tainted: deps.authority.isSessionTainted(plan.sessionId),
            }
          }

          let summary = ''
          const deadline = Date.now() + Math.min(summaryWaitMs, 5_000)
          while (Date.now() < deadline) {
            const read = assistantAfterSeq(deps.dataRoot, plan.sessionId, 0)
            if (read.text.trim() !== '') {
              summary = read.text.trim().slice(0, MAX_SUMMARY_CHARS)
              break
            }
            if (read.seq > 0) break
            await new Promise((r) => setTimeout(r, 25))
          }

          itemTainted = deps.authority.isSessionTainted(plan.sessionId)
          if (itemTainted) {
            batchTainted = true
            deps.authority.markSessionTainted(parentSid, { source: `fanout:${spec.id ?? key}` })
          }

          const artifacts = spec.profile === 'researcher' ? [] : collectDirArtifacts(plan.dir)
          if (mode === 'race' && !raceWinnerSettled) {
            raceWinnerSettled = true
            batchAbort.abort(new Error(`race-winner:${spec.id}`))
          }
          return {
            id: spec.id ?? key,
            profile: spec.profile,
            routeTarget: resolvedRoute.target,
            model: resolvedRoute.model,
            status: 'completed',
            durationMs: Date.now() - startedAtMs,
            summary,
            artifacts,
            tainted: itemTainted,
          }
        } catch (error) {
          return {
            id: spec.id ?? key,
            profile: spec.profile,
            routeTarget: resolvedRoute.target,
            model: resolvedRoute.model,
            status: itemAbort.signal.aborted ? 'cancelled' : 'failed',
            durationMs: Date.now() - startedAtMs,
            summary: '',
            artifacts: [],
            tainted: itemTainted,
            error: error instanceof Error ? error.message : String(error),
          }
        } finally {
          batchAbort.signal.removeEventListener('abort', onBatchAbort)
          if (handle !== undefined) {
            try { await handle.dispose() } catch { /* ignore */ }
          }
          lease?.release()
          activeSessions.delete(plan.sessionId)
          sessionAbort.delete(plan.sessionId)
          sessionToTaskId.delete(plan.sessionId)
          if (registered) {
            try {
              if (deps.authority.isSessionTainted(plan.sessionId)) {
                batchTainted = true
                deps.authority.markSessionTainted(parentSid, { source: `fanout:${spec.id ?? key}` })
              }
              deps.authority.releaseSession(plan.sessionId)
            } catch { /* ignore */ }
          }
        }
      }

      const results = await Promise.all(unique.map((u) => runOne(u)))
      const hasWriteWork = results.some(
        (r) => r.status === 'completed' && (r.profile === 'coder' || r.profile === 'analyst'),
      )
      const hasVerifier = unique.some((u) => u.profile === 'verifier')
      const verificationGap = hasWriteWork && !hasVerifier
        ? '本批包含写/分析专才产出且无 verifier 盲验；重要交付前请调用独立核验，不得仅凭子任务自述直接采信。'
        : undefined

      return {
        mode,
        total: results.length,
        completed: results.filter((r) => r.status === 'completed').length,
        failed: results.filter((r) => r.status === 'failed' || r.status === 'timeout').length,
        dedupedCount,
        tainted: batchTainted || deps.authority.isSessionTainted(parentSid),
        ...(verificationGap === undefined ? {} : { verificationGap }),
        results,
      }
    },
  })

  return {
    names,
    isFanoutSession: (sid) => activeSessions.has(sid),
    taskIdForSession: (sid) => sessionToTaskId.get(sid),
    abortTaskSessions(taskId: TaskId): number {
      let count = 0
      for (const [sid, tid] of sessionToTaskId) {
        if (tid !== taskId) continue
        const ac = sessionAbort.get(sid)
        if (ac !== undefined && !ac.signal.aborted) {
          ac.abort(new Error(`task ${taskId} aborted`))
          count += 1
        }
      }
      return count
    },
    dispose(): void {
      for (const ac of sessionAbort.values()) {
        try { ac.abort(new Error('fanout-tools disposed')) } catch { /* ignore */ }
      }
      for (const off of disposers.splice(0)) {
        try { off() } catch { /* ignore */ }
      }
      names.length = 0
    },
  }
}
