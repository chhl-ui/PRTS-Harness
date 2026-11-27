/**
 * 后台 Worker 执行资源租约编排（执行控制面切片）：
 *
 * 不变量：
 * 1. 先等待本机 GPU，后占 `CostArbiter` lane——排队等待不得消耗后台并发租约；
 * 2. `wallDeadlineMs` 同时约束排队与执行前的最终准入，排到一半超墙钟不得启动 worker；
 * 3. `release()` 幂等，并按获取反序释放（先 arbiter、后 GPU），避免新等待者看到半释放状态。
 */
import type { ArbiterAcquireResult, ArbiterDenyReason, ArbiterLane, CostArbiter } from '../../cost/index.ts'
import type { LocalGpuMutex } from '../gpu-mutex.ts'

export interface WorkerResourceTiming {
  /** 从开始等待资源到 GPU 租约返回的耗时；无 GPU 互斥时通常为 0。 */
  gpuWaitMs: number
  /** 资源编排总耗时（当前等于 GPU 等待 + 同步 arbiter 获取）。 */
  totalWaitMs: number
}

export interface WorkerResourceLease {
  readonly timing: WorkerResourceTiming
  release(): void
}

export type WorkerResourceAcquireResult =
  | {
    ok: true
    lease: WorkerResourceLease
    timing: WorkerResourceTiming
  }
  | {
    ok: false
    kind: 'wall-clock-exceeded' | 'aborted' | 'arbiter-rejected'
    message: string
    reason?: ArbiterDenyReason
    timing: WorkerResourceTiming
  }

export interface AcquireWorkerResourcesOptions {
  gpuMutex?: Pick<LocalGpuMutex, 'acquireBackground'>
  arbiter?: Pick<CostArbiter, 'acquire'>
  lane: ArbiterLane
  label: string
  signal?: AbortSignal
  /** epoch ms；资源排队与最终准入都不能越过这个硬截止。 */
  wallDeadlineMs?: number
  now?: () => number
}

interface ComposedDeadlineSignal {
  signal: AbortSignal
  wallExpired(): boolean
  cleanup(): void
}

function composeDeadlineSignal(
  outer: AbortSignal | undefined,
  wallDeadlineMs: number | undefined,
  now: () => number,
): ComposedDeadlineSignal {
  const controller = new AbortController()
  let expired = false

  const abortFromOuter = (): void => {
    controller.abort(outer?.reason ?? new Error('worker-resource aborted'))
  }
  if (outer?.aborted === true) {
    abortFromOuter()
  } else if (outer !== undefined) {
    outer.addEventListener('abort', abortFromOuter, { once: true })
  }

  let timer: NodeJS.Timeout | undefined
  if (wallDeadlineMs !== undefined) {
    timer = setTimeout(() => {
      expired = true
      controller.abort(new Error('wall-clock-exceeded'))
    }, Math.max(0, wallDeadlineMs - now()))
  }

  return {
    signal: controller.signal,
    wallExpired: () => expired,
    cleanup(): void {
      if (timer !== undefined) clearTimeout(timer)
      outer?.removeEventListener('abort', abortFromOuter)
    },
  }
}

function timingSince(startMs: number, gpuWaitMs: number, now: () => number): WorkerResourceTiming {
  return {
    gpuWaitMs,
    totalWaitMs: Math.max(0, now() - startMs),
  }
}

export async function acquireWorkerResources(
  opts: AcquireWorkerResourcesOptions,
): Promise<WorkerResourceAcquireResult> {
  const now = opts.now ?? Date.now
  const startedAtMs = now()
  const initialTiming = timingSince(startedAtMs, 0, now)

  if (opts.wallDeadlineMs !== undefined && opts.wallDeadlineMs - startedAtMs <= 0) {
    return {
      ok: false,
      kind: 'wall-clock-exceeded',
      message: 'worker resource admission exceeded wall clock before queueing',
      timing: initialTiming,
    }
  }
  if (opts.signal?.aborted === true) {
    return {
      ok: false,
      kind: 'aborted',
      message: 'worker resource admission aborted before queueing',
      timing: initialTiming,
    }
  }

  const deadlineSignal = composeDeadlineSignal(opts.signal, opts.wallDeadlineMs, now)
  let gpuRelease: (() => void) | undefined
  let gpuWaitMs = 0

  try {
    if (opts.gpuMutex !== undefined) {
      try {
        gpuRelease = await opts.gpuMutex.acquireBackground(opts.label, deadlineSignal.signal)
      } catch (error) {
        const timing = timingSince(startedAtMs, Math.max(0, now() - startedAtMs), now)
        if (deadlineSignal.wallExpired()) {
          return {
            ok: false,
            kind: 'wall-clock-exceeded',
            message: 'worker resource admission exceeded wall clock while waiting for GPU',
            timing,
          }
        }
        return {
          ok: false,
          kind: 'aborted',
          message: error instanceof Error ? error.message : String(error),
          timing,
        }
      }
    }

    const gpuAcquiredAtMs = now()
    gpuWaitMs = Math.max(0, gpuAcquiredAtMs - startedAtMs)
    if (opts.wallDeadlineMs !== undefined && opts.wallDeadlineMs - gpuAcquiredAtMs <= 0) {
      gpuRelease?.()
      return {
        ok: false,
        kind: 'wall-clock-exceeded',
        message: 'worker resource admission exceeded wall clock after GPU acquisition',
        timing: timingSince(startedAtMs, gpuWaitMs, now),
      }
    }

    let arbiterLease: { release(): void } | undefined
    if (opts.arbiter !== undefined) {
      let lease: ArbiterAcquireResult
      try {
        lease = opts.arbiter.acquire(opts.lane)
      } catch (error) {
        gpuRelease?.()
        throw error
      }
      if (!lease.ok) {
        gpuRelease?.()
        return {
          ok: false,
          kind: 'arbiter-rejected',
          reason: lease.reason,
          message: lease.message,
          timing: timingSince(startedAtMs, gpuWaitMs, now),
        }
      }
      arbiterLease = lease
    }

    const finalTiming = timingSince(startedAtMs, gpuWaitMs, now)
    let released = false
    return {
      ok: true,
      timing: finalTiming,
      lease: {
        timing: finalTiming,
        release(): void {
          if (released) return
          released = true
          try {
            arbiterLease?.release()
          } finally {
            gpuRelease?.()
          }
        },
      },
    }
  } finally {
    deadlineSignal.cleanup()
  }
}
