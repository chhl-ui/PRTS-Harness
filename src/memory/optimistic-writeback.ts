/**
 * P1-d / ADR-21：按库 `base_seq` 乐观并发防线。
 *
 * 解决问题：后台巩固 / 认知编译器在耗时 `await generator.generate()` 期间，
 * 博士可能通过所有者通道删除 turn/fact、纠正事实、钉住事实、或写入同槽 `owner-stated`。
 * 写回前基于读取阶段记录的 `baseSeq` 重查 `memory_events(seq > baseSeq)`，
 * 命中关联冲突即整批作废重算，避免已删除内容幽灵复活或模型覆盖博士裁决。
 */
import type { DatabaseSync } from 'node:sqlite'
import { normalizeSlotKey } from './correction.ts'

export interface WritebackScope {
  sourceTurnIds?: readonly string[]
  relatedFactIds?: readonly string[]
  slots?: readonly string[]
  subjectPredicates?: readonly string[]
}

export type WritebackConflictKind =
  | 'turn-deleted'
  | 'fact-deleted'
  | 'owner-fact-asserted'
  | 'fact-corrected'
  | 'fact-lifecycle-changed'
  | 'fact-pin-changed'

export interface WritebackConflict {
  seq: number
  kind: WritebackConflictKind
  eventKind: string
  detail: string
}

/** 读取当前 `memory_events` 链尾 seq（空库为 0）。 */
export function readMemoryHeadSeq(db: DatabaseSync): number {
  const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM memory_events')
    .get() as { s: number } | undefined
  return row?.s ?? 0
}

/**
 * 扫描 `seq > baseSeq` 的事件，检测与当前写回作用域交叉的并发修改。
 * 纯只读：不开启写事务，可单独诊断也可嵌入写回事务内。
 */
