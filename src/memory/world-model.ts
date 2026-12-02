/**
 * P1-e / ADR-02 · WorldModel 个人世界模型状态图编译器（攻 `knowledge-update`）。
 *
 * 将带主题槽位（或规范化谓词）的事实按 `(scope, origin, subject, slot_key)` 折叠为
 * 带历史演进指针的活状态图（`mem_world_states` + `mem_fts_world_states`）：
 * - 同槽出现新值时，将旧活跃状态置 `status='retired'` 并从 FTS 移除（彻底消除
 *   knowledge-update 新旧同池导致 QA 答旧值的问题），新状态以 `previous_state_id` 链回旧状态；
 * - 同槽在役状态若为 `owner-stated` 或 `pinned = 1`，禁止 `model-inferred` 事实覆盖；
 * - 遵循 `minSourceTrust` 单调传染、`base_seq` 乐观并发防线与 L4 级联删除。
 */
import type { DatabaseSync } from 'node:sqlite'
import { sha256hex } from '../chain/index.ts'
import { normalizeSlotKey } from './correction.ts'
import { cosineSimilarity, decodeVector } from './embedding.ts'
import { commitWithBaseSeq, readMemoryHeadSeq, type WritebackScope } from './optimistic-writeback.ts'
import { tokenize } from './tokenize.ts'
import { coerceSourceTrust, minSourceTrust } from './trust.ts'
import type {
  CompileStageResult,
  ConfirmationBasis,
  Origin,
  Provenance,
  SourceTrust,
  WorldStateRow,
} from './types.ts'

const DEFAULT_SCOPE = 'prts'

const OWNER_SUBJECT_ALIASES = new Set([
  '博士',
  'user',
  '我',
  'i',
  '用户',
  'doctor',
  '主人',
  'owner',
])

/** 将第一人称/用户指代主语归一化到单一规范键，避免 `'user'` 与 `'博士'` 拆成两个独立槽。 */
export function canonicalizeSubjectNorm(subject: string): string {
  const norm = subject.trim().toLowerCase()
  if (OWNER_SUBJECT_ALIASES.has(norm)) return '博士'
  return norm
}

function canonicalDisplaySubject(subject: string, subjectNorm: string): string {
  return subjectNorm === '博士' ? '博士' : subject
}

const ADDITIVE_ZH_SUFFIXES = [
  '活动', '计划', '记录', '清单', '收藏', '购买', '偏好', '习惯', '爱好', '兴趣',
  '项目', '课程', '经历', '实验', '库存', '工具', '应用', '品牌', '成员', '朋友',
  '同事', '植物', '首饰', '电影', '书籍', '播客', '音乐', '游戏', '桌游', '食谱',
  '菜品', '景点', '方式', '问题', '技巧', '建议', '宠物',
  '软件', '目录', '路径', '工具链', '插件', '框架', '语言',
] as const

const ADDITIVE_EN_TOKENS = new Set([
  'hobbies', 'interests', 'activities', 'courses', 'classes', 'trips', 'travel',
  'movies', 'books', 'preferences', 'habits', 'tools', 'brands', 'items', 'gifts',
  'plants', 'jewelry', 'family', 'friends', 'projects', 'skills', 'events',
  'software', 'directories', 'paths', 'toolchains', 'plugins', 'frameworks', 'languages',
])

/** 判定槽位是否属于多值并存/集合类语义槽（model-inferred 候选默认共存而非覆盖退役）。 */
export function isAdditiveWorldSlot(slotKey: string): boolean {
  const norm = normalizeSlotKey(slotKey).toLowerCase()
  if (norm === '') return false
  for (const suf of ADDITIVE_ZH_SUFFIXES) {
    if (norm === suf || norm.endsWith(suf)) return true
  }
  for (const tok of norm.split(/[^a-z0-9]+/)) {
    if (ADDITIVE_EN_TOKENS.has(tok)) return true
  }
  return false
}

export interface CompileWorldModelOptions {
  scope?: string
  origin?: Origin
  limit?: number
  nowMs?: number
  /** 仅测试用：在读取阶段与 `commitWithBaseSeq` 之间注入并发操作。 */
  onBeforeCommit?: () => void
}

