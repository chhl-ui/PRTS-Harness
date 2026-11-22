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
import { commitWithBaseSeq, readMemoryHeadSeq, type WritebackScope } from './optimistic-writeback.ts'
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
    const subjectNorm = subject.toLowerCase()
    const slotKey = normalizeSlotKey(r.slot ?? r.predicate)
    const value = r.obj.trim()
    if (subjectNorm === '' || slotKey === '' || value === '') continue
    // 显式退役且没有后继的孤立老事实不激活为状态
    if (r.retired_at_ms !== null && r.superseded_by === null) continue

    const sourceTurnIds = parseIdArray(r.source_turn_ids)
    const factTrust = coerceSourceTrust(r.source_trust, 'local')
    const sourceTrust = minSourceTrust(lookupTurnTrusts(db, sourceTurnIds, factTrust))

    touchedFactIds.add(r.fact_id)
    for (const tid of sourceTurnIds) touchedTurnIds.add(tid)
    touchedSlots.add(slotKey)
    touchedSubPreds.add(`${subjectNorm}|${r.predicate.trim().toLowerCase()}`)

    const gk = `${subjectNorm}\u0000${slotKey}`
    const list = groups.get(gk) ?? []
    list.push({
      factId: r.fact_id,
      subject,
      subjectNorm,
      slotKey,
      value,
      validFromMs: r.valid_from_ms,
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
      `SELECT rowid AS rid, state_id, current_value, status, confirmation_basis, pinned,
              source_trust, source_turn_ids, source_fact_ids
         FROM mem_world_states
        WHERE scope = ? AND origin = ? AND lower(trim(subject)) = ? AND slot_key = ?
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
      const existingRows = selectSlotStates.all(scope, origin, sample.subjectNorm, sample.slotKey) as Array<{
        rid: number
        state_id: string
        current_value: string
        status: 'active' | 'retired'
        confirmation_basis: ConfirmationBasis
        pinned: number
        source_trust: string
        source_turn_ids: string | null
        source_fact_ids: string | null
      }>

      let currentActive = existingRows.find((r) => r.status === 'active')
      const knownFactIds = new Set<string>()
      for (const ex of existingRows) {
        for (const fid of parseIdArray(ex.source_fact_ids)) knownFactIds.add(fid)
      }

      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!
        // 已映射过该 factId（无论是活跃还是已退役历史态），保持幂等不重复插入
        if (knownFactIds.has(entry.factId)) continue

        if (currentActive !== undefined) {
          // 如果值完全一致且已被同一槽活跃态承载，只归并来源与元数据，不产生冗余退役链
          if (currentActive.current_value.trim().toLowerCase() === entry.value.toLowerCase()) {
            const mergedTurns = [...new Set([...parseIdArray(currentActive.source_turn_ids), ...entry.sourceTurnIds])]
            const mergedFacts = [...new Set([...parseIdArray(currentActive.source_fact_ids), entry.factId])]
            const effTrust = minSourceTrust([entry.sourceTrust, coerceSourceTrust(currentActive.source_trust, 'local')])
            const effPinned = currentActive.pinned === 1 || entry.pinned ? 1 : 0
            const effBasis: ConfirmationBasis =
              currentActive.confirmation_basis === 'owner-stated' || entry.confirmationBasis === 'owner-stated'
                ? 'owner-stated'
                : currentActive.confirmation_basis === 'verifier' || entry.confirmationBasis === 'verifier'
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
              currentActive.state_id,
            )
            currentActive.source_turn_ids = JSON.stringify(mergedTurns)
            currentActive.source_fact_ids = JSON.stringify(mergedFacts)
            currentActive.source_trust = effTrust
            currentActive.pinned = effPinned
            currentActive.confirmation_basis = effBasis
            knownFactIds.add(entry.factId)
            continue
          }

          if (!canReplaceState(
            currentActive.confirmation_basis,
            currentActive.pinned === 1,
            entry.confirmationBasis,
            entry.pinned,
          )) {
            knownFactIds.add(entry.factId)
            continue
          }

          retireState.run(now, currentActive.state_id)
          deleteFts.run(currentActive.rid)
          retired += 1
        }

        const stateId = makeStateId(scope, origin, entry.subjectNorm, entry.slotKey, entry.factId)
        const existingState = selectById.get(stateId) as { rid: number; status: 'active' | 'retired' } | undefined
        if (existingState !== undefined) {
          knownFactIds.add(entry.factId)
          continue
        }

        const prevId = currentActive?.state_id ?? null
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
        currentActive = {
          rid: Number(res.lastInsertRowid),
          state_id: stateId,
          current_value: entry.value,
          status: 'active',
          confirmation_basis: entry.confirmationBasis,
          pinned: entry.pinned ? 1 : 0,
          source_trust: entry.sourceTrust,
          source_turn_ids: JSON.stringify(entry.sourceTurnIds),
          source_fact_ids: JSON.stringify([entry.factId]),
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
  const subjNorm = subject.trim().toLowerCase()
  const slotNorm = normalizeSlotKey(slotKey)
  if (subjNorm === '' || slotNorm === '') return []
  const originSlots = origins.map(() => '?').join(',')
  const rows = db.prepare(
    `SELECT state_id, scope, origin, subject, slot_key, current_value, previous_state_id,
            status, valid_from_ms, provenance, confirmation_basis, pinned, source_trust,
            source_turn_ids, source_fact_ids, updated_at_ms, retired_at_ms
       FROM mem_world_states
      WHERE scope = ? AND origin IN (${originSlots}) AND deleted_at_ms IS NULL
        AND lower(trim(subject)) = ? AND slot_key = ?
      ORDER BY COALESCE(valid_from_ms, updated_at_ms) ASC, rowid ASC`,
  ).all(scope, ...origins, subjNorm, slotNorm) as Array<Parameters<typeof mapWorldStateRow>[0]>
  return rows.map(mapWorldStateRow)
}
