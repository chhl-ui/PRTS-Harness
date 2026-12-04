/**
 * 记忆模块：文本生成后端（巩固管线的模型层）。
 *
 * 与 `embedding.ts` 的 `Embedder` 同构：抽象出接口，生产用本地 Ollama，
 * 测试注入假实现——否则每个巩固用例都要起一个 27B 模型，测试会变成不可跑。
 */

/** 生成调用实际消耗的 token（由后端响应给出，不是本地估算）。 */
export interface GeneratorUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
}

export interface TextGenerator {
  readonly model: string
  generate(prompt: string): Promise<string>
  /**
   * 与 `generate` 同一次调用，额外把后端上报的 usage 带回来（V1-16 巩固费用分账）。
   *
   * **后端没给 usage 时返回 `undefined`，不要本地估算**：估算值写进费用库会让
   * 「用了多少钱」变成不可信数字，违反「只记 token、不编造金额」的既有口径。
   * 旧实现（测试替身、第三方适配器）不实现这个方法也能用——调用方按可选处理。
   */
  generateWithUsage?(prompt: string): Promise<{ text: string; usage?: GeneratorUsage }>
}

export interface OllamaGeneratorOptions {
  baseUrl?: string
  model?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/**
 * 本地 Ollama 生成后端。
 *
 * **必须传 `think: false`**：实测 2026-11-02，qwen3 这类带 thinking 的模型在默认模式下
 * 会把 `num_predict` 全部烧在思考过程上，输出被截断，一条 JSON 都拿不到
 * （451 token 全是推理，`/no_think` 后缀也无效）。关掉后 4.2 秒/批、输出合法。
 */
/**
 * 把 undici 的 `TypeError: fetch failed` 翻译成可行动的错误。
 *
 * 两个生成器共用：真原因藏在 `error.cause.code` 里（`ECONNREFUSED` 等），
 * 原样抛出的话调用方只能看到四个字，不知道该起服务、改地址还是等一会
 * （2026-11-09 现场：摘要连试两次，模型只能回「fetch failed」）。
 *
 * `hint` 由各生成器给：它们的默认端点不同，下一步动作也不同。
 */
function describeEndpointFailure(error: unknown, endpoint: string, timeoutMs: number, hint: string): Error {
  if ((error as { name?: unknown }).name === 'AbortError') {
    return new Error(`memory: 生成超时（${timeoutMs}ms，端点 ${endpoint} 无响应）`, { cause: error })
  }
  const cause = (error as { cause?: { code?: unknown } }).cause
  const code = typeof cause?.code === 'string' && cause.code !== '' ? cause.code : '连接失败'
  return new Error(`memory: 连不上生成端点 ${endpoint}（${code}）。${hint}`, { cause: error })
}

export class OllamaGenerator implements TextGenerator {
  readonly model: string
  private readonly baseUrl: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch

  constructor(opts: OllamaGeneratorOptions = {}) {
    // 不用参数属性：项目只允许可擦除语法（AGENTS.md「语法约束」）。
    this.model = opts.model ?? 'q38-gsq-iq3s'
    this.baseUrl = (opts.baseUrl ?? 'http://127.0.0.1:11434').replace(/\/+$/, '')
    this.timeoutMs = opts.timeoutMs ?? 300_000
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  async generate(prompt: string): Promise<string> {
    return (await this.generateWithUsage(prompt)).text
  }

  async generateWithUsage(prompt: string): Promise<{ text: string; usage?: GeneratorUsage }> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs)
    try {
      let res: Response
      try {
        res = await this.fetchImpl(`${this.baseUrl}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: this.model,
            prompt,
            stream: false,
            think: false,
            options: { num_predict: 1500, temperature: 0 },
          }),
          signal: ctrl.signal,
        })
      } catch (error) {
        throw describeEndpointFailure(
          error, this.baseUrl, this.timeoutMs,
          'Ollama 可能未启动（默认 http://127.0.0.1:11434）；也可用 PRTS_OLLAMA_URL 指向别处。',
        )
      }
      if (!res.ok) throw new Error(`memory: generate HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
      const j = await res.json() as {
        response?: unknown
        prompt_eval_count?: unknown
        eval_count?: unknown
      }
      if (typeof j.response !== 'string') throw new Error('memory: generate 返回缺 response 字段')
      const usage = ollamaUsage(j)
      return usage === undefined ? { text: j.response } : { text: j.response, usage }
    } finally {
      clearTimeout(timer)
    }
  }
}

/** Ollama `/api/generate` 的 usage：`prompt_eval_count` / `eval_count`，缺任一按无。 */
function ollamaUsage(j: { prompt_eval_count?: unknown; eval_count?: unknown }): GeneratorUsage | undefined {
  const i = j.prompt_eval_count
  const o = j.eval_count
  if (typeof i !== 'number' || typeof o !== 'number') return undefined
  if (!Number.isFinite(i) || !Number.isFinite(o) || i < 0 || o < 0) return undefined
  return { inputTokens: i, outputTokens: o }
}

export interface OpenAIGeneratorOptions {
  baseUrl?: string
  model?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
  apiKey?: string
  /**
   * 输出上限。**不传时后端默认无限**——本地 llama 上曾出现一次请求生成到 1.6 万 token
   * 仍未停（2026-11-24 会话卡蒸馏），把整批任务拖死。结构化输出场景应显式给上限。
   */
  maxTokens?: number
  /**
   * 是否在请求体附带 `chat_template_kwargs: { enable_thinking: false }`。
   * 默认 `true`（兼容本地 llama.cpp / Strata）；调用云端 DeepSeek / OpenAI API 时应传 `false`。
   */
  disableThinking?: boolean
}

/**
 * OpenAI 兼容的生成器（`POST /v1/chat/completions`）。
 *
 * 为什么不复用 `OllamaGenerator`：那个走 `/api/generate`，是 Ollama 专有端点，
 * 响应形状 `{response}`；Strata（以及任何 OpenAI 兼容服务）走 `/v1/chat/completions`，
 * 响应形状 `{choices:[{message:{content}}]}`。换 baseUrl 不够，协议不同。
 *
 * 默认值对着 `Strata-FlashNext.bat` 的实际配置：8080 端口、`/v1` 前缀、
 * 模型 qwen3.8-flash-next-iq3_xxs（262144 上下文）。
 */
export class OpenAIGenerator implements TextGenerator {
  readonly model: string
  private readonly baseUrl: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly apiKey: string | undefined
  private readonly maxTokens: number | undefined
  private readonly disableThinking: boolean

