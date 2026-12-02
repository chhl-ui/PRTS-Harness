/**
 * P1-e / ADR-02 · Timeline 时间线骨架编译器（攻 `temporal-reasoning` & `multi-session`）。
 *
 * 将跨会话的事件按 `(entity_key, event_summary, occurred_at_ms, occurred_raw, session_id)`
 * 串联成可按实体整链拉取的时间线骨架（`mem_timeline_events` + `mem_fts_timeline`）：
 * - 解决 98.2% 时间题查询本身不含显式日期的盲区；
 * - 即使查询不带日期、且各轮分布在不同会话，也能通过实体/FTS 定位 `entity_key` 并拉出
 *   按时间升序排列的完整事件链，经 `source_turn_ids` 回表展开为 `kind:'turn'` 候选；
 * - 严格遵守 `minSourceTrust` 单调传染、`base_seq` 乐观并发防线与 L4 级联删除。
 */
import type { DatabaseSync } from 'node:sqlite'
import { sha256hex } from '../chain/index.ts'
import { extractEntities, normalizeKey } from './extract.ts'
import { commitWithBaseSeq, readMemoryHeadSeq, type WritebackScope } from './optimistic-writeback.ts'
import { parseTime } from './time.ts'
import { tokenize } from './tokenize.ts'
import { coerceSourceTrust, minSourceTrust } from './trust.ts'
import type {
  CompileStageResult,
  Origin,
  SourceTrust,
  TimelineEventRow,
} from './types.ts'

const DEFAULT_SCOPE = 'prts'
const MAX_ENTITIES_PER_TURN = 6
const MAX_FTS_ENTITIES = 3
const GENERIC_SUBJECTS = new Set(['我', '博士', '用户', 'user', 'assistant', 'system', 'i'])
const CJK_BRACKET_QUOTE_RE = /[「《]([^」》\n]{2,40})[」》]/g
const TIMELINE_QUERY_NOISE: ReadonlySet<string> = new Set([
  'how', 'many', 'much', 'long', 'ago', 'day', 'days', 'week', 'weeks',
  'month', 'months', 'year', 'years', 'last', 'recent', 'recently', 'before',
  'after', 'since', 'first', 'second', 'third', 'time', 'times', 'date',
  'passed', 'earlier', 'later', 'between', 'did', 'have', 'has', 'had',
  'been', 'was', 'were', 'what', 'when', 'which', 'where', 'who', 'this',
  'that', 'these', 'those', 'with', 'from', 'about', 'into', 'over', 'under',
  'during', 'until', 'while', 'happened', 'happen', 'event', 'events',
  'visit', 'visited', 'went', 'attend', 'attended', 'order', 'chronological',
  'mention', 'mentioned', 'start', 'started', 'finish', 'finished', 'end', 'ended',
  '多久', '几天', '几周', '几个月', '几年', '之前', '之后', '最近', '上次',
  '多少', '经过', '已经', '时候', '时间', '顺序', '先发生', '后发生', '哪个', '哪些',
])

export interface CompileTimelineOptions {
  scope?: string
  origin?: Origin
  limit?: number
  nowMs?: number
  /** 仅测试用：在读取阶段与 `commitWithBaseSeq` 之间注入并发操作。 */
  onBeforeCommit?: () => void
}

export interface QueryTimelineOptions {
  scope?: string
  origins?: Origin[]
  entityKeys?: readonly string[]
  text?: string
  limit?: number
}

interface CandidateTimelineEvent {
  eventId: string
  entityKey: string
  eventSummary: string
  occurredAtMs: number | null
  occurredRaw: string | null
  sessionId: string
  sourceTrust: SourceTrust
  sourceTurnIds: string[]
  sourceFactIds: string[]
}

function parseIdArray(raw: string | null): string[] {
  if (raw === null || raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((x): x is string => typeof x === 'string' && x !== '')
  } catch {
    return []
  }
}

