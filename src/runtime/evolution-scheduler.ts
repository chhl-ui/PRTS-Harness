/**
 * Stage 3 · 空闲后台进化调度器（设计稿 §5 Stage 3）：
 *
 * 在博士对话空闲期（`agent/turn-stopping` 后经 `idleMs` 无新活动）低优先级执行：
 * 1. `sweepMetaAssetMetabolism`（推动达标 `canary` 软资产转正、退役闲置资产，绝不激活硬资产）；
 * 2. 对非私有且非 Pool C 的 `episodes` 做轻量 `diagnoseEpisodes`；
 * 3. 可选回调 `onCandidateReady`（带 `AbortSignal`）。
 *
 * 硬双闸保护：
 * - `LocalGpuMutex.tryAcquireBackground`：博士前台流式期间立即让路（`gpuDeferred += 1`）；
 * - 月度硬上限（默认 $5.00）+ `CostArbiter('shadow-replay')`：超额立即跳过（`budgetSkipped += 1`）。
 */
import type { CostArbiter } from '../cost/arbiter.ts'
import type { CostStore } from '../cost/types.ts'
import type { MetaAssetGraph, MetaAssetProposal, MetaAssetSnapshot } from '../skills/meta-graph.ts'
import {
  diagnoseEpisodes,
  proposeDiagnosisAssets,
  sweepMetaAssetMetabolism,
  type DiagnosisReport,
  type SweepResult,
} from './rsi-diagnosis.ts'
import type { EpisodeRecord, EpisodeStore } from './episode-recorder.ts'
import type { LocalGpuMutex } from './gpu-mutex.ts'
import { startOfLocalMonth } from './hybrid-router.ts'

export const DEFAULT_EVOLUTION_MONTHLY_CAP_USD = 5
export const DEFAULT_EVOLUTION_IDLE_MS = 15_000
export const DEFAULT_LLM_REFLECT_INTERVAL_MS = 6 * 3_600_000
export const EVOLUTION_DISPOSE_WAIT_MS = 5_000

export interface IdleLlmReflectResult {
  proposals: readonly MetaAssetProposal[]
  spentUsd?: number
}

export interface EvolutionSchedulerDeps {
  metaAssets: MetaAssetGraph
  episodes: EpisodeStore
  events?: { on(name: string, fn: (payload: unknown) => void): () => void }
  gpuMutex?: LocalGpuMutex
  hasActiveBackgroundWork?: () => boolean
  arbiter?: CostArbiter
  cost?: Pick<CostStore, 'summary'>
  monthlyCapUsd?: number
  idleMs?: number
  proposeOnIdle?: boolean
  /** 可选空闲 LLM 反事实反思回调（依赖注入以保持 `src/runtime/` 零反向环依赖）。 */
  llmReflect?: (
    episodes: readonly EpisodeRecord[],
    existingAssets: readonly MetaAssetSnapshot[],
    signal: AbortSignal,
  ) => Promise<IdleLlmReflectResult>
  /** 空闲 LLM 反思最小冷却间隔（毫秒，默认 6 小时）。 */
  minLlmIntervalMs?: number
  onCandidateReady?: (report: DiagnosisReport, signal: AbortSignal) => Promise<void> | void
  now?: () => number
  log?: (msg: string) => void
}

export interface EvolutionSchedulerStats {
  runs: number
  sweepsApplied: number
  proposalsCreated: number
  llmReflectRuns: number
  llmReflectProposals: number
  gpuDeferred: number
  workDeferred: number
  budgetSkipped: number
  lastRunAtMs: number | null
  lastLlmReflectAtMs: number | null
  lastError: string | null
  running: boolean
}

export interface EvolutionScheduler {
  runOnce(): Promise<void>
  stats(): EvolutionSchedulerStats
  dispose(): Promise<void>
}

