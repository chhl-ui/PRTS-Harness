/**
 * P1-e / ADR-02 · PolicyMem 偏好规则编译器（攻 `single-session-preference`）。
 *
 * 将分散在事实库（`mem_facts`）与用户原始对话（`mem_turns`）中的长期偏好/约束/习惯
 * 提炼成结构化 `mem_policy_rules`，同步维护 `mem_fts_policy_rules` trigram 索引：
 * - 支持规则抽取与可选 `TextGenerator` 精炼；
 * - 遵循 `source_trust` 单调传染（`minSourceTrust`）防洗白；
 * - 写回经 `base_seq` 乐观并发防线（`commitWithBaseSeq`），禁止 `model-inferred`
 *   覆盖同域下在役的 `owner-stated` / `pinned` 规则；
 * - 同步进 `Tier 1` 开场冻结快照与 `MemoryStore.search({ policyQuota })` 回表展开。
 */
import type { DatabaseSync } from 'node:sqlite'
import { sha256hex } from '../chain/index.ts'
import { normalizeSlotKey } from './correction.ts'
import { cosineSimilarity, decodeVector } from './embedding.ts'
import { extractJsonArray, type TextGenerator } from './generate.ts'
import { commitWithBaseSeq, readMemoryHeadSeq, type WritebackScope } from './optimistic-writeback.ts'
import { tokenize } from './tokenize.ts'
import { coerceSourceTrust, minSourceTrust } from './trust.ts'
import type {
  CompileStageResult,
  ConfirmationBasis,
  Origin,
  PolicyRuleRow,
  Provenance,
  SourceTrust,
} from './types.ts'

const DEFAULT_SCOPE = 'prts'
const PREFERENCE_KEYWORD_RE =
  /偏好|喜欢|不喜欢|讨厌|习惯|要求|规范|风格|原则|规则|约束|禁忌|避免|prefer|like|dislike|habit|style|workflow|always|never|avoid|rule|policy/i

const PREFERENCE_SEEKING_QUERY_RE =
  /\b(?:recommend\w*|suggest\w*|should\s+i|would\s+i|could\s+i|any\s+(?:ideas?|tips?|advice|options?|choices?)|looking\s+for|help\s+me\s+(?:choose|pick|find|plan)|for\s+me|my\s+(?:style|preference\w*|taste\w*|favorite\w*|habit\w*|routine)|what\s+(?:kind|type|sort)\s+of|prefer\w*|tonight|this\s+weekend|gift|recipe)\b|推荐|建议|选哪|吃什么|喝什么|看什么|读什么|怎么写|按我|适合我|偏好|习惯|风格/i

/**
 * 判定查询是否在寻求建议、推荐或调用个人偏好/习惯：
 * 仅对这类意图开放 `POLICY_SEMANTIC_EXPAND_WEIGHT (0.94)` 强插保底，防止客观计数/日期回溯查询
 * 因各向异性向量擦边越过 `minSim` 而挤掉直接 FTS 字面命中（全库 479Q E1b 实测发现）。
 */
export function isPreferenceSeekingQuery(text: string | undefined): boolean {
  if (typeof text !== 'string' || text.trim() === '') return false
  return PREFERENCE_SEEKING_QUERY_RE.test(text)
}

const ZH_PREF_CLAUSE_RE =
  /(?:^|[，。！？；\n])([^，。！？；\n]{0,30}?(?:我(?:平时|一般|通常|比较|更|向来|一直)?(?:偏好|喜欢|习惯|不喜欢|讨厌|倾向于?)|以后[^，。！？；\n]{0,20}?请|请(?:务必|始终|尽量|不要)[^，。！？；\n]{2,60})[^。！？\n]*)/g
const EN_PREF_CLAUSE_RE =
  /(?:^|[.!?\n])([^.!?\n]{0,40}?\b(?:I\s+(?:usually\s+|really\s+|always\s+|strongly\s+)?(?:prefer|like|love|dislike|hate|avoid)|please\s+(?:always|never|make sure to)|my preference is|from now on)\b[^.!?\n]*)/gi

export interface CompilePolicyOptions {
  scope?: string
  origin?: Origin
  limit?: number
  nowMs?: number
  generator?: TextGenerator
  /** 仅测试用：在读取阶段与 `commitWithBaseSeq` 之间注入并发操作。 */
  onBeforeCommit?: () => void | Promise<void>
}

