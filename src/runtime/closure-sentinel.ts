/**
 * 可露希尔运维层自观测与退化哨兵（ADR-18 / P3-d）：
 *
 * 在 `Context Manifest`、世界模型、装配记录与主动回忆留痕之上持续计算四项健康指标：
 * 1. **Prompt Cache 命中率突变 & Tier 1 前缀漂移**（第一时间定位破坏前缀缓存的切域或插件）；
 * 2. **世界模型冲突率**（同槽多活冲突或高频震荡）；
 * 3. **上下文装配裁剪 / 跳过退化率**（`droppedChains` 或 `skipped` 比例）；
 * 4. **主动回忆忽略率**（提示调节人格主动节奏）。
 */
import type { InjectionRecord, WorldStateRow } from '../memory/types.ts'
import { isAdditiveWorldSlot } from '../memory/world-model.ts'
import type { ProactiveMention, SilenceBudget } from '../proactive/index.ts'

export type SentinelSeverity = 'info' | 'warn' | 'critical'

export type SentinelMetric =
  | 'cache-hit-drop'
  | 'tier1-drift'
  | 'world-model-conflict'
  | 'assembly-drop-rate'
  | 'proactive-ignore-rate'

export interface SentinelAlert {
  id: string
  metric: SentinelMetric
  severity: SentinelSeverity
  current: number
  baseline?: number
  threshold: number
  diagnosis: string
}

export interface ClosureHealthMetrics {
  cacheHitRate: number | null
  cacheBaselineHitRate: number | null
  tier1Drifts: number
  worldModelConflictRate: number
  assemblyDropRate: number
  proactiveIgnoreRate: number
  proactiveUnansweredStreak: number
}

export interface ClosureHealthReport {
  evaluatedAtMs: number
  status: 'healthy' | 'degraded' | 'critical'
  metrics: ClosureHealthMetrics
  alerts: SentinelAlert[]
}

export interface ClosureSentinelThresholds {
  recordLimit?: number
  cacheDropThreshold?: number
  cacheCriticalDropThreshold?: number
  worldModelConflictWarn?: number
  worldModelConflictCritical?: number
  /** 单值槽高频震荡的统计时间窗（毫秒，默认 24 小时）。只在此窗口内出现 >= 3 个不同值才判震荡。 */
  worldModelOscillationWindowMs?: number
  assemblyDropWarn?: number
  /** Tier1 漂移会话数达到该值升 critical（默认 3；1 仍为 warn）。 */
  tier1DriftCritical?: number
  /** 装配裁剪率达到该值升 critical（默认 0.7；低于仍为 warn）。 */
  assemblyDropCritical?: number
  proactiveIgnoreWarn?: number
  proactiveStreakWarn?: number
}

export interface ClosureSentinelDeps {
  injectionRecords?: (limit: number) => InjectionRecord[]
  worldStates?: () => WorldStateRow[]
  proactiveMentions?: () => ProactiveMention[]
  silenceBudget?: SilenceBudget
  lastOwnerTurnAtMs?: () => number | undefined
  now?: () => number
}

export interface ClosureSentinel {
  evaluate(thresholds?: ClosureSentinelThresholds): ClosureHealthReport
}

function avg(nums: readonly number[]): number {
  if (nums.length === 0) return 0
  return nums.reduce((a, b) => a + b, 0) / nums.length
}

function safeCall<T>(fn: (() => T | undefined) | undefined, fallback: T): T {
  if (fn === undefined) return fallback
  try {
    const res = fn()
    return res === undefined ? fallback : res
  } catch {
    return fallback
  }
}

