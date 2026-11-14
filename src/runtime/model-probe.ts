/**
 * 模型后端可用性探测（V1-16/「后端不可达」挂账的可见化）。
 *
 * ## 为什么需要它
 *
 * 2026-11-14 的探针结论：`C:\prts-data\model-profile.json` 选 `strata` 而 Strata 没起时，
 * 用户看到的是「已连接但发消息没反应」——默认 `PRTS_TURN_TIMEOUT_MS=120000`，
 * 这 120 秒里只有 `phase:'idle'`，直到超时才收到一行「回合未收敛」。
 * 另外 ECONNREFUSED 在上游 provider 里实测要 ~15s 才 emit `agent/error`，
 * 20s 的 `PRTS_TURN_PROGRESS_MS` 根本来不及触发。所以「不可达」必须自己探。
 *
 * ## 两个探测点，各自解决不同的时段
 *
 * - **启动时**（`startRuntime`，`probeModelBackend` + `startupProbeWarning`）：
 *   模型没起就直接说，别等博士敲完第一句才发现。
 * - **回合停滞时**（`chat.ts` 的 stall 提示）：20s 没输出时探一次，
 *   把「后端没起来」与「模型在生成」分开——前者可以立刻去修，后者只能等。
 *
 * ## 边界（写死）
 *
 * - **只探 `DEEPSEEK_BASE_URL`**。未设 = 官方端点，不探：一次外部请求 1.5s
 *   起步、还要过代理，启动路径上不值得；官方不可达本来也会以 LLM 错误暴露。
 * - **绝不 reject、绝不挂住**：探活失败只是「不知道」，不能把启动或回合拖下去。
 *   外层`Promise.race` 硬截止，防不理会 `AbortSignal` 的实现。
 * - **不改行为**：启动探测只打一行警告，不阻断启动（本地端点可能正准备起）。
 */
/** 默认探测超时：本机端点毫秒级可达，1.5s 已是「明显没起」的判据。 */
export const DEFAULT_MODEL_PROBE_TIMEOUT_MS = 1500
export interface ModelBackendStatus {
  /** 被探测的 base URL；`undefined` = 官方端点，不探。 */
  baseUrl?: string
  /** 实际请求的完整 URL（`<base>/models`）。 */
  url?: string
  /** 是否可用。未探测（官方端点）时按 true 处理，不让调用方误报。 */
  ok: boolean
  /** 未探测（官方端点）。 */
  skipped: boolean
  /** 失败细节（`ECONNREFUSED` / `HTTP 500` / 超时名）。 */
  detail: string
}

/** 后端 base URL：只认显式配置的那个，不猜官方默认。 */
export function modelBackendBaseUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  const raw = env.DEEPSEEK_BASE_URL
  if (raw === undefined || raw.trim() === '') return undefined
  return raw.trim().replace(/\/+$/, '')
}

function resolveTimeoutMs(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return DEFAULT_MODEL_PROBE_TIMEOUT_MS
  }
  // setTimeout 上限 2^31-1；超过会被压成 1ms，变成「必然不可达」。
  return requested > 2_147_483_647 ? 2_147_483_647 : requested
}

/**
 * 失败原因的简短归类：沿 `cause` 链找错误码（最深三层）。
 *
 * 为什么不能只看第一层：Node 的 fetch 抛的是 `TypeError: fetch failed`，
 * 真正的 `ECONNREFUSED` 藏在 `cause` 里；双栈解析失败时 `cause` 还是
 * `AggregateError`，码在 `cause.errors[*].code`。2026-11-14 真机启动探测
 * 第一版只读一层，打出的是无用的 `TypeError`——警告里写「TypeError」
 * 等于没告诉博士该修什么。
 */