export function attachEvolutionScheduler(deps: EvolutionSchedulerDeps): EvolutionScheduler {
  const now = deps.now ?? Date.now
  const monthlyCapUsd = deps.monthlyCapUsd ?? DEFAULT_EVOLUTION_MONTHLY_CAP_USD
  const idleMs = deps.idleMs ?? DEFAULT_EVOLUTION_IDLE_MS
  const minLlmIntervalMs = Math.max(0, deps.minLlmIntervalMs ?? DEFAULT_LLM_REFLECT_INTERVAL_MS)
  const log = deps.log ?? ((m: string) => console.error(m))

  const stats: EvolutionSchedulerStats = {
    runs: 0, sweepsApplied: 0, proposalsCreated: 0, llmReflectRuns: 0, llmReflectProposals: 0,
    gpuDeferred: 0, workDeferred: 0, budgetSkipped: 0,
    lastRunAtMs: null, lastLlmReflectAtMs: null, lastError: null, running: false,
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let inflight: Promise<void> | undefined
  let activeAbort: AbortController | undefined

  const schedule = (delayMs: number): void => {
    if (disposed) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => { timer = undefined; void trigger() }, delayMs)
    timer.unref?.()
  }

  const execute = async (): Promise<void> => {
    if (disposed) return
    const nowMs = now()

    // 0. 活跃后台任务/探索期间让路
    if (deps.hasActiveBackgroundWork?.() === true) {
      stats.workDeferred += 1
      schedule(idleMs)
      return
    }

    // 1. 硬件闸：前台忙碌立即让路并延后重排
    let releaseGpu: (() => void) | undefined
    if (deps.gpuMutex !== undefined) {
      const got = deps.gpuMutex.tryAcquireBackground('evolution-scheduler')
      if (got === null) {
        stats.gpuDeferred += 1
        schedule(idleMs)
        return
      }
      releaseGpu = got
    }

    let lease: { ok: true; recordUsd(u: number): void; release(): void } | undefined
    try {
      // 2. 月度 $5.00 硬顶 + CostArbiter('shadow-replay')
      if (deps.cost !== undefined) {
        try {
          const sum = deps.cost.summary({ sinceMs: startOfLocalMonth(nowMs), capUsd: monthlyCapUsd })
          if (monthlyCapUsd <= 0 || sum.totalUsd >= monthlyCapUsd) {
            stats.budgetSkipped += 1
            return
          }
        } catch { /* 费用库读失败不阻断纯代谢清扫 */ }
      }
      if (deps.arbiter !== undefined) {
        const acq = deps.arbiter.acquire('shadow-replay')
        if (!acq.ok) {
          stats.budgetSkipped += 1
          return
        }
        lease = acq
      }

      stats.running = true
      stats.runs += 1
      stats.lastRunAtMs = nowMs
      activeAbort = new AbortController()

      const sw: SweepResult = sweepMetaAssetMetabolism(deps.metaAssets, { nowMs })
      stats.sweepsApplied += sw.entries.filter((e) => e.applied).length

      const eps = deps.episodes.list({ excludePrivate: true, limit: 500 })
      const diag = diagnoseEpisodes(eps)
      if (deps.proposeOnIdle === true && diag.proposals.length > 0) {
        const created = proposeDiagnosisAssets(deps.metaAssets, diag.proposals)
        stats.proposalsCreated += created.length
      }

      if (
        deps.llmReflect !== undefined
        && eps.length > 0
        && !activeAbort.signal.aborted
        && (stats.lastLlmReflectAtMs === null || nowMs - stats.lastLlmReflectAtMs >= minLlmIntervalMs)
      ) {
        stats.lastLlmReflectAtMs = nowMs
        stats.llmReflectRuns += 1
        const reflected = await deps.llmReflect(eps, deps.metaAssets.list(), activeAbort.signal)
        if (typeof reflected.spentUsd === 'number' && Number.isFinite(reflected.spentUsd) && reflected.spentUsd > 0) {
          lease?.recordUsd(reflected.spentUsd)
        }
        const softOnly = reflected.proposals.filter((p) => p.tier === undefined || p.tier === 'soft')
        if (deps.proposeOnIdle === true && softOnly.length > 0) {
          const created = proposeDiagnosisAssets(deps.metaAssets, softOnly)
          stats.proposalsCreated += created.length
          stats.llmReflectProposals += created.length
        }
      }

      if (deps.onCandidateReady !== undefined && !activeAbort.signal.aborted) {
        await deps.onCandidateReady(diag, activeAbort.signal)
      }
      stats.lastError = null
    } catch (error) {
      stats.lastError = error instanceof Error ? error.message : String(error)
      log(`[prts] evolution scheduler run failed: ${stats.lastError}`)
    } finally {
      stats.running = false
      activeAbort = undefined
      lease?.release()
      releaseGpu?.()
    }
  }

  const trigger = async (): Promise<void> => {
    if (disposed) return
    if (inflight !== undefined) { await inflight; return }
    inflight = execute().finally(() => { inflight = undefined })
    await inflight
  }

  const offStop = deps.events?.on('agent/turn-stopping', () => { schedule(idleMs) })

  return {
    runOnce: () => trigger(),
    stats: () => ({ ...stats }),
    async dispose(): Promise<void> {
      disposed = true
      if (timer !== undefined) { clearTimeout(timer); timer = undefined }
      offStop?.()
      activeAbort?.abort()
      if (inflight !== undefined) {
        await Promise.race([
          inflight,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, EVOLUTION_DISPOSE_WAIT_MS)
            t.unref?.()
          }),
        ])
      }
    },
  }
}
