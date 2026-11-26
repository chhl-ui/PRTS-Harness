/**
 * 本地回环 Anthropic Messages SSE 兼容层（针对 `llama-server` 的事件缺口）。
 *
 * 根因（2026-11-22 真机联调实测）：
 * `llama.cpp b12626` 的 `POST /v1/messages` 在发起 `tool_use` 块时发出：
 * `{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"...","name":"read"}}`
 * 省略了 `input` 字段；而上游 `@deepseek-ai/dsh-llm-deepseek` 在 `startBlock` 里严格调用
 * `object(native.input)`，导致模型一调工具就抛 `LlmError(MALFORMED_RESPONSE)`。
 *
 * 边界：仅在 `DEEPSEEK_BASE_URL` 指向本地回环地址时安装，且仅重整响应头为 `text/event-stream` 的
 * `/v1/messages` 成功响应流；官方 DeepSeek API、非 SSE 响应与出错响应一律原样放过。
 */

export interface FetchTarget {
  fetch: typeof fetch
}

interface TargetState {
  original: typeof fetch
  wrapped: typeof fetch
  entries: Map<symbol, string>
}

const activeTargets = new WeakMap<FetchTarget, TargetState>()

/**
 * 为缺省 `input` 字段的 `content_block_start(tool_use)` SSE `data:` 行补齐 `"input":{}`。
 * 其余事件、已有 `input`、非法 JSON 或非 `data:` 行一律原样返回。
 */
export function normalizeAnthropicSseLine(line: string): string {
  if (!line.startsWith('data:')) return line
  if (!line.includes('"content_block_start"') || !line.includes('"tool_use"')) return line

  const rawPayload = line.slice(5).trim()
  if (!rawPayload.startsWith('{')) return line

  let parsed: unknown
  try {
    parsed = JSON.parse(rawPayload)
  } catch {
    return line
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return line
  const event = parsed as { type?: unknown; content_block?: unknown }
  if (event.type !== 'content_block_start') return line

  const block = event.content_block
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return line
  const toolBlock = block as { type?: unknown; input?: unknown }
  if (toolBlock.type !== 'tool_use' || toolBlock.input !== undefined) return line

  toolBlock.input = {}
  return `data: ${JSON.stringify(parsed)}`
}

/**
 * 按流增量规范化 Anthropic SSE 字节流：跨 chunk 的 UTF-8 多字节字符与换行不断裂，
 * 保留原始换行符（`\r\n` / `\n`），不在内存中整段缓冲。
 */
export function normalizeAnthropicSseStream(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder('utf-8')
  const encoder = new TextEncoder()
  const reader = body.getReader()
  let buffer = ''

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        const { value, done } = await reader.read()
        if (done) {
          buffer += decoder.decode()
          let start = 0
          let out = ''
          while (true) {
            const nl = buffer.indexOf('\n', start)
            if (nl === -1) break
            const rawLine = buffer.slice(start, nl)
            const hasCr = rawLine.endsWith('\r')
            const cleanLine = hasCr ? rawLine.slice(0, -1) : rawLine
            out += `${normalizeAnthropicSseLine(cleanLine)}${hasCr ? '\r\n' : '\n'}`
            start = nl + 1
          }
          const tail = buffer.slice(start)
          if (tail.length > 0) {
            const hasCr = tail.endsWith('\r')
            const cleanTail = hasCr ? tail.slice(0, -1) : tail
            out += `${normalizeAnthropicSseLine(cleanTail)}${hasCr ? '\r' : ''}`
          }
          if (out.length > 0) controller.enqueue(encoder.encode(out))
          controller.close()
          return
        }

        buffer += decoder.decode(value, { stream: true })
        let start = 0
        let out = ''
        while (true) {
          const nl = buffer.indexOf('\n', start)
          if (nl === -1) break
          const rawLine = buffer.slice(start, nl)
          const hasCr = rawLine.endsWith('\r')
          const cleanLine = hasCr ? rawLine.slice(0, -1) : rawLine
          out += `${normalizeAnthropicSseLine(cleanLine)}${hasCr ? '\r\n' : '\n'}`
          start = nl + 1
        }
        buffer = buffer.slice(start)
        if (out.length > 0) {
          controller.enqueue(encoder.encode(out))
          return
        }
      }
    },
    async cancel(reason) {
      await reader.cancel(reason)
    },
  })
}

/**
 * 仅对显式指向本机回环地址的 HTTP(S) `baseUrl` 返回 `true`；空值或远端端点返回 `false`。
 */
