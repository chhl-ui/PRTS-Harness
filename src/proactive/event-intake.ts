/**
 * 外部事件摄入与 Fast-Path 确定性规则快筛（ADR-24 / P2-c）：
 *
 * 确定性前置漏斗（零模型调用）：
 * 1. 输入校验 + 强制标定 `sourceTrust: 'external'`（严禁外部载荷伪造/洗白成 owner/local）；
 * 2. 去重窗（`dedupeWindowMs`）+ 单源滑窗限流（`perSourceMaxPerWindow` / `rateWindowMs`）；
 * 3. 有序规则快筛（`drop` / `digest` / `wake`）；
 * 4. 命中 `wake` 时必须经统一 `SilenceBudget` 闸门（固定 `isCommitment: false`），
 *    专注静默 / 日上限 / 最小间隔 / 退避期间不打扰博士，自动降级为摘要入队。
 */
import { randomUUID } from 'node:crypto'

import { sha256hex } from '../chain/index.ts'
import type { SilenceBudget, SilenceBudgetDenyReason } from './silence-budget.ts'

export type ExternalEventPriority = 'low' | 'normal' | 'high' | 'critical'

export interface RawExternalEvent {
  source: string
  kind: string
  title: string
  body?: string
  externalId?: string
  priority?: ExternalEventPriority
  receivedAtMs?: number
  /** 外部载荷即使恶意附带 sourceTrust，摄入器也一律强制覆写为 `'external'`。 */
  sourceTrust?: string
  metadata?: Record<string, unknown>
}

export interface SanitizedExternalEvent {
  eventId: string
  dedupeKey: string
  source: string
  kind: string
  title: string
  body: string
  truncated: boolean
  priority: ExternalEventPriority
  receivedAtMs: number
  readonly sourceTrust: 'external'
  externalId?: string
  metadata?: Record<string, unknown>
}

export interface EventFastPathRule {
  id: string
  action: 'drop' | 'digest' | 'wake'
  sources?: readonly string[]
  kinds?: readonly string[]
  minPriority?: ExternalEventPriority
  matchKeywords?: readonly string[]
  matchPattern?: RegExp
}

export type ExternalEventDecision =
  | {
    action: 'drop'
    reason: 'invalid' | 'duplicate' | 'rate-limited' | 'rule-drop' | 'default-drop'
    ruleId?: string
    event?: SanitizedExternalEvent
  }
  | {
    action: 'digest'
    reason: 'rule-digest' | 'default-digest' | 'silence-budget'
    ruleId?: string
    silenceReason?: SilenceBudgetDenyReason
    event: SanitizedExternalEvent
  }
  | {
    action: 'wake'
    reason: 'rule-wake'
    ruleId: string
    event: SanitizedExternalEvent
  }

export interface ExternalEventIntakeConfig {
  rules?: readonly EventFastPathRule[]
  defaultAction?: 'drop' | 'digest'
  dedupeWindowMs?: number
  rateWindowMs?: number
  perSourceMaxPerWindow?: number
  maxBodyChars?: number
  maxDigestQueue?: number
  silenceBudget?: SilenceBudget
  now?: () => number
  onWake?: (event: SanitizedExternalEvent) => void | Promise<void>
  log?: (msg: string) => void
}

export interface ExternalEventIntakeStats {
  received: number
  droppedInvalid: number
  droppedDuplicate: number
  droppedRateLimited: number
  droppedByRule: number
  droppedByDefault: number
  digested: number
  woke: number
  silenceDeferred: number
  digestQueueLength: number
}

export interface ExternalEventIntake {
  ingest(raw: RawExternalEvent): ExternalEventDecision
  drainDigest(): SanitizedExternalEvent[]
  peekDigest(): readonly SanitizedExternalEvent[]
  stats(): ExternalEventIntakeStats
}

const PRIORITY_RANK: Record<ExternalEventPriority, number> = {
  low: 0,
  normal: 1,
  high: 2,
  critical: 3,
}

const DEFAULT_DEDUPE_WINDOW_MS = 10 * 60_000
const DEFAULT_RATE_WINDOW_MS = 60_000
const DEFAULT_PER_SOURCE_MAX = 20
const DEFAULT_MAX_BODY_CHARS = 4_000
const DEFAULT_MAX_DIGEST_QUEUE = 500

