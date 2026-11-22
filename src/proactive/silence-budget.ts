/**
 * 统一沉默预算与防打扰闸门（ADR-09 / E3）：
 *
 * 合流两条主动开口通路（对话内 `proactive-recall` + 离屏 `wake-clock`）：
 * - 共享自然日全球上限（`dailyCap`）、全局最小开口间隔（`minGapMs`）、
 *   专注静默期（`focusSilent`）与连续忽略指数退避（`ignoreThreshold` / `backoffBaseMs`）；
 * - 仅博士自己设定的时间承诺（如到期 `intent`，`isCommitment: true`）在专注静默、
 *   最小间隔与忽略退避期间豁免（设计基线 DESIGN-09 / ADR-08）。
 */

export type SilenceBudgetChannel = 'proactive-recall' | 'wake-clock' | 'external-event'

export type SilenceBudgetDenyReason =
  | 'daily-cap'
  | 'focus-silent'
  | 'ignore-backoff'
  | 'min-gap'

export interface SilenceBudgetConfig {
  /** 每个自然日全局最多主动开口次数，默认 8；0 = 当日禁言。 */
  dailyCap?: number
  /** 两条主动通路之间的全局最小间隔（ms），默认 0（不额外设限）。 */
  minGapMs?: number
  /** 连续几次无人回应后启动指数退避，默认 2；0 = 关闭退避。 */
  ignoreThreshold?: number
  /** 退避基准时长（ms），默认 15 分钟。 */
  backoffBaseMs?: number
  /** 退避上限（ms），默认 24 小时。 */
  backoffMaxMs?: number
  /** 初始专注静默状态（可由 `setFocusSilent` 动态切换）。 */
  initialFocusSilent?: boolean
  /** 外部专注模式谓词（例如科研深度专注锁）。 */
  focusSilent?: () => boolean
  /** 博士最后一次真实发言时刻（Unix ms），用于发现跨进程/落盘后的回应。 */
  lastOwnerTurnAtMs?: () => number | undefined
}

export interface SilenceBudgetCheckInput {
  channel: SilenceBudgetChannel
  nowMs?: number
  /** 博士自己定的时间承诺（到期 intent）：豁免专注静默与退避，以免失约。 */
  isCommitment?: boolean
}

export type SilenceBudgetCheckResult =
  | { allow: true }
  | { allow: false; reason: SilenceBudgetDenyReason; retryAfterMs?: number }

export interface SilenceBudgetSnapshot {
  dayCount: number
  dailyCap: number
  unanswered: number
  focusSilent: boolean
  lastFiredAtMs: number | null
  nextAllowedAtMs: number | null
}

export interface SilenceBudget {
  check(input: SilenceBudgetCheckInput): SilenceBudgetCheckResult
  recordFired(input: { channel: SilenceBudgetChannel; nowMs?: number; refId?: string }): void
  recordOwnerActivity(nowMs?: number): void
  setFocusSilent(active: boolean): void
  snapshot(nowMs?: number): SilenceBudgetSnapshot
}

const DEFAULT_DAILY_CAP = 8
const DEFAULT_MIN_GAP_MS = 0
const DEFAULT_IGNORE_THRESHOLD = 2
const DEFAULT_BACKOFF_BASE_MS = 15 * 60_000
const DEFAULT_BACKOFF_MAX_MS = 24 * 3_600_000

function nonNegInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback
}

function nonNegFinite(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

function parseEnvNonNegInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : undefined
}