export function evaluateClosureHealth(
  deps: ClosureSentinelDeps,
  thresholds: ClosureSentinelThresholds = {},
): ClosureHealthReport {
  const nowMs = (deps.now ?? Date.now)()
  const recordLimit = Math.max(10, thresholds.recordLimit ?? 100)
  const cacheDropThreshold = thresholds.cacheDropThreshold ?? 0.25
  const cacheCriticalDropThreshold = thresholds.cacheCriticalDropThreshold ?? 0.45
  const worldConflictWarn = thresholds.worldModelConflictWarn ?? 0.15
  const worldConflictCritical = thresholds.worldModelConflictCritical ?? 0.3
  const worldOscillationWindowMs = Math.max(0, thresholds.worldModelOscillationWindowMs ?? 24 * 60 * 60 * 1000)
  const assemblyDropWarn = thresholds.assemblyDropWarn ?? 0.35
  const tier1DriftCritical = thresholds.tier1DriftCritical ?? 3
  const assemblyDropCritical = thresholds.assemblyDropCritical ?? 0.7
  const proactiveIgnoreWarn = thresholds.proactiveIgnoreWarn ?? 0.6
  const proactiveStreakWarn = thresholds.proactiveStreakWarn ?? 3

  const alerts: SentinelAlert[] = []

  // 1. Prompt Cache 命中率突变 + Tier 1 会话内漂移 + 装配退化率
  // 每轮 pre-step 会同时写单链 memory-inject 记录（无 chain）与统一 assembly Manifest（chain='assembly'），
  // 取 2 倍 limit 再截取最新 recordLimit 条装配器记录，避免双记账把观测窗口截半。
  const rawRecords = safeCall(() => deps.injectionRecords?.(recordLimit * 2), [] as InjectionRecord[])
  const isAssemblyRecord = (r: InjectionRecord): boolean =>
    r.chain === 'assembly' || r.chains !== undefined || r.droppedChains !== undefined
  const latestAssemblyDesc = rawRecords.filter(isAssemblyRecord).slice(0, recordLimit)
  const chronoRecords = [...latestAssemblyDesc].reverse()

  const cacheSamples: Array<{
    hitRate: number
    sessionId: string
    tier1Version?: string
    toolDomainSwitch?: string
  }> = []
  const tier1VersionsBySession = new Map<string, Set<string>>()

  for (const r of chronoRecords) {
    if (typeof r.tier1Version === 'string' && r.tier1Version !== '' && r.sessionId !== '') {
      const set = tier1VersionsBySession.get(r.sessionId) ?? new Set<string>()
      set.add(r.tier1Version)
      tier1VersionsBySession.set(r.sessionId, set)
    }
    if (r.cacheReadTokens !== undefined && r.tierTokens !== undefined && !r.sessionId.startsWith('subtask-')) {
      const denom = r.tierTokens.tier0 + r.tierTokens.tier1 + r.tierTokens.tier2
      if (denom > 0) {
        const hitRate = Math.max(0, Math.min(1, r.cacheReadTokens / denom))
        cacheSamples.push({
          hitRate,
          sessionId: r.sessionId,
          ...(r.tier1Version === undefined ? {} : { tier1Version: r.tier1Version }),
          ...(r.toolDomainSwitch === undefined ? {} : { toolDomainSwitch: r.toolDomainSwitch }),
        })
      }
    }
  }

  let cacheBaselineHitRate: number | null = null
  let cacheHitRate: number | null = null
  if (cacheSamples.length >= 2) {
    const mid = Math.floor(cacheSamples.length / 2)
    const baselineSlice = cacheSamples.slice(0, mid)
    const recentSlice = cacheSamples.slice(mid)
    cacheBaselineHitRate = avg(baselineSlice.map((s) => s.hitRate))
    cacheHitRate = avg(recentSlice.map((s) => s.hitRate))
    const drop = cacheBaselineHitRate - cacheHitRate
    if (drop >= cacheDropThreshold) {
      const switches = [
        ...new Set(recentSlice.map((s) => s.toolDomainSwitch).filter((v): v is string => Boolean(v))),
      ]
      const versions = [
        ...new Set(recentSlice.map((s) => s.tier1Version).filter((v): v is string => Boolean(v))),
      ]
      const suspects: string[] = []
      if (switches.length > 0) suspects.push(`切域变更(${switches.join(',')})`)
      if (versions.length > 1) suspects.push(`Tier1版本变动(${versions.join('→')})`)
      const suspectDesc = suspects.length > 0 ? `；疑似诱因：${suspects.join('、')}` : ''
      alerts.push({
        id: 'alert-cache-hit-drop',
        metric: 'cache-hit-drop',
        severity: drop >= cacheCriticalDropThreshold ? 'critical' : 'warn',
        current: Number(cacheHitRate.toFixed(4)),
        baseline: Number(cacheBaselineHitRate.toFixed(4)),
        threshold: cacheDropThreshold,
        diagnosis: `Prompt Cache 命中率从 ${(cacheBaselineHitRate * 100).toFixed(1)}% 骤降至 ${(cacheHitRate * 100).toFixed(1)}%（降幅 ${(drop * 100).toFixed(1)}pp）${suspectDesc}`,
      })
    }
  } else if (cacheSamples.length === 1) {
    cacheHitRate = cacheSamples[0]!.hitRate
  }

  let tier1Drifts = 0
  const driftedSessions: string[] = []
  for (const [sid, versions] of tier1VersionsBySession) {
    if (versions.size >= 2) {
      tier1Drifts += 1
      driftedSessions.push(`${sid}(${[...versions].join('→')})`)
    }
  }
  if (tier1Drifts > 0) {
    alerts.push({
      id: 'alert-tier1-drift',
      metric: 'tier1-drift',
      severity: tier1Drifts >= tier1DriftCritical ? 'critical' : 'warn',
      current: tier1Drifts,
      threshold: 1,
      diagnosis: `检测到 ${tier1Drifts} 个会话内 Tier 1 冻结快照版本漂移：${driftedSessions.join('; ')}`,
    })
  }

  const assemblyPool = chronoRecords
  const droppedOrSkipped = assemblyPool.filter(
    (r) => (r.droppedChains?.length ?? 0) > 0 || r.outcome === 'skipped',
  ).length
  const assemblyDropRate = assemblyPool.length === 0 ? 0 : droppedOrSkipped / assemblyPool.length
  if (assemblyPool.length >= 3 && assemblyDropRate >= assemblyDropWarn) {
    alerts.push({
      id: 'alert-assembly-drop',
      metric: 'assembly-drop-rate',
      severity: assemblyDropRate >= assemblyDropCritical ? 'critical' : 'warn',
      current: Number(assemblyDropRate.toFixed(4)),
      threshold: assemblyDropWarn,
      diagnosis: `上下文装配裁剪/跳过退化率达到 ${(assemblyDropRate * 100).toFixed(1)}%（${droppedOrSkipped}/${assemblyPool.length}）`,
    })
  }

  // 2. 世界模型冲突率
  // - 集合类/多值并存槽（isAdditiveWorldSlot）：多条 active 与历史演进属正常累积，不判冲突；
  // - 单值槽：同槽多活（activeCount >= 2）或最近时间窗内高频震荡（recentValues.size >= 3）判为冲突。
  const states = safeCall(() => deps.worldStates?.(), [] as WorldStateRow[])
  const slotGroups = new Map<string, { additive: boolean; activeCount: number; recentValues: Set<string> }>()
  for (const st of states) {
    const key = `${st.subject.trim().toLowerCase()}\u0000${st.slotKey.trim().toLowerCase()}`
    const g = slotGroups.get(key) ?? {
      additive: isAdditiveWorldSlot(st.slotKey),
      activeCount: 0,
      recentValues: new Set<string>(),
    }
    if (st.status === 'active') g.activeCount += 1
    const changedAtMs = st.validFromMs ?? st.updatedAtMs
    if (nowMs - changedAtMs <= worldOscillationWindowMs) {
      g.recentValues.add(st.currentValue.trim().toLowerCase())
    }
    slotGroups.set(key, g)
  }
  let conflictedSlots = 0
  for (const g of slotGroups.values()) {
    if (g.additive) continue
    if (g.activeCount >= 2 || g.recentValues.size >= 3) {
      conflictedSlots += 1
    }
  }
  const worldModelConflictRate = slotGroups.size === 0 ? 0 : conflictedSlots / slotGroups.size
  if (slotGroups.size > 0 && worldModelConflictRate >= worldConflictWarn) {
    alerts.push({
      id: 'alert-world-conflict',
      metric: 'world-model-conflict',
      severity: worldModelConflictRate >= worldConflictCritical ? 'critical' : 'warn',
      current: Number(worldModelConflictRate.toFixed(4)),
      threshold: worldConflictWarn,
      diagnosis: `世界模型槽位冲突/高频震荡率 ${(worldModelConflictRate * 100).toFixed(1)}%（${conflictedSlots}/${slotGroups.size} 槽位）`,
    })
  }

  // 3. 主动回忆忽略率
  const mentions = safeCall(() => deps.proactiveMentions?.(), [] as ProactiveMention[])
  const lastOwnerAt = safeCall(() => deps.lastOwnerTurnAtMs?.(), undefined as number | undefined)
  const proactiveUnansweredStreak = safeCall(
    () => deps.silenceBudget?.snapshot(nowMs).unanswered ?? 0,
    0,
  )
  const ignoredCount = mentions.filter(
    (m) => lastOwnerAt === undefined || lastOwnerAt <= m.mentionedAtMs,
  ).length
  const proactiveIgnoreRate = mentions.length === 0 ? 0 : ignoredCount / mentions.length
  if (
    (mentions.length >= 3 && proactiveIgnoreRate >= proactiveIgnoreWarn)
    || proactiveUnansweredStreak >= proactiveStreakWarn
  ) {
    alerts.push({
      id: 'alert-proactive-ignore',
      metric: 'proactive-ignore-rate',
      severity: 'warn',
      current: Number(proactiveIgnoreRate.toFixed(4)),
      threshold: proactiveIgnoreWarn,
      diagnosis: `主动回忆忽略率 ${(proactiveIgnoreRate * 100).toFixed(1)}%（连续未应答 ${proactiveUnansweredStreak} 次），建议收紧主动打扰节奏`,
    })
  }

  const hasCritical = alerts.some((a) => a.severity === 'critical')
  const hasWarn = alerts.some((a) => a.severity === 'warn')
  const status: ClosureHealthReport['status'] = hasCritical
    ? 'critical'
    : hasWarn
      ? 'degraded'
      : 'healthy'

  return {
    evaluatedAtMs: nowMs,
    status,
    metrics: {
      cacheHitRate: cacheHitRate === null ? null : Number(cacheHitRate.toFixed(4)),
      cacheBaselineHitRate: cacheBaselineHitRate === null ? null : Number(cacheBaselineHitRate.toFixed(4)),
      tier1Drifts,
      worldModelConflictRate: Number(worldModelConflictRate.toFixed(4)),
      assemblyDropRate: Number(assemblyDropRate.toFixed(4)),
      proactiveIgnoreRate: Number(proactiveIgnoreRate.toFixed(4)),
      proactiveUnansweredStreak,
    },
    alerts,
  }
}

export function createClosureSentinel(
  deps: ClosureSentinelDeps,
  defaultThresholds: ClosureSentinelThresholds = {},
): ClosureSentinel {
  return {
    evaluate(thresholds?: ClosureSentinelThresholds): ClosureHealthReport {
      return evaluateClosureHealth(deps, { ...defaultThresholds, ...thresholds })
    },
  }
}
