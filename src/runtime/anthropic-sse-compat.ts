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

/**
 * 为本地回环 Anthropic `/v1/messages` 请求体补齐 `thinking.budget_tokens`：
 * `dsh-llm-deepseek` 把 `reasoningEffort` 序列化为 `output_config.effort`，而 `llama-server`
 * 忽略该字段，只在 `thinking.budget_tokens` 存在时约束思考长度。
 */
export function normalizeAnthropicRequestBody(
  rawBody: string,
  env: NodeJS.ProcessEnv = process.env,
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
  if (overrideRaw !== undefined && overrideRaw !== '') {
    const n = Number(overrideRaw)
    if (Number.isFinite(n) && n > 0) budget = Math.floor(n)
  }
  if (budget === undefined) {
    const outCfg = body.output_config
    const effort = (outCfg !== null && typeof outCfg === 'object' && !Array.isArray(outCfg))
      ? String((outCfg as { effort?: unknown }).effort ?? 'high').toLowerCase()
      : 'high'
    budget = EFFORT_THINKING_BUDGET[effort] ?? 1024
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
  opts: { fetchTarget?: FetchTarget } = {},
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
        const nextBody = normalizeAnthropicRequestBody(init.body)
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
