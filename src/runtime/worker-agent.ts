/**
 * 统一子会话 Worker 工厂（`subtask.ts` 与 `background-actors.ts` 共用，修复 F2）：
 *
 * 统一挂载：
 * - `applySubtaskToolPolicy(agentCtx.get('tools'), allowedTools)`（除非 `PRTS_SUBTASK_TOOLS === 'off'`）
 * - `resolveSubtaskReasoningEffort(env)`
 * - `origin: 'subagent'` 与 `delegationDepth: 1`
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { applySubtaskToolPolicy, resolveSubtaskReasoningEffort } from './subtask.ts'
import type { WorkerProfileId } from './worker-profiles.ts'

/** 统一封装子会话文本用户消息，隔离 `@deepseek-ai/dsh-llm` 依赖不泄漏出 `src/runtime/`。 */
export function createWorkerUserMessage(text: string): unknown {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

export type WorkerRole = 'general' | 'verify' | 'background' | 'scout' | 'deep'

export interface WorkerAgentLike {
  status: string
  followup(m: unknown): void | Promise<void>
  steer?(message: unknown): void
  cancel?(actor?: unknown): void
}

export interface WorkerAgentHandle {
  agent: WorkerAgentLike
  dispose(): Promise<void>
}

export interface WorkerAgentsService {
  create(o: unknown): Promise<WorkerAgentHandle>
  resume?(o: unknown): Promise<WorkerAgentHandle>
}

export interface CreateWorkerAgentOptions {
  agents: WorkerAgentsService
  sessionId: string
  cwd: string
  parentSessionId: string
  provider: string
  model: string
  allowedTools?: readonly string[]
  role?: WorkerRole
  profile?: WorkerProfileId
  reasoningEffort?: string
  env?: NodeJS.ProcessEnv
  onSessionRoute?: (sessionId: string, provider: string, model: string) => void
}

export interface ResumeWorkerAgentOptions {
  agents: WorkerAgentsService
  sessionId: string
  provider: string
  model: string
  allowedTools?: readonly string[]
  role?: WorkerRole
  profile?: WorkerProfileId
  reasoningEffort?: string
  env?: NodeJS.ProcessEnv
  onSessionRoute?: (sessionId: string, provider: string, model: string) => void
}

function resolveWorkerEffort(
  role: WorkerRole | undefined,
  profile: WorkerProfileId | undefined,
  explicit: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
): string | undefined {
  if (explicit !== undefined) return explicit
  if (profile === 'researcher' || role === 'scout') {
    return resolveSubtaskReasoningEffort(env)
  }
  return resolveSubtaskReasoningEffort(env)
}

function buildWorkerSetup(
  allowedTools: readonly string[] | undefined,
  env: NodeJS.ProcessEnv | undefined,
): ((agentCtx: { get(name: string): unknown }) => void) | undefined {
  if ((env ?? process.env).PRTS_SUBTASK_TOOLS === 'off') return undefined
  return (agentCtx: { get(name: string): unknown }): void => {
    applySubtaskToolPolicy(agentCtx.get('tools'), allowedTools)
  }
}

export async function createWorkerAgent(opts: CreateWorkerAgentOptions): Promise<WorkerAgentHandle> {
  const effort = resolveWorkerEffort(opts.role, opts.profile, opts.reasoningEffort, opts.env)
  const setup = buildWorkerSetup(opts.allowedTools, opts.env)
  opts.onSessionRoute?.(opts.sessionId, opts.provider, opts.model)
  return opts.agents.create({
    sessionId: opts.sessionId,
    meta: {
      cwd: opts.cwd,
      origin: 'subagent',
      parentSession: opts.parentSessionId,
      delegationDepth: 1,
    },
    agentOptions: {
      provider: opts.provider,
      model: opts.model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    },
    ...(setup === undefined ? {} : { setup }),
  })
}

export async function resumeWorkerAgent(opts: ResumeWorkerAgentOptions): Promise<WorkerAgentHandle> {
  if (typeof opts.agents.resume !== 'function') {
    throw new Error('worker-agent: agents.resume is unavailable')
  }
  const effort = resolveWorkerEffort(opts.role, opts.profile, opts.reasoningEffort, opts.env)
  const setup = buildWorkerSetup(opts.allowedTools, opts.env)
  opts.onSessionRoute?.(opts.sessionId, opts.provider, opts.model)
  return opts.agents.resume({
    resumeSessionId: opts.sessionId,
    agentOptions: {
      provider: opts.provider,
      model: opts.model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    },
    ...(setup === undefined ? {} : { setup }),
  })
}