function normalizePriority(raw: unknown): ExternalEventPriority {
  if (raw === 'low' || raw === 'normal' || raw === 'high' || raw === 'critical') {
    return raw
  }
  return 'normal'
}

function nonNegFinite(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback
}

function matchesRule(rule: EventFastPathRule, ev: SanitizedExternalEvent): boolean {
  if (rule.sources !== undefined && rule.sources.length > 0 && !rule.sources.includes(ev.source)) {
    return false
  }
  if (rule.kinds !== undefined && rule.kinds.length > 0 && !rule.kinds.includes(ev.kind)) {
    return false
  }
  if (rule.minPriority !== undefined && PRIORITY_RANK[ev.priority] < PRIORITY_RANK[rule.minPriority]) {
    return false
  }
  const haystack = `${ev.title}\n${ev.body}`
  if (rule.matchKeywords !== undefined && rule.matchKeywords.length > 0) {
    const lower = haystack.toLowerCase()
    const hit = rule.matchKeywords.some((kw) => {
      const k = kw.trim().toLowerCase()
      return k !== '' && lower.includes(k)
    })
    if (!hit) return false
  }
  if (rule.matchPattern !== undefined) {
    if (rule.matchPattern.global || rule.matchPattern.sticky) {
      rule.matchPattern.lastIndex = 0
    }
    if (!rule.matchPattern.test(haystack)) return false
  }
  return true
}