function extractInlineTime(text: string): { atMs: number | null; raw: string | null } {
  const iso = /\b(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?)\b/.exec(text)
  if (iso?.[1] !== undefined) {
    const atMs = parseTime(iso[1])
    if (atMs !== null) return { atMs, raw: iso[1] }
  }
  const slash = /\b(\d{4}\/\d{1,2}\/\d{1,2}(?:\s*\([^)]*\))?\s*\d{1,2}:\d{2})\b/.exec(text)
  if (slash?.[1] !== undefined) {
    const atMs = parseTime(slash[1])
    if (atMs !== null) return { atMs, raw: slash[1] }
  }
  const zh = /(\d{4})年(\d{1,2})月(\d{1,2})日?/.exec(text)
  if (zh !== null) {
    const isoNorm = `${zh[1]}-${zh[2]!.padStart(2, '0')}-${zh[3]!.padStart(2, '0')}`
    const atMs = parseTime(isoNorm)
    if (atMs !== null) return { atMs, raw: zh[0] }
  }
  const mdy = /\b([A-Za-z]+\s+\d{1,2},?\s+\d{4})\b/.exec(text)
  if (mdy?.[1] !== undefined) {
    const atMs = parseTime(mdy[1])
    if (atMs !== null) return { atMs, raw: mdy[1] }
  }
  const dmy = /\b(\d{1,2}\s+[A-Za-z]+\s+\d{4})\b/.exec(text)
  if (dmy?.[1] !== undefined) {
    const atMs = parseTime(dmy[1])
    if (atMs !== null) return { atMs, raw: dmy[1] }
  }
  return { atMs: null, raw: null }
}

function extractTimelineAnchors(
  text: string,
  linkedSubjects: readonly string[],
  sessionId: string,
): string[] {
  const keys = new Set<string>()
  for (const ent of extractEntities(text)) {
    keys.add(ent.key)
  }
  CJK_BRACKET_QUOTE_RE.lastIndex = 0
  for (const m of text.matchAll(CJK_BRACKET_QUOTE_RE)) {
    const k = normalizeKey(m[1] ?? '')
    if (k !== '') keys.add(k)
  }
  for (const subj of linkedSubjects) {
    const k = normalizeKey(subj)
    if (k === '') continue
    if (GENERIC_SUBJECTS.has(k) && keys.size > 0) continue
    keys.add(k)
  }
  if (keys.size === 0) {
    // 连续中文 > 8 字时不按 8 字硬切（避免切出 `你用镜头库里的一` / `个镜头测试`），
    // 改为按常见虚词/介词切出自然短语后再取 2–8 字。
    const rawRuns = text.match(/[\u4e00-\u9fff]{2,}/g) ?? []
    const cjkPhrases: string[] = []
    for (const run of rawRuns) {
      if (run.length <= 8) {
        cjkPhrases.push(run)
      } else {
        const parts = run
          .split(/(?:一个|全部|所有|这个|那个|一下|里面|[的了在和与把将被用从对给向里中上你我他它这那])/u)
          .filter((p) => p.length >= 2 && p.length <= 8)
        cjkPhrases.push(...parts)
      }
    }
    const cleaned = cjkPhrases
      .map((s) => normalizeKey(s))
      .filter((s) => s.length >= 2 && !GENERIC_SUBJECTS.has(s))
    for (const p of cleaned.slice(0, 2)) keys.add(p)
  }
  if (keys.size === 0 && sessionId !== '') {
    keys.add(`session:${sessionId}`)
  }
  return [...keys].slice(0, MAX_ENTITIES_PER_TURN)
}

function summarizeTurn(body: string): string {
  const compact = body.replace(/\s+/g, ' ').trim()
  return compact.length <= 240 ? compact : `${compact.slice(0, 237)}...`
}

function makeEventId(scope: string, origin: Origin, entityKey: string, turnId: string): string {
  return `tle-${sha256hex(`${scope}|${origin}|${entityKey}|${turnId}`).slice(0, 16)}`
}

function ftsBodyOf(entityKey: string, summary: string, occurredRaw: string | null): string {
  return [entityKey, summary, occurredRaw ?? ''].filter((x) => x !== '').join(' ')
}

function upsertTimelineFts(db: DatabaseSync, rowid: number | bigint, body: string): void {
  db.prepare('DELETE FROM mem_fts_timeline WHERE rowid = ?').run(rowid)
  db.prepare('INSERT INTO mem_fts_timeline(rowid, body) VALUES (?,?)').run(rowid, body)
}