export interface ListPolicyOptions {
  scope?: string
  origin?: Origin
  origins?: Origin[]
  limit?: number
  includeRetired?: boolean
}

interface CandidateRule {
  ruleId: string
  domain: string
  ruleText: string
  appliesWhen: string | null
  pinned: boolean
  provenance: Provenance
  confirmationBasis: ConfirmationBasis
  sourceTrust: SourceTrust
  sourceTurnIds: string[]
  sourceFactIds: string[]
  confidence: number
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

function inferTurnPreferenceDomain(clause: string): string {
  const s = clause.toLowerCase()
  if (/代码|typescript|javascript|python|编程|函数|注释|测试|coding|code|test/.test(s)) return 'coding'
  if (/格式|简洁|简短|要点|列表|输出|报告|回复|markdown|bullet|concise|brief|summary|format/.test(s)) return 'response-format'
  if (/中文|英文|语言|english|chinese|language/.test(s)) return 'language'
  if (/咖啡|茶|拿铁|美式|喝|吃|饮食|辣|甜|coffee|tea|drink|food|spicy|diet/.test(s)) return 'diet'
  if (/镜头|相机|摄影|焦距|camera|lens|photo/.test(s)) return 'photography'
  if (/显存|gpu|硬件|cuda|vram|strata|llama/.test(s)) return 'hardware'
  return `pref-${sha256hex(s.replace(/\s+/g, ' ').trim()).slice(0, 8)}`
}

const CHITCHAT_PREF_FILLER_RE =
  /^I\s+(?:really\s+)?(?:like|love)\s+(?:these|those|the)\s+(?:ideas?|tips?|suggestions?|concept|sound\s+of)\b/i

function isChitchatPrefFiller(clause: string): boolean {
  const trimmed = clause.trim()
  if (trimmed.length < 16) return true
  return CHITCHAT_PREF_FILLER_RE.test(trimmed)
}

function extractPreferenceClauses(text: string): string[] {
  const out = new Set<string>()
  for (const re of [ZH_PREF_CLAUSE_RE, EN_PREF_CLAUSE_RE]) {
    re.lastIndex = 0
    for (const m of text.matchAll(re)) {
      const clause = (m[1] ?? '').trim().replace(/^[，。！？；,.!?\s]+|[，。！？；,.!?\s]+$/g, '')
      if (clause.length < 4) continue
      if (re === EN_PREF_CLAUSE_RE && isChitchatPrefFiller(clause)) continue
      out.add(clause)
    }
  }
  return [...out]
}

function lookupTurnTrusts(
  db: DatabaseSync,
  turnIds: readonly string[],
  fallback: SourceTrust,
): SourceTrust[] {
  if (turnIds.length === 0) return [fallback]
  const placeholders = turnIds.map(() => '?').join(',')
  const rows = db.prepare(
    `SELECT source_trust FROM mem_turns WHERE turn_id IN (${placeholders}) AND deleted_at_ms IS NULL`,
  ).all(...turnIds) as Array<{ source_trust: string }>
  if (rows.length === 0) return [fallback]
  return [fallback, ...rows.map((r) => coerceSourceTrust(r.source_trust, 'local'))]
}

function makeRuleId(scope: string, origin: Origin, domain: string, ruleText: string): string {
  const norm = `${scope}|${origin}|${domain}|${ruleText.trim().toLowerCase()}`
  return `pol-${sha256hex(norm).slice(0, 16)}`
}

function ftsBodyOf(domain: string, ruleText: string, appliesWhen: string | null): string {
  return [domain, ruleText, appliesWhen ?? ''].filter((x) => x !== '').join(' ')
}

function mergeUnique(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])]
}

function upsertPolicyFts(db: DatabaseSync, rowid: number | bigint, body: string): void {
  db.prepare('DELETE FROM mem_fts_policy_rules WHERE rowid = ?').run(rowid)
  db.prepare('INSERT INTO mem_fts_policy_rules(rowid, body) VALUES (?,?)').run(rowid, body)
}

