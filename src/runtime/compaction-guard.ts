/**
 * Phase 1C：本地推理模型上下文压缩（Compaction）护栏。
 *
 * 背景：
 * `@deepseek-ai/dsh-compaction-basic` 发起 `purpose: 'compaction'` 摘要请求时仍附带全部工具定义，
 * 导致本地推理模型（如 `sage-a1.5-q8`）反复尝试调用工具（无正文失败，或吐出 1 句话工具前导语
 * 覆盖整个会话历史）。
 *
 * 本模块在不修改 `node_modules` 的前提下挂在 `llm/stream` waterfall 钩子：
 * 1. 仅拦截 `options.purpose === 'compaction'`；
 * 2. 本地路由请求剥离 `tools` 与 `toolChoice`（保留 `toolHistory` 供历史消息序列化），
 *    并在末尾 user 提示追加明确禁工具摘要约束；云端路由保留 `tools` 维持前缀缓存；
 * 3. 全路由启用流式质量门禁：若检测到工具调用、空正文、长对话下过短（< 80 字）或工具前导语，
 *    将终止 `finish` chunk 转为 `{ kind: 'error', failure: { code: 'COMPACTION_DEGENERATE_SUMMARY', ... } }`，
 *    使 `dsh-compaction-basic` fail-closed 拒绝覆写历史。
 */

export const COMPACTION_DEGENERATE_CODE = 'COMPACTION_DEGENERATE_SUMMARY'

const COMPACTION_NO_TOOLS_CONSTRAINT =
  '\n\n[强制要求] 本次摘要请求无可用工具。严禁调用任何工具，也严禁输出“让我运行/用反射获取/Let me run”等过渡前导短句。请直接输出完整、结构化的纯文本会话摘要（涵盖目标、已完成进展、关键路径/参数与待办事项）。'

const TOOL_PREFACE_TAIL_RE =
  /(?:让我(?:来|先)?(?:运行|执行|查[看找]|检[查测]|测试|读[取]?|写[入]?|改[一下]?|试试)|先(?:看看|运行|执行|检查|测试|获取|确认)|用反射获取|Let me (?:run|check|test|inspect|execute|read|write|try|verify)(?:\s+[\w-]+){0,4}|I(?:'ll| will) (?:run|check|test|execute|inspect)(?:\s+[\w-]+){0,4})\s*[:：…]?\s*$/i

/** 本地模型在 tools 被剥离后仍可能以纯文本吐出原始 XML 工具调用标签，必须直接判退化。 */
const RAW_TOOL_CALL_TAG_RE = /<\/?tool_call\b|<function\s*=|<parameter\s*=/i

export interface CompactionSummaryCheck {
  ok: boolean
  reason?: string
}

export interface CompactionValidationInput {
  hasToolCall: boolean
  messageCount: number
  minChars?: number
}

export function validateCompactionSummary(
  text: string,
  input: CompactionValidationInput,
): CompactionSummaryCheck {
  if (input.hasToolCall) {
    return { ok: false, reason: 'compaction model emitted tool call instead of plain-text summary' }
  }
  const trimmed = text.trim()
  if (trimmed.length === 0) {
    return { ok: false, reason: 'compaction produced empty text summary' }
  }
  if (RAW_TOOL_CALL_TAG_RE.test(trimmed)) {
    return { ok: false, reason: 'compaction summary contained raw tool-call XML markup' }
  }
  const minChars = input.minChars ?? 80
  if (input.messageCount >= 4 && trimmed.length < minChars) {
    return {
      ok: false,
      reason: `compaction summary too short (${trimmed.length} chars < ${minChars} for ${input.messageCount} messages)`,
    }
  }
  if (trimmed.length < 240 && TOOL_PREFACE_TAIL_RE.test(trimmed)) {
    return { ok: false, reason: 'compaction summary ended with tool-preface phrasing' }
  }
  if (trimmed.length < 160 && !trimmed.includes('\n') && /[:：]$/.test(trimmed)) {
    return { ok: false, reason: 'compaction summary is a single trailing-colon preface line' }
  }
  return { ok: true }
}

export interface CompactionGuardContext {
  on(
    name: string,
    fn: (options: unknown, next: () => unknown) => unknown,
    options?: { global?: boolean; prepend?: boolean },
  ): () => void
  get?(name: string): unknown
}

export interface CompactionGuardOptions {
  /** 判断该次 `llm/stream` 请求是否指向本地后端（true 时剥离 tools + 追加禁工具提示）。 */
  isLocalRequest: (options: Record<string, unknown>) => boolean
  /** 可选直接注入 llm.stream（缺省通过 `ctx.get('llm')` 解析）。 */
  getLlm?: () => { stream(options: unknown): AsyncIterable<unknown> } | undefined
  /** 长会话（messageCount >= 4）最低有效摘要字符数，默认 80。 */
  minChars?: number
  /** 拦截到退化摘要时的观测回调。 */
  onRejected?: (info: { sessionId?: string; reason: string; textLength: number; hasToolCall: boolean }) => void
}

export interface CompactionGuard {
  dispose(): void
}

function appendNoToolsConstraint(messages: readonly unknown[]): readonly unknown[] {
  if (messages.length === 0) {
    return Object.freeze([
      Object.freeze({
        role: 'user',
        content: Object.freeze([{ type: 'text', text: COMPACTION_NO_TOOLS_CONSTRAINT.trim() }]),
      }),
    ])
  }
  const last = messages[messages.length - 1]
  if (last !== null && typeof last === 'object' && (last as { role?: unknown }).role === 'user') {
    const content = (last as { content?: unknown }).content
    if (Array.isArray(content)) {
      const nextLast = Object.freeze({
        ...(last as Record<string, unknown>),
        content: Object.freeze([...content, { type: 'text', text: COMPACTION_NO_TOOLS_CONSTRAINT }]),
      })
      return Object.freeze([...messages.slice(0, -1), nextLast])
    }
    if (typeof content === 'string') {
      const nextLast = Object.freeze({
        ...(last as Record<string, unknown>),
        content: `${content}${COMPACTION_NO_TOOLS_CONSTRAINT}`,
      })
      return Object.freeze([...messages.slice(0, -1), nextLast])
    }
  }
  return Object.freeze([
    ...messages,
    Object.freeze({
      role: 'user',
      content: Object.freeze([{ type: 'text', text: COMPACTION_NO_TOOLS_CONSTRAINT.trim() }]),
    }),
  ])
}

async function* wrapCompactionStream(
  source: AsyncIterable<unknown>,
  meta: {
    sessionId?: string
    messageCount: number
    minChars: number
    onRejected?: CompactionGuardOptions['onRejected']
  },
): AsyncGenerator<unknown> {
  let hasToolCall = false
  let sawFinish = false
  const textParts: string[] = []

  const makeFailureChunk = (reason: string) => ({
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        message: `${COMPACTION_DEGENERATE_CODE}: ${reason}`,
        code: COMPACTION_DEGENERATE_CODE,
      },
    },
  })

  for await (const raw of source) {
    const chunk = raw as {
      type?: unknown
      text?: unknown
      blockType?: unknown
      block?: { type?: unknown; text?: unknown }
      reason?: { kind?: unknown }
    } | null

    if (chunk !== null && typeof chunk === 'object') {
      if (
        chunk.type === 'tool-call-delta'
        || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')
        || (chunk.type === 'block-end' && chunk.block?.type === 'tool-call')
      ) {
        hasToolCall = true
      } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        textParts.push(chunk.text)
      } else if (chunk.type === 'finish') {
        sawFinish = true
        const kind = chunk.reason?.kind
        if (kind === 'error' || kind === 'aborted' || kind === 'max-tokens') {
          yield raw
          continue
        }
        if (kind === 'tool-calls') hasToolCall = true
        const fullText = textParts.join('')
        const verdict = validateCompactionSummary(fullText, {
          hasToolCall,
          messageCount: meta.messageCount,
          minChars: meta.minChars,
        })
        if (!verdict.ok) {
          const reason = verdict.reason ?? 'degenerate compaction output'
          try {
            meta.onRejected?.({
              ...(meta.sessionId === undefined ? {} : { sessionId: meta.sessionId }),
              reason,
              textLength: fullText.trim().length,
              hasToolCall,
            })
          } catch { /* 观测回调失败不影响护栏拦截 */ }
          yield makeFailureChunk(reason)
          continue
        }
      }
    }
    yield raw
  }

  if (!sawFinish) {
    const fullText = textParts.join('')
    const verdict = validateCompactionSummary(fullText, {
      hasToolCall,
      messageCount: meta.messageCount,
      minChars: meta.minChars,
    })
    if (!verdict.ok) {
      const reason = verdict.reason ?? 'degenerate compaction output'
      try {
        meta.onRejected?.({
          ...(meta.sessionId === undefined ? {} : { sessionId: meta.sessionId }),
          reason,
          textLength: fullText.trim().length,
          hasToolCall,
        })
      } catch { /* ignore */ }
      yield makeFailureChunk(reason)
    }
  }
}