export function isLocalLoopbackBaseUrl(baseUrl: string | undefined): boolean {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return false
  let parsed: URL
  try {
    parsed = new URL(baseUrl.trim())
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const host = parsed.hostname.toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
}

/**
 * 按与 `dsh-llm-deepseek` `messagesApiRoot` 一致的口径判定请求是否命中 `<baseUrl>[/v1]/messages`。
 */
export function isAnthropicMessagesUrl(url: string, baseUrl: string): boolean {
  let reqUrl: URL
  let base: URL
  try {
    reqUrl = new URL(url)
    base = new URL(baseUrl.trim())
  } catch {
    return false
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') return false
  const normalizedBase = base.href.replace(/\/+$/u, '')
  const trimmedPath = base.pathname.replace(/\/+$/u, '')
  const root = trimmedPath.endsWith('/v1') ? normalizedBase : `${normalizedBase}/v1`
  return reqUrl.href === `${root}/messages`
}

const EFFORT_THINKING_BUDGET: Record<string, number> = {
  low: 384,
  high: 1024,
  max: 3072,
}

export type LocalStepPhase = 'default' | 'follow-up' | 'evidence-ready' | 'closing'

export interface LocalThinkingPolicy {
  explore: number
  verify: number
  closing: number
}

function extractTextFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const item of content) {
    if (item !== null && typeof item === 'object' && (item as { type?: unknown }).type === 'text') {
      const t = (item as { text?: unknown }).text
      if (typeof t === 'string') out += `${t}\n`
    }
  }
  return out
}

/**
 * 根据请求消息尾部判断当前本地推理所处步态：
 * - `closing`：任务已进入 `verifying`，或刚成功调用 `prts_task_claim_done`/`prts_task_block`；
 * - `evidence-ready`：刚成功调用 `prts_task_add_evidence` 且无工具报错；
 * - `follow-up`：整段对话已有 ≥4 轮含 `tool_result` 的用户轮次且末轮工具全无报错；
 * - `default`：其余常规探索/推导/报错返工步态。
 */
export function classifyLocalStepPhase(messages: unknown): LocalStepPhase {
  if (!Array.isArray(messages) || messages.length === 0) return 'default'
  let lastUserIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown } | null | undefined
    if (m?.role === 'user') {
      lastUserIdx = i
      break
    }
  }
  if (lastUserIdx < 0) return 'default'

  const lastUser = messages[lastUserIdx] as { content?: unknown }
  const userText = extractTextFromBlocks(lastUser.content)
  if (userText.includes('[当前任务工作台]') && userText.includes('阶段: verifying')) {
    return 'closing'
  }

  let prevAssistantIdx = -1
  for (let i = lastUserIdx - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown } | null | undefined
    if (m?.role === 'assistant') {
      prevAssistantIdx = i
      break
    }
  }
  if (prevAssistantIdx < 0 || !Array.isArray(lastUser.content)) return 'default'

  const prevAssistant = messages[prevAssistantIdx] as { content?: unknown }
  if (!Array.isArray(prevAssistant.content)) return 'default'

  const toolNamesById = new Map<string, string>()
  for (const block of prevAssistant.content) {
    if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_use') {
      const b = block as { id?: unknown; name?: unknown }
      if (typeof b.id === 'string' && typeof b.name === 'string') {
        toolNamesById.set(b.id, b.name)
      }
    }
  }
  if (toolNamesById.size === 0) return 'default'

  let hasAnyError = false
  let hasClosingOk = false
  let hasEvidenceOk = false
  for (const block of lastUser.content) {
    if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_result') {
      const b = block as { tool_use_id?: unknown; is_error?: unknown }
      const isErr = b.is_error === true
      if (isErr) hasAnyError = true
      if (typeof b.tool_use_id === 'string') {
        const name = toolNamesById.get(b.tool_use_id)
        if (!isErr && (name === 'prts_task_claim_done' || name === 'prts_task_block')) {
          hasClosingOk = true
        } else if (!isErr && name === 'prts_task_add_evidence') {
          hasEvidenceOk = true
        }
      }
    }
  }

  if (hasClosingOk) return 'closing'
  if (hasEvidenceOk && !hasAnyError) return 'evidence-ready'
  if (!hasAnyError) {
    let toolResultTurns = 0
    for (const msg of messages) {
      const m = msg as { role?: unknown; content?: unknown } | null | undefined
      if (m?.role === 'user' && Array.isArray(m.content)
        && m.content.some((b) => b !== null && typeof b === 'object' && (b as { type?: unknown }).type === 'tool_result')) {
        toolResultTurns += 1
      }
    }
    if (toolResultTurns >= 4) return 'follow-up'
  }
  return 'default'
}

/**
 * 为本地回环 Anthropic `/v1/messages` 请求体补齐 `thinking.budget_tokens`：
 * `dsh-llm-deepseek` 把 `reasoningEffort` 序列化为 `output_config.effort`，而 `llama-server`
 * 忽略该字段，只在 `thinking.budget_tokens` 存在时约束思考长度。
 */