export async function compilePolicyRules(
  db: DatabaseSync,
  opts: CompilePolicyOptions = {},
): Promise<CompileStageResult> {
  const scope = opts.scope ?? DEFAULT_SCOPE
  const origin: Origin = opts.origin ?? 'live'
  const limit = Math.max(1, opts.limit ?? 200)
  const now = opts.nowMs ?? Date.now()

  const baseSeq = readMemoryHeadSeq(db)

  const factRows = db.prepare(
    `SELECT f.rowid AS rid, f.fact_id, f.subject, f.predicate, f.slot, f.pinned,
            f.provenance, f.confirmation_basis, f.source_trust, f.source_turn_ids,
            f.applicable_when, f.confidence, b.body AS obj
       FROM mem_facts f
       LEFT JOIN mem_bodies b ON b.body_ref = f.body_ref
      WHERE f.scope = ? AND f.origin = ? AND f.deleted_at_ms IS NULL AND f.retired_at_ms IS NULL
      ORDER BY f.recorded_at_ms ASC, f.rowid ASC
      LIMIT ?`,
  ).all(scope, origin, limit) as Array<{
    rid: number
    fact_id: string
    subject: string
    predicate: string
    slot: string | null
    pinned: number
    provenance: Provenance
    confirmation_basis: ConfirmationBasis
    source_trust: string
    source_turn_ids: string | null
    applicable_when: string | null
    confidence: number | null
    obj: string | null
  }>

  const turnRows = db.prepare(
    `SELECT t.rowid AS rid, t.turn_id, t.source_trust, b.body AS body
       FROM mem_turns t
       JOIN mem_bodies b ON b.body_ref = t.body_ref
      WHERE t.scope = ? AND t.origin = ? AND t.speaker = 'user'
        AND t.deleted_at_ms IS NULL AND b.body IS NOT NULL AND b.body != ''
      ORDER BY COALESCE(t.occurred_at_ms, 0) ASC, t.rowid ASC
      LIMIT ?`,
  ).all(scope, origin, limit) as Array<{
    rid: number
    turn_id: string
    source_trust: string
    body: string
  }>

  const candidates: CandidateRule[] = []
  const coveredTurnIds = new Set<string>()
  const touchedFactIds = new Set<string>()
  const touchedTurnIds = new Set<string>()
  const touchedDomains = new Set<string>()

  for (const f of factRows) {
    const obj = (f.obj ?? '').trim()
    if (obj === '') continue
    const matchesPref =
      f.pinned === 1
      || PREFERENCE_KEYWORD_RE.test(f.predicate)
      || (f.slot !== null && PREFERENCE_KEYWORD_RE.test(f.slot))
      || PREFERENCE_KEYWORD_RE.test(obj)
    if (!matchesPref) continue

    const domain = normalizeSlotKey(f.slot ?? f.predicate) || 'general'
    const ruleText = `${f.subject} ${f.predicate}: ${obj}`
    const sourceTurnIds = parseIdArray(f.source_turn_ids)
    const factTrust = coerceSourceTrust(f.source_trust, 'local')
    const sourceTrust = minSourceTrust(lookupTurnTrusts(db, sourceTurnIds, factTrust))

    for (const tid of sourceTurnIds) {
      coveredTurnIds.add(tid)
      touchedTurnIds.add(tid)
    }
    touchedFactIds.add(f.fact_id)
    touchedDomains.add(domain)

    candidates.push({
      ruleId: makeRuleId(scope, origin, domain, ruleText),
      domain,
      ruleText,
      appliesWhen: f.applicable_when,
      pinned: f.pinned === 1,
      provenance: f.provenance,
      confirmationBasis: f.confirmation_basis,
      sourceTrust,
      sourceTurnIds,
      sourceFactIds: [f.fact_id],
      confidence: f.confidence ?? (f.confirmation_basis === 'owner-stated' ? 0.95 : 0.75),
    })
  }

  const unmatchedForGen: Array<{ turnId: string; text: string; trust: SourceTrust }> = []
  for (const t of turnRows) {
    const turnTrust = coerceSourceTrust(t.source_trust, 'local')
    const clauses = extractPreferenceClauses(t.body)
    if (clauses.length === 0) {
      if (opts.generator !== undefined && !coveredTurnIds.has(t.turn_id) && PREFERENCE_KEYWORD_RE.test(t.body)) {
        unmatchedForGen.push({ turnId: t.turn_id, text: t.body, trust: turnTrust })
        touchedTurnIds.add(t.turn_id)
      }
      continue
    }
    touchedTurnIds.add(t.turn_id)
    for (const clause of clauses) {
      const domain = inferTurnPreferenceDomain(clause)
      touchedDomains.add(domain)
      candidates.push({
        ruleId: makeRuleId(scope, origin, domain, clause),
        domain,
        ruleText: clause,
        appliesWhen: null,
        pinned: false,
        provenance: 'inferred',
        confirmationBasis: 'model-inferred',
        sourceTrust: turnTrust,
        sourceTurnIds: [t.turn_id],
        sourceFactIds: [],
        confidence: 0.75,
      })
    }
  }

  if (opts.generator !== undefined && unmatchedForGen.length > 0) {
    const prompt = [
      '从以下用户话语抽取长期偏好/行为规则，返回 JSON 数组，每项形如 {"domain": string, "rule": string, "appliesWhen": string|null, "turnId": string}。无规则返回 []。',
      ...unmatchedForGen.map((u) => `[${u.turnId}] ${u.text}`),
    ].join('\n')
    try {
      const raw = await opts.generator.generate(prompt)
      const parsed = extractJsonArray(raw)
      const trustByTurn = new Map(unmatchedForGen.map((u) => [u.turnId, u.trust]))
      for (const item of parsed) {
        if (item === null || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const ruleText = typeof rec.rule === 'string' ? rec.rule.trim() : ''
        const rawDomain = typeof rec.domain === 'string' ? normalizeSlotKey(rec.domain) : ''
        const turnId = typeof rec.turnId === 'string' ? rec.turnId.trim() : ''
        if (ruleText === '') continue
        const domain = rawDomain || inferTurnPreferenceDomain(ruleText)
        const trust = trustByTurn.get(turnId) ?? minSourceTrust(unmatchedForGen.map((u) => u.trust))
        const turnIds = turnId !== '' && trustByTurn.has(turnId) ? [turnId] : unmatchedForGen.map((u) => u.turnId)
        touchedDomains.add(domain)
        candidates.push({
          ruleId: makeRuleId(scope, origin, domain, ruleText),
          domain,
          ruleText,
          appliesWhen: typeof rec.appliesWhen === 'string' && rec.appliesWhen.trim() !== '' ? rec.appliesWhen.trim() : null,
          pinned: false,
          provenance: 'inferred',
          confirmationBasis: 'model-inferred',
          sourceTrust: trust,
          sourceTurnIds: turnIds,
          sourceFactIds: [],
          confidence: 0.7,
        })
      }
    } catch {
      /* 生成器不可用或输出不可解析时静默回落规则路，不拖垮编译 */
    }
  }

  const processed = factRows.length + turnRows.length
  if (candidates.length === 0) {
    return { processed, written: 0, retired: 0, abortedByConflict: false, baseSeq }
  }

  if (opts.onBeforeCommit !== undefined) {
    await opts.onBeforeCommit()
  }

  const writeScope: WritebackScope = {
    sourceTurnIds: [...touchedTurnIds],
    relatedFactIds: [...touchedFactIds],
    slots: [...touchedDomains],
  }

  const committed = commitWithBaseSeq(db, baseSeq, writeScope, () => {
    let written = 0
    let retired = 0

    const selectActiveDomain = db.prepare(
      `SELECT rowid AS rid, rule_id, pinned, confirmation_basis, source_trust, source_turn_ids, source_fact_ids
         FROM mem_policy_rules
        WHERE scope = ? AND origin = ? AND domain = ?
          AND retired_at_ms IS NULL AND deleted_at_ms IS NULL`,
    )
    const selectById = db.prepare(
      'SELECT rowid AS rid, pinned, confirmation_basis, source_turn_ids, source_fact_ids, source_trust FROM mem_policy_rules WHERE rule_id = ?',
    )
    const retireRule = db.prepare('UPDATE mem_policy_rules SET retired_at_ms = ? WHERE rule_id = ?')
    const deleteFts = db.prepare('DELETE FROM mem_fts_policy_rules WHERE rowid = ?')
    const updateRule = db.prepare(
      `UPDATE mem_policy_rules
          SET domain = ?, rule_text = ?, applies_when = ?, pinned = ?,
              provenance = ?, confirmation_basis = ?, source_trust = ?,
              source_turn_ids = ?, source_fact_ids = ?, confidence = ?,
              updated_at_ms = ?, retired_at_ms = NULL, deleted_at_ms = NULL
        WHERE rule_id = ?`,
    )
    const insertRule = db.prepare(
      `INSERT INTO mem_policy_rules
         (rule_id, scope, origin, domain, rule_text, applies_when, pinned,
          provenance, confirmation_basis, source_trust, source_turn_ids,
          source_fact_ids, confidence, updated_at_ms, retired_at_ms, deleted_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)`,
    )

    for (const c of candidates) {
      const activeRows = selectActiveDomain.all(scope, origin, c.domain) as Array<{
        rid: number
        rule_id: string
        pinned: number
        confirmation_basis: ConfirmationBasis
        source_trust: string
        source_turn_ids: string | null
        source_fact_ids: string | null
      }>

      const hasProtected = activeRows.some(
        (r) => r.rule_id !== c.ruleId && (r.pinned === 1 || r.confirmation_basis === 'owner-stated'),
      )
      if (hasProtected && c.confirmationBasis === 'model-inferred') {
        continue
      }

      const existing = selectById.get(c.ruleId) as {
        rid: number
        pinned: number
        confirmation_basis: ConfirmationBasis
        source_turn_ids: string | null
        source_fact_ids: string | null
        source_trust: string
      } | undefined

      const mergedTurns = existing === undefined
        ? c.sourceTurnIds
        : mergeUnique(parseIdArray(existing.source_turn_ids), c.sourceTurnIds)
      const mergedFacts = existing === undefined
        ? c.sourceFactIds
        : mergeUnique(parseIdArray(existing.source_fact_ids), c.sourceFactIds)
      const effectiveTrust = existing === undefined
        ? c.sourceTrust
        : minSourceTrust([c.sourceTrust, coerceSourceTrust(existing.source_trust, 'local')])
      const effectivePinned = existing !== undefined && (existing.pinned === 1 || c.pinned) ? 1 : (c.pinned ? 1 : 0)
      const effectiveBasis: ConfirmationBasis = existing === undefined
        ? c.confirmationBasis
        : (existing.confirmation_basis === 'owner-stated' || c.confirmationBasis === 'owner-stated')
            ? 'owner-stated'
            : (existing.confirmation_basis === 'verifier' || c.confirmationBasis === 'verifier')
                ? 'verifier'
                : 'model-inferred'
      const effectiveProvenance: Provenance = effectiveBasis === 'owner-stated' ? 'stated' : c.provenance

      const shouldRetireSameDomain =
        c.pinned || c.confirmationBasis === 'owner-stated' || c.domain === 'response-format'
      if (shouldRetireSameDomain) {
        for (const old of activeRows) {
          if (old.rule_id === c.ruleId) continue
          if (old.pinned === 1 && !c.pinned && c.confirmationBasis !== 'owner-stated') continue
          retireRule.run(now, old.rule_id)
          deleteFts.run(old.rid)
          retired += 1
        }
      }

      if (existing !== undefined) {
        updateRule.run(
          c.domain,
          c.ruleText,
          c.appliesWhen,
          effectivePinned,
          effectiveProvenance,
          effectiveBasis,
          effectiveTrust,
          JSON.stringify(mergedTurns),
          JSON.stringify(mergedFacts),
          c.confidence,
          now,
          c.ruleId,
        )
        upsertPolicyFts(db, existing.rid, ftsBodyOf(c.domain, c.ruleText, c.appliesWhen))
        if (!activeRows.some((r) => r.rule_id === c.ruleId)) written += 1
      } else {
        const res = insertRule.run(
          c.ruleId,
          scope,
          origin,
          c.domain,
          c.ruleText,
          c.appliesWhen,
          c.pinned ? 1 : 0,
          c.provenance,
          c.confirmationBasis,
          effectiveTrust,
          JSON.stringify(mergedTurns),
          JSON.stringify(mergedFacts),
          c.confidence,
          now,
        )
        upsertPolicyFts(db, res.lastInsertRowid, ftsBodyOf(c.domain, c.ruleText, c.appliesWhen))
        written += 1
      }
    }

    return { written, retired }
  })

  if (!committed.ok) {
    return { processed, written: 0, retired: 0, abortedByConflict: true, baseSeq }
  }
  return {
    processed,
    written: committed.value.written,
    retired: committed.value.retired,
    abortedByConflict: false,
    baseSeq,
  }
}

export interface ListPolicyOptions {
  scope?: string
  origin?: Origin
  origins?: Origin[]
  limit?: number
  includeRetired?: boolean
}

export interface SearchPolicyOptions {
  text: string
  scope?: string
  origin?: Origin
  origins?: Origin[]
  limit?: number
  /** 语义查询向量；传入时优先走余弦召回并与 FTS 去重合并，无命中不落回松散 LIKE。 */
  queryVector?: ArrayLike<number>
  /** 余弦相似度下限（仅传 queryVector 时生效，默认 0.50）。 */
  minSim?: number
  /** 为 true 且传 queryVector 时仅返回达阈值的向量命中，不混入 FTS 词干命中。 */
  semanticOnly?: boolean
}

interface RawPolicyRuleRow {
  rule_id: string
  scope: string
  origin: Origin
  domain: string
  rule_text: string
  applies_when: string | null
  pinned: number
  provenance: Provenance
  confirmation_basis: ConfirmationBasis
  source_trust: string
  source_turn_ids: string | null
  source_fact_ids: string | null
  confidence: number
  updated_at_ms: number
  retired_at_ms: number | null
}

function mapPolicyRuleRow(r: RawPolicyRuleRow): PolicyRuleRow {
  return {
    ruleId: r.rule_id,
    scope: r.scope,
    origin: r.origin,
    domain: r.domain,
    ruleText: r.rule_text,
    appliesWhen: r.applies_when,
    pinned: r.pinned === 1,
    provenance: r.provenance,
    confirmationBasis: r.confirmation_basis,
    sourceTrust: coerceSourceTrust(r.source_trust, 'local'),
    sourceTurnIds: parseIdArray(r.source_turn_ids),
    sourceFactIds: parseIdArray(r.source_fact_ids),
    confidence: r.confidence,
    updatedAtMs: r.updated_at_ms,
    retiredAtMs: r.retired_at_ms,
  }
}

function escapePolicyLike(s: string): string {
  return s.replace(/[\\%_]/g, '\\$&')
}

export function listActivePolicyRules(db: DatabaseSync, opts: ListPolicyOptions = {}): PolicyRuleRow[] {
  const scope = opts.scope ?? DEFAULT_SCOPE
  const origins: Origin[] = opts.origins ?? (opts.origin !== undefined ? [opts.origin] : ['live'])
  if (origins.length === 0) return []
  const limit = Math.max(1, opts.limit ?? 50)
  const originSlots = origins.map(() => '?').join(',')
  const retiredFilter = opts.includeRetired ? '' : 'AND retired_at_ms IS NULL'
  const rows = db.prepare(
    `SELECT rule_id, scope, origin, domain, rule_text, applies_when, pinned,
            provenance, confirmation_basis, source_trust, source_turn_ids,
            source_fact_ids, confidence, updated_at_ms, retired_at_ms
       FROM mem_policy_rules
      WHERE scope = ? AND origin IN (${originSlots}) AND deleted_at_ms IS NULL ${retiredFilter}
      ORDER BY pinned DESC, confidence DESC, updated_at_ms DESC, rule_id ASC
      LIMIT ?`,
  ).all(scope, ...origins, limit) as unknown as RawPolicyRuleRow[]

  return rows.map(mapPolicyRuleRow)
}

/** 按查询相关性检索在役 PolicyMem 规则（传 queryVector 时走余弦 + FTS5 + minSim 门控；否则 FTS5 优先 + LIKE 兜底）。 */
export function searchActivePolicyRules(db: DatabaseSync, opts: SearchPolicyOptions): PolicyRuleRow[] {
  const scope = opts.scope ?? DEFAULT_SCOPE
  const origins: Origin[] = opts.origins ?? (opts.origin !== undefined ? [opts.origin] : ['live'])
  if (origins.length === 0) return []
  const tokens = tokenize(opts.text)
  const qv = opts.queryVector
  const hasVec = qv !== undefined && qv.length > 0
  if (tokens.length === 0 && !hasVec) return []
  const limit = Math.max(1, opts.limit ?? 10)
  const originSlots = origins.map(() => '?').join(',')
  const longTokens = tokens.filter((t) => [...t].length >= 3)
  const ftsMatch = longTokens.length === 0
    ? null
    : longTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')

  const ftsRows: RawPolicyRuleRow[] = (ftsMatch === null || (hasVec && opts.semanticOnly === true)) ? [] : (
    db.prepare(
      `SELECT r.rule_id, r.scope, r.origin, r.domain, r.rule_text, r.applies_when, r.pinned,
              r.provenance, r.confirmation_basis, r.source_trust, r.source_turn_ids,
              r.source_fact_ids, r.confidence, r.updated_at_ms, r.retired_at_ms
         FROM mem_fts_policy_rules
         JOIN mem_policy_rules r ON r.rowid = mem_fts_policy_rules.rowid
        WHERE mem_fts_policy_rules MATCH ?
          AND r.scope = ? AND r.origin IN (${originSlots})
          AND r.deleted_at_ms IS NULL AND r.retired_at_ms IS NULL
        ORDER BY bm25(mem_fts_policy_rules) ASC, r.pinned DESC, r.confidence DESC
        LIMIT ?`,
    ).all(ftsMatch, scope, ...origins, limit) as unknown as RawPolicyRuleRow[]
  )

  if (hasVec) {
    const minSim = typeof opts.minSim === 'number' && Number.isFinite(opts.minSim) ? opts.minSim : 0.50
    const vecRows = db.prepare(
      `SELECT r.rule_id, r.scope, r.origin, r.domain, r.rule_text, r.applies_when, r.pinned,
              r.provenance, r.confirmation_basis, r.source_trust, r.source_turn_ids,
              r.source_fact_ids, r.confidence, r.updated_at_ms, r.retired_at_ms,
              v.vector
         FROM mem_vectors v
         JOIN mem_policy_rules r ON v.owner_kind = 'policy_rule' AND v.owner_id = r.rule_id
        WHERE r.scope = ? AND r.origin IN (${originSlots})
          AND r.deleted_at_ms IS NULL AND r.retired_at_ms IS NULL`,
    ).all(scope, ...origins) as unknown as Array<RawPolicyRuleRow & { vector: Uint8Array }>

    const semanticScored: Array<{ row: RawPolicyRuleRow; sim: number }> = []
    for (const r of vecRows) {
      let decoded: Float32Array
      try {
        decoded = decodeVector(r.vector)
      } catch {
        continue
      }
      if (decoded.length !== qv.length) continue
      const sim = cosineSimilarity(qv, decoded)
      if (sim >= minSim) semanticScored.push({ row: r, sim })
    }
    semanticScored.sort((a, b) => (b.sim - a.sim) || (b.row.pinned - a.row.pinned) || (b.row.confidence - a.row.confidence))

    const seen = new Set<string>()
    const merged: RawPolicyRuleRow[] = []
    for (const s of semanticScored) {
      if (merged.length >= limit) break
      if (!seen.has(s.row.rule_id)) {
        seen.add(s.row.rule_id)
        merged.push(s.row)
      }
    }
    for (const r of ftsRows) {
      if (merged.length >= limit) break
      if (!seen.has(r.rule_id)) {
        seen.add(r.rule_id)
        merged.push(r)
      }
    }
    return merged.map(mapPolicyRuleRow)
  }

  let rows = ftsRows
  if (rows.length === 0) {
    const matchTokens = tokens.slice(0, 16)
    const likeClauses = matchTokens.map(
      () => "(r.domain LIKE ? ESCAPE '\\' OR r.rule_text LIKE ? ESCAPE '\\' OR COALESCE(r.applies_when, '') LIKE ? ESCAPE '\\')",
    )
    const matchScoreExpr = matchTokens.map(
      () => `(CASE WHEN r.domain LIKE ? ESCAPE '\\' THEN 2 ELSE 0 END
              + CASE WHEN r.rule_text LIKE ? ESCAPE '\\' THEN 2 ELSE 0 END
              + CASE WHEN COALESCE(r.applies_when, '') LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)`,
    ).join(' + ')
    const pats = matchTokens.flatMap((t) => {
      const pat = `%${escapePolicyLike(t)}%`
      return [pat, pat, pat]
    })
    rows = db.prepare(
      `SELECT r.rule_id, r.scope, r.origin, r.domain, r.rule_text, r.applies_when, r.pinned,
              r.provenance, r.confirmation_basis, r.source_trust, r.source_turn_ids,
              r.source_fact_ids, r.confidence, r.updated_at_ms, r.retired_at_ms
         FROM mem_policy_rules r
        WHERE r.scope = ? AND r.origin IN (${originSlots})
          AND r.deleted_at_ms IS NULL AND r.retired_at_ms IS NULL
          AND (${likeClauses.join(' OR ')})
        ORDER BY (${matchScoreExpr}) DESC, r.pinned DESC, r.confidence DESC, r.updated_at_ms DESC
        LIMIT ?`,
    ).all(scope, ...origins, ...pats, ...pats, limit) as unknown as RawPolicyRuleRow[]
  }

  return rows.map(mapPolicyRuleRow)
}
