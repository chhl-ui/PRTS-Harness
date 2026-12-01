/**
 * Tier 3 真瞬态尾巴拦截器（P1-a / ADR-11 / E1）。
 *
 * 将被标记为易失的 Tier 3 状态信号（`emotion` / `proactive` / `task-reminder` /
 * `intent` / `skill`）从 `agent/pre-step` 持久化历史路径剥离，改为仅在 `llm/stream`
 * 请求构造瞬间作为独立尾块消息追加到 `options.messages` 末尾：
 * - 不写入 `session.v4.jsonl`，避免 30 轮后对话窗口被过期状态注入撑胀 3×；
 * - 严格放在当轮 `U_t` / `tool_result` 与持久化注入之后，确保前序 `U_{t-1} / A_{t-1}`
 *   在下一轮剥离 `S_{t-1}` 时仍留在 KV Cache 前缀内；
 * - 同一步发生 `agent/request-error` 重试时不清除，保证重试仍能拿到同一尾块；
 * - 监听 `session/event` 的 `step/end` 与 `turn/end` 以及 `session/disposed` 清理，
 *   防止跨步或异常中止后泄漏旧尾块。
 */
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { coalesceEphemeralTail } from './ephemeral-coalesce.ts'

export const DEFAULT_EPHEMERAL_CHAINS = [
  'emotion',
  'proactive',
  'task-reminder',
  'task-workbench',
  'loop-hint',
  'intent',
  'skill',
  'meta-asset',
  'explore-board',
] as const

export interface EphemeralTailContext {
  on(
    name: string,
    fn: (...args: any[]) => any,
    options?: { global?: boolean; prepend?: boolean },
  ): () => void
  get?(name: string): unknown
}

export interface EphemeralTailLlmLike {
  stream(options: unknown): unknown
}

export interface EphemeralTailOptions {
  /** 注入 `llm` 服务（优先于 `ctx.get('llm')`）；用于测试与解耦。 */
  getLlm?: () => EphemeralTailLlmLike | undefined
  /** 覆盖 `isAgentLoopRequest` 判定（仅测试用，默认走 `@deepseek-ai/dsh-llm`）。 */
  isAgentRequest?: (options: unknown) => boolean
  /** 将多条易失尾块合并为 1 条紧凑 `[系统态势]` 尾块并剥离重复免责句，默认 false 保持单测兼容；`start.ts` 默认开启。 */
  coalesce?: boolean
}

export interface EphemeralTailController {
  set(sessionId: string, messages: readonly unknown[]): void
  peek(sessionId: string): readonly unknown[]
  clear(sessionId: string): void
  dispose(): void
}

function sessionIdOf(session: unknown): string | undefined {
  const id = (session as { id?: unknown } | undefined)?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

export function attachEphemeralTail(
  ctx: EphemeralTailContext,
  opts: EphemeralTailOptions = {},
): EphemeralTailController {
  const pendingBySession = new Map<string, readonly unknown[]>()
  const bypass = new WeakSet<object>()
  const checkAgentRequest = opts.isAgentRequest ?? ((req: unknown) => isAgentLoopRequest(req as never))

  const offStream = ctx.on(
    'llm/stream',
    (options: unknown, next: () => unknown) => {
      if (options === null || typeof options !== 'object' || bypass.has(options)) {
        return next()
      }
      if (!checkAgentRequest(options)) {
        return next()
      }
      const sessionId = (options as { sessionId?: unknown }).sessionId
      if (typeof sessionId !== 'string' || sessionId === '') {
        return next()
      }
      const tail = pendingBySession.get(sessionId)
      if (tail === undefined || tail.length === 0) {
        return next()
      }

      const llm = opts.getLlm?.() ?? (ctx.get?.('llm') as EphemeralTailLlmLike | undefined)
      if (llm === undefined || typeof llm.stream !== 'function') {
        return next()
      }

      const baseMessages = Array.isArray((options as { messages?: unknown[] }).messages)
        ? (options as { messages: readonly unknown[] }).messages
        : []
      // 保持外层对象非冻结（避免对含 AbortSignal 的对象调用 deepFreeze），仅冻结拼接后的 messages 数组。
      const augmented = {
        ...(options as Record<string, unknown>),
        messages: Object.freeze([...baseMessages, ...tail]),
      }
      bypass.add(augmented)
      return llm.stream(augmented)
    },
    { global: true },
  )

  const offSessionEvent = ctx.on('session/event', (session: unknown, event: unknown) => {
    const type = (event as { type?: unknown } | undefined)?.type
    if (type !== 'step/end' && type !== 'turn/end') return
    const sid = sessionIdOf(session)
    if (sid !== undefined) pendingBySession.delete(sid)
  })

  const offSessionDisposed = ctx.on('session/disposed', (session: unknown) => {
    const sid = sessionIdOf(session)
    if (sid !== undefined) pendingBySession.delete(sid)
  })

  return {
    set(sessionId: string, messages: readonly unknown[]): void {
      if (sessionId === '') return
      if (messages.length === 0) {
        pendingBySession.delete(sessionId)
        return
      }
      if (opts.coalesce === true) {
        try {
          const merged = coalesceEphemeralTail(messages)
          pendingBySession.set(sessionId, merged.length > 0 ? merged : [...messages])
          return
        } catch { /* 合包失败回落原数组直发，绝不丢尾块 */ }
      }
      pendingBySession.set(sessionId, [...messages])
    },
    peek(sessionId: string): readonly unknown[] {
      return pendingBySession.get(sessionId) ?? []
    },
    clear(sessionId: string): void {
      if (sessionId === '') return
      pendingBySession.delete(sessionId)
    },
    dispose(): void {
      pendingBySession.clear()
      offStream()
      offSessionEvent()
      offSessionDisposed()
    },
  }
}
