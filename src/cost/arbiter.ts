/**
 * 五路预算分桶与焦点通道保留仲裁器（ADR-22 / E6）：
 *
 * 将费用配额从单纯的全局总额闸门细化为五路分桶：
 * `focus`（前台对话）、`background-task`（后台长任务）、
 * `cognitive-compile`（巩固/认知编译）、`shadow-replay`（离线评估）、
 * `proactive-wake`（主动唤醒）。
 *
 * - 不改变 `CostStore.summary()` 与 `checkCostGate()` 既有语义；
 * - 为非 `focus` 通道保留 `focusReserveUsd` 余额防挤占；
 * - 对各路分别强制花费上限与并发上限。
 */
import { checkCostGate, type CostCapConfig } from './gate.ts'
import type { CostStore } from './types.ts'

export type ArbiterLane =
  | 'focus'
  | 'background-task'
  | 'cognitive-compile'
  | 'shadow-replay'
  | 'proactive-wake'

export const ALL_ARBITER_LANES: readonly ArbiterLane[] = [
  'focus',
  'background-task',
  'cognitive-compile',
  'shadow-replay',
  'proactive-wake',
] as const

export interface LaneBudgetConfig {
  /** 该通道允许的美元花费上限（0 = 禁用该通道）。 */
  capUsd?: number
  /** 该通道允许的最大并发租赁数（0 = 禁止并发）。 */
  maxConcurrent?: number
}

export type ArbiterDenyReason =
  | 'global-cap'
  | 'focus-reserve'
  | 'lane-cap'
  | 'concurrency-limit'

export interface CostArbiterConfig {
  cost?: CostStore
  globalCap?: CostCapConfig
  /** 给 `focus` 前台留足的安全余额：非 focus 通道在剩余全局额度 <= 该值时拒批。 */
  focusReserveUsd?: number
  lanes?: Partial<Record<ArbiterLane, LaneBudgetConfig>>
}

export type ArbiterCheckResult =
  | { ok: true }
  | { ok: false; reason: ArbiterDenyReason; message: string }

export type ArbiterAcquireResult =
  | { ok: true; lane: ArbiterLane; recordUsd(usd: number): void; release(): void }
  | { ok: false; reason: ArbiterDenyReason; message: string }

export interface LaneSnapshot {
  active: number
  spentUsd: number
  capUsd?: number
  maxConcurrent?: number
}

export interface CostArbiter {
  check(lane: ArbiterLane): ArbiterCheckResult
  acquire(lane: ArbiterLane): ArbiterAcquireResult
  recordSpend(lane: ArbiterLane, usd: number): void
  snapshot(): Record<ArbiterLane, LaneSnapshot>
}

function parseNonNegNumber(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

export function resolveArbiterConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): Pick<CostArbiterConfig, 'focusReserveUsd' | 'lanes'> {
  const focusReserveUsd = parseNonNegNumber(env.PRTS_FOCUS_RESERVE_USD)
  const lanes: Partial<Record<ArbiterLane, LaneBudgetConfig>> = {}

  const pairs: ReadonlyArray<[ArbiterLane, string | undefined]> = [
    ['focus', env.PRTS_LANE_CAP_FOCUS],
    ['background-task', env.PRTS_LANE_CAP_BG_TASK],
    ['cognitive-compile', env.PRTS_LANE_CAP_COMPILE],
    ['shadow-replay', env.PRTS_LANE_CAP_SHADOW],
    ['proactive-wake', env.PRTS_LANE_CAP_PROACTIVE],
  ]
  for (const [lane, raw] of pairs) {
    const capUsd = parseNonNegNumber(raw)
    if (capUsd !== undefined) lanes[lane] = { capUsd }
  }

  return {
    ...(focusReserveUsd === undefined ? {} : { focusReserveUsd }),
    ...(Object.keys(lanes).length > 0 ? { lanes } : {}),
  }
}

