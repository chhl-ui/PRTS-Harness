/**
 * 记忆可观测与惦记查询子域（从 `src/memory/store.ts` 抽离）。
 *
 * 包含：
 * - `queryLonelyFacts` / `queryFactImportanceStats`：时钟（`wake-clock.ts`）第三路
 *   数据源（「惦记着的事」）与 `/clock` 诊断统计
 * - `queryInjectionRecords`：从 `memory_events` 读回注入清单
 */
import type { DatabaseSync } from 'node:sqlite'
import type { ContextManifestEntry, ContextManifestTierTokens, InjectionRecord } from './types.ts'

/**
 * 「惦记着的事」的默认重要性阈值：**高于基线**（0.5）。
 */
export const DEFAULT_FACT_MIN_IMPORTANCE = 0.6

export function queryLonelyFacts(
  db: DatabaseSync,
  scope: string,
  opts: {
    nowMs: number
    minImportance?: number
    minIdleMs?: number
    limit?: number
  },
): Array<{ factId: string; text: string; importance: number; lastAccessMs: number | null }> {
  const minImportance = opts.minImportance ?? DEFAULT_FACT_MIN_IMPORTANCE
  const minIdleMs = opts.minIdleMs ?? 14 * 86_400_000
  const limit = Math.max(1, opts.limit ?? 5)
  const idleBefore = opts.nowMs - minIdleMs
  const rows = db.prepare(
    `SELECT f.fact_id, b.body AS text, f.importance, f.last_access_ms
       FROM mem_facts f JOIN mem_bodies b ON b.body_ref = f.body_ref
      WHERE f.scope = ? AND f.deleted_at_ms IS NULL AND f.retired_at_ms IS NULL
        AND f.importance >= ?
        AND (f.last_access_ms IS NULL OR f.last_access_ms <= ?)
      ORDER BY f.importance DESC, COALESCE(f.last_access_ms, 0) ASC
      LIMIT ?`,
  ).all(scope, minImportance, idleBefore, limit) as Array<{
    fact_id: string
    text: string
    importance: number
    last_access_ms: number | null
  }>
  return rows.map((r) => ({
    factId: r.fact_id,
    text: r.text,
    importance: r.importance,
    lastAccessMs: r.last_access_ms,
  }))
}

export function queryFactImportanceStats(
  db: DatabaseSync,
  scope: string,
  opts: {
    nowMs: number
    minImportance?: number
    minIdleMs?: number
  },
): { active: number; maxImportance: number | null; eligible: number; minImportance: number } {
  const minImportance = opts.minImportance ?? DEFAULT_FACT_MIN_IMPORTANCE
  const minIdleMs = opts.minIdleMs ?? 14 * 86_400_000
  const idleBefore = opts.nowMs - minIdleMs
  const base = `FROM mem_facts
     WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL`
  const all = db.prepare(
    `SELECT COUNT(*) AS n, MAX(importance) AS mx ${base}`,
  ).get(scope) as { n: number | bigint; mx: number | null }
  const ready = db.prepare(
    `SELECT COUNT(*) AS n ${base}
       AND importance >= ?
       AND (last_access_ms IS NULL OR last_access_ms <= ?)`,
  ).get(scope, minImportance, idleBefore) as { n: number | bigint }
  return {
    active: Number(all.n ?? 0),
    maxImportance: all.mx === null ? null : Number(all.mx),
    eligible: Number(ready.n ?? 0),
    minImportance,
  }
}

export function queryInjectionRecords(
  db: DatabaseSync,
  opts: { sessionId?: string; outcome?: 'injected' | 'skipped'; limit?: number } = {},
): InjectionRecord[] {
  const limit = opts.limit ?? 100
  const clauses: string[] = []
  const params: string[] = []
  if (opts.sessionId !== undefined) {
    clauses.push(`json_extract(payload_json, '$.session_id') = ?`)
    params.push(opts.sessionId)
  }
  if (opts.outcome === 'skipped') {
    clauses.push(`json_extract(payload_json, '$.outcome') = 'skipped'`)
  } else if (opts.outcome === 'injected') {
    // 2026-11-04 之前的事件没有 outcome 字段——那时只记成功路径，缺失即注入。
    // 不做数据迁移：链是只追加的，改写历史比读时兼容危险得多。
    clauses.push(`(json_extract(payload_json, '$.outcome') IS NULL OR json_extract(payload_json, '$.outcome') = 'injected')`)
  }
  const where = clauses.length === 0 ? '' : ` AND ${clauses.join(' AND ')}`
  const rows = db.prepare(
    `SELECT payload_json AS p, recorded_at_ms AS t FROM memory_events
      WHERE kind = 'injection.recorded'${where} ORDER BY seq DESC LIMIT ?`,
  ).all(...params, limit) as unknown as Array<{ p: string; t: number }>
  return rows.map((row) => {
    const p = JSON.parse(row.p) as {
      session_id: string
      turn: number
      step: number
      injected: number
      hit_ids: string[]
      kinds: Record<string, number>
      used_chars: number
      limit: number
      outcome?: 'injected' | 'skipped'
      reason?: string
      chain?: string
      chains?: string[]
      dropped_chains?: string[]
      ephemeral_chains?: string[]
      budget_tokens?: number
      tier_tokens?: ContextManifestTierTokens
      tier1_version?: string
      entries?: ContextManifestEntry[]
      cache_read_tokens?: number
      tool_domain_switch?: string
    }
    return {
      sessionId: p.session_id,
      turn: p.turn,
      step: p.step,
      injected: p.injected,
      hitIds: p.hit_ids,
      kinds: p.kinds,
      usedChars: p.used_chars,
      limit: p.limit,
      outcome: p.outcome === 'skipped' ? 'skipped' : 'injected',
      ...(p.reason === undefined ? {} : { reason: p.reason }),
      ...(p.chain === undefined ? {} : { chain: p.chain }),
      ...(p.chains === undefined ? {} : { chains: p.chains }),
      ...(p.dropped_chains === undefined ? {} : { droppedChains: p.dropped_chains }),
      ...(p.ephemeral_chains === undefined ? {} : { ephemeralChains: p.ephemeral_chains }),
      ...(p.budget_tokens === undefined ? {} : { budgetTokens: p.budget_tokens }),
      ...(p.tier_tokens === undefined ? {} : { tierTokens: p.tier_tokens }),
      ...(p.tier1_version === undefined ? {} : { tier1Version: p.tier1_version }),
      ...(p.entries === undefined ? {} : { entries: p.entries }),
      ...(p.cache_read_tokens === undefined ? {} : { cacheReadTokens: p.cache_read_tokens }),
      ...(p.tool_domain_switch === undefined ? {} : { toolDomainSwitch: p.tool_domain_switch }),
      recordedAtMs: row.t,
    }
  })
}