function describeError(error: unknown): string {
  const seen = new Set<unknown>()
  let current: unknown = error
  /** 链上最深一层非空 message：`ECONNREFUSED` 有时只在 message 里，没有 code。 */
  let deepestMessage = ''
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (seen.has(current)) break
    seen.add(current)
    const node = current as { code?: unknown; errors?: unknown[]; cause?: unknown; message?: unknown }
    if (typeof node.code === 'string' && node.code !== '') return node.code
    if (Array.isArray(node.errors)) {
      for (const inner of node.errors) {
        const code = (inner as { code?: unknown }).code
        if (typeof code === 'string' && code !== '') return code
      }
    }
    if (typeof node.message === 'string' && node.message !== '' && node.message !== 'fetch failed') {
      deepestMessage = node.message
    }
    current = node.cause
  }
  if (deepestMessage !== '') return deepestMessage
  const name = (error as { name?: unknown }).name
  if (name === 'AbortError') return '超时未响应'
  if (typeof name === 'string' && name !== '' && name !== 'Error' && name !== 'TypeError') return name
  return error instanceof Error ? error.message : String(error)
}

/**
 * 探一次模型后端。
 *
 * `fetchImpl` 可注入：单测不碰网络。URL 归一化与 `createOllamaProbe` 同口径
 * （去掉末尾斜杠、补 `/models`），但这里不用它的布尔返回值——失败原因是
 * 「ECONNREFUSED 还是 HTTP 500」直接决定博士该修什么，布尔值给不出来。
 */
export async function probeModelBackend(opts: {
  env?: Record<string, string | undefined>
  fetchImpl?: typeof fetch
  timeoutMs?: number
} = {}): Promise<ModelBackendStatus> {
  const env = opts.env ?? process.env
  const baseUrl = modelBackendBaseUrl(env)
  if (baseUrl === undefined) {
    return { ok: true, skipped: true, detail: '官方端点：不探测' }
  }
  const url = `${baseUrl}/models`
  const timeoutMs = resolveTimeoutMs(opts.timeoutMs)
  const fetchImpl = opts.fetchImpl ?? fetch
  const result = await probeOnce(url, timeoutMs, fetchImpl)
  return { baseUrl, url, ok: result.ok, skipped: false, detail: result.detail }
}

/** 单次 GET：超时、非 2xx、抛错都折算成 `ok:false` + 一句原因。 */
async function probeOnce(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; detail: string }> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  let hardTimer: ReturnType<typeof setTimeout> | undefined
  try {
    // 硬截止：不理会 `AbortSignal` 的实现（自定义 fetchImpl、某些代理）会让
    // `await` 永久挂住，而这是启动路径与回合路径上的调用。
    return await Promise.race([
      (async () => {
        const res = await fetchImpl(url, { signal: ctrl.signal })
        return { ok: res.ok, detail: res.ok ? 'HTTP 200' : `HTTP ${res.status}` }
      })(),
      new Promise<{ ok: boolean; detail: string }>((resolve) => {
        hardTimer = setTimeout(() => resolve({ ok: false, detail: '超时未响应' }), timeoutMs + 100)
      }),
    ])
  } catch (error) {
    return { ok: false, detail: describeError(error) }
  } finally {
    clearTimeout(timer)
    if (hardTimer !== undefined) clearTimeout(hardTimer)
  }
}

/**
 * 启动时那一行警告。产物是**一整行**（含修复命令），不可达时返回字符串，
 * 可达或未探测时返回 `null`（不打扰）。
 */
export function startupProbeWarning(status: ModelBackendStatus): string | null {
  if (status.skipped || status.ok) return null
  return `[prts] 模型后端不可达（${status.baseUrl}，探测 ${status.url} 失败：${status.detail}）——`
    + '发消息会一直等到回合超时（默认 120s）才报错。修复：启动该端点（GET /models 返回 200），'
    + '或用 /model 切回官方后端。'
}

/**
 * 回合停滞时的结论行：把「后端没起来」和「模型在生成」分开。
 * 这两个状态在终端上都表现成「没有输出」，但对博士的下一步动作完全不同。
 */
export function stallProbeMessage(status: ModelBackendStatus): string {
  if (status.skipped) {
    return '[prts] 后端探测：当前是官方端点，不探测（等待可能是网络或服务端排队）。'
  }
  if (status.ok) {
    return `[prts] 后端探测：${status.baseUrl} 可达——模型仍在生成（长上下文或首 token 慢），不是端点没起来。`
  }
  return `[prts] 后端探测：${status.baseUrl} 不可达（${status.detail}）——不是模型在思考，是端点没起来。`
}