export function compileTimeline(
  db: DatabaseSync,
  opts: CompileTimelineOptions = {},
): CompileStageResult {
  const scope = opts.scope ?? DEFAULT_SCOPE
  const origin: Origin = opts.origin ?? 'live'
  const limit = Math.max(1, opts.limit ?? 500)
  const now = opts.nowMs ?? Date.now()

  const baseSeq = readMemoryHeadSeq(db)

  const turnRows = db.prepare(
    `SELECT t.rowid AS rid, t.turn_id, t.session_id, t.occurred_at_ms, t.occurred_raw,
            t.source_trust, b.body AS body
       FROM mem_turns t
       JOIN mem_bodies b ON b.body_ref = t.body_ref
      WHERE t.scope = ? AND t.origin = ? AND t.deleted_at_ms IS NULL
        AND b.body IS NOT NULL AND b.body != ''
      ORDER BY COALESCE(t.occurred_at_ms, 0) ASC, t.rowid ASC
      LIMIT ?`,
  ).all(scope, origin, limit) as Array<{
    rid: number
    turn_id: string
    session_id: string
    occurred_at_ms: number | null
    occurred_raw: string | null
    source_trust: string
    body: string
  }>

  if (turnRows.length === 0) {
    return { processed: 0, written: 0, retired: 0, abortedByConflict: false, baseSeq }
  }

  const factRows = db.prepare(
    `SELECT fact_id, subject, source_turn_ids, source_trust
       FROM mem_facts
      WHERE scope = ? AND origin = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL`,
  ).all(scope, origin) as Array<{
    fact_id: string
    subject: string
    source_turn_ids: string | null
    source_trust: string
  }>

  const factsByTurn = new Map<string, Array<{ factId: string; subject: string; trust: SourceTrust }>>()
  for (const f of factRows) {
    const fTrust = coerceSourceTrust(f.source_trust, 'local')
    for (const tid of parseIdArray(f.source_turn_ids)) {
      const list = factsByTurn.get(tid) ?? []
      list.push({ factId: f.fact_id, subject: f.subject, trust: fTrust })
      factsByTurn.set(tid, list)
    }
  }

  const candidates: CandidateTimelineEvent[] = []
  const touchedTurnIds = new Set<string>()
  const touchedFactIds = new Set<string>()

  for (const t of turnRows) {
    const linked = factsByTurn.get(t.turn_id) ?? []
    const turnTrust = coerceSourceTrust(t.source_trust, 'local')
    const combinedTrust = minSourceTrust([turnTrust, ...linked.map((x) => x.trust)])
    const anchors = extractTimelineAnchors(
      t.body,
      linked.map((x) => x.subject),
      t.session_id,
    )
    if (anchors.length === 0) continue

    let atMs: number | null = t.occurred_at_ms
    let raw: string | null = t.occurred_raw
    if (atMs === null && raw !== null) {
      atMs = parseTime(raw)
    }
    if (atMs === null) {
      const inline = extractInlineTime(t.body)
      atMs = inline.atMs
      if (raw === null && inline.raw !== null) raw = inline.raw
    }

    const summary = summarizeTurn(t.body)
    const sourceFactIds = linked.map((x) => x.factId)
    touchedTurnIds.add(t.turn_id)
    for (const fid of sourceFactIds) touchedFactIds.add(fid)

    for (const entityKey of anchors) {
      candidates.push({
        eventId: makeEventId(scope, origin, entityKey, t.turn_id),
        entityKey,
        eventSummary: summary,
        occurredAtMs: atMs,
        occurredRaw: raw,
        sessionId: t.session_id,
        sourceTrust: combinedTrust,
        sourceTurnIds: [t.turn_id],
        sourceFactIds,
      })
    }
  }

  if (candidates.length === 0) {
    return { processed: turnRows.length, written: 0, retired: 0, abortedByConflict: false, baseSeq }
  }

  opts.onBeforeCommit?.()

  const writeScope: WritebackScope = {
    sourceTurnIds: [...touchedTurnIds],
    relatedFactIds: [...touchedFactIds],
  }

  const committed = commitWithBaseSeq(db, baseSeq, writeScope, () => {
    let written = 0
    const selectById = db.prepare(
      'SELECT rowid AS rid, source_turn_ids, source_fact_ids, source_trust FROM mem_timeline_events WHERE event_id = ?',
    )
    const updateEvent = db.prepare(
      `UPDATE mem_timeline_events
          SET entity_key = ?, event_summary = ?, occurred_at_ms = ?, occurred_raw = ?,
              session_id = ?, source_trust = ?, source_turn_ids = ?, source_fact_ids = ?,
              updated_at_ms = ?, deleted_at_ms = NULL
        WHERE event_id = ?`,
    )
    const insertEvent = db.prepare(
      `INSERT INTO mem_timeline_events
         (event_id, scope, origin, entity_key, event_summary, occurred_at_ms, occurred_raw,
          session_id, source_trust, source_turn_ids, source_fact_ids, updated_at_ms, deleted_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
    )

    for (const c of candidates) {
      const existing = selectById.get(c.eventId) as {
        rid: number
        source_turn_ids: string | null
        source_fact_ids: string | null
        source_trust: string
      } | undefined

      if (existing !== undefined) {
        const mergedTurns = [...new Set([...parseIdArray(existing.source_turn_ids), ...c.sourceTurnIds])]
        const mergedFacts = [...new Set([...parseIdArray(existing.source_fact_ids), ...c.sourceFactIds])]
        const effTrust = minSourceTrust([c.sourceTrust, coerceSourceTrust(existing.source_trust, 'local')])
        updateEvent.run(
          c.entityKey,
          c.eventSummary,
          c.occurredAtMs,
          c.occurredRaw,
          c.sessionId,
          effTrust,
          JSON.stringify(mergedTurns),
          JSON.stringify(mergedFacts),
          now,
          c.eventId,
        )
        upsertTimelineFts(db, existing.rid, ftsBodyOf(c.entityKey, c.eventSummary, c.occurredRaw))
      } else {
        const res = insertEvent.run(
          c.eventId,
          scope,
          origin,
          c.entityKey,
          c.eventSummary,
          c.occurredAtMs,
          c.occurredRaw,
          c.sessionId,
          c.sourceTrust,
          JSON.stringify(c.sourceTurnIds),
          JSON.stringify(c.sourceFactIds),
          now,
        )
        upsertTimelineFts(db, res.lastInsertRowid, ftsBodyOf(c.entityKey, c.eventSummary, c.occurredRaw))
        written += 1
      }
    }
    return written
  })

  if (!committed.ok) {
    return {
      processed: turnRows.length,
      written: 0,
      retired: 0,
      abortedByConflict: true,
      baseSeq,
    }
  }
  return {
    processed: turnRows.length,
    written: committed.value,
    retired: 0,
    abortedByConflict: false,
    baseSeq,
  }
}

export function queryTimeline(db: DatabaseSync, opts: QueryTimelineOptions): TimelineEventRow[] {
  const scope = opts.scope ?? DEFAULT_SCOPE
  const origins: Origin[] = opts.origins ?? ['live']
  if (origins.length === 0) return []
  const limit = Math.max(1, opts.limit ?? 50)
  const originSlots = origins.map(() => '?').join(',')

  const anchoredKeys = new Set<string>()
  for (const k of opts.entityKeys ?? []) {
    const norm = normalizeKey(k)
    if (norm !== '') anchoredKeys.add(norm)
  }

  const queryText = opts.text?.trim() ?? ''
  if (queryText !== '') {
    for (const ent of extractEntities(queryText)) {
      anchoredKeys.add(ent.key)
    }
    CJK_BRACKET_QUOTE_RE.lastIndex = 0
    for (const m of queryText.matchAll(CJK_BRACKET_QUOTE_RE)) {
      const k = normalizeKey(m[1] ?? '')
      if (k !== '') anchoredKeys.add(k)
    }
  }

  const entityKeys = new Set<string>()
  const directEventIds = new Set<string>()
  if (anchoredKeys.size > 0) {
    const anchoredList = [...anchoredKeys]
    const anchoredSlots = anchoredList.map(() => '?').join(',')
    const anchoredMatches = db.prepare(
      `SELECT DISTINCT entity_key AS ek
         FROM mem_timeline_events
        WHERE scope = ? AND origin IN (${originSlots}) AND deleted_at_ms IS NULL
          AND entity_key IN (${anchoredSlots})`,
    ).all(scope, ...origins, ...anchoredList) as Array<{ ek: string }>
    for (const r of anchoredMatches) entityKeys.add(r.ek)
  }

  if (entityKeys.size === 0 && directEventIds.size === 0 && queryText !== '') {
    const tokens = tokenize(queryText)
    const informativeTokens = tokens.filter(
      (t) => [...t].length >= 3 && !TIMELINE_QUERY_NOISE.has(t.toLowerCase()),
    )

    if (informativeTokens.length > 0) {
      const ftsMatch = informativeTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
      const matched = db.prepare(
        `SELECT e.event_id AS eid, e.entity_key AS ek, e.event_summary AS summary, bm25(mem_fts_timeline) AS score
           FROM mem_fts_timeline
           JOIN mem_timeline_events e ON e.rowid = mem_fts_timeline.rowid
          WHERE mem_fts_timeline MATCH ?
            AND e.scope = ? AND e.origin IN (${originSlots}) AND e.deleted_at_ms IS NULL
          ORDER BY bm25(mem_fts_timeline) ASC
          LIMIT 64`,
      ).all(ftsMatch, scope, ...origins) as Array<{ eid: string; ek: string; summary: string; score: number }>

      const lowerTokens = informativeTokens.map((t) => t.toLowerCase())
      const entityStats = new Map<string, { maxTokenHits: number; bestScore: number }>()
      const genericRows: Array<{ eid: string; hits: number; score: number }> = []

      for (const r of matched) {
        const hay = `${r.ek} ${r.summary}`.toLowerCase()
        let hits = 0
        for (const tok of lowerTokens) {
          if (hay.includes(tok)) hits += 1
        }
        if (GENERIC_SUBJECTS.has(r.ek)) {
          genericRows.push({ eid: r.eid, hits, score: r.score })
          continue
        }
        const prev = entityStats.get(r.ek)
        if (prev === undefined) {
          entityStats.set(r.ek, { maxTokenHits: hits, bestScore: r.score })
        } else {
          if (hits > prev.maxTokenHits) prev.maxTokenHits = hits
          if (r.score < prev.bestScore) prev.bestScore = r.score
        }
      }

      const rankedEntities = [...entityStats.entries()]
      const hasMultiEntityHit = lowerTokens.length >= 2 && rankedEntities.some(([, s]) => s.maxTokenHits >= 2)
      const entityCandidates = hasMultiEntityHit
        ? rankedEntities.filter(([, s]) => s.maxTokenHits >= 2)
        : rankedEntities
      entityCandidates.sort((a, b) => (b[1].maxTokenHits - a[1].maxTokenHits) || (a[1].bestScore - b[1].bestScore))
      for (const [ek] of entityCandidates.slice(0, MAX_FTS_ENTITIES)) {
        entityKeys.add(ek)
      }

      const hasAnyMultiHit = lowerTokens.length >= 2
        && (hasMultiEntityHit || genericRows.some((g) => g.hits >= 2))
      const genericCandidates = hasAnyMultiHit
        ? genericRows.filter((g) => g.hits >= 2)
        : genericRows
      genericCandidates.sort((a, b) => (b.hits - a.hits) || (a.score - b.score))
      const maxGeneric = Math.min(limit, 6)
      for (const g of genericCandidates.slice(0, maxGeneric)) {
        directEventIds.add(g.eid)
      }
    }

/** 2 字中文泛词停用表：避免单个高频通用词在 LIKE 兜底中乱匹配无关历史时间线。 */
const SHORT_CJK_FALLBACK_STOP = new Set([
  '测试', '功能', '具体', '需求', '决定', '评估', '查看', '确认', '文件', '目录',
  '问题', '插件', '系统', '使用', '操作', '处理', '运行', '执行', '分析', '优化',
  '开始', '完成', '继续', '修改', '创建', '检查', '代码', '脚本', '模块', '方案',
  '模式', '工具', '方法', '步骤', '结果', '情况', '内容', '信息', '数据', '工作',
  '项目', '任务', '相关', '主要', '现在', '之后', '之前', '如何', '怎么', '什么',
  '可以', '需要', '应该', '没有', '已经', '还是', '这个', '那个', '这些', '那些',
  '一个', '两种', '区别', '目前', '进行', '支持', '实现', '方式', '部分', '全部',
  '加载', '试用', '一下', '里面', '什么', '有什么', '先看', '看看',
])

    if (entityKeys.size === 0 && directEventIds.size === 0 && tokens.length > 0) {
      const shortTokens = [...new Set(
        tokens
          .map((t) => t.toLowerCase())
          .filter((lower) => {
            if (TIMELINE_QUERY_NOISE.has(lower) || SHORT_CJK_FALLBACK_STOP.has(lower)) return false
            const len = [...lower].length
            if (len !== 2) return false
            return informativeTokens.length === 0 || /[\u4e00-\u9fff]/.test(lower)
          }),
      )].slice(0, 6)
      if (shortTokens.length > 0) {
        const shortClauses = shortTokens.map(() => "(e.entity_key LIKE ? ESCAPE '\\' OR e.event_summary LIKE ? ESCAPE '\\')")
        const shortArgs = shortTokens.flatMap((t) => {
          const pat = `%${t.replace(/[\\%_]/g, '\\$&')}%`
          return [pat, pat]
        })
        const matched = db.prepare(
          `SELECT e.event_id AS eid, e.entity_key AS ek, e.event_summary AS summary,
                  COALESCE(e.occurred_at_ms, 0) AS ts
             FROM mem_timeline_events e
            WHERE e.scope = ? AND e.origin IN (${originSlots}) AND e.deleted_at_ms IS NULL
              AND (${shortClauses.join(' OR ')})
            ORDER BY ts DESC, e.event_id DESC
            LIMIT 24`,
        ).all(scope, ...origins, ...shortArgs) as Array<{ eid: string; ek: string; summary: string; ts: number }>
        const minHits = shortTokens.length >= 2 ? 2 : 1
        const scored: Array<{ eid: string; ek: string; hits: number; ts: number }> = []
        for (const r of matched) {
          const hay = `${r.ek} ${r.summary}`.toLowerCase()
          let hits = 0
          for (const tok of shortTokens) {
            if (hay.includes(tok)) hits += 1
          }
          if (hits >= minHits) scored.push({ eid: r.eid, ek: r.ek, hits, ts: r.ts })
        }
        scored.sort((a, b) => (b.hits - a.hits) || (b.ts - a.ts))
        const maxDirect = Math.min(limit, 6)
        for (const item of scored.slice(0, maxDirect)) {
          if (item.hits >= 2 && !GENERIC_SUBJECTS.has(item.ek) && entityKeys.size < MAX_FTS_ENTITIES) {
            entityKeys.add(item.ek)
          } else {
            directEventIds.add(item.eid)
          }
        }
      }
    }
  }

  if (entityKeys.size === 0 && directEventIds.size === 0) return []

  const filterClauses: string[] = []
  const queryParams: Array<string | number> = [scope, ...origins]
  if (entityKeys.size > 0) {
    const keyList = [...entityKeys]
    filterClauses.push(`entity_key IN (${keyList.map(() => '?').join(',')})`)
    queryParams.push(...keyList)
  }
  if (directEventIds.size > 0) {
    const idList = [...directEventIds]
    filterClauses.push(`event_id IN (${idList.map(() => '?').join(',')})`)
    queryParams.push(...idList)
  }
  queryParams.push(limit)

  const rows = db.prepare(
    `SELECT event_id, scope, origin, entity_key, event_summary, occurred_at_ms, occurred_raw,
            session_id, source_trust, source_turn_ids, source_fact_ids, updated_at_ms
       FROM mem_timeline_events
      WHERE scope = ? AND origin IN (${originSlots}) AND deleted_at_ms IS NULL
        AND (${filterClauses.join(' OR ')})
      ORDER BY COALESCE(occurred_at_ms, 0) ASC, event_id ASC
      LIMIT ?`,
  ).all(...queryParams) as Array<{
    event_id: string
    scope: string
    origin: Origin
    entity_key: string
    event_summary: string
    occurred_at_ms: number | null
    occurred_raw: string | null
    session_id: string
    source_trust: string
    source_turn_ids: string | null
    source_fact_ids: string | null
    updated_at_ms: number
  }>

  return rows.map((r) => ({
    eventId: r.event_id,
    scope: r.scope,
    origin: r.origin,
    entityKey: r.entity_key,
    eventSummary: r.event_summary,
    occurredAtMs: r.occurred_at_ms,
    occurredRaw: r.occurred_raw,
    sessionId: r.session_id,
    sourceTrust: coerceSourceTrust(r.source_trust, 'local'),
    sourceTurnIds: parseIdArray(r.source_turn_ids),
    sourceFactIds: parseIdArray(r.source_fact_ids),
    updatedAtMs: r.updated_at_ms,
  }))
}