export function createExternalEventIntake(config: ExternalEventIntakeConfig = {}): ExternalEventIntake {
  const rules = config.rules ?? []
  const defaultAction = config.defaultAction ?? 'digest'
  const dedupeWindowMs = nonNegFinite(config.dedupeWindowMs, DEFAULT_DEDUPE_WINDOW_MS)
  const rateWindowMs = positiveInt(config.rateWindowMs, DEFAULT_RATE_WINDOW_MS)
  const perSourceMax = positiveInt(config.perSourceMaxPerWindow, DEFAULT_PER_SOURCE_MAX)
  const maxBodyChars = positiveInt(config.maxBodyChars, DEFAULT_MAX_BODY_CHARS)
  const maxDigestQueue = positiveInt(config.maxDigestQueue, DEFAULT_MAX_DIGEST_QUEUE)
  const now = config.now ?? (() => Date.now())
  const log = config.log ?? ((msg: string) => console.error(msg))

  const dedupeUntil = new Map<string, number>()
  const sourceHits = new Map<string, number[]>()
  const digestQueue: SanitizedExternalEvent[] = []

  const counts = {
    received: 0,
    droppedInvalid: 0,
    droppedDuplicate: 0,
    droppedRateLimited: 0,
    droppedByRule: 0,
    droppedByDefault: 0,
    digested: 0,
    woke: 0,
    silenceDeferred: 0,
  }

  const pushDigest = (ev: SanitizedExternalEvent): void => {
    if (digestQueue.length >= maxDigestQueue) {
      digestQueue.shift()
    }
    digestQueue.push(ev)
  }

  const pruneDedupe = (nowMs: number): void => {
    for (const [k, expiresAt] of dedupeUntil) {
      if (expiresAt <= nowMs) dedupeUntil.delete(k)
    }
  }

  const checkRateLimit = (source: string, nowMs: number): boolean => {
    const cutoff = nowMs - rateWindowMs
    const bucket = sourceHits.get(source) ?? []
    const recent = bucket.filter((ts) => ts > cutoff)
    if (recent.length >= perSourceMax) {
      sourceHits.set(source, recent)
      return false
    }
    recent.push(nowMs)
    sourceHits.set(source, recent)
    return true
  }

  return {
    ingest(raw: RawExternalEvent): ExternalEventDecision {
      if (
        raw === null
        || typeof raw !== 'object'
        || typeof raw.source !== 'string' || raw.source.trim() === ''
        || typeof raw.kind !== 'string' || raw.kind.trim() === ''
        || typeof raw.title !== 'string' || raw.title.trim() === ''
      ) {
        counts.droppedInvalid += 1
        return { action: 'drop', reason: 'invalid' }
      }

      counts.received += 1
      const source = raw.source.trim()
      const kind = raw.kind.trim()
      const title = raw.title.trim()
      const rawBody = typeof raw.body === 'string' ? raw.body : ''
      const truncated = rawBody.length > maxBodyChars
      const body = truncated ? rawBody.slice(0, maxBodyChars) : rawBody
      const priority = normalizePriority(raw.priority)
      const receivedAtMs = typeof raw.receivedAtMs === 'number' && Number.isFinite(raw.receivedAtMs)
        ? raw.receivedAtMs
        : now()
      const externalId = typeof raw.externalId === 'string' && raw.externalId.trim() !== ''
        ? raw.externalId.trim()
        : undefined
      const dedupeKey = externalId !== undefined
        ? `${source}:${externalId}`
        : `${source}:${sha256hex(Buffer.from(`${source}\0${kind}\0${title}\0${body}`, 'utf8'))}`

      // 强制固定为 'external'：即使载荷自带 sourceTrust='owner' 也绝不采信
      const event: SanitizedExternalEvent = {
        eventId: `ext-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        dedupeKey,
        source,
        kind,
        title,
        body,
        truncated,
        priority,
        receivedAtMs,
        sourceTrust: 'external',
        ...(externalId === undefined ? {} : { externalId }),
        ...(raw.metadata === undefined ? {} : { metadata: raw.metadata }),
      }

      // 1) 去重窗
      pruneDedupe(receivedAtMs)
      if (dedupeWindowMs > 0 && dedupeUntil.has(dedupeKey)) {
        counts.droppedDuplicate += 1
        return { action: 'drop', reason: 'duplicate', event }
      }
      if (dedupeWindowMs > 0) {
        dedupeUntil.set(dedupeKey, receivedAtMs + dedupeWindowMs)
      }

      // 2) 单源滑窗限流
      if (!checkRateLimit(source, receivedAtMs)) {
        counts.droppedRateLimited += 1
        return { action: 'drop', reason: 'rate-limited', event }
      }

      // 3) 确定性 Fast-Path 规则匹配
      const matched = rules.find((r) => matchesRule(r, event))
      if (matched !== undefined) {
        if (matched.action === 'drop') {
          counts.droppedByRule += 1
          return { action: 'drop', reason: 'rule-drop', ruleId: matched.id, event }
        }
        if (matched.action === 'digest') {
          pushDigest(event)
          counts.digested += 1
          return { action: 'digest', reason: 'rule-digest', ruleId: matched.id, event }
        }
        // matched.action === 'wake'：接入统一沉默预算，且外部事件恒不得以 isCommitment 豁免
        if (config.silenceBudget !== undefined) {
          const chk = config.silenceBudget.check({
            channel: 'external-event',
            nowMs: receivedAtMs,
            isCommitment: false,
          })
          if (!chk.allow) {
            pushDigest(event)
            counts.digested += 1
            counts.silenceDeferred += 1
            return {
              action: 'digest',
              reason: 'silence-budget',
              ruleId: matched.id,
              silenceReason: chk.reason,
              event,
            }
          }
          config.silenceBudget.recordFired({
            channel: 'external-event',
            nowMs: receivedAtMs,
            refId: event.eventId,
          })
        }
        counts.woke += 1
        if (config.onWake !== undefined) {
          try {
            void Promise.resolve(config.onWake(event)).catch((err: unknown) => {
              log(`[prts] external-event onWake failed: ${err instanceof Error ? err.message : String(err)}`)
            })
          } catch (err) {
            log(`[prts] external-event onWake failed: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
        return { action: 'wake', reason: 'rule-wake', ruleId: matched.id, event }
      }

      // 4) 无命中规则：按默认动作处置（从不默认唤醒模型）
      if (defaultAction === 'drop') {
        counts.droppedByDefault += 1
        return { action: 'drop', reason: 'default-drop', event }
      }
      pushDigest(event)
      counts.digested += 1
      return { action: 'digest', reason: 'default-digest', event }
    },

    drainDigest(): SanitizedExternalEvent[] {
      return digestQueue.splice(0, digestQueue.length)
    },

    peekDigest(): readonly SanitizedExternalEvent[] {
      return [...digestQueue]
    },

    stats(): ExternalEventIntakeStats {
      return {
        ...counts,
        digestQueueLength: digestQueue.length,
      }
    },
  }
}