export function normalizeAnthropicRequestBody(
  rawBody: string,
  env: NodeJS.ProcessEnv = process.env,
  thinkingPolicy?: LocalThinkingPolicy,
): string {
  const overrideRaw = env.PRTS_LOCAL_THINKING_BUDGET?.trim().toLowerCase()
  if (overrideRaw === 'off' || overrideRaw === 'unlimited') return rawBody

  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    return rawBody
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return rawBody
  const body = parsed as Record<string, unknown>

  const thinking = body.thinking
  if (thinking === null || typeof thinking !== 'object' || Array.isArray(thinking)) return rawBody
  const tObj = thinking as Record<string, unknown>
  if (tObj.type !== 'enabled') return rawBody
  if (typeof tObj.budget_tokens === 'number' && Number.isFinite(tObj.budget_tokens) && tObj.budget_tokens >= 0) {
    return rawBody
  }

  let budget: number | undefined
  let hasExplicitOverride = false
  if (overrideRaw !== undefined && overrideRaw !== '') {
    const n = Number(overrideRaw)
    if (Number.isFinite(n) && n > 0) {
      budget = Math.floor(n)
      hasExplicitOverride = true
    }
  }
  if (budget === undefined) {
    const outCfg = body.output_config
    const effort = (outCfg !== null && typeof outCfg === 'object' && !Array.isArray(outCfg))
      ? String((outCfg as { effort?: unknown }).effort ?? 'high').toLowerCase()
      : 'high'
    const base = effort === 'high' && thinkingPolicy !== undefined
      ? thinkingPolicy.explore
      : (EFFORT_THINKING_BUDGET[effort] ?? 1024)
    budget = base
  }
  if (!hasExplicitOverride) {
    const phase = classifyLocalStepPhase(body.messages)
    const verifyCap = thinkingPolicy?.verify ?? 640
    const closingCap = thinkingPolicy?.closing ?? 192
    if (phase === 'closing') budget = Math.min(budget, closingCap)
    else if (phase === 'evidence-ready') budget = Math.min(budget, Math.min(verifyCap, 384))
    else if (phase === 'follow-up') budget = Math.min(budget, verifyCap)
  }

  const rawMax = body.max_tokens
  if (typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax > 0) {
    const maxTok = Math.floor(rawMax)
    budget = maxTok <= 384
      ? Math.max(64, Math.floor(maxTok / 2))
      : Math.max(128, Math.min(budget, maxTok - 256))
  }

  body.thinking = { ...tObj, budget_tokens: budget }
  return JSON.stringify(body)
}

function requestUrl(input: Parameters<typeof fetch>[0]): string | undefined {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return typeof input.url === 'string' ? input.url : undefined
}

/**
 * 为本地回环 Anthropic `/v1/messages` 流式端点安装可重入、引用计数的 `fetch` 兼容层。
 * 同一 `fetchTarget` 上所有活动安装全部 `dispose()` 后恢复原 `fetch`；每次 `dispose()` 幂等。
 */
export function installAnthropicSseCompat(
  baseUrl: string | undefined,
  opts: { fetchTarget?: FetchTarget; getThinkingPolicy?: () => LocalThinkingPolicy | undefined } = {},
): () => void {
  if (!isLocalLoopbackBaseUrl(baseUrl)) return () => {}
  const target: FetchTarget = opts.fetchTarget ?? globalThis
  const activeBase = baseUrl!.trim()
  const token = Symbol('anthropic-sse-compat')

  let state = activeTargets.get(target)
  if (state === undefined) {
    const original = target.fetch
    const entries = new Map<symbol, string>()
    const wrapped: typeof fetch = async (input, init) => {
      const url = requestUrl(input)
      let matched = false
      if (url !== undefined) {
        for (const b of entries.values()) {
          if (isAnthropicMessagesUrl(url, b)) {
            matched = true
            break
          }
        }
      }

      let nextInit = init
      if (matched && init !== undefined && typeof init.body === 'string') {
        const nextBody = normalizeAnthropicRequestBody(init.body, process.env, opts.getThinkingPolicy?.())
        if (nextBody !== init.body) {
          const headers = new Headers(init.headers)
          headers.delete('content-length')
          nextInit = { ...init, body: nextBody, headers }
        }
      }

      const response = await original.call(target, input, nextInit)
      if (!matched || url === undefined || !response.ok || response.body === null) return response
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      if (!contentType.includes('text/event-stream')) return response

      return new Response(normalizeAnthropicSseStream(response.body), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    }
    state = { original, wrapped, entries }
    activeTargets.set(target, state)
    target.fetch = wrapped
  }

  state.entries.set(token, activeBase)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    const current = activeTargets.get(target)
    if (current === undefined) return
    current.entries.delete(token)
    if (current.entries.size === 0) {
      if (target.fetch === current.wrapped) {
        target.fetch = current.original
      }
      activeTargets.delete(target)
    }
  }
}