export function createCostArbiter(cfg: CostArbiterConfig = {}): CostArbiter {
  const globalCap = cfg.globalCap ?? {}
  const focusReserveUsd = parseNonNegNumber(
    cfg.focusReserveUsd === undefined ? undefined : String(cfg.focusReserveUsd),
  ) ?? 0

  const laneConfig = new Map<ArbiterLane, LaneBudgetConfig>()
  const activeCount = new Map<ArbiterLane, number>()
  const laneSpentUsd = new Map<ArbiterLane, number>()
  for (const lane of ALL_ARBITER_LANES) {
    const lc = cfg.lanes?.[lane]
    laneConfig.set(lane, {
      ...(typeof lc?.capUsd === 'number' && Number.isFinite(lc.capUsd) && lc.capUsd >= 0
        ? { capUsd: lc.capUsd }
        : {}),
      ...(typeof lc?.maxConcurrent === 'number' && Number.isInteger(lc.maxConcurrent) && lc.maxConcurrent >= 0
        ? { maxConcurrent: lc.maxConcurrent }
        : {}),
    })
    activeCount.set(lane, 0)
    laneSpentUsd.set(lane, 0)
  }

  const recordSpend = (lane: ArbiterLane, usd: number): void => {
    if (typeof usd !== 'number' || !Number.isFinite(usd) || usd <= 0) return
    laneSpentUsd.set(lane, (laneSpentUsd.get(lane) ?? 0) + usd)
  }

  const check = (lane: ArbiterLane): ArbiterCheckResult => {
    const gate = checkCostGate(cfg.cost, globalCap)
    if (!gate.ok) {
      return {
        ok: false,
        reason: 'global-cap',
        message: gate.message ?? '[prts] 已超过全局冻结额度',
      }
    }

    if (
      lane !== 'focus'
      && globalCap.capUsd !== undefined
      && focusReserveUsd > 0
      && cfg.cost !== undefined
    ) {
      try {
        const summary = cfg.cost.summary({
          capUsd: globalCap.capUsd,
          ...(globalCap.sinceMs === undefined ? {} : { sinceMs: globalCap.sinceMs }),
        })
        const remaining = globalCap.capUsd - summary.totalUsd
        if (remaining <= focusReserveUsd) {
          return {
            ok: false,
            reason: 'focus-reserve',
            message: `[prts] 全局剩余额度 $${remaining.toFixed(4)} <= focus 保留线 $${focusReserveUsd.toFixed(4)}，拒绝非焦点通道 ${lane}`,
          }
        }
      } catch {
        // 读取费用库失败时不以观测故障误杀正常调度（与 checkCostGate 一致）
      }
    }

    const lc = laneConfig.get(lane) ?? {}
    const spent = laneSpentUsd.get(lane) ?? 0
    if (lc.capUsd !== undefined && (lc.capUsd === 0 || spent >= lc.capUsd)) {
      return {
        ok: false,
        reason: 'lane-cap',
        message: `[prts] 通道 ${lane} 已达分桶预算上限（${spent.toFixed(4)} / ${lc.capUsd.toFixed(4)} USD）`,
      }
    }

    const active = activeCount.get(lane) ?? 0
    if (lc.maxConcurrent !== undefined && (lc.maxConcurrent === 0 || active >= lc.maxConcurrent)) {
      return {
        ok: false,
        reason: 'concurrency-limit',
        message: `[prts] 通道 ${lane} 已达并发上限（${active} / ${lc.maxConcurrent}）`,
      }
    }

    return { ok: true }
  }

  const acquire = (lane: ArbiterLane): ArbiterAcquireResult => {
    const res = check(lane)
    if (!res.ok) return res
    activeCount.set(lane, (activeCount.get(lane) ?? 0) + 1)
    let released = false
    return {
      ok: true,
      lane,
      recordUsd(usd: number): void {
        recordSpend(lane, usd)
      },
      release(): void {
        if (released) return
        released = true
        const cur = activeCount.get(lane) ?? 0
        activeCount.set(lane, Math.max(0, cur - 1))
      },
    }
  }

  const snapshot = (): Record<ArbiterLane, LaneSnapshot> => {
    const out = {} as Record<ArbiterLane, LaneSnapshot>
    for (const lane of ALL_ARBITER_LANES) {
      const lc = laneConfig.get(lane) ?? {}
      out[lane] = {
        active: activeCount.get(lane) ?? 0,
        spentUsd: laneSpentUsd.get(lane) ?? 0,
        ...(lc.capUsd === undefined ? {} : { capUsd: lc.capUsd }),
        ...(lc.maxConcurrent === undefined ? {} : { maxConcurrent: lc.maxConcurrent }),
      }
    }
    return out
  }

  return { check, acquire, recordSpend, snapshot }
}
