/**
 * 压缩摘要回表宿主桥（`docs/design-unbounded-context-2026-11-14.md` §5.2 第 3 条）：
 *
 * 背景：DSH `dsh-compaction-basic` 在上下文压缩完成时会调 `session.append('compaction/summary', ...)`，
 * 而 `dsh-session` 在 `session.commit` 时同步广播 `session/event`（参数为 `(session, event)`）。
 * 此前压缩生成的摘要只留在会话 jsonl 里，不进入 `mem_summaries`，导致 `MemoryStore.search`
 * 的 `summary-expand`（命中摘要回表展开 `source_turn_ids` 原文）在真实压缩路径上无数据可用。
 *
 * 本模块订阅 `session/event`：
 * 1. 过滤 `event.type === 'compaction/summary'`；
 * 2. 提取摘要正文与 `compactionId`（以 `compact-<compactionId>` 作为幂等 `summaryId`）；
 * 3. 取当前会话已落库的 `turnsForSession(sessionId)` 作为 `sourceTurnIds`，写入 `store.putSummary`；
 * 4. 触发 `onCompacted(sessionId)`（通知宿主打开该会话的 `includeOwnSession` 回填开关）。
 */
import { extractSlideOutConstraints, type MemoryStore } from '../memory/index.ts'

export interface SessionEventContext {
  on(name: string, fn: (session: unknown, event: unknown) => void): () => void
}

export interface CompactionSummaryBridgeDeps {
  store: MemoryStore
  /** 单次关联的会话历史 turn 上限，默认 200。 */
  maxSourceTurns?: number
  /** 压缩实际发生时的回调（例如打开该会话的 `includeOwnSession` 记忆回填）。 */
  onCompacted?: (sessionId: string) => void
  /** 是否在落库压缩摘要时抽取滑出前关键约束，默认 true。 */
  extractConstraints?: boolean
  /** 约束抽取完成回调（仅当 extractConstraints 未禁用且执行成功时触发）。 */
  onConstraintsExtracted?: (info: {
    sessionId: string
    extracted: number
    added: number
    factIds: string[]
  }) => void
}

export interface CompactionSummaryBridge {
  dispose(): void
}

function extractSummaryText(summary: unknown): string {
  if (typeof summary === 'string') return summary.trim()
  if (!Array.isArray(summary)) return ''
  return summary
    .map((block) => (
      block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        ? String((block as { text?: unknown }).text ?? '')
        : ''
    ))
    .join('\n')
    .trim()
}

export function attachCompactionSummaryBridge(
  ctx: SessionEventContext,
  deps: CompactionSummaryBridgeDeps,
): CompactionSummaryBridge {
  const maxSourceTurns = deps.maxSourceTurns ?? 200

  const off = ctx.on('session/event', (session: unknown, event: unknown) => {
    try {
      const ev = event as {
        type?: unknown
        data?: {
          compactionId?: unknown
          summary?: unknown
        }
      } | undefined
      if (ev?.type !== 'compaction/summary') return

      const sessionId = (session as { id?: unknown } | undefined)?.id
      if (typeof sessionId !== 'string' || sessionId.trim() === '') return

      const text = extractSummaryText(ev.data?.summary)
      if (text === '') return

      const rawCompactionId = ev.data?.compactionId
      const summaryId = typeof rawCompactionId === 'string' && rawCompactionId.trim() !== ''
        ? `compact-${rawCompactionId.trim()}`
        : undefined

      const turns = deps.store.turnsForSession(sessionId, { limit: maxSourceTurns })
      deps.store.putSummary({
        ...(summaryId === undefined ? {} : { summaryId }),
        subjectKind: 'compaction',
        subjectId: sessionId,
        text,
        sourceTurnIds: turns.map((t) => t.turnId),
      })
      if (deps.extractConstraints !== false && turns.length > 0) {
        try {
          const res = extractSlideOutConstraints(deps.store, turns, { sessionId })
          deps.onConstraintsExtracted?.({ sessionId, ...res })
        } catch (extractError) {
          console.error(
            `[prts] slide-out constraint extraction failed: ${
              extractError instanceof Error ? extractError.message : String(extractError)
            }`,
          )
        }
      }
      deps.onCompacted?.(sessionId)
    } catch (error) {
      // 摘要入库是增强索引，绝不阻断 DSH 会话事件流
      console.error(`[prts] compaction summary bridge failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  return { dispose: off }
}
