/**
 * 普瑞赛斯留言引擎（ADR-08 / P3-a）：
 *
 * 严守「方案 A + 可选留言提示」边界：
 * 1. 当默认 PRTS 在前台时，普瑞赛斯绝不擅自接管对话；
 * 2. 仅在极高情感事件（或高权重关系纪念事件）且通过统一沉默预算闸门时，写入待读留言，
 *    由 PRTS 轻声提示「检测到普瑞赛斯有留言，是否切换？」（绝不泄露未解锁正文）；
 * 3. 只有当激活人格切换为 `priestess` 时，才允许解锁并读取完整留言正文。
 */
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { SilenceBudget } from './silence-budget.ts'

export const PRIESTESS_NOTE_HINT = '检测到普瑞赛斯有留言，是否切换？'

export type PriestessNoteStatus = 'pending' | 'hinted' | 'read' | 'dismissed'

export interface PriestessNote {
  noteId: string
  content: string
  triggerReason: string
  valence: number
  arousal: number
  status: PriestessNoteStatus
  createdAtMs: number
  hintedAtMs: number | null
  resolvedAtMs: number | null
}

export interface PriestessNoteMeta {
  noteId: string
  triggerReason: string
  valence: number
  arousal: number
  status: PriestessNoteStatus
  createdAtMs: number
  hintedAtMs: number | null
  resolvedAtMs: number | null
}

export interface PriestessTriggerInput {
  activePersona: string
  valence: number
  arousal: number
  isHighWeightRelationEvent?: boolean
  silenceBudget?: SilenceBudget
  nowMs?: number
}

export type PriestessTriggerDecision =
  | { shouldCreate: true; reason: string; hint: string }
  | { shouldCreate: false; reason: string }

export type UnlockPriestessNotesResult =
  | { unlocked: true; notes: PriestessNote[] }
  | { unlocked: false; hint: string; reason: 'scheme-a-persona-locked' }

