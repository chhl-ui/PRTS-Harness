/**
 * T0-a 7 天真实试用核销只读报表（`prts trial report`）。
 *
 * 硬边界：**严格只读**。所有 SQLite 文件以 `{ readOnly: true }` 打开，库不存在时返回零计数，
 * 绝不在 `dataRoot` 下新建、修改或写入任何文件。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface TrialCostBucket {
  entries: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  usd: number
}

export interface TrialMentionSample {
  id: number
  sessionId: string
  turn: number
  memoryId: string
  kind: string
  score: number
  mentionedAtIso: string
}

export interface TrialReport {
  dataRoot: string
  generatedAt: string
  activeProfile: string | null
  sinceMs: number | null
  tasks: {
    total: number
    byPhase: Record<string, number>
    crossDayCount: number
    activityDates: string[]
    rejectFixCount: number
  }
  memory: {
    turns: number
    activeFacts: number
    verifierFacts: number
    inferredCards: number
    firstTurnDate: string | null
    lastTurnDate: string | null
  }
  cost: {
    model: TrialCostBucket
    consolidation: TrialCostBucket
    totalUsd: number
    priceWarning: boolean
  }
  proactive: {
    totalMentions: number
    recentMentions: TrialMentionSample[]
  }
  audit: {
    stopEvents: number
    toolDeniedEvents: number
  }
  kb: {
    exists: boolean
    docs: number
    chunks: number
  }
  gates: {
    v1_07_proactiveSampleReady: boolean
    v1_12_stopAuditObserved: number
    v1_13_crossDaysProgress: string
    v1_16_dualAccountActive: boolean
    t3a_verifierFactsProgress: string
    t3a_rejectFixProgress: string
  }
}

export interface BuildTrialReportOptions {
  sinceMs?: number
  targetDays?: number
  targetVerifierFacts?: number
  targetRejectFixTrajectories?: number
}

function openReadOnlyDb(dbPath: string): DatabaseSync | undefined {
  if (!existsSync(dbPath)) return undefined
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 3000')
    return db
  } catch {
    return undefined
  }
}

function hasTable(db: DatabaseSync, table: string): boolean {
  const row = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { x: number } | undefined
  return row !== undefined
}

function toDayKey(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function emptyBucket(): TrialCostBucket {
  return { entries: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 0 }
}

function readActiveProfile(dataRoot: string): string | null {
  const p = join(dataRoot, 'model-profile.json')
  if (!existsSync(p)) return null
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as { profile?: unknown }
    return typeof parsed.profile === 'string' && parsed.profile !== '' ? parsed.profile : null
  } catch {
    return null
  }
}

export function buildTrialReport(dataRoot: string, opts: BuildTrialReportOptions = {}): TrialReport {
  const targetDays = opts.targetDays ?? 7
  const targetVerifierFacts = opts.targetVerifierFacts ?? 20
  const targetRejectFix = opts.targetRejectFixTrajectories ?? 5
  const sinceMs = opts.sinceMs

  const daySet = new Set<string>()
  const byPhase: Record<string, number> = {}
  let totalTasks = 0
  let rejectFixCount = 0
  let stopEvents = 0
  let toolDeniedEvents = 0

  const coreDb = openReadOnlyDb(join(dataRoot, 'core.sqlite'))
  try {
    if (coreDb !== undefined) {
      if (hasTable(coreDb, 'tasks')) {
        const rows = coreDb.prepare('SELECT phase, COUNT(*) AS c FROM tasks GROUP BY phase').all() as Array<{ phase: string; c: number }>
        for (const r of rows) {
          byPhase[r.phase] = Number(r.c)
          totalTasks += Number(r.c)
        }
      }
      if (hasTable(coreDb, 'ledger_events')) {
        const tsRows = (sinceMs === undefined
          ? coreDb.prepare('SELECT ts FROM ledger_events').all()
          : coreDb.prepare('SELECT ts FROM ledger_events WHERE ts >= ?').all(sinceMs)) as Array<{ ts: number }>
        for (const r of tsRows) {
          if (Number.isFinite(r.ts) && r.ts > 0) daySet.add(toDayKey(r.ts))
        }

        const trajRows = coreDb.prepare(
          `SELECT task_id, kind, payload_json, seq
             FROM ledger_events
            WHERE kind IN ('task.owner-rejected', 'task.owner-accepted', 'task.verified')
            ORDER BY task_id ASC, seq ASC`,
        ).all() as Array<{ task_id: string; kind: string; payload_json: string; seq: number }>

        const sawReject = new Set<string>()
        const sawRejectThenPass = new Set<string>()
        for (const ev of trajRows) {
          if (ev.kind === 'task.owner-rejected') {
            sawReject.add(ev.task_id)
          } else if (sawReject.has(ev.task_id)) {
            if (ev.kind === 'task.owner-accepted') {
              sawRejectThenPass.add(ev.task_id)
            } else if (ev.kind === 'task.verified') {
              try {
                const payload = JSON.parse(ev.payload_json) as { ok?: unknown }
                if (payload.ok === true) sawRejectThenPass.add(ev.task_id)
              } catch { /* ignore malformed json */ }
            }
          }
        }
        rejectFixCount = sawRejectThenPass.size
      }
      if (hasTable(coreDb, 'audit_events')) {
        stopEvents = Number((coreDb.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE kind LIKE 'stop.%'").get() as { c: number }).c)
        toolDeniedEvents = Number((coreDb.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE kind = 'tool.denied'").get() as { c: number }).c)
      }
    }
  } finally {
    coreDb?.close()
  }

  let turns = 0
  let activeFacts = 0
  let verifierFacts = 0
  let inferredCards = 0
  let firstTurnDate: string | null = null
  let lastTurnDate: string | null = null

  const memDb = openReadOnlyDb(join(dataRoot, 'memory.sqlite'))
  try {
    if (memDb !== undefined) {
      if (hasTable(memDb, 'mem_turns')) {
        const turnAgg = memDb.prepare(
          'SELECT COUNT(*) AS c, MIN(occurred_at_ms) AS mn, MAX(occurred_at_ms) AS mx FROM mem_turns WHERE deleted_at_ms IS NULL',
        ).get() as { c: number; mn: number | null; mx: number | null }
        turns = Number(turnAgg.c)
        if (turnAgg.mn !== null && Number.isFinite(turnAgg.mn)) firstTurnDate = toDayKey(turnAgg.mn)
        if (turnAgg.mx !== null && Number.isFinite(turnAgg.mx)) lastTurnDate = toDayKey(turnAgg.mx)

        const tDays = (sinceMs === undefined
          ? memDb.prepare('SELECT occurred_at_ms AS ts FROM mem_turns WHERE deleted_at_ms IS NULL AND occurred_at_ms IS NOT NULL').all()
          : memDb.prepare('SELECT occurred_at_ms AS ts FROM mem_turns WHERE deleted_at_ms IS NULL AND occurred_at_ms >= ?').all(sinceMs)
        ) as Array<{ ts: number }>
        for (const r of tDays) {
          if (Number.isFinite(r.ts) && r.ts > 0) daySet.add(toDayKey(r.ts))
        }
      }
      if (hasTable(memDb, 'mem_facts')) {
        const fAgg = memDb.prepare(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN confirmation_basis = 'verifier' THEN 1 ELSE 0 END) AS vf,
                  SUM(CASE WHEN provenance = 'inferred' THEN 1 ELSE 0 END) AS inf
             FROM mem_facts
            WHERE deleted_at_ms IS NULL AND retired_at_ms IS NULL`,
        ).get() as { total: number; vf: number | null; inf: number | null }
        activeFacts = Number(fAgg.total)
        verifierFacts = Number(fAgg.vf ?? 0)
        inferredCards = Number(fAgg.inf ?? 0)
      }
    }
  } finally {
    memDb?.close()
  }

  const modelCost = emptyBucket()
  const consolidationCost = emptyBucket()
  const costDb = openReadOnlyDb(join(dataRoot, 'cost.sqlite'))
  try {
    if (costDb !== undefined && hasTable(costDb, 'cost_entries')) {
      const rows = (sinceMs === undefined
        ? costDb.prepare(
          `SELECT kind, COUNT(*) AS entries,
                  SUM(input_tokens) AS inp, SUM(output_tokens) AS outp,
                  SUM(cache_read_tokens) AS cr, SUM(cache_write_tokens) AS cw,
                  SUM(usd) AS usd
             FROM cost_entries GROUP BY kind`,
        ).all()
        : costDb.prepare(
          `SELECT kind, COUNT(*) AS entries,
                  SUM(input_tokens) AS inp, SUM(output_tokens) AS outp,
                  SUM(cache_read_tokens) AS cr, SUM(cache_write_tokens) AS cw,
                  SUM(usd) AS usd
             FROM cost_entries WHERE recorded_at_ms >= ? GROUP BY kind`,
        ).all(sinceMs)) as Array<{
        kind: string
        entries: number
        inp: number | null
        outp: number | null
        cr: number | null
        cw: number | null
        usd: number | null
      }>
      for (const r of rows) {
        const bucket = r.kind === 'model' ? modelCost : r.kind === 'consolidation' ? consolidationCost : null
        if (bucket === null) continue
        bucket.entries = Number(r.entries)
        bucket.inputTokens = Number(r.inp ?? 0)
        bucket.outputTokens = Number(r.outp ?? 0)
        bucket.cacheReadTokens = Number(r.cr ?? 0)
        bucket.cacheWriteTokens = Number(r.cw ?? 0)
        bucket.usd = Number(r.usd ?? 0)
      }
    }
  } finally {
    costDb?.close()
  }
  const totalUsd = modelCost.usd + consolidationCost.usd
  const totalTokens = modelCost.inputTokens + modelCost.outputTokens + consolidationCost.inputTokens + consolidationCost.outputTokens
  const priceWarning = totalTokens > 0 && totalUsd === 0

  let totalMentions = 0
  const recentMentions: TrialMentionSample[] = []
  const proDb = openReadOnlyDb(join(dataRoot, 'proactive.sqlite'))
  try {
    if (proDb !== undefined && hasTable(proDb, 'proactive_mentions')) {
      totalMentions = Number((proDb.prepare('SELECT COUNT(*) AS c FROM proactive_mentions').get() as { c: number }).c)
      const rows = proDb.prepare(
        `SELECT id, session_id, turn, memory_id, kind, score, mentioned_at_ms
           FROM proactive_mentions ORDER BY mentioned_at_ms DESC, id DESC LIMIT 10`,
      ).all() as Array<{
        id: number
        session_id: string
        turn: number
        memory_id: string
        kind: string
        score: number
        mentioned_at_ms: number
      }>
      for (const r of rows) {
        recentMentions.push({
          id: Number(r.id),
          sessionId: r.session_id,
          turn: Number(r.turn),
          memoryId: r.memory_id,
          kind: r.kind,
          score: Number(r.score),
          mentionedAtIso: new Date(Number(r.mentioned_at_ms)).toISOString(),
        })
      }
    }
  } finally {
    proDb?.close()
  }

  let kbExists = false
  let kbDocs = 0
  let kbChunks = 0
  const kbDb = openReadOnlyDb(join(dataRoot, 'kb.sqlite'))
  try {
    if (kbDb !== undefined) {
      kbExists = true
      if (hasTable(kbDb, 'kb_documents')) {
        kbDocs = Number((kbDb.prepare('SELECT COUNT(*) AS c FROM kb_documents').get() as { c: number }).c)
      }
      if (hasTable(kbDb, 'kb_chunks')) {
        kbChunks = Number((kbDb.prepare('SELECT COUNT(*) AS c FROM kb_chunks').get() as { c: number }).c)
      }
    }
  } finally {
    kbDb?.close()
  }

  const activityDates = [...daySet].sort()
  return {
    dataRoot,
    generatedAt: new Date().toISOString(),
    activeProfile: readActiveProfile(dataRoot),
    sinceMs: sinceMs ?? null,
    tasks: {
      total: totalTasks,
      byPhase,
      crossDayCount: activityDates.length,
      activityDates,
      rejectFixCount,
    },
    memory: {
      turns,
      activeFacts,
      verifierFacts,
      inferredCards,
      firstTurnDate,
      lastTurnDate,
    },
    cost: {
      model: modelCost,
      consolidation: consolidationCost,
      totalUsd,
      priceWarning,
    },
    proactive: {
      totalMentions,
      recentMentions,
    },
    audit: {
      stopEvents,
      toolDeniedEvents,
    },
    kb: {
      exists: kbExists,
      docs: kbDocs,
      chunks: kbChunks,
    },
    gates: {
      v1_07_proactiveSampleReady: totalMentions > 0,
      v1_12_stopAuditObserved: stopEvents,
      v1_13_crossDaysProgress: `${activityDates.length}/${targetDays} 天`,
      v1_16_dualAccountActive: modelCost.entries > 0 || consolidationCost.entries > 0,
      t3a_verifierFactsProgress: `${verifierFacts}/${targetVerifierFacts} 条`,
      t3a_rejectFixProgress: `${rejectFixCount}/${targetRejectFix} 条`,
    },
  }
}
