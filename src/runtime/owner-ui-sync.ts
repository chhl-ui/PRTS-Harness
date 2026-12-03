/**
 * Tier 2 `[owner-ui]` 确定性操作回执注入（ADR-14 / P2-a）：
 *
 * 博士在工作台控制面板通过 `owner/mutate` 直接执行状态变更（激活/暂停/恢复/
 * 解除阻塞/验收/钉住记忆/切换专注静默/切换人格/采用或退役技能）后，将极简
 * 同步回执排入当前会话队列，在下一轮模型请求时写入持久化 Tier 2 对话上下文，
 * 避免模型在不知情的情况下按旧状态继续工作。
 *
 * 纪律：
 * - 消息 id 固定使用 `owner-ui-` 前缀，不进 Tier 3 易失/可裁剪注入链；
 * - 同一 `(sessionId, turn)` 内多步调用保持幂等，回合结束（`turn/end`）即清，
 *   不会在后续轮次重复出现；
 * - 异常仅打日志，不阻断 `agent/pre-step` 正常放行。
 */
import { randomUUID } from 'node:crypto'

export interface OwnerUiReceiptQueue {
  enqueue(sessionId: string, receipt: string): void
  peek(sessionId: string): readonly string[]
  takeForTurn(sessionId: string, turn: number, step?: number): readonly string[]
  clearTurn(sessionId: string): void
  clearSession(sessionId: string): void
}

export interface OwnerUiSyncContext {
  on(
    name: string,
    fn: (...args: any[]) => any,
    options?: { global?: boolean; prepend?: boolean },
  ): () => void
}

interface PreStepPayload {
  agent?: { session?: { id?: string } }
  turn?: number
  step?: number
}

type Decision = { kind?: string; messages?: unknown[] }

function sessionIdOf(session: unknown): string | undefined {
  const id = (session as { id?: unknown } | undefined)?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

export function createOwnerUiReceiptQueue(): OwnerUiReceiptQueue {
  const pendingBySession = new Map<string, string[]>()
  const activeTurnBySession = new Map<string, { turn: number; step: number; receipts: string[] }>()

  return {
    enqueue(sessionId: string, receipt: string): void {
      const clean = receipt.trim()
      if (clean === '') return
      const key = sessionId.trim() === '' ? '*' : sessionId.trim()
      const list = pendingBySession.get(key) ?? []
      if (!list.includes(clean)) list.push(clean)
      pendingBySession.set(key, list)
    },

    peek(sessionId: string): readonly string[] {
      const inflight = activeTurnBySession.get(sessionId)?.receipts ?? []
      const direct = sessionId !== '' ? (pendingBySession.get(sessionId) ?? []) : []
      const global = pendingBySession.get('*') ?? []
      return [...inflight, ...direct, ...global]
    },

    takeForTurn(sessionId: string, turn: number, step = 0): readonly string[] {
      if (sessionId === '') return []
      const stepKey = Number.isFinite(step) ? step : 0
      const current = activeTurnBySession.get(sessionId)
      if (current !== undefined && current.turn === turn && current.step === stepKey) {
        return current.receipts
      }

      const direct = pendingBySession.get(sessionId) ?? []
      const global = pendingBySession.get('*') ?? []
      pendingBySession.delete(sessionId)
      pendingBySession.delete('*')
      const merged: string[] = []
      for (const item of [...direct, ...global]) {
        if (!merged.includes(item)) merged.push(item)
      }
      activeTurnBySession.set(sessionId, { turn, step: stepKey, receipts: merged })
      return merged
    },

    clearTurn(sessionId: string): void {
      if (sessionId === '') return
      activeTurnBySession.delete(sessionId)
    },

    clearSession(sessionId: string): void {
      if (sessionId === '') return
      pendingBySession.delete(sessionId)
      activeTurnBySession.delete(sessionId)
    },
  }
}

export function renderOwnerUiReceipt(receipts: readonly string[]): string {
  const lines = receipts.map((r) => `- ${r}`)
  return `[owner-ui] 博士刚通过控制面板直接执行了以下变更（已落库，请按最新状态继续）：\n${lines.join('\n')}`
}

export function attachOwnerUiSync(
  ctx: OwnerUiSyncContext,
  queue: OwnerUiReceiptQueue,
): { dispose(): void } {
  const offPreStep = ctx.on('agent/pre-step', async (payload: unknown, next: () => Promise<unknown>) => {
    const decision = (await next()) as Decision
    try {
      if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
      const p = payload as PreStepPayload
      const sid = p?.agent?.session?.id
      if (typeof sid !== 'string' || sid === '') return decision
      const turn = typeof p.turn === 'number' && Number.isFinite(p.turn) ? p.turn : 0
      const step = typeof p.step === 'number' && Number.isFinite(p.step) ? p.step : 0
      const receipts = queue.takeForTurn(sid, turn, step)
      if (receipts.length === 0) return decision

      return {
        ...decision,
        messages: [
          ...decision.messages,
          {
            id: `owner-ui-${randomUUID()}`,
            role: 'user',
            content: [{ type: 'text', text: renderOwnerUiReceipt(receipts) }],
            source: { kind: 'user' },
          },
        ],
      }
    } catch (error) {
      console.error(`[prts] owner-ui sync failed: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  })

  const offSessionEvent = ctx.on('session/event', (session: unknown, event: unknown) => {
    const type = (event as { type?: unknown } | undefined)?.type
    if (type !== 'turn/end') return
    const sid = sessionIdOf(session)
    if (sid !== undefined) queue.clearTurn(sid)
  })

  const offDisposed = ctx.on('session/disposed', (session: unknown) => {
    const sid = sessionIdOf(session)
    if (sid !== undefined) queue.clearSession(sid)
  })

  return {
    dispose(): void {
      offPreStep()
      offSessionEvent()
      offDisposed()
    },
  }
}