export interface PriestessNoteStore {
  createNote(input: {
    content: string
    triggerReason: string
    valence: number
    arousal: number
    nowMs?: number
  }): PriestessNote
  markHinted(noteId: string, nowMs?: number): PriestessNote
  pendingHint(): { noteId: string; hint: string; triggerReason: string; createdAtMs: number } | null
  unlockForPersona(activePersona: string, noteId?: string, nowMs?: number): UnlockPriestessNotesResult
  dismiss(noteId: string, nowMs?: number): PriestessNote
  list(status?: PriestessNoteStatus): PriestessNote[]
  listMeta(status?: PriestessNoteStatus): PriestessNoteMeta[]
  close(): void
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS priestess_notes (
  note_id        TEXT    PRIMARY KEY,
  content        TEXT    NOT NULL,
  trigger_reason TEXT    NOT NULL,
  valence        REAL    NOT NULL,
  arousal        REAL    NOT NULL,
  status         TEXT    NOT NULL CHECK (status IN ('pending','hinted','read','dismissed')),
  created_at_ms  INTEGER NOT NULL,
  hinted_at_ms   INTEGER,
  resolved_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_priestess_notes_status ON priestess_notes(status, created_at_ms);
`

interface NoteRow {
  note_id: string
  content: string
  trigger_reason: string
  valence: number
  arousal: number
  status: PriestessNoteStatus
  created_at_ms: number | bigint
  hinted_at_ms: number | bigint | null
  resolved_at_ms: number | bigint | null
}

function toNote(r: NoteRow): PriestessNote {
  return {
    noteId: r.note_id,
    content: r.content,
    triggerReason: r.trigger_reason,
    valence: Number(r.valence),
    arousal: Number(r.arousal),
    status: r.status,
    createdAtMs: Number(r.created_at_ms),
    hintedAtMs: r.hinted_at_ms === null ? null : Number(r.hinted_at_ms),
    resolvedAtMs: r.resolved_at_ms === null ? null : Number(r.resolved_at_ms),
  }
}

function toMeta(n: PriestessNote): PriestessNoteMeta {
  return {
    noteId: n.noteId,
    triggerReason: n.triggerReason,
    valence: n.valence,
    arousal: n.arousal,
    status: n.status,
    createdAtMs: n.createdAtMs,
    hintedAtMs: n.hintedAtMs,
    resolvedAtMs: n.resolvedAtMs,
  }
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`priestess-note: ${field} 必须是非空字符串`)
  }
  return value.trim()
}

function requireFinite(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`priestess-note: ${field} 必须是有限数`)
  }
  return value
}

/**
 * 判定当前极高情感事件是否满足生成「普瑞赛斯留言提示」条件（ADR-08 方案 A）。
 */
export function evaluatePriestessNoteTrigger(input: PriestessTriggerInput): PriestessTriggerDecision {
  if (input.activePersona === 'priestess') {
    return { shouldCreate: false, reason: 'already-in-priestess' }
  }
  const absV = Number.isFinite(input.valence) ? Math.abs(input.valence) : 0
  const arousal = Number.isFinite(input.arousal) ? input.arousal : 0
  const extremeEmotion = absV >= 0.75 && arousal >= 0.75
  const relationSpike = input.isHighWeightRelationEvent === true && absV >= 0.6

  if (!extremeEmotion && !relationSpike) {
    return { shouldCreate: false, reason: 'below-extreme-emotion-threshold' }
  }

  if (input.silenceBudget !== undefined) {
    const check = input.silenceBudget.check({
      channel: 'proactive-recall',
      nowMs: input.nowMs,
    })
    if (!check.allow) {
      return { shouldCreate: false, reason: `silence-budget:${check.reason}` }
    }
  }

  return {
    shouldCreate: true,
    reason: extremeEmotion ? 'extreme-emotion-event' : 'high-weight-relation-event',
    hint: PRIESTESS_NOTE_HINT,
  }
}

export function openPriestessNoteStore(dbPath: string): PriestessNoteStore {
  if (typeof dbPath !== 'string' || dbPath === '') {
    throw new TypeError(`priestess-note: 库路径必须是非空字符串，实得 ${String(dbPath)}`)
  }
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(SCHEMA)

  const getById = (noteId: string): PriestessNote | undefined => {
    const row = db.prepare('SELECT * FROM priestess_notes WHERE note_id = ?').get(noteId) as NoteRow | undefined
    return row === undefined ? undefined : toNote(row)
  }

  return {
    createNote(input): PriestessNote {
      const content = requireNonEmpty(input.content, 'content')
      const triggerReason = requireNonEmpty(input.triggerReason, 'triggerReason')
      const valence = requireFinite(input.valence, 'valence')
      const arousal = requireFinite(input.arousal, 'arousal')
      const nowMs = input.nowMs !== undefined ? requireFinite(input.nowMs, 'nowMs') : Date.now()
      const noteId = `pnote-${randomUUID()}`
      db.prepare(
        `INSERT INTO priestess_notes (note_id, content, trigger_reason, valence, arousal, status, created_at_ms)
         VALUES (?,?,?,?,?,'pending',?)`,
      ).run(noteId, content, triggerReason, valence, arousal, nowMs)
      return getById(noteId)!
    },

    markHinted(noteId: string, nowMs = Date.now()): PriestessNote {
      const cur = getById(noteId)
      if (cur === undefined) throw new Error(`priestess-note: 留言不存在 ${noteId}`)
      if (cur.status === 'read' || cur.status === 'dismissed') return cur
      db.prepare(
        `UPDATE priestess_notes SET status = 'hinted', hinted_at_ms = COALESCE(hinted_at_ms, ?) WHERE note_id = ?`,
      ).run(nowMs, noteId)
      return getById(noteId)!
    },

    pendingHint() {
      const row = db.prepare(
        `SELECT note_id, trigger_reason, created_at_ms
           FROM priestess_notes
          WHERE status IN ('pending', 'hinted')
          ORDER BY created_at_ms ASC LIMIT 1`,
      ).get() as { note_id: string; trigger_reason: string; created_at_ms: number | bigint } | undefined
      if (row === undefined) return null
      return {
        noteId: row.note_id,
        hint: PRIESTESS_NOTE_HINT,
        triggerReason: row.trigger_reason,
        createdAtMs: Number(row.created_at_ms),
      }
    },

    unlockForPersona(activePersona: string, noteId?: string, nowMs = Date.now()): UnlockPriestessNotesResult {
      if (activePersona !== 'priestess') {
        return {
          unlocked: false,
          hint: PRIESTESS_NOTE_HINT,
          reason: 'scheme-a-persona-locked',
        }
      }
      const rows = noteId !== undefined
        ? (db.prepare(
            `SELECT * FROM priestess_notes WHERE note_id = ? AND status IN ('pending','hinted','read')`,
          ).all(noteId) as unknown as NoteRow[])
        : (db.prepare(
            `SELECT * FROM priestess_notes WHERE status IN ('pending','hinted') ORDER BY created_at_ms ASC`,
          ).all() as unknown as NoteRow[])
      if (noteId !== undefined && rows.length === 0) {
        throw new Error(`priestess-note: 留言不存在或已失效 ${noteId}`)
      }
      const notes = rows.map(toNote)
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const n of notes) {
          if (n.status !== 'read') {
            db.prepare(
              `UPDATE priestess_notes SET status = 'read', resolved_at_ms = ? WHERE note_id = ?`,
            ).run(nowMs, n.noteId)
            n.status = 'read'
            n.resolvedAtMs = nowMs
          }
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      return { unlocked: true, notes }
    },

    dismiss(noteId: string, nowMs = Date.now()): PriestessNote {
      const cur = getById(noteId)
      if (cur === undefined) throw new Error(`priestess-note: 留言不存在 ${noteId}`)
      if (cur.status === 'dismissed') return cur
      db.prepare(
        `UPDATE priestess_notes SET status = 'dismissed', resolved_at_ms = ? WHERE note_id = ?`,
      ).run(nowMs, noteId)
      return getById(noteId)!
    },

    list(status?: PriestessNoteStatus): PriestessNote[] {
      const rows = status === undefined
        ? (db.prepare('SELECT * FROM priestess_notes ORDER BY created_at_ms ASC').all() as unknown as NoteRow[])
        : (db.prepare('SELECT * FROM priestess_notes WHERE status = ? ORDER BY created_at_ms ASC').all(status) as unknown as NoteRow[])
      return rows.map(toNote)
    },

    listMeta(status?: PriestessNoteStatus): PriestessNoteMeta[] {
      return this.list(status).map(toMeta)
    },

    close(): void {
      try {
        db.close()
      } catch { /* 已关闭则忽略 */ }
    },
  }
}
