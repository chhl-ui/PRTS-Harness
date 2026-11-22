/**
 * 本机单卡 GPU 硬互斥锁（ADR-22 / E6）：
 *
 * 针对本机 Strata / llama.cpp 单卡场景，确保后台模型阶段（认知编译、
 * 事实抽取、向量嵌入、自主唤醒、后台任务）绝不在前台流式生成期间
 * 并发抢占本机 GPU 队列，防止并发预填触发 Windows TDR `0x116` 或 OOM。
 *
 * 纪律：
 * - 前台优先且永不等待：`acquireForeground()` 同步递增引用计数；
 * - 后台尝试式/排队式准入：`tryAcquireBackground()` 在前台或另一后台忙碌时
 *   立即返回 `null`（让调度器延后重排），`acquireBackground()` 挂起等待队列；
 * - 所有 `release()` 幂等，并挂接 `session/event` / `session/disposed` 兜底防止泄漏；
 * - 未开启（`enabled: false`，例如纯 DeepSeek 云端）时所有操作零阻塞退化为直通。
 */
import { readLocalFallback, readProfileIfPresent } from './model-profile.ts'

export interface LocalGpuMutexOptions {
  /** 是否开启硬互斥锁，默认 true。 */
  enabled?: boolean
  log?: (msg: string) => void
}

export interface LocalGpuMutexStats {
  enabled: boolean
  foregroundActive: number
  backgroundActive: boolean
  backgroundQueued: number
  backgroundDeferred: number
  backgroundCompleted: number
}

export interface LocalGpuMutex {
  readonly enabled: boolean
  isForegroundBusy(): boolean
  acquireForeground(label?: string): () => void
  tryAcquireBackground(label?: string): (() => void) | null
  acquireBackground(label?: string, signal?: AbortSignal): Promise<() => void>
  stats(): LocalGpuMutexStats
}

interface QueuedWaiter {
  label?: string
  resolve: (release: () => void) => void
  reject: (err: unknown) => void
  cleanupAbort?: () => void
}

export function createLocalGpuMutex(opts: LocalGpuMutexOptions = {}): LocalGpuMutex {
  const enabled = opts.enabled ?? true
  let foregroundActive = 0
  let backgroundActive = false
  let backgroundDeferred = 0
  let backgroundCompleted = 0
  const waiters: QueuedWaiter[] = []

  const drainQueue = (): void => {
    while (!backgroundActive && foregroundActive === 0 && waiters.length > 0) {
      const next = waiters.shift()!
      next.cleanupAbort?.()
      backgroundActive = true
      next.resolve(makeBackgroundRelease())
      return
    }
  }

  const makeBackgroundRelease = (): (() => void) => {
    let released = false
    return () => {
      if (released) return
      released = true
      backgroundActive = false
      backgroundCompleted += 1
      drainQueue()
    }
  }

  return {
    enabled,

    isForegroundBusy(): boolean {
      return enabled && foregroundActive > 0
    },

    acquireForeground(_label?: string): () => void {
      if (!enabled) return () => {}
      foregroundActive += 1
      let released = false
      return () => {
        if (released) return
        released = true
        foregroundActive = Math.max(0, foregroundActive - 1)
        if (foregroundActive === 0) drainQueue()
      }
    },

    tryAcquireBackground(_label?: string): (() => void) | null {
      if (!enabled) {
        let released = false
        return () => {
          if (released) return
          released = true
          backgroundCompleted += 1
        }
      }
      if (foregroundActive > 0 || backgroundActive) {
        backgroundDeferred += 1
        return null
      }
      backgroundActive = true
      return makeBackgroundRelease()
    },

    acquireBackground(label?: string, signal?: AbortSignal): Promise<() => void> {
      if (signal?.aborted) {
        return Promise.reject(signal.reason ?? new Error('gpu-mutex: aborted'))
      }
      if (!enabled) {
        let released = false
        return Promise.resolve(() => {
          if (released) return
          released = true
          backgroundCompleted += 1
        })
      }
      if (foregroundActive === 0 && !backgroundActive) {
        backgroundActive = true
        return Promise.resolve(makeBackgroundRelease())
      }
      return new Promise<() => void>((resolve, reject) => {
        const entry: QueuedWaiter = { label, resolve, reject }
        if (signal !== undefined) {
          const onAbort = (): void => {
            const idx = waiters.indexOf(entry)
            if (idx >= 0) waiters.splice(idx, 1)
            reject(signal.reason ?? new Error('gpu-mutex: aborted'))
          }
          signal.addEventListener('abort', onAbort, { once: true })
          entry.cleanupAbort = () => signal.removeEventListener('abort', onAbort)
        }
        waiters.push(entry)
      })
    },

    stats(): LocalGpuMutexStats {
      return {
        enabled,
        foregroundActive,
        backgroundActive,
        backgroundQueued: waiters.length,
        backgroundDeferred,
        backgroundCompleted,
      }
    },
  }
}

function isLocalUrl(url: string | undefined): boolean {
  if (typeof url !== 'string' || url.trim() === '') return false
  return /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(url.trim())
}

/**
 * 判断本进程是否指向本机 GPU 推理端点，进而开启硬互斥锁：
 * 1. `PRTS_GPU_MUTEX=off|0` / `on|1` 显式覆盖最高优先；
 * 2. 激活的 `model-profile.json` 为本机预设（非 `deepseek`）；
 * 3. `DEEPSEEK_BASE_URL` 指向 `127.0.0.1` / `localhost`；
 * 4. `localFallback` 启用且开启了 `enforceGpuMutex`。
 */