export function detectWritebackConflicts(
  db: DatabaseSync,
  baseSeq: number,
  scope: WritebackScope,
): WritebackConflict[] {
  const turnIds = new Set((scope.sourceTurnIds ?? []).filter((x) => x !== ''))
  const factIds = new Set((scope.relatedFactIds ?? []).filter((x) => x !== ''))
  const slots = new Set(
    (scope.slots ?? []).map((s) => normalizeSlotKey(s)).filter((s) => s !== ''),
  )
  const subPreds = new Set(
    (scope.subjectPredicates ?? []).map((sp) => sp.trim().toLowerCase()).filter((sp) => sp !== ''),
  )

  if (turnIds.size === 0 && factIds.size === 0 && slots.size === 0 && subPreds.size === 0) {
    return []
  }

  const events = db.prepare(
    'SELECT seq, kind, actor_kind, payload_json FROM memory_events WHERE seq > ? ORDER BY seq ASC',
  ).all(baseSeq) as Array<{
    seq: number
    kind: string
    actor_kind: string
    payload_json: string
  }>
  if (events.length === 0) return []

  const factStmt = db.prepare('SELECT subject, predicate, slot FROM mem_facts WHERE fact_id = ?')
  const factMatches = (
    factId: string,
    hint?: { subject?: unknown; predicate?: unknown; slot?: unknown },
  ): boolean => {
    if (factId !== '' && factIds.has(factId)) return true
    const dbMeta = factId !== ''
      ? (factStmt.get(factId) as { subject: string; predicate: string; slot: string | null } | undefined)
      : undefined
    const rawSlot = typeof hint?.slot === 'string' ? hint.slot : dbMeta?.slot
    const slotKey = typeof rawSlot === 'string' ? normalizeSlotKey(rawSlot) : ''
    if (slotKey !== '' && slots.has(slotKey)) return true
    const rawSub = typeof hint?.subject === 'string' ? hint.subject : dbMeta?.subject
    const rawPred = typeof hint?.predicate === 'string' ? hint.predicate : dbMeta?.predicate
    const subj = typeof rawSub === 'string' ? rawSub.trim().toLowerCase() : ''
    const pred = typeof rawPred === 'string' ? rawPred.trim().toLowerCase() : ''
    if (subj !== '' && pred !== '' && subPreds.has(`${subj}|${pred}`)) return true
    return false
  }

  const conflicts: WritebackConflict[] = []
  for (const ev of events) {
    let payload: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(ev.payload_json)
      payload = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    } catch {
      continue
    }

    switch (ev.kind) {
      case 'memory.deleted': {
        const targetKind = typeof payload.target_kind === 'string' ? payload.target_kind : ''
        const targetId = typeof payload.target_id === 'string' ? payload.target_id : ''
        if (targetKind === 'turn' && turnIds.has(targetId)) {
          conflicts.push({
            seq: ev.seq,
            kind: 'turn-deleted',
            eventKind: ev.kind,
            detail: `turn ${targetId} deleted after baseSeq ${baseSeq}`,
          })
        } else if (targetKind === 'fact' && factMatches(targetId)) {
          conflicts.push({
            seq: ev.seq,
            kind: 'fact-deleted',
            eventKind: ev.kind,
            detail: `fact ${targetId} deleted after baseSeq ${baseSeq}`,
          })
        }
        break
      }
      case 'fact.asserted': {
        const isOwner = ev.actor_kind === 'owner' || payload.confirmation_basis === 'owner-stated'
        if (!isOwner) break
        const id = typeof payload.fact_id === 'string' ? payload.fact_id : ''
        if (factMatches(id, payload)) {
          conflicts.push({
            seq: ev.seq,
            kind: 'owner-fact-asserted',
            eventKind: ev.kind,
            detail: `owner fact ${id || '(unknown)'} asserted after baseSeq ${baseSeq}`,
          })
        }
        break
      }
      case 'fact.corrected': {
        const id = typeof payload.fact_id === 'string' ? payload.fact_id : ''
        const newId = typeof payload.new_fact_id === 'string' ? payload.new_fact_id : ''
        if (factMatches(id, payload) || (newId !== '' && factIds.has(newId))) {
          conflicts.push({
            seq: ev.seq,
            kind: 'fact-corrected',
            eventKind: ev.kind,
            detail: `fact ${id} corrected to ${newId} after baseSeq ${baseSeq}`,
          })
        }
        break
      }
      case 'fact.retired':
      case 'fact.restored': {
        if (ev.actor_kind !== 'owner') break
        const id = typeof payload.fact_id === 'string' ? payload.fact_id : ''
        if (factMatches(id)) {
          conflicts.push({
            seq: ev.seq,
            kind: 'fact-lifecycle-changed',
            eventKind: ev.kind,
            detail: `${ev.kind} on ${id} after baseSeq ${baseSeq}`,
          })
        }
        break
      }
      case 'fact.pinned':
      case 'fact.unpinned': {
        const id = typeof payload.fact_id === 'string' ? payload.fact_id : ''
        if (factMatches(id)) {
          conflicts.push({
            seq: ev.seq,
            kind: 'fact-pin-changed',
            eventKind: ev.kind,
            detail: `${ev.kind} on ${id} after baseSeq ${baseSeq}`,
          })
        }
        break
      }
      default:
        break
    }
  }
  return conflicts
}

/**
 * 同 `(scope, subject, slot)` 下是否已存在在役且受保护的事实（`owner-stated` 或 `pinned = 1`）。
 * 用于防止模型巩固写回覆写博士裁决。
 */
export function hasProtectedSlotOwner(
  db: DatabaseSync,
  scope: string,
  subject: string,
  slot: string,
): boolean {
  const slotKey = normalizeSlotKey(slot)
  if (slotKey === '') return false
  const subj = subject.trim().toLowerCase()
  if (subj === '') return false
  const row = db.prepare(
    `SELECT 1 AS hit FROM mem_facts
      WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
        AND lower(trim(subject)) = ? AND lower(trim(slot)) = ?
        AND (confirmation_basis = 'owner-stated' OR pinned = 1)
      LIMIT 1`,
  ).get(scope, subj, slotKey) as { hit: number } | undefined
  return row !== undefined
}

/**
 * 在单个 `BEGIN IMMEDIATE` 事务内执行 `base_seq` 冲突检查与写回。
 * 有冲突时立即回滚并返回 `{ ok: false, conflicts }`；无冲突则提交并返回 `{ ok: true, value }`。
 */
export function commitWithBaseSeq<T>(
  db: DatabaseSync,
  baseSeq: number,
  scope: WritebackScope,
  writeFn: () => T,
): { ok: true; value: T } | { ok: false; conflicts: WritebackConflict[] } {
  db.exec('BEGIN IMMEDIATE')
  try {
    const conflicts = detectWritebackConflicts(db, baseSeq, scope)
    if (conflicts.length > 0) {
      db.exec('ROLLBACK')
      return { ok: false, conflicts }
    }
    const value = writeFn()
    db.exec('COMMIT')
    return { ok: true, value }
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