function parseEnvNonNegNum(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

export function resolveSilenceBudgetConfig(
  env: Record<string, string | undefined> = process.env,
): SilenceBudgetConfig {
  const dailyCap = parseEnvNonNegInt(env.PRTS_PROACTIVE_GLOBAL_DAILY_CAP)
  const ignoreThreshold = parseEnvNonNegInt(env.PRTS_PROACTIVE_IGNORE_THRESHOLD)
  const backoffBaseMs = parseEnvNonNegNum(env.PRTS_PROACTIVE_BACKOFF_BASE_MS)
  const backoffMaxMs = parseEnvNonNegNum(env.PRTS_PROACTIVE_BACKOFF_MAX_MS)
  const minGapMs = parseEnvNonNegNum(env.PRTS_PROACTIVE_GLOBAL_MIN_GAP_MS)
  const rawFocus = env.PRTS_FOCUS_SILENT?.trim().toLowerCase()
  const initialFocusSilent = rawFocus === '1' || rawFocus === 'true' || rawFocus === 'on'
  return {
    ...(dailyCap === undefined ? {} : { dailyCap }),
    ...(ignoreThreshold === undefined ? {} : { ignoreThreshold }),
    ...(backoffBaseMs === undefined ? {} : { backoffBaseMs }),
    ...(backoffMaxMs === undefined ? {} : { backoffMaxMs }),
    ...(minGapMs === undefined ? {} : { minGapMs }),
    ...(initialFocusSilent ? { initialFocusSilent: true } : {}),
  }
}

export function createSilenceBudget(cfg: SilenceBudgetConfig = {}): SilenceBudget {
  const dailyCap = nonNegInt(cfg.dailyCap, DEFAULT_DAILY_CAP)
  const minGapMs = nonNegFinite(cfg.minGapMs, DEFAULT_MIN_GAP_MS)
  const ignoreThreshold = nonNegInt(cfg.ignoreThreshold, DEFAULT_IGNORE_THRESHOLD)
  const backoffBaseMs = nonNegFinite(cfg.backoffBaseMs, DEFAULT_BACKOFF_BASE_MS)
  const backoffMaxMs = Math.max(backoffBaseMs, nonNegFinite(cfg.backoffMaxMs, DEFAULT_BACKOFF_MAX_MS))

  let dayKey = ''
  let dayCount = 0
  let unanswered = 0
  let lastFiredAtMs: number | null = null
  let manualFocusSilent = cfg.initialFocusSilent === true

  const todayKey = (ms: number): string => new Date(ms).toDateString()

  const isFocusSilent = (): boolean => {
    if (manualFocusSilent) return true
    try {
      return cfg.focusSilent?.() === true
    } catch {
      return false
    }
  }

  const sync = (nowMs: number): void => {
    const key = todayKey(nowMs)
    if (key !== dayKey) {
      dayKey = key
      dayCount = 0
    }
    if (unanswered > 0 && lastFiredAtMs !== null && cfg.lastOwnerTurnAtMs !== undefined) {
      try {
        const ownerAt = cfg.lastOwnerTurnAtMs()
        if (typeof ownerAt === 'number' && Number.isFinite(ownerAt) && ownerAt > lastFiredAtMs) {
          unanswered = 0
        }
      } catch {
        // 读记忆库失败不更改 streak，也不阻塞判定
      }
    }
  }

  const currentBackoffMs = (): number => {
    if (ignoreThreshold <= 0 || unanswered < ignoreThreshold) return 0
    const exp = unanswered - ignoreThreshold
    return Math.min(backoffMaxMs, backoffBaseMs * 2 ** Math.min(exp, 20))
  }

  return {
    check(input: SilenceBudgetCheckInput): SilenceBudgetCheckResult {
      const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now()
      sync(nowMs)

      if (dayCount >= dailyCap) {
        return { allow: false, reason: 'daily-cap' }
      }
      if (input.isCommitment === true) {
        return { allow: true }
      }
      if (isFocusSilent()) {
        return { allow: false, reason: 'focus-silent' }
      }
      if (minGapMs > 0 && lastFiredAtMs !== null) {
        const elapsed = nowMs - lastFiredAtMs
        if (elapsed < minGapMs) {
          return { allow: false, reason: 'min-gap', retryAfterMs: Math.max(0, minGapMs - elapsed) }
        }
      }
      const backoffMs = currentBackoffMs()
      if (backoffMs > 0 && lastFiredAtMs !== null) {
        const elapsed = nowMs - lastFiredAtMs
        if (elapsed < backoffMs) {
          return { allow: false, reason: 'ignore-backoff', retryAfterMs: Math.max(0, backoffMs - elapsed) }
        }
      }
      return { allow: true }
    },

    recordFired(input: { channel: SilenceBudgetChannel; nowMs?: number; refId?: string }): void {
      const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now()
      sync(nowMs)
      dayCount += 1
      lastFiredAtMs = nowMs
      unanswered += 1
    },

    recordOwnerActivity(nowMs?: number): void {
      const at = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
      sync(at)
      unanswered = 0
    },

    setFocusSilent(active: boolean): void {
      manualFocusSilent = active
    },

    snapshot(nowMs?: number): SilenceBudgetSnapshot {
      const at = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
      sync(at)
      const focusSilent = isFocusSilent()
      let nextAllowedAtMs: number | null = at
      if (dayCount >= dailyCap || focusSilent) {
        nextAllowedAtMs = null
      } else if (lastFiredAtMs !== null) {
        const waitUntil = Math.max(lastFiredAtMs + minGapMs, lastFiredAtMs + currentBackoffMs())
        nextAllowedAtMs = Math.max(at, waitUntil)
      }
      return {
        dayCount,
        dailyCap,
        unanswered,
        focusSilent,
        lastFiredAtMs,
        nextAllowedAtMs,
      }
    },
  }
}