export function shouldEnableLocalGpuMutex(
  dataRoot: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.PRTS_GPU_MUTEX?.trim().toLowerCase()
  if (raw === 'off' || raw === '0' || raw === 'false') return false
  if (raw === 'on' || raw === '1' || raw === 'true') return true

  const profile = readProfileIfPresent(dataRoot)
  if (profile !== undefined && profile.id !== 'deepseek') return true
  if (isLocalUrl(env.DEEPSEEK_BASE_URL)) return true

  const fallback = readLocalFallback(dataRoot, env)
  if (fallback.enabled && fallback.enforceGpuMutex) return true

  return false
}

export interface ForegroundGpuLockContext {
  on(
    name: string,
    fn: (...args: any[]) => any,
    options?: { global?: boolean; prepend?: boolean },
  ): () => void
}

export interface ForegroundGpuLockOptions {
  /** 返回 true 的会话按后台处理，不争抢前台互斥计数。 */
  isBackgroundSession?: (sessionId: string) => boolean
  /** 默认按 `sessionId` 非空判定，也可接入更严格的请求过滤。 */
  isAgentRequest?: (options: unknown) => boolean
}

function sessionIdOf(session: unknown): string | undefined {
  const id = (session as { id?: unknown } | undefined)?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

function isDefaultBackgroundSession(sid: string): boolean {
  return sid.startsWith('prts-clock-') || sid.startsWith('subtask-')
}

export function attachForegroundGpuLock(
  ctx: ForegroundGpuLockContext,
  gpuMutex: LocalGpuMutex,
  opts: ForegroundGpuLockOptions = {},
): { dispose(): void } {
  const releasesBySession = new Map<string, Set<() => void>>()
  let hookDepth = 0

  const trackRelease = (sid: string, release: () => void): (() => void) => {
    let set = releasesBySession.get(sid)
    if (set === undefined) {
      set = new Set()
      releasesBySession.set(sid, set)
    }
    let done = false
    const releaseOnce = (): void => {
      if (done) return
      done = true
      set?.delete(releaseOnce)
      if (set !== undefined && set.size === 0) releasesBySession.delete(sid)
      release()
    }
    set.add(releaseOnce)
    return releaseOnce
  }

  const releaseAllFor = (sid: string): void => {
    const set = releasesBySession.get(sid)
    if (set === undefined) return
    for (const fn of [...set]) fn()
    releasesBySession.delete(sid)
  }

  const wrapIterable = <T>(
    iterable: AsyncIterable<T>,
    releaseOnce: () => void,
  ): AsyncIterable<T> => ({
    [Symbol.asyncIterator](): AsyncIterator<T> {
      let inner: AsyncIterator<T>
      try {
        inner = iterable[Symbol.asyncIterator]()
      } catch (error) {
        releaseOnce()
        throw error
      }
      return {
        async next(): Promise<IteratorResult<T>> {
          try {
            const res = await inner.next()
            if (res.done) releaseOnce()
            return res
          } catch (error) {
            releaseOnce()
            throw error
          }
        },
        async return(value?: unknown): Promise<IteratorResult<T>> {
          try {
            if (typeof inner.return === 'function') {
              return await inner.return(value)
            }
            return { value: undefined as never, done: true }
          } finally {
            releaseOnce()
          }
        },
        async throw(err?: unknown): Promise<IteratorResult<T>> {
          try {
            if (typeof inner.throw === 'function') {
              return await inner.throw(err)
            }
            throw err
          } finally {
            releaseOnce()
          }
        },
      }
    },
  })

  const offStream = ctx.on(
    'llm/stream',
    (options: unknown, next: () => unknown) => {
      if (!gpuMutex.enabled || hookDepth > 0 || options === null || typeof options !== 'object') {
        return next()
      }
      if (opts.isAgentRequest !== undefined && !opts.isAgentRequest(options)) {
        return next()
      }
      const sid = (options as { sessionId?: unknown }).sessionId
      if (typeof sid !== 'string' || sid === '') {
        return next()
      }
      if (isDefaultBackgroundSession(sid) || opts.isBackgroundSession?.(sid) === true) {
        return next()
      }

      const rawRelease = gpuMutex.acquireForeground(sid)
      const releaseOnce = trackRelease(sid, rawRelease)
      hookDepth += 1
      let result: unknown
      try {
        result = next()
      } catch (error) {
        releaseOnce()
        throw error
      } finally {
        hookDepth -= 1
      }

      if (
        result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof (result as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function'
      ) {
        return wrapIterable(result as AsyncIterable<unknown>, releaseOnce)
      }
      releaseOnce()
      return result
    },
    { global: true },
  )

  const offEvent = ctx.on('session/event', (session: unknown, event: unknown) => {
    const type = (event as { type?: unknown } | undefined)?.type
    if (type !== 'step/end' && type !== 'turn/end') return
    const sid = sessionIdOf(session)
    if (sid !== undefined) releaseAllFor(sid)
  })

  const offDisposed = ctx.on('session/disposed', (session: unknown) => {
    const sid = sessionIdOf(session)
    if (sid !== undefined) releaseAllFor(sid)
  })

  return {
    dispose(): void {
      offStream()
      offEvent()
      offDisposed()
      for (const sid of [...releasesBySession.keys()]) releaseAllFor(sid)
    },
  }
}