export interface ListWorldStatesOptions {
  scope?: string
  origin?: Origin
  origins?: Origin[]
  limit?: number
  includeRetired?: boolean
}

interface FactEntry {
  factId: string
  subject: string
  subjectNorm: string
  slotKey: string
  value: string
  validFromMs: number | null
  recordedAtMs: number
  provenance: Provenance
  confirmationBasis: ConfirmationBasis
  pinned: boolean
  sourceTrust: SourceTrust
  sourceTurnIds: string[]
  retiredAtMs: number | null
  supersededBy: string | null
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

function lookupTurnMaxOccurredMs(db: DatabaseSync, turnIds: readonly string[]): number | null {
  if (turnIds.length === 0) return null
  const placeholders = turnIds.map(() => '?').join(',')
  const row = db.prepare(
    `SELECT MAX(occurred_at_ms) AS max_ms
       FROM mem_turns
      WHERE turn_id IN (${placeholders}) AND deleted_at_ms IS NULL AND occurred_at_ms IS NOT NULL`,
  ).get(...turnIds) as { max_ms: number | null } | undefined
  return row?.max_ms ?? null
}

function makeStateId(
  scope: string,
  origin: Origin,
  subjectNorm: string,
  slotKey: string,
  factId: string,
): string {
  return `ws-${sha256hex(`${scope}|${origin}|${subjectNorm}|${slotKey}|${factId}`).slice(0, 16)}`
}

function ftsBodyOf(subject: string, slotKey: string, currentValue: string): string {
  return [subject, slotKey, currentValue].filter((x) => x !== '').join(' ')
}

function upsertWorldFts(db: DatabaseSync, rowid: number | bigint, body: string): void {
  db.prepare('DELETE FROM mem_fts_world_states WHERE rowid = ?').run(rowid)
  db.prepare('INSERT INTO mem_fts_world_states(rowid, body) VALUES (?,?)').run(rowid, body)
}

function canReplaceState(
  existingBasis: ConfirmationBasis,
  existingPinned: boolean,
  incomingBasis: ConfirmationBasis,
  incomingPinned: boolean,
): boolean {
  if ((existingPinned || existingBasis === 'owner-stated') && incomingBasis === 'model-inferred' && !incomingPinned) {
    return false
  }
  return true
}

function mapWorldStateRow(r: {
  state_id: string
  scope: string
  origin: Origin
  subject: string
  slot_key: string
  current_value: string
  previous_state_id: string | null
  status: 'active' | 'retired'
  valid_from_ms: number | null
  provenance: Provenance
  confirmation_basis: ConfirmationBasis
  pinned: number
  source_trust: string
  source_turn_ids: string | null
  source_fact_ids: string | null
  updated_at_ms: number
  retired_at_ms: number | null
}): WorldStateRow {
  return {
    stateId: r.state_id,
    scope: r.scope,
    origin: r.origin,
    subject: r.subject,
    slotKey: r.slot_key,
    currentValue: r.current_value,
    previousStateId: r.previous_state_id,
    status: r.status,
    validFromMs: r.valid_from_ms,
    provenance: r.provenance,
    confirmationBasis: r.confirmation_basis,
    pinned: r.pinned === 1,
    sourceTrust: coerceSourceTrust(r.source_trust, 'local'),
    sourceTurnIds: parseIdArray(r.source_turn_ids),
    sourceFactIds: parseIdArray(r.source_fact_ids),
    updatedAtMs: r.updated_at_ms,
    retiredAtMs: r.retired_at_ms,
  }
}

export function compileWorldModel(
  db: DatabaseSync,
  opts: CompileWorldModelOptions = {},
): CompileStageResult {
  const scope = opts.scope ?? DEFAULT_SCOPE
  const origin: Origin = opts.origin ?? 'live'
  const limit = Math.max(1, opts.limit ?? 500)
  const now = opts.nowMs ?? Date.now()

  const baseSeq = readMemoryHeadSeq(db)

  const rows = db.prepare(
    `SELECT f.fact_id, f.subject, f.predicate, f.slot, f.valid_from_ms, f.recorded_at_ms,
            f.provenance, f.confirmation_basis, f.pinned, f.source_trust, f.source_turn_ids,
            f.retired_at_ms, f.superseded_by, b.body AS obj
       FROM mem_facts f
       LEFT JOIN mem_bodies b ON b.body_ref = f.body_ref
      WHERE f.scope = ? AND f.origin = ? AND f.deleted_at_ms IS NULL
        AND b.body IS NOT NULL AND b.body != ''
      ORDER BY COALESCE(f.valid_from_ms, f.recorded_at_ms) ASC, f.rowid ASC
      LIMIT ?`,
  ).all(scope, origin, limit) as Array<{
    fact_id: string
    subject: string
    predicate: string
    slot: string | null
    valid_from_ms: number | null
    recorded_at_ms: number
    provenance: Provenance
    confirmation_basis: ConfirmationBasis
    pinned: number
    source_trust: string
    source_turn_ids: string | null
    retired_at_ms: number | null
    superseded_by: string | null
    obj: string
  }>

  if (rows.length === 0) {
    return { processed: 0, written: 0, retired: 0, abortedByConflict: false, baseSeq }
  }

  const groups = new Map<string, FactEntry[]>()
  const touchedFactIds = new Set<string>()
  const touchedTurnIds = new Set<string>()
  const touchedSlots = new Set<string>()
  const touchedSubPreds = new Set<string>()

  for (const r of rows) {
    const subject = r.subject.trim()
    const subjectNorm = canonicalizeSubjectNorm(subject)
    const slotKey = normalizeSlotKey(r.slot ?? r.predicate)
    const value = r.obj.trim()
    if (subjectNorm === '' || slotKey === '' || value === '') continue
    // 显式退役且没有后继的孤立老事实不激活为状态
    if (r.retired_at_ms !== null && r.superseded_by === null) continue

    const sourceTurnIds = parseIdArray(r.source_turn_ids)
    const factTrust = coerceSourceTrust(r.source_trust, 'local')
    const sourceTrust = minSourceTrust(lookupTurnTrusts(db, sourceTurnIds, factTrust))
    const effectiveValidFromMs = r.valid_from_ms ?? lookupTurnMaxOccurredMs(db, sourceTurnIds)

    touchedFactIds.add(r.fact_id)
    for (const tid of sourceTurnIds) touchedTurnIds.add(tid)
    touchedSlots.add(slotKey)
    touchedSubPreds.add(`${subjectNorm}|${r.predicate.trim().toLowerCase()}`)

    const gk = `${subjectNorm}\u0000${slotKey}`
    const list = groups.get(gk) ?? []
    list.push({
      factId: r.fact_id,
      subject: canonicalDisplaySubject(subject, subjectNorm),
      subjectNorm,
      slotKey,
      value,
      validFromMs: effectiveValidFromMs,
      recordedAtMs: r.recorded_at_ms,
      provenance: r.provenance,
      confirmationBasis: r.confirmation_basis,
      pinned: r.pinned === 1,
      sourceTrust,
      sourceTurnIds,
      retiredAtMs: r.retired_at_ms,
      supersededBy: r.superseded_by,
    })
    groups.set(gk, list)
  }

  // 按回填后的有效时间（或录入时间）升序排定每槽演进序列
  for (const list of groups.values()) {
    if (list.length > 1) {
      list.sort((a, b) => (a.validFromMs ?? a.recordedAtMs) - (b.validFromMs ?? b.recordedAtMs))
    }
  }

  if (groups.size === 0) {
    return { processed: rows.length, written: 0, retired: 0, abortedByConflict: false, baseSeq }
  }

  opts.onBeforeCommit?.()

  const writeScope: WritebackScope = {
    sourceTurnIds: [...touchedTurnIds],
    relatedFactIds: [...touchedFactIds],
    slots: [...touchedSlots],
    subjectPredicates: [...touchedSubPreds],
  }

  const committed = commitWithBaseSeq(db, baseSeq, writeScope, () => {
    let written = 0
    let retired = 0

    const selectSlotStates = db.prepare(
      `SELECT rowid AS rid, subject, state_id, current_value, status, confirmation_basis, pinned,
              source_trust, source_turn_ids, source_fact_ids
         FROM mem_world_states
        WHERE scope = ? AND origin = ? AND slot_key = ?
          AND deleted_at_ms IS NULL
        ORDER BY rowid ASC`,
    )
    const selectById = db.prepare('SELECT rowid AS rid, status FROM mem_world_states WHERE state_id = ?')
    const retireState = db.prepare(
      `UPDATE mem_world_states SET status = 'retired', retired_at_ms = ? WHERE state_id = ?`,
    )
    const deleteFts = db.prepare('DELETE FROM mem_fts_world_states WHERE rowid = ?')
    const updateActiveMeta = db.prepare(
      `UPDATE mem_world_states
          SET pinned = ?, provenance = ?, confirmation_basis = ?, source_trust = ?,
              source_turn_ids = ?, source_fact_ids = ?, updated_at_ms = ?
        WHERE state_id = ?`,
    )
    const insertState = db.prepare(
      `INSERT INTO mem_world_states
         (state_id, scope, origin, subject, slot_key, current_value, previous_state_id,
          status, valid_from_ms, provenance, confirmation_basis, pinned, source_trust,
          source_turn_ids, source_fact_ids, updated_at_ms, retired_at_ms, deleted_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
    )

    for (const entries of groups.values()) {
      const sample = entries[0]!
      const existingRows = (selectSlotStates.all(scope, origin, sample.slotKey) as Array<{
        rid: number
        subject: string
        state_id: string
        current_value: string
        status: 'active' | 'retired'
        confirmation_basis: ConfirmationBasis
        pinned: number
        source_trust: string
        source_turn_ids: string | null
        source_fact_ids: string | null
      }>).filter((r) => canonicalizeSubjectNorm(r.subject) === sample.subjectNorm)

      const additiveSlot = isAdditiveWorldSlot(sample.slotKey)
      const activeByValue = new Map<string, (typeof existingRows)[number]>()
      let currentActive: (typeof existingRows)[number] | undefined
      for (const r of existingRows) {
        if (r.status === 'active') {
          activeByValue.set(r.current_value.trim().toLowerCase(), r)
          currentActive = r
        }
      }
      const knownFactIds = new Set<string>()
      for (const ex of existingRows) {
        for (const fid of parseIdArray(ex.source_fact_ids)) knownFactIds.add(fid)
      }

      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!
        // 已映射过该 factId（无论是活跃还是已退役历史态），保持幂等不重复插入
        if (knownFactIds.has(entry.factId)) continue

        const valNorm = entry.value.toLowerCase()
        const sameValueActive = activeByValue.get(valNorm)
        if (sameValueActive !== undefined) {
          const mergedTurns = [...new Set([...parseIdArray(sameValueActive.source_turn_ids), ...entry.sourceTurnIds])]
          const mergedFacts = [...new Set([...parseIdArray(sameValueActive.source_fact_ids), entry.factId])]
          const effTrust = minSourceTrust([entry.sourceTrust, coerceSourceTrust(sameValueActive.source_trust, 'local')])
          const effPinned = sameValueActive.pinned === 1 || entry.pinned ? 1 : 0
          const effBasis: ConfirmationBasis =
            sameValueActive.confirmation_basis === 'owner-stated' || entry.confirmationBasis === 'owner-stated'
              ? 'owner-stated'
              : sameValueActive.confirmation_basis === 'verifier' || entry.confirmationBasis === 'verifier'
                ? 'verifier'
                : 'model-inferred'
          updateActiveMeta.run(
            effPinned,
            effBasis === 'owner-stated' ? 'stated' : entry.provenance,
            effBasis,
            effTrust,
            JSON.stringify(mergedTurns),
            JSON.stringify(mergedFacts),
            now,
            sameValueActive.state_id,
          )
          sameValueActive.source_turn_ids = JSON.stringify(mergedTurns)
          sameValueActive.source_fact_ids = JSON.stringify(mergedFacts)
          sameValueActive.source_trust = effTrust
          sameValueActive.pinned = effPinned
          sameValueActive.confirmation_basis = effBasis
          knownFactIds.add(entry.factId)
          continue
        }

        const canCoexist =
          additiveSlot
          && !entry.pinned
          && entry.confirmationBasis === 'model-inferred'
          && entry.supersededBy === null

        let prevId: string | null = null
        if (!canCoexist && currentActive !== undefined) {
          if (!canReplaceState(
            currentActive.confirmation_basis,
            currentActive.pinned === 1,
            entry.confirmationBasis,
            entry.pinned,
          )) {
            knownFactIds.add(entry.factId)
            continue
          }
          prevId = currentActive.state_id
          for (const act of activeByValue.values()) {
            retireState.run(now, act.state_id)
            deleteFts.run(act.rid)
            retired += 1
          }
          activeByValue.clear()
        }

        const stateId = makeStateId(scope, origin, entry.subjectNorm, entry.slotKey, entry.factId)
        const existingState = selectById.get(stateId) as { rid: number; status: 'active' | 'retired' } | undefined
        if (existingState !== undefined) {
          knownFactIds.add(entry.factId)
          continue
        }

        const res = insertState.run(
          stateId,
          scope,
          origin,
          entry.subject,
          entry.slotKey,
          entry.value,
          prevId,
          'active',
          entry.validFromMs,
          entry.provenance,
          entry.confirmationBasis,
          entry.pinned ? 1 : 0,
          entry.sourceTrust,
          JSON.stringify(entry.sourceTurnIds),
          JSON.stringify([entry.factId]),
          now,
          null,
        )
        upsertWorldFts(db, res.lastInsertRowid, ftsBodyOf(entry.subject, entry.slotKey, entry.value))
        written += 1
        knownFactIds.add(entry.factId)
        const insertedRow: (typeof existingRows)[number] = {
          rid: Number(res.lastInsertRowid),
          subject: entry.subject,
          state_id: stateId,
          current_value: entry.value,
          status: 'active',
          confirmation_basis: entry.confirmationBasis,
          pinned: entry.pinned ? 1 : 0,
          source_trust: entry.sourceTrust,
          source_turn_ids: JSON.stringify(entry.sourceTurnIds),
          source_fact_ids: JSON.stringify([entry.factId]),
        }
        activeByValue.set(valNorm, insertedRow)
        if (!canCoexist || currentActive === undefined) {
          currentActive = insertedRow
        }
      }
    }

    return { written, retired }
  })

  if (!committed.ok) {
    return {
      processed: rows.length,
      written: 0,
      retired: 0,
      abortedByConflict: true,
      baseSeq,
    }
  }
  return {
    processed: rows.length,
    written: committed.value.written,
    retired: committed.value.retired,
    abortedByConflict: false,
    baseSeq,
  }
}

export function listActiveWorldStates(
  db: DatabaseSync,
  opts: ListWorldStatesOptions = {},
): WorldStateRow[] {
  const scope = opts.scope ?? DEFAULT_SCOPE
  const origins: Origin[] = opts.origins ?? (opts.origin !== undefined ? [opts.origin] : ['live'])
  if (origins.length === 0) return []
  const limit = Math.max(1, opts.limit ?? 50)
  const originSlots = origins.map(() => '?').join(',')
  const statusFilter = opts.includeRetired ? '' : "AND status = 'active' AND retired_at_ms IS NULL"
  const rows = db.prepare(
    `SELECT state_id, scope, origin, subject, slot_key, current_value, previous_state_id,
            status, valid_from_ms, provenance, confirmation_basis, pinned, source_trust,
            source_turn_ids, source_fact_ids, updated_at_ms, retired_at_ms
       FROM mem_world_states
      WHERE scope = ? AND origin IN (${originSlots}) AND deleted_at_ms IS NULL ${statusFilter}
      ORDER BY pinned DESC, updated_at_ms DESC, state_id ASC
      LIMIT ?`,
  ).all(scope, ...origins, limit) as Array<Parameters<typeof mapWorldStateRow>[0]>
  return rows.map(mapWorldStateRow)
}

export function getWorldStateHistory(
  db: DatabaseSync,
  subject: string,
  slotKey: string,
  opts: { scope?: string; origin?: Origin; origins?: Origin[] } = {},
): WorldStateRow[] {
  const scope = opts.scope ?? DEFAULT_SCOPE
  const origins: Origin[] = opts.origins ?? (opts.origin !== undefined ? [opts.origin] : ['live'])
  if (origins.length === 0) return []
  const subjNorm = canonicalizeSubjectNorm(subject)
  const slotNorm = normalizeSlotKey(slotKey)
  if (subjNorm === '' || slotNorm === '') return []
  const originSlots = origins.map(() => '?').join(',')
  const rows = (db.prepare(
    `SELECT state_id, scope, origin, subject, slot_key, current_value, previous_state_id,
            status, valid_from_ms, provenance, confirmation_basis, pinned, source_trust,
            source_turn_ids, source_fact_ids, updated_at_ms, retired_at_ms
       FROM mem_world_states
      WHERE scope = ? AND origin IN (${originSlots}) AND deleted_at_ms IS NULL
        AND slot_key = ?
      ORDER BY COALESCE(valid_from_ms, updated_at_ms) ASC, rowid ASC`,
  ).all(scope, ...origins, slotNorm) as Array<Parameters<typeof mapWorldStateRow>[0]>)
    .filter((r) => canonicalizeSubjectNorm(r.subject) === subjNorm)
  return rows.map(mapWorldStateRow)
}

export interface SearchWorldStatesOptions {
  text: string
  scope?: string
  origin?: Origin
  origins?: Origin[]
  limit?: number
  /** 语义查询向量；传入时优先走余弦召回，无命中不落回松散 LIKE。 */
  queryVector?: ArrayLike<number>
  /** 余弦相似度下限（仅传 queryVector 时生效，默认 0.52）。 */
  minSim?: number
  /** 为 true 且传 queryVector 时仅返回达阈值的向量命中，不混入 FTS 词干命中。 */
  semanticOnly?: boolean
}

function escapeWorldLike(s: string): string {
  return s.replace(/[\\%_]/g, '\\$&')
}

/** 按查询相关性检索在役 WorldModel 状态（传 queryVector 时走余弦 + FTS5 + minSim 门控；否则 FTS5 优先 + LIKE 兜底，仅限 active）。 */
export function searchActiveWorldStates(db: DatabaseSync, opts: SearchWorldStatesOptions): WorldStateRow[] {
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

  const ftsRows: Array<Parameters<typeof mapWorldStateRow>[0]> = (ftsMatch === null || (hasVec && opts.semanticOnly === true)) ? [] : (
    db.prepare(
      `SELECT w.state_id, w.scope, w.origin, w.subject, w.slot_key, w.current_value, w.previous_state_id,
              w.status, w.valid_from_ms, w.provenance, w.confirmation_basis, w.pinned, w.source_trust,
              w.source_turn_ids, w.source_fact_ids, w.updated_at_ms, w.retired_at_ms
         FROM mem_fts_world_states
         JOIN mem_world_states w ON w.rowid = mem_fts_world_states.rowid
        WHERE mem_fts_world_states MATCH ?
          AND w.scope = ? AND w.origin IN (${originSlots})
          AND w.deleted_at_ms IS NULL AND w.status = 'active' AND w.retired_at_ms IS NULL
        ORDER BY bm25(mem_fts_world_states) ASC, w.pinned DESC, w.updated_at_ms DESC
        LIMIT ?`,
    ).all(ftsMatch, scope, ...origins, limit) as Array<Parameters<typeof mapWorldStateRow>[0]>
  )

  if (hasVec) {
    const minSim = typeof opts.minSim === 'number' && Number.isFinite(opts.minSim) ? opts.minSim : 0.52
    const vecRows = db.prepare(
      `SELECT w.state_id, w.scope, w.origin, w.subject, w.slot_key, w.current_value, w.previous_state_id,
              w.status, w.valid_from_ms, w.provenance, w.confirmation_basis, w.pinned, w.source_trust,
              w.source_turn_ids, w.source_fact_ids, w.updated_at_ms, w.retired_at_ms,
              v.vector
         FROM mem_vectors v
         JOIN mem_world_states w ON v.owner_kind = 'world_state' AND v.owner_id = w.state_id
        WHERE w.scope = ? AND w.origin IN (${originSlots})
          AND w.deleted_at_ms IS NULL AND w.status = 'active' AND w.retired_at_ms IS NULL`,
    ).all(scope, ...origins) as unknown as Array<Parameters<typeof mapWorldStateRow>[0] & { vector: Uint8Array }>

    const semanticScored: Array<{ row: Parameters<typeof mapWorldStateRow>[0]; sim: number }> = []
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
    semanticScored.sort((a, b) => (b.sim - a.sim) || (b.row.pinned - a.row.pinned) || (b.row.updated_at_ms - a.row.updated_at_ms))

    const seen = new Set<string>()
    const merged: Array<Parameters<typeof mapWorldStateRow>[0]> = []
    for (const s of semanticScored) {
      if (merged.length >= limit) break
      if (!seen.has(s.row.state_id)) {
        seen.add(s.row.state_id)
        merged.push(s.row)
      }
    }
    for (const r of ftsRows) {
      if (merged.length >= limit) break
      if (!seen.has(r.state_id)) {
        seen.add(r.state_id)
        merged.push(r)
      }
    }
    return merged.map(mapWorldStateRow)
  }

  let rows = ftsRows
  if (rows.length === 0) {
    const matchTokens = tokens.slice(0, 16)
    const likeClauses = matchTokens.map(
      () => "(w.subject LIKE ? ESCAPE '\\' OR w.slot_key LIKE ? ESCAPE '\\' OR w.current_value LIKE ? ESCAPE '\\')",
    )
    const matchScoreExpr = matchTokens.map(
      () => `(CASE WHEN w.slot_key LIKE ? ESCAPE '\\' THEN 2 ELSE 0 END
              + CASE WHEN w.current_value LIKE ? ESCAPE '\\' THEN 2 ELSE 0 END
              + CASE WHEN w.subject LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)`,
    ).join(' + ')
    const pats = matchTokens.flatMap((t) => {
      const pat = `%${escapeWorldLike(t)}%`
      return [pat, pat, pat]
    })
    rows = db.prepare(
      `SELECT w.state_id, w.scope, w.origin, w.subject, w.slot_key, w.current_value, w.previous_state_id,
              w.status, w.valid_from_ms, w.provenance, w.confirmation_basis, w.pinned, w.source_trust,
              w.source_turn_ids, w.source_fact_ids, w.updated_at_ms, w.retired_at_ms
         FROM mem_world_states w
        WHERE w.scope = ? AND w.origin IN (${originSlots})
          AND w.deleted_at_ms IS NULL AND w.status = 'active' AND w.retired_at_ms IS NULL
          AND (${likeClauses.join(' OR ')})
        ORDER BY (${matchScoreExpr}) DESC, w.pinned DESC, w.updated_at_ms DESC
        LIMIT ?`,
    ).all(scope, ...origins, ...pats, ...pats, limit) as Array<Parameters<typeof mapWorldStateRow>[0]>
  }

  return rows.map(mapWorldStateRow)
}

/** 收集给定 `(subjectNorm, slotKey)` 槽位下已被退役的来源 turn_id，用于检索排序降权。 */
export function findRetiredStateTurnIds(
  db: DatabaseSync,
  opts: {
    scope?: string
    origins: readonly Origin[]
    pairs: ReadonlyArray<{ subjectNorm: string; slotKey: string }>
  },
): Set<string> {
  const scope = opts.scope ?? DEFAULT_SCOPE
  if (opts.origins.length === 0 || opts.pairs.length === 0) return new Set()
  const slotKeys = [...new Set(opts.pairs.map((p) => p.slotKey).filter((s) => s !== ''))]
  if (slotKeys.length === 0) return new Set()
  const pairSet = new Set(opts.pairs.map((p) => `${p.subjectNorm}\u0000${p.slotKey}`))
  const originSlots = opts.origins.map(() => '?').join(',')
  const slotSlots = slotKeys.map(() => '?').join(',')
  const rows = db.prepare(
    `SELECT subject, slot_key, source_turn_ids
       FROM mem_world_states
      WHERE scope = ? AND origin IN (${originSlots})
        AND deleted_at_ms IS NULL AND status = 'retired'
        AND slot_key IN (${slotSlots})`,
  ).all(scope, ...opts.origins, ...slotKeys) as Array<{
    subject: string
    slot_key: string
    source_turn_ids: string | null
  }>

  const retired = new Set<string>()
  for (const r of rows) {
    const key = `${canonicalizeSubjectNorm(r.subject)}\u0000${r.slot_key}`
    if (!pairSet.has(key)) continue
    for (const tid of parseIdArray(r.source_turn_ids)) {
      retired.add(tid)
    }
  }
  return retired
}
