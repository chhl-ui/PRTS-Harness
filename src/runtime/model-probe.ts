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
 *
 * ## 顺带读出后端的上下文上限（2026-11-14）
 *
 * `GET /models` 的正文里就有后端的真实上限（Strata：`data[].meta.n_ctx`，等于引擎的
 * `--max-context`）。PRTS 的装配窗口此前只认 `DSH_CONTEXT_WINDOW` 这一个配置数，
 * 与后端没有任何对照：profile 写 262144、引擎按 65536 起时，超出的请求只会在后端被拒。
 * 架构需求 §5.3 的预算式是 `min(配置上限, 模型窗口 − 输出预留 − 安全余量)`——
 * 「模型窗口」取后端实报值（`clampContextWindow`），配置值只当上限用。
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
  /** 后端上报的上下文上限（token）。后端没报、正文读不出时缺省——不编数。 */
  maxContext?: number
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
  const result = await probeOnce(url, timeoutMs, fetchImpl, env.PRTS_LLM_MODEL)
  return {
    baseUrl, url, ok: result.ok, skipped: false, detail: result.detail,
    ...(result.maxContext === undefined ? {} : { maxContext: result.maxContext }),
  }
}

/**
 * 从 `/models` 正文里取后端的上下文上限；取不到返回 `undefined`，**绝不抛、绝不猜**。
 *
 * 只认实测见过的两种形状：
 * - Strata（`serve/server.py` 的 `/v1/models`）：`data[].meta.n_ctx`；
 * - NInfer：`data[].context_length`。
 *
 * 多个条目时按 `modelId`（`PRTS_LLM_MODEL`）取，取不到退第一条——Strata 一个服务只载
 * 一个模型，别名条目的 `n_ctx` 与本体相同。
 */
export function parseBackendMaxContext(body: string, modelId?: string): number | undefined {
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    return undefined
  }
  if (typeof json !== 'object' || json === null) return undefined
  const data = (json as { data?: unknown }).data
  if (!Array.isArray(data)) return undefined
  const entries = data.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null)
  const picked = entries.find((e) => modelId !== undefined && modelId !== '' && e.id === modelId) ?? entries[0]
  if (picked === undefined) return undefined
  const meta = picked.meta
  const candidates: unknown[] = [
    typeof meta === 'object' && meta !== null ? (meta as { n_ctx?: unknown }).n_ctx : undefined,
    picked.context_length,
  ]
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c) && c > 0) return Math.floor(c)
  }
  return undefined
}

/**
 * 单次 GET：超时、非 2xx、抛错都折算成 `ok:false` + 一句原因。
 *
 * 可达与否只看响应头（2xx 即可达）。正文是顺带读的：读不出、读超时都**不改变**
 * 可达结论，只是拿不到 `maxContext`——一个活着的端点不能因为正文慢被判成没起。
 */