export function attachCompactionGuard(
  ctx: CompactionGuardContext,
  opts: CompactionGuardOptions,
): CompactionGuard {
  const bypass = new WeakSet<object>()
  const minChars = opts.minChars ?? 80

  const off = ctx.on(
    'llm/stream',
    (options: unknown, next: () => unknown) => {
      if (options === null || typeof options !== 'object') return next()
      const rec = options as Record<string, unknown>
      if (rec.purpose !== 'compaction') return next()
      if (bypass.has(rec)) return next()

      const messages = Array.isArray(rec.messages) ? rec.messages : []
      const sessionId = typeof rec.sessionId === 'string' && rec.sessionId !== '' ? rec.sessionId : undefined

      let stream: unknown
      if (opts.isLocalRequest(rec)) {
        const llm = opts.getLlm?.() ?? (ctx.get?.('llm') as { stream?(o: unknown): AsyncIterable<unknown> } | undefined)
        const patched: Record<string, unknown> = { ...rec }
        delete patched.tools
        delete patched.toolChoice
        patched.reasoningEffort = 'off'
        patched.messages = appendNoToolsConstraint(messages)
        bypass.add(patched)
        stream = llm !== undefined && typeof llm.stream === 'function'
          ? llm.stream(patched)
          : next()
      } else {
        stream = next()
      }

      if (stream !== null && typeof stream === 'object' && Symbol.asyncIterator in (stream as object)) {
        return wrapCompactionStream(stream as AsyncIterable<unknown>, {
          ...(sessionId === undefined ? {} : { sessionId }),
          messageCount: messages.length,
          minChars,
          ...(opts.onRejected === undefined ? {} : { onRejected: opts.onRejected }),
        })
      }
      return stream
    },
    { global: true },
  )

  return {
    dispose() {
      off()
    },
  }
}
