/**
 * 免 Key 公开网页搜索 Provider（注册到 `@deepseek-ai/dsh-web` 的 `ctx.web` 缝）。
 *
 * 设计要点：
 * - 零新增 npm 依赖，零新增 `prts_*` 工具名（守住 45 工具上限）；
 * - 当用户未配置 Firecrawl Key 时，仍可通过 DSH 原生 `web_search` 检索公开网页；
 * - 真实出站固定为 `html.duckduckgo.com`（已在 `src/authority/classify.ts` 显式登记，
 *   不退化为 `net:*`，仍须经 K2a `Authority.guard` 审批或白名单放行）；
 * - 遇网络故障、HTTP 非 2xx 或反爬/验证码页时抛出结构化 `WebError`，绝不伪造结果。
 */
import { WebError } from '@deepseek-ai/dsh-web'
import type { WebSearchProvider, WebSearchRequest, WebSearchResult, WebSearchSource } from '@deepseek-ai/dsh-web'

export const FREE_SEARCH_PROVIDER_ID = 'duckduckgo-free'
export const DEFAULT_DDG_HTML_ENDPOINT = 'https://html.duckduckgo.com/html/'

const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_MAX_RESULTS = 8
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) PRTS-Research-Assistant/1.0'

export interface FreeSearchOptions {
  endpoint?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _m
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _m
    })
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, '\'')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

function stripHtml(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** 解码 DuckDuckGo `/l/?uddg=...` 跳转 URL；非 http(s) 丢弃。 */
export function resolveDuckDuckGoHref(rawHref: string): string | undefined {
  const decoded = decodeHtmlEntities(rawHref).trim()
  if (decoded === '') return undefined
  try {
    const abs = decoded.startsWith('//')
      ? new URL(`https:${decoded}`)
      : decoded.startsWith('/')
        ? new URL(decoded, 'https://duckduckgo.com')
        : new URL(decoded)
    if (abs.hostname.endsWith('duckduckgo.com') && abs.pathname.startsWith('/l/')) {
      const uddg = abs.searchParams.get('uddg')
      if (uddg !== null && uddg.trim() !== '') {
        const inner = new URL(uddg)
        if (inner.protocol === 'http:' || inner.protocol === 'https:') {
          return inner.toString()
        }
        return undefined
      }
    }
    if (abs.protocol === 'http:' || abs.protocol === 'https:') {
      return abs.toString()
    }
    return undefined
  } catch {
    return undefined
  }
}

/** 识别常见反爬/人机验证页特征。 */
export function looksLikeBotChallenge(html: string): boolean {
  const lower = html.toLowerCase()
  return lower.includes('anomaly-modal')
    || lower.includes('bots use duckduckgo')
    || lower.includes('please complete the following challenge')
    || lower.includes('g-recaptcha')
}

/** 从 DuckDuckGo HTML 结果页提取结构化来源列表（纯函数，便于离线单测）。 */
export function parseDuckDuckGoHtml(html: string, maxResults = DEFAULT_MAX_RESULTS): WebSearchSource[] {
  const cap = Math.max(1, Math.min(20, Math.floor(maxResults)))
  const sources: WebSearchSource[] = []
  const seen = new Set<string>()

  // 匹配结果块中的标题链接与相邻摘要
  const anchorRe = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  const matches = Array.from(html.matchAll(anchorRe))
  for (let i = 0; i < matches.length && sources.length < cap; i += 1) {
    const m = matches[i]!
    const url = resolveDuckDuckGoHref(m[1] ?? '')
    if (url === undefined || seen.has(url)) continue
    seen.add(url)
    const title = stripHtml(m[2] ?? '')
    const startIdx = (m.index ?? 0) + m[0].length
    const nextIdx = i + 1 < matches.length ? (matches[i + 1]!.index ?? html.length) : Math.min(html.length, startIdx + 2000)
    const slice = html.slice(startIdx, nextIdx)
    const snipMatch = /<(?:a|div|span)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(slice)
    const snippet = snipMatch === null ? '' : stripHtml(snipMatch[1] ?? '')
    sources.push({
      url,
      ...(title !== '' ? { title } : {}),
      ...(snippet !== '' ? { snippet } : {}),
    })
  }
  return sources
}

export class DuckDuckGoFreeSearchProvider implements WebSearchProvider {
  readonly id = FREE_SEARCH_PROVIDER_ID
  private readonly endpoint: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch

  constructor(opts: FreeSearchOptions = {}) {
    this.endpoint = opts.endpoint ?? DEFAULT_DDG_HTML_ENDPOINT
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  available(): boolean {
    return true
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    if (signal?.aborted) {
      throw new WebError('web search aborted', 'WEB_ABORTED')
    }
    const query = request.query.trim()
    if (query === '') {
      throw new WebError('web search query must be non-empty', 'WEB_INVALID_REQUEST')
    }
    const limit = request.maxResults ?? DEFAULT_MAX_RESULTS
    const ctrl = new AbortController()
    const onAbort = (): void => ctrl.abort(signal?.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => ctrl.abort(new Error('timeout')), this.timeoutMs)
    try {
      const body = new URLSearchParams({ q: query }).toString()
      const res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'user-agent': USER_AGENT,
          'accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        body,
        signal: ctrl.signal,
      })
      const html = await res.text()
      if (!res.ok) {
        throw new WebError(
          `free web search HTTP ${res.status} (${this.endpoint})`,
          res.status === 429 || res.status === 403 ? 'WEB_RATE_LIMITED' : 'WEB_PROVIDER_ERROR',
        )
      }
      if (looksLikeBotChallenge(html)) {
        throw new WebError(
          'free web search blocked by upstream anti-bot challenge; retry later or configure Firecrawl/MCP search',
          'WEB_RATE_LIMITED',
        )
      }
      const all = parseDuckDuckGoHtml(html, limit + 1)
      const truncated = all.length > limit
      const sources = truncated ? all.slice(0, limit) : all
      return { sources, truncated }
    } catch (error) {
      if (error instanceof WebError) throw error
      if (signal?.aborted) {
        throw new WebError('web search aborted', 'WEB_ABORTED', { cause: error })
      }
      if (ctrl.signal.aborted) {
        throw new WebError(`free web search timed out after ${this.timeoutMs}ms`, 'WEB_SEARCH_TIMEOUT', { cause: error })
      }
      throw new WebError(
        `free web search network error: ${error instanceof Error ? error.message : String(error)}`,
        'WEB_PROVIDER_ERROR',
        { cause: error },
      )
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

export interface WebServiceLike {
  registerSearchProvider?(provider: WebSearchProvider): () => void
}

/** 将免 Key 搜索 provider 挂入 `ctx.web`，返回 disposer。 */
export function attachFreeWebSearch(
  web: WebServiceLike | undefined,
  opts: FreeSearchOptions = {},
): (() => void) | undefined {
  if (web?.registerSearchProvider === undefined) return undefined
  return web.registerSearchProvider(new DuckDuckGoFreeSearchProvider(opts))
}