async function probeOnce(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  modelId: string | undefined,
): Promise<{ ok: boolean; detail: string; maxContext?: number }> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  let hardTimer: ReturnType<typeof setTimeout> | undefined
  /** 响应头已是 2xx：此后任何失败都只影响 `maxContext`。 */
  let reachable = false
  try {
    // 硬截止：不理会 `AbortSignal` 的实现（自定义 fetchImpl、某些代理）会让
    // `await` 永久挂住，而这是启动路径与回合路径上的调用。
    return await Promise.race([
      (async () => {
        const res = await fetchImpl(url, { signal: ctrl.signal })
        if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` }
        reachable = true
        const maxContext = parseBackendMaxContext(await res.text(), modelId)
        return { ok: true, detail: 'HTTP 200', ...(maxContext === undefined ? {} : { maxContext }) }
      })(),
      new Promise<{ ok: boolean; detail: string }>((resolve) => {
        hardTimer = setTimeout(
          () => resolve(reachable ? { ok: true, detail: 'HTTP 200' } : { ok: false, detail: '超时未响应' }),
          timeoutMs + 100,
        )
      }),
    ])
  } catch (error) {
    if (reachable) return { ok: true, detail: 'HTTP 200' }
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
 * 装配窗口 = min(配置窗口, 后端上报的上限)。
 *
 * 只在「配置比后端大」时收紧，并给出一行说明；其余情况原样返回、不打扰：
 * - 后端更大或相等：配置值是博士选定的工作窗口（本机 Strata 就是有意取小），不放大；
 * - 后端没报上限 / 官方端点没探 / 不可达：没有依据，不改；
 * - 配置值本身非法：交回各处原有的解析去回落，这里不替它们决定。
 *
 * 调用方必须在 `boot()` **之前**把结果落回 `DSH_CONTEXT_WINDOW`：`config/prts.yml`
 * 的 `defaultContextWindow` / `headroomTokens` 与 `start.ts` 的注入预算都从这一个变量
 * 求值，只改其中一处就又是两套预算。
 */
export function clampContextWindow(
  configured: number,
  status: ModelBackendStatus,
): { window: number; note: string | null } {
  if (!Number.isFinite(configured) || configured <= 0) return { window: configured, note: null }
  const limit = status.maxContext
  if (status.skipped || !status.ok || limit === undefined || !Number.isFinite(limit) || limit <= 0) {
    return { window: configured, note: null }
  }
  if (configured <= limit) return { window: configured, note: null }
  return {
    window: limit,
    note: `[prts] 配置窗口 ${configured} 大于后端 ${status.baseUrl} 上报的上下文上限 ${limit}：`
      + `本次按 ${limit} 装配（否则超出的请求会被后端拒绝）。`
      + '要两边一致：把 model-profile.json 的 contextWindow 调到不超过该上限，'
      + '或用更大的 --max-context 重启后端。',
  }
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

export interface DelayedModelReprobeOptions {
  initialStatus: ModelBackendStatus
  probe: () => Promise<ModelBackendStatus>
  /** 轮询间隔（ms），默认 3000ms。 */
  intervalMs?: number
  /** 最长等待窗口（ms），默认 60000ms。 */
  maxDurationMs?: number
  /** 首次重探成功时的回调（同步 n_ctx、唤醒巩固等）。 */
  onReady?: (status: ModelBackendStatus) => void
}

export interface DelayedModelReprobeHandle {
  status(): ModelBackendStatus
  triggerNow(): Promise<ModelBackendStatus>
  dispose(): void
}

/**
 * 冷启动延迟重探活（Phase 3A）：
 * 当启动时本地模型后端尚未就绪（如桌面端 `chat:serve` 先于 `llama-server` 几秒拉起），
 * 按固定间隔异步重试直到就绪或超时；一旦可达立即回调 `onReady` 核对 `n_ctx` 并解锁后台巩固。
 * 初始已可达或官方跳过时为纯 no-op，不创建任何定时器。
 */
export function attachDelayedModelReprobe(opts: DelayedModelReprobeOptions): DelayedModelReprobeHandle {
  let latest: ModelBackendStatus = opts.initialStatus
  let disposed = false
  let done = opts.initialStatus.skipped || opts.initialStatus.ok
  let inflight: Promise<ModelBackendStatus> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const intervalMs = Math.max(5, Math.floor(opts.intervalMs ?? 3000))
  const maxDurationMs = Math.max(intervalMs, Math.floor(opts.maxDurationMs ?? 60_000))
  const deadline = Date.now() + maxDurationMs

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const runProbe = async (): Promise<ModelBackendStatus> => {
    if (done || disposed) return latest
    if (inflight !== undefined) return inflight
    inflight = (async () => {
      try {
        const st = await opts.probe()
        latest = st
        if (st.ok && !st.skipped) {
          done = true
          clearTimer()
          try { opts.onReady?.(st) } catch { /* 观测/热同步异常不阻断运行时 */ }
        }
        return st
      } catch {
        return latest
      } finally {
        inflight = undefined
      }
    })()
    return inflight
  }

  const scheduleNext = (): void => {
    if (done || disposed) return
    if (Date.now() >= deadline) {
      done = true
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      void runProbe().then(() => {
        if (!done && !disposed) scheduleNext()
      })
    }, intervalMs)
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref()
    }
  }

  if (!done) scheduleNext()

  return {
    status: () => latest,
    triggerNow: () => runProbe(),
    dispose() {
      disposed = true
      done = true
      clearTimer()
    },
  }
}

/** 运行期独立心跳默认周期（15s）：足够快发现崩掉的本地引擎，又不给 /models 造噪音。 */
export const DEFAULT_BACKEND_HEARTBEAT_INTERVAL_MS = 15_000
/** 运行期独立心跳连续失败阈值（默认 2 次）：防 512K 长预填期间单次探测超时误报。 */
export const DEFAULT_BACKEND_HEARTBEAT_FAILURES = 2

/**
 * 解析 `PRTS_BACKEND_HEARTBEAT_MS`：
 * - `0` / `off` / `false`：显式关闭运行期心跳；
 * - 正有限数：按毫秒数使用（钳至 setTimeout 上限）；
 * - 未设或非法值：回落默认 15,000ms。
 */
export function resolveBackendHeartbeatIntervalMs(
  raw: string | undefined = process.env.PRTS_BACKEND_HEARTBEAT_MS,
): number {
  if (raw === undefined) return DEFAULT_BACKEND_HEARTBEAT_INTERVAL_MS
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === '') return DEFAULT_BACKEND_HEARTBEAT_INTERVAL_MS
  if (trimmed === 'off' || trimmed === 'false') return 0
  const n = Number(trimmed)
  if (!Number.isFinite(n) || n < 0) return DEFAULT_BACKEND_HEARTBEAT_INTERVAL_MS
  if (n === 0) return 0
  return Math.min(2_147_483_647, Math.max(1, Math.floor(n)))
}

/**
 * 解析 `PRTS_BACKEND_HEARTBEAT_FAILURES`：正整数（默认 2）；0 或非法值回落默认。
 */
export function resolveBackendHeartbeatFailureThreshold(
  raw: string | undefined = process.env.PRTS_BACKEND_HEARTBEAT_FAILURES,
): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_BACKEND_HEARTBEAT_FAILURES
  const n = Number(raw.trim())
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_BACKEND_HEARTBEAT_FAILURES
  return Math.max(1, Math.floor(n))
}

export type ModelBackendHealthState = 'disabled' | 'starting' | 'up' | 'down'

export interface ModelBackendHealthSnapshot {
  state: ModelBackendHealthState
  baseUrl?: string
  detail: string
  consecutiveFailures: number
  lastCheckedAt?: number
  lastUpAt?: number
  lastDownAt?: number
  maxContext?: number
}

export interface ModelBackendHealthTransition {
  from: ModelBackendHealthState
  to: ModelBackendHealthState
  status: ModelBackendStatus
  snapshot: ModelBackendHealthSnapshot
  at: number
}

export interface ModelBackendHeartbeatOptions {
  initialStatus: ModelBackendStatus
  probe: () => Promise<ModelBackendStatus>
  /** 心跳周期（ms）；0 表示关闭，默认读 `PRTS_BACKEND_HEARTBEAT_MS`（15,000ms）。 */
  intervalMs?: number
  /** 连续失败几次才从 up 切到 down，默认读 `PRTS_BACKEND_HEARTBEAT_FAILURES`（2）。 */
  failureThreshold?: number
  now?: () => number
}

export interface ModelBackendHeartbeatHandle {
  snapshot(): ModelBackendHealthSnapshot
  onTransition(listener: (ev: ModelBackendHealthTransition) => void): () => void
  probeNow(): Promise<ModelBackendHealthSnapshot>
  dispose(): void
}

/**
 * 运行期心跳状态跃迁文案：仅在真正需要提醒用户时返回一行文本，其余跃迁返回 null。
 * - `up → down`：本地模型中途断开，提示下一轮发送时将按需重拉（不在空闲期偷偷抢显存）；
 * - `down → up`：已恢复在线；
 * - `starting → up`：由冷启动延迟重探活播报，这里不重复刷屏。
 */
export function heartbeatTransitionMessage(ev: ModelBackendHealthTransition): string | null {
  const target = ev.snapshot.baseUrl ?? 'local'
  if (ev.from === 'up' && ev.to === 'down') {
    return `[prts] 警告：本地模型后端运行中途断开（${target}：${ev.snapshot.detail}）——`
      + '下一轮发送消息时将尝试自动重拉，或请检查后端引擎日志。'
  }
  if (ev.from === 'down' && ev.to === 'up') {
    const ctxNote = ev.snapshot.maxContext !== undefined ? `，n_ctx=${ev.snapshot.maxContext}` : ''
    return `[prts] 本地模型后端已恢复在线（${target}${ctxNote}）。`
  }
  return null
}

/**
 * 运行期模型后端独立心跳（检测「启动正常、运行中途挂掉」）：
 * - 官方端点（`initialStatus.skipped`）或 `intervalMs === 0` 时纯 no-op，不建定时器；
 * - 冷启动未就绪时初始为 `starting`，不误报中途断开，待首次就绪进入 `up` 后才监控掉线；
 * - 连续失败达到 `failureThreshold` 才触发 `up → down`，单次成功即 `down → up`；
 * - 绝不自动 `spawn`（避免抢占用户主动释放的显存），仅发跃迁事件与更新快照；
 * - 定时器 `unref()`、并发防重入、`dispose()` 后彻底静默。
 */
export function attachModelBackendHeartbeat(opts: ModelBackendHeartbeatOptions): ModelBackendHeartbeatHandle {
  const now = opts.now ?? Date.now
  const intervalMs = opts.intervalMs !== undefined
    ? (opts.intervalMs <= 0 || !Number.isFinite(opts.intervalMs) ? 0 : Math.min(2_147_483_647, Math.max(5, Math.floor(opts.intervalMs))))
    : resolveBackendHeartbeatIntervalMs()
  const failureThreshold = opts.failureThreshold !== undefined && Number.isFinite(opts.failureThreshold) && opts.failureThreshold > 0
    ? Math.max(1, Math.floor(opts.failureThreshold))
    : resolveBackendHeartbeatFailureThreshold()

  const disabled = opts.initialStatus.skipped || intervalMs === 0
  const initTs = now()
  let state: ModelBackendHealthState = disabled
    ? 'disabled'
    : (opts.initialStatus.ok ? 'up' : 'starting')
  let baseUrl = opts.initialStatus.baseUrl
  let detail = opts.initialStatus.detail
  let consecutiveFailures = !disabled && !opts.initialStatus.ok ? 1 : 0
  let lastCheckedAt: number | undefined = disabled ? undefined : initTs
  let lastUpAt: number | undefined = state === 'up' ? initTs : undefined
  let lastDownAt: number | undefined
  let maxContext = opts.initialStatus.maxContext

  let disposed = false
  let inflight: Promise<ModelBackendHealthSnapshot> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<(ev: ModelBackendHealthTransition) => void>()

  const buildSnapshot = (): ModelBackendHealthSnapshot => ({
    state,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    detail,
    consecutiveFailures,
    ...(lastCheckedAt === undefined ? {} : { lastCheckedAt }),
    ...(lastUpAt === undefined ? {} : { lastUpAt }),
    ...(lastDownAt === undefined ? {} : { lastDownAt }),
    ...(maxContext === undefined ? {} : { maxContext }),
  })

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const emitTransition = (from: ModelBackendHealthState, to: ModelBackendHealthState, status: ModelBackendStatus, at: number): void => {
    const ev: ModelBackendHealthTransition = { from, to, status, snapshot: buildSnapshot(), at }
    for (const fn of [...listeners]) {
      try { fn(ev) } catch { /* 观测回调异常不阻断心跳 */ }
    }
  }

  const runProbe = async (): Promise<ModelBackendHealthSnapshot> => {
    if (disabled || disposed) return buildSnapshot()
    if (inflight !== undefined) return inflight
    inflight = (async () => {
      try {
        const st = await opts.probe()
        if (disposed) return buildSnapshot()
        const ts = now()
        lastCheckedAt = ts
        if (st.baseUrl !== undefined) baseUrl = st.baseUrl
        detail = st.detail
        if (st.skipped) return buildSnapshot()
        if (st.ok) {
          const prev = state
          consecutiveFailures = 0
          lastUpAt = ts
          if (st.maxContext !== undefined) maxContext = st.maxContext
          state = 'up'
          if (prev !== 'up') emitTransition(prev, 'up', st, ts)
        } else {
          consecutiveFailures += 1
          if (state === 'up' && consecutiveFailures >= failureThreshold) {
            const prev = state
            state = 'down'
            lastDownAt = ts
            emitTransition(prev, 'down', st, ts)
          }
        }
        return buildSnapshot()
      } catch {
        return buildSnapshot()
      } finally {
        inflight = undefined
      }
    })()
    return inflight
  }

  const scheduleNext = (): void => {
    if (disabled || disposed) return
    timer = setTimeout(() => {
      timer = undefined
      void runProbe().then(() => {
        if (!disposed) scheduleNext()
      })
    }, intervalMs)
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref()
    }
  }

  if (!disabled) scheduleNext()

  return {
    snapshot: buildSnapshot,
    onTransition(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    probeNow: runProbe,
    dispose() {
      disposed = true
      clearTimer()
      listeners.clear()
    },
  }
}