  constructor(opts: OpenAIGeneratorOptions = {}) {
    // 不用参数属性：项目只允许可擦除语法（AGENTS.md「语法约束」）。
    this.model = opts.model ?? 'qwen4-35b-a3b'
    this.baseUrl = (opts.baseUrl ?? 'http://127.0.0.1:18080/v1').replace(/\/+$/, '')
    this.timeoutMs = opts.timeoutMs ?? 300_000
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.apiKey = opts.apiKey
    this.maxTokens = opts.maxTokens
    this.disableThinking = opts.disableThinking ?? true
  }

  async generate(prompt: string): Promise<string> {
    return (await this.generateWithUsage(prompt)).text
  }

  async generateWithUsage(prompt: string): Promise<{ text: string; usage?: GeneratorUsage }> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs)
    try {
      let res: Response
      try {
        res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(this.apiKey === undefined ? {} : { Authorization: `Bearer ${this.apiKey}` }),
          },
          body: JSON.stringify({
            model: this.model,
            messages: [{ role: 'user', content: prompt }],
            stream: false,
            temperature: 0,
            ...(this.maxTokens === undefined ? {} : { max_tokens: this.maxTokens }),
            // llama.cpp 系（Strata 实测支持）：关掉 qwen3 的 thinking——
            // 与 OllamaGenerator 的 think:false 同一原因（2026-11-12 现场：
            // 事实抽取 prompt 烧了 8006 token 全在 reasoning_content，
            // 服务端 predict 上限截断后 content:null，抽取整条作废）。
            ...(this.disableThinking ? { chat_template_kwargs: { enable_thinking: false } } : {}),
          }),
          signal: ctrl.signal,
        })
      } catch (error) {
        // undici 把连接失败包成 `TypeError: fetch failed`，真原因在 cause 里。
        // 不包装的话模型与博士都只能看到一个无法行动的四个字（2026-11-09 现场：
        // 摘要连试两次，工具回给模型的就只是 "fetch failed"）。
        throw describeEndpointFailure(
          error, this.baseUrl, this.timeoutMs,
          '本地模型服务可能未启动；可用 PRTS_SUMMARY_BASE 指向可用端点。',
        )
      }
      if (!res.ok) throw new Error(`memory: openai generate HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
      const j = await res.json() as {
        choices?: Array<{ message?: { content?: unknown } }>
        usage?: {
          prompt_tokens?: unknown
          completion_tokens?: unknown
          prompt_cache_hit_tokens?: unknown
          prompt_tokens_details?: { cached_tokens?: unknown }
        }
      }
      const content = j.choices?.[0]?.message?.content
      if (typeof content !== 'string') throw new Error('memory: openai generate 返回缺 choices[0].message.content')
      const usage = openAiUsage(j.usage)
      return usage === undefined ? { text: content } : { text: content, usage }
    } finally {
      clearTimeout(timer)
    }
  }
}

/** OpenAI / DeepSeek 兼容响应的 usage：`prompt_tokens` / `completion_tokens` / 可选缓存命中。 */
function openAiUsage(
  u: {
    prompt_tokens?: unknown
    completion_tokens?: unknown
    prompt_cache_hit_tokens?: unknown
    prompt_tokens_details?: { cached_tokens?: unknown }
  } | undefined,
): GeneratorUsage | undefined {
  if (u === undefined) return undefined
  const i = u.prompt_tokens
  const o = u.completion_tokens
  if (typeof i !== 'number' || typeof o !== 'number') return undefined
  if (!Number.isFinite(i) || !Number.isFinite(o) || i < 0 || o < 0) return undefined
  const rawCache = u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens
  const cacheReadTokens = typeof rawCache === 'number' && Number.isFinite(rawCache) && rawCache >= 0
    ? rawCache
    : undefined
  return cacheReadTokens === undefined
    ? { inputTokens: i, outputTokens: o }
    : { inputTokens: i, outputTokens: o, cacheReadTokens }
}

/**
 * 从模型输出里抠出 JSON 数组。
 *
 * 模型经常在数组前后加解释文字或 ``` 围栏——直接 JSON.parse 会失败，
 * 而失败被吞掉就会表现为「抽不出东西」，与「确实没有可抽的」无法区分。
 * 所以这里尽力而为地取第一个 `[` 到最后一个 `]`，解析失败返回空数组由调用方计数。
 */
export function extractJsonArray(raw: string): unknown[] {
  const s = raw.replace(/```(?:json)?/gi, '').trim()
  const a = s.indexOf('[')
  const b = s.lastIndexOf(']')
  if (a < 0 || b <= a) return []
  try {
    const v = JSON.parse(s.slice(a, b + 1))
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}
