/**
 * Stage 3 · 受控混合本地/云端路由（设计稿 §5 Stage 3，月度硬上限 $5.00）：
 *
 * 本地模型为主力；当显式启用混合路由且连续工具报错达阈值时，依次通过 3 道硬闸：
 * 1. 云端 API Key 在场；
 * 2. 本自然月花销 < `monthlyCapUsd`（默认 $5.00，`0` = 禁止升级）；
 * 3. `CostArbiter('focus')` 放行；
 * 方可升级到云端模型；任一闸未过安全停留在本地，绝不烧穿预算。
 */
import type { CostArbiter } from '../cost/arbiter.ts'
import type { CostStore } from '../cost/types.ts'
import type { PolicyBundle } from '../skills/policy-bundle.ts'

export const DEFAULT_HYBRID_MONTHLY_CAP_USD = 5
export const DEFAULT_ESCALATE_AFTER_ERRORS = 3

/** 本地自然月 1 号 00:00:00.000 毫秒时间戳，用于月度硬上限统计起点。 */
export function startOfLocalMonth(nowMs: number): number {
  const d = new Date(nowMs)
  d.setDate(1)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export interface HybridRouteConfig {
  enabled: boolean
  escalateAfterErrors: number
  monthlyCapUsd: number
  localModel: string
  cloudModel: string
}

export interface HybridRouteDecision {
  target: 'local' | 'cloud'
  escalated: boolean
  model: string
  consecutiveErrors: number
  monthlySpentUsd: number
  monthlyCapUsd: number
  remainingUsd: number
  reason: string
}

export interface HybridRouterStatus {
  config: HybridRouteConfig
  escalations: number
  blockedByBudget: number
  activeSessions: number
  monthlySpentUsd: number
  remainingUsd: number
}

export interface HybridRouterDeps {
  config: HybridRouteConfig
  cost?: Pick<CostStore, 'summary'>
  arbiter?: CostArbiter
  hasCloudKey?: () => boolean
  now?: () => number
}

export interface HybridRouter {
  recordToolOutcome(sessionId: string, ok: boolean): number
  consecutiveErrors(sessionId: string): number
  decideRoute(sessionId: string, opts?: { forceEscalate?: boolean; nowMs?: number }): HybridRouteDecision
  resetSession(sessionId: string): void
  status(nowMs?: number): HybridRouterStatus
}

function parseCapUsd(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export function resolveHybridRouteConfig(opts: {
  policy?: PolicyBundle['hybridEscalation']
  env?: Record<string, string | undefined>
  /** 启动期未显式设环境变量或策略时的默认开关（默认 false 保持单测兼容；本地主力运行时传 true）。 */
  defaultEnabled?: boolean
} = {}): HybridRouteConfig {
  const env = opts.env ?? process.env
  const flag = env.PRTS_HYBRID_ROUTE?.trim().toLowerCase()
  const enabled = flag === 'on' || flag === '1' || flag === 'true'
    ? true
    : (flag === 'off' || flag === '0' || flag === 'false' ? false : (opts.policy?.enabled ?? opts.defaultEnabled ?? false))
  const rawAfter = opts.policy?.escalateAfterErrors ?? DEFAULT_ESCALATE_AFTER_ERRORS
  const escalateAfterErrors = Math.max(1, Math.min(10, Math.round(rawAfter)))
  const monthlyCapUsd = parseCapUsd(env.PRTS_HYBRID_MONTHLY_CAP_USD, DEFAULT_HYBRID_MONTHLY_CAP_USD)
  return {
    enabled,
    escalateAfterErrors,
    monthlyCapUsd,
    localModel: env.PRTS_LOCAL_MODEL ?? 'qwen4-35b-a3b',
    cloudModel: env.PRTS_CLOUD_MODEL ?? 'deepseek-chat',
  }
}

export function createHybridRouter(deps: HybridRouterDeps): HybridRouter {
  const now = deps.now ?? Date.now
  const errStreak = new Map<string, number>()
  let escalations = 0
  let blockedByBudget = 0

  const monthlySpend = (nowMs: number): number => {
    if (deps.cost === undefined) return 0
    try {
      const s = deps.cost.summary({
        sinceMs: startOfLocalMonth(nowMs),
        capUsd: deps.config.monthlyCapUsd,
      })
      return s.totalUsd
    } catch {
      return 0
    }
  }

  return {
    recordToolOutcome(sessionId: string, ok: boolean): number {
      if (sessionId === '') return 0
      if (ok) {
        errStreak.delete(sessionId)
        return 0
      }
      const next = (errStreak.get(sessionId) ?? 0) + 1
      errStreak.set(sessionId, next)
      return next
    },

    consecutiveErrors(sessionId: string): number {
      return errStreak.get(sessionId) ?? 0
    },

    decideRoute(sessionId: string, opts: { forceEscalate?: boolean; nowMs?: number } = {}): HybridRouteDecision {
      const nowMs = opts.nowMs ?? now()
      const streak = errStreak.get(sessionId) ?? 0
      const spent = monthlySpend(nowMs)
      const cap = deps.config.monthlyCapUsd
      const remaining = Math.max(0, Number((cap - spent).toFixed(6)))
      const stay = (reason: string): HybridRouteDecision => ({
        target: 'local', escalated: false, model: deps.config.localModel,
        consecutiveErrors: streak, monthlySpentUsd: spent, monthlyCapUsd: cap, remainingUsd: remaining, reason,
      })

      if (!deps.config.enabled) return stay('hybrid-disabled')
      if (opts.forceEscalate !== true && streak < deps.config.escalateAfterErrors) {
        return stay(`errors=${streak}<threshold=${deps.config.escalateAfterErrors}`)
      }
      if (deps.hasCloudKey !== undefined && !deps.hasCloudKey()) {
        return stay('cloud-key-missing')
      }
      if (cap <= 0 || spent >= cap) {
        blockedByBudget += 1
        return stay('monthly-cap-reached')
      }
      if (deps.arbiter !== undefined) {
        const arb = deps.arbiter.check('focus')
        if (!arb.ok) {
          blockedByBudget += 1
          return stay(`arbiter-denied:${arb.reason}`)
        }
      }
      escalations += 1
      return {
        target: 'cloud',
        escalated: true,
        model: deps.config.cloudModel,
        consecutiveErrors: streak,
        monthlySpentUsd: spent,
        monthlyCapUsd: cap,
        remainingUsd: remaining,
        reason: opts.forceEscalate === true ? 'forced-escalation' : `consecutive-errors=${streak}`,
      }
    },

    resetSession(sessionId: string): void {
      errStreak.delete(sessionId)
    },

    status(nowMs = now()): HybridRouterStatus {
      const spent = monthlySpend(nowMs)
      return {
        config: deps.config,
        escalations,
        blockedByBudget,
        activeSessions: errStreak.size,
        monthlySpentUsd: spent,
        remainingUsd: Math.max(0, Number((deps.config.monthlyCapUsd - spent).toFixed(6))),
      }
    },
  }
}
