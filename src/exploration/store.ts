/**
 * 探索与后台作业持久化存储（`<dataRoot>/exploration.sqlite`）。
 *
 * 含 5 张核心表：
 * - `bg_jobs`: 后台 Actor 队列；
 * - `exploration_runs`: 多分支探索主单；
 * - `exploration_branches`: 探索分支状态与续跑锚点；
 * - `blackboard_entries`: 只追加共享黑板（带 `source_trust` 污点标记）；
 * - `exploration_episode_links`: 连接 `episodes.sqlite` 的反事实对照关联。
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TaskId } from '../ledger/index.ts'
import type { BackgroundActionCard } from '../runtime/background-actors.ts'
import type {
  BoardEntry,
  BoardEntryKind,
  BranchStatus,
  ExplorationBranch,
  ExplorationBudgetEnvelope,
  ExplorationEpisodeLink,
  ExplorationEpisodeOutcome,
  ExplorationPhase,
  ExplorationRole,
  ExplorationRun,
  ExplorationStrategy,
  SourceTrust,
} from './types.ts'
import type { WorkerProfileId } from '../runtime/worker-profiles.ts'
import type { WorkerRouteRequest } from '../runtime/worker-routing.ts'

export type PersistedBackgroundJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'blocked'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export interface PersistedBackgroundJob {
  jobId: string
  taskId: TaskId
  parentSessionId: string
  sessionId: string
  workDir: string
  prompt: string
  status: PersistedBackgroundJobStatus
  actionCardJson?: string | null
  summary?: string | null
  error?: string | null
  createdAtMs: number
  startedAtMs?: number | null
  finishedAtMs?: number | null
  updatedAtMs: number
}

interface BgJobRow {
  job_id: string
  task_id: string
  parent_session_id: string
  session_id: string
  work_dir: string
  prompt: string
  status: PersistedBackgroundJobStatus
  action_card_json: string | null
  summary: string | null
  error: string | null
  created_at_ms: number
  started_at_ms: number | null
  finished_at_ms: number | null
  updated_at_ms: number
}

interface RunRow {
  run_id: string
  task_id: string
  parent_session_id: string
  goal: string
  phase: ExplorationPhase
  strategy: ExplorationStrategy | null
  budget_json: string
  spent_usd: number
  winner_branch_id: string | null
  created_at_ms: number
  updated_at_ms: number
}

interface BranchRow {
  branch_id: string
  run_id: string
  role: ExplorationRole
  profile: WorkerProfileId | null
  requested_route: WorkerRouteRequest | null
  route_target: 'local' | 'cloud' | null
  resolved_model: string | null
  repair_round: number | null
  session_id: string
  work_dir: string
  worktree_path: string | null
  angle: string
  falsification_criterion: string
  prompt: string
  context_files_json: string | null
  status: BranchStatus
  action_card_json: string | null
  summary: string | null
  error_code: string | null
  created_at_ms: number
  started_at_ms: number | null
  finished_at_ms: number | null
  updated_at_ms: number
  queue_wait_ms: number | null
  resource_wait_ms: number | null
  setup_ms: number | null
  execution_ms: number | null
}

interface BoardRow {
  seq: number
  entry_id: string
  run_id: string
  branch_id: string
  kind: BoardEntryKind
  title: string
  content: string
  evidence_refs_json: string
  source_trust: SourceTrust
  created_at_ms: number
}

interface EpisodeLinkRow {
  episode_id: string
  run_id: string
  branch_id: string
  branch_role: ExplorationRole
  branch_outcome: ExplorationEpisodeOutcome
  contrast_winner_episode_id: string | null
  created_at_ms: number
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bg_jobs (
  job_id            TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL,
  parent_session_id TEXT NOT NULL,
  session_id        TEXT NOT NULL UNIQUE,
  work_dir          TEXT NOT NULL,
  prompt            TEXT NOT NULL,
  status            TEXT NOT NULL,
  action_card_json  TEXT,
  summary           TEXT,
  error             TEXT,
  created_at_ms     INTEGER NOT NULL,
  started_at_ms     INTEGER,
  finished_at_ms    INTEGER,
  updated_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bg_jobs_task_id ON bg_jobs(task_id);
CREATE INDEX IF NOT EXISTS idx_bg_jobs_status ON bg_jobs(status);

CREATE TABLE IF NOT EXISTS exploration_runs (
  run_id            TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL,
  parent_session_id TEXT NOT NULL,
  goal              TEXT NOT NULL,
  phase             TEXT NOT NULL,
  budget_json       TEXT NOT NULL,
  spent_usd         REAL NOT NULL DEFAULT 0,
  winner_branch_id  TEXT,
  created_at_ms     INTEGER NOT NULL,
  updated_at_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_exploration_runs_task ON exploration_runs(task_id, phase);

CREATE TABLE IF NOT EXISTS exploration_branches (
  branch_id               TEXT PRIMARY KEY,
  run_id                  TEXT NOT NULL REFERENCES exploration_runs(run_id),
  role                    TEXT NOT NULL,
  session_id              TEXT NOT NULL UNIQUE,
  work_dir                TEXT NOT NULL,
  worktree_path           TEXT,
  angle                   TEXT NOT NULL,
  falsification_criterion TEXT NOT NULL,
  prompt                  TEXT NOT NULL,
  context_files_json      TEXT,
  status                  TEXT NOT NULL,
  action_card_json        TEXT,
  summary                 TEXT,
  error_code              TEXT,
  created_at_ms           INTEGER NOT NULL,
  started_at_ms           INTEGER,
  finished_at_ms          INTEGER,
  updated_at_ms           INTEGER NOT NULL,
  queue_wait_ms           INTEGER,
  resource_wait_ms        INTEGER,
  setup_ms                INTEGER,
  execution_ms            INTEGER
);
CREATE INDEX IF NOT EXISTS idx_exploration_branches_run ON exploration_branches(run_id, status);

CREATE TABLE IF NOT EXISTS blackboard_entries (
  seq                INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id           TEXT NOT NULL UNIQUE,
  run_id             TEXT NOT NULL REFERENCES exploration_runs(run_id),
  branch_id          TEXT NOT NULL,
  kind               TEXT NOT NULL,
  title              TEXT NOT NULL,
  content            TEXT NOT NULL,
  evidence_refs_json TEXT NOT NULL,
  source_trust       TEXT NOT NULL,
  created_at_ms      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_blackboard_entries_run ON blackboard_entries(run_id, seq);

CREATE TABLE IF NOT EXISTS exploration_episode_links (
  episode_id                 TEXT PRIMARY KEY,
  run_id                     TEXT NOT NULL,
  branch_id                  TEXT NOT NULL,
  branch_role                TEXT NOT NULL,
  branch_outcome             TEXT NOT NULL,
  contrast_winner_episode_id TEXT,
  created_at_ms              INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_exploration_episode_links_run ON exploration_episode_links(run_id);
`

function ensureBranchTimingColumns(db: DatabaseSync): void {
  const runCols = (db.prepare('PRAGMA table_info(exploration_runs)').all() as Array<{ name: string }>).map((c) => c.name)
  if (!runCols.includes('strategy')) {
    db.exec('ALTER TABLE exploration_runs ADD COLUMN strategy TEXT')
  }
  const cols = (db.prepare('PRAGMA table_info(exploration_branches)').all() as Array<{ name: string }>).map((c) => c.name)
  const additions: ReadonlyArray<readonly [string, string]> = [
    ['queue_wait_ms', 'ALTER TABLE exploration_branches ADD COLUMN queue_wait_ms INTEGER'],
    ['resource_wait_ms', 'ALTER TABLE exploration_branches ADD COLUMN resource_wait_ms INTEGER'],
    ['setup_ms', 'ALTER TABLE exploration_branches ADD COLUMN setup_ms INTEGER'],
    ['execution_ms', 'ALTER TABLE exploration_branches ADD COLUMN execution_ms INTEGER'],
    ['profile', 'ALTER TABLE exploration_branches ADD COLUMN profile TEXT'],
    ['requested_route', 'ALTER TABLE exploration_branches ADD COLUMN requested_route TEXT'],
    ['route_target', 'ALTER TABLE exploration_branches ADD COLUMN route_target TEXT'],
    ['resolved_model', 'ALTER TABLE exploration_branches ADD COLUMN resolved_model TEXT'],
    ['repair_round', 'ALTER TABLE exploration_branches ADD COLUMN repair_round INTEGER'],
  ]
  for (const [name, sql] of additions) {
    if (!cols.includes(name)) db.exec(sql)
  }
}

function toJobRecord(row: BgJobRow): PersistedBackgroundJob {
  return {
    jobId: row.job_id,
    taskId: row.task_id as TaskId,
    parentSessionId: row.parent_session_id,
    sessionId: row.session_id,
    workDir: row.work_dir,
    prompt: row.prompt,
    status: row.status,
    actionCardJson: row.action_card_json,
    summary: row.summary,
    error: row.error,
    createdAtMs: row.created_at_ms,
    startedAtMs: row.started_at_ms,
    finishedAtMs: row.finished_at_ms,
    updatedAtMs: row.updated_at_ms,
  }
}

function toRunRecord(row: RunRow): ExplorationRun {
  return {
    runId: row.run_id,
    taskId: row.task_id as TaskId,
    parentSessionId: row.parent_session_id,
    goal: row.goal,
    phase: row.phase,
    ...(row.strategy === null ? {} : { strategy: row.strategy }),
    budget: JSON.parse(row.budget_json) as ExplorationBudgetEnvelope,
    spentUsd: row.spent_usd,
    ...(row.winner_branch_id === null ? {} : { winnerBranchId: row.winner_branch_id }),
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  }
}

function toBranchRecord(row: BranchRow): ExplorationBranch {
  return {
    branchId: row.branch_id,
    runId: row.run_id,
    role: row.role,
    ...(row.profile === null ? {} : { profile: row.profile }),
    ...(row.requested_route === null ? {} : { requestedRoute: row.requested_route }),
    ...(row.route_target === null ? {} : { routeTarget: row.route_target }),
    ...(row.resolved_model === null ? {} : { resolvedModel: row.resolved_model }),
    ...(row.repair_round === null ? {} : { repairRound: row.repair_round }),
    sessionId: row.session_id,
    workDir: row.work_dir,
    ...(row.worktree_path === null ? {} : { worktreePath: row.worktree_path }),
    angle: row.angle,
    falsificationCriterion: row.falsification_criterion,
    prompt: row.prompt,
    ...(row.context_files_json === null ? {} : { contextFiles: JSON.parse(row.context_files_json) as string[] }),
    status: row.status,
    ...(row.action_card_json === null ? {} : { actionCard: JSON.parse(row.action_card_json) as BackgroundActionCard }),
    ...(row.summary === null ? {} : { summary: row.summary }),
    ...(row.error_code === null ? {} : { errorCode: row.error_code }),
    createdAtMs: row.created_at_ms,
    ...(row.started_at_ms === null ? {} : { startedAtMs: row.started_at_ms }),
    ...(row.finished_at_ms === null ? {} : { finishedAtMs: row.finished_at_ms }),
    updatedAtMs: row.updated_at_ms,
    ...(row.queue_wait_ms === null ? {} : { queueWaitMs: row.queue_wait_ms }),
    ...(row.resource_wait_ms === null ? {} : { resourceWaitMs: row.resource_wait_ms }),
    ...(row.setup_ms === null ? {} : { setupMs: row.setup_ms }),
    ...(row.execution_ms === null ? {} : { executionMs: row.execution_ms }),
  }
}

function toBoardRecord(row: BoardRow): BoardEntry {
  return {
    seq: row.seq,
    entryId: row.entry_id,
    runId: row.run_id,
    branchId: row.branch_id,
    kind: row.kind,
    title: row.title,
    content: row.content,
    evidenceRefs: JSON.parse(row.evidence_refs_json) as string[],
    sourceTrust: row.source_trust,
    createdAtMs: row.created_at_ms,
  }
}

function toEpisodeLinkRecord(row: EpisodeLinkRow): ExplorationEpisodeLink {
  return {
    episodeId: row.episode_id,
    runId: row.run_id,
    branchId: row.branch_id,
    branchRole: row.branch_role,
    branchOutcome: row.branch_outcome,
    ...(row.contrast_winner_episode_id === null ? {} : { contrastWinnerEpisodeId: row.contrast_winner_episode_id }),
    createdAtMs: row.created_at_ms,
  }
}

export const INTERRUPTED_BY_RESTART_MSG = 'interrupted by process restart; inspect state before resuming'

export class ExplorationStore {
  private readonly db: DatabaseSync

  private constructor(db: DatabaseSync) {
    this.db = db
  }

  static open(dbPath: string): ExplorationStore {
    mkdirSync(dirname(dbPath), { recursive: true })
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA synchronous = NORMAL;')
    db.exec('PRAGMA busy_timeout = 5000;')
    db.exec('PRAGMA foreign_keys = ON;')
    db.exec(SCHEMA)
    ensureBranchTimingColumns(db)
    return new ExplorationStore(db)
  }

  // ── bg_jobs ───────────────────────────────────────────────────────────────

  upsertJob(job: PersistedBackgroundJob): void {
    this.db.prepare(
      `INSERT INTO bg_jobs (
        job_id, task_id, parent_session_id, session_id, work_dir, prompt, status,
        action_card_json, summary, error, created_at_ms, started_at_ms, finished_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET
        task_id = excluded.task_id,
        parent_session_id = excluded.parent_session_id,
        session_id = excluded.session_id,
        work_dir = excluded.work_dir,
        prompt = excluded.prompt,
        status = excluded.status,
        action_card_json = excluded.action_card_json,
        summary = excluded.summary,
        error = excluded.error,
        created_at_ms = excluded.created_at_ms,
        started_at_ms = excluded.started_at_ms,
        finished_at_ms = excluded.finished_at_ms,
        updated_at_ms = excluded.updated_at_ms`,
    ).run(
      job.jobId,
      job.taskId,
      job.parentSessionId,
      job.sessionId,
      job.workDir,
      job.prompt,
      job.status,
      job.actionCardJson ?? null,
      job.summary ?? null,
      job.error ?? null,
      job.createdAtMs,
      job.startedAtMs ?? null,
      job.finishedAtMs ?? null,
      job.updatedAtMs,
    )
  }

  getJob(jobId: string): PersistedBackgroundJob | undefined {
    const row = this.db.prepare('SELECT * FROM bg_jobs WHERE job_id = ?').get(jobId) as BgJobRow | undefined
    return row === undefined ? undefined : toJobRecord(row)
  }

  listJobs(filter?: { taskId?: string; status?: string }): PersistedBackgroundJob[] {
    const clauses: string[] = []
    const params: string[] = []
    if (filter?.taskId !== undefined) {
      clauses.push('task_id = ?')
      params.push(filter.taskId)
    }
    if (filter?.status !== undefined) {
      clauses.push('status = ?')
      params.push(filter.status)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(
      `SELECT * FROM bg_jobs ${where} ORDER BY created_at_ms ASC, job_id ASC`,
    ).all(...params) as unknown as BgJobRow[]
    return rows.map(toJobRecord)
  }

  /**
   * 启动恢复（A06 fail-closed）：
   * 仅将崩溃前仍为 `queued` / `running` 的后台作业与未终结探索主单/分支标记为 `interrupted`，
   * 绝不自动重放；`blocked` 与终态条目保持原状。
   */
  recoverInterruptedOnStartup(nowMs = Date.now()): PersistedBackgroundJob[] {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const targetRows = this.db.prepare(
        "SELECT job_id FROM bg_jobs WHERE status IN ('queued', 'running') ORDER BY created_at_ms ASC, job_id ASC",
      ).all() as unknown as Array<{ job_id: string }>

      if (targetRows.length > 0) {
        this.db.prepare(
          `UPDATE bg_jobs
           SET status = 'interrupted',
               error = ?,
               finished_at_ms = COALESCE(finished_at_ms, ?),
               updated_at_ms = ?
           WHERE status IN ('queued', 'running')`,
        ).run(INTERRUPTED_BY_RESTART_MSG, nowMs, nowMs)
      }

      // 探索主单与分支同事务置 interrupted（blocked 与终态不动）
      this.db.prepare(
        `UPDATE exploration_runs
         SET phase = 'interrupted',
             updated_at_ms = ?
         WHERE phase IN ('scout', 'deep', 'converge')`,
      ).run(nowMs)

      this.db.prepare(
        `UPDATE exploration_branches
         SET status = 'interrupted',
             error_code = COALESCE(error_code, 'interrupted-by-restart'),
             finished_at_ms = COALESCE(finished_at_ms, ?),
             updated_at_ms = ?
         WHERE status IN ('queued', 'running')`,
      ).run(nowMs, nowMs)

      let updatedJobs: BgJobRow[] = []
      if (targetRows.length > 0) {
        const placeholders = targetRows.map(() => '?').join(', ')
        updatedJobs = this.db.prepare(
          `SELECT * FROM bg_jobs WHERE job_id IN (${placeholders}) ORDER BY created_at_ms ASC, job_id ASC`,
        ).all(...targetRows.map((r) => r.job_id)) as unknown as BgJobRow[]
      }
      this.db.exec('COMMIT')
      return updatedJobs.map(toJobRecord)
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  // ── exploration_runs ──────────────────────────────────────────────────────

  upsertRun(run: ExplorationRun): void {
    this.db.prepare(
      `INSERT INTO exploration_runs (
        run_id, task_id, parent_session_id, goal, phase, strategy, budget_json, spent_usd,
        winner_branch_id, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        task_id = excluded.task_id,
        parent_session_id = excluded.parent_session_id,
        goal = excluded.goal,
        phase = excluded.phase,
        strategy = excluded.strategy,
        budget_json = excluded.budget_json,
        spent_usd = excluded.spent_usd,
        winner_branch_id = excluded.winner_branch_id,
        updated_at_ms = excluded.updated_at_ms`,
    ).run(
      run.runId,
      run.taskId,
      run.parentSessionId,
      run.goal,
      run.phase,
      run.strategy ?? null,
      JSON.stringify(run.budget),
      run.spentUsd,
      run.winnerBranchId ?? null,
      run.createdAtMs,
      run.updatedAtMs,
    )
  }

  getRun(runId: string): ExplorationRun | undefined {
    const row = this.db.prepare('SELECT * FROM exploration_runs WHERE run_id = ?').get(runId) as RunRow | undefined
    return row === undefined ? undefined : toRunRecord(row)
  }

  listRuns(filter?: { taskId?: string; phase?: ExplorationPhase }): ExplorationRun[] {
    const clauses: string[] = []
    const params: string[] = []
    if (filter?.taskId !== undefined) {
      clauses.push('task_id = ?')
      params.push(filter.taskId)
    }
    if (filter?.phase !== undefined) {
      clauses.push('phase = ?')
      params.push(filter.phase)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(
      `SELECT * FROM exploration_runs ${where} ORDER BY created_at_ms ASC, run_id ASC`,
    ).all(...params) as unknown as RunRow[]
    return rows.map(toRunRecord)
  }

  // ── exploration_branches ──────────────────────────────────────────────────

  upsertBranch(b: ExplorationBranch): void {
    this.db.prepare(
      `INSERT INTO exploration_branches (
        branch_id, run_id, role, profile, requested_route, route_target, resolved_model, repair_round,
        session_id, work_dir, worktree_path, angle,
        falsification_criterion, prompt, context_files_json, status, action_card_json,
        summary, error_code, created_at_ms, started_at_ms, finished_at_ms, updated_at_ms,
        queue_wait_ms, resource_wait_ms, setup_ms, execution_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(branch_id) DO UPDATE SET
        role = excluded.role,
        profile = excluded.profile,
        requested_route = excluded.requested_route,
        route_target = excluded.route_target,
        resolved_model = excluded.resolved_model,
        repair_round = excluded.repair_round,
        work_dir = excluded.work_dir,
        worktree_path = excluded.worktree_path,
        angle = excluded.angle,
        falsification_criterion = excluded.falsification_criterion,
        prompt = excluded.prompt,
        context_files_json = excluded.context_files_json,
        status = excluded.status,
        action_card_json = excluded.action_card_json,
        summary = excluded.summary,
        error_code = excluded.error_code,
        started_at_ms = excluded.started_at_ms,
        finished_at_ms = excluded.finished_at_ms,
        updated_at_ms = excluded.updated_at_ms,
        queue_wait_ms = excluded.queue_wait_ms,
        resource_wait_ms = excluded.resource_wait_ms,
        setup_ms = excluded.setup_ms,
        execution_ms = excluded.execution_ms`,
    ).run(
      b.branchId,
      b.runId,
      b.role,
      b.profile ?? null,
      b.requestedRoute ?? null,
      b.routeTarget ?? null,
      b.resolvedModel ?? null,
      b.repairRound ?? null,
      b.sessionId,
      b.workDir,
      b.worktreePath ?? null,
      b.angle,
      b.falsificationCriterion,
      b.prompt,
      b.contextFiles === undefined ? null : JSON.stringify(b.contextFiles),
      b.status,
      b.actionCard === undefined ? null : JSON.stringify(b.actionCard),
      b.summary ?? null,
      b.errorCode ?? null,
      b.createdAtMs,
      b.startedAtMs ?? null,
      b.finishedAtMs ?? null,
      b.updatedAtMs,
      b.queueWaitMs ?? null,
      b.resourceWaitMs ?? null,
      b.setupMs ?? null,
      b.executionMs ?? null,
    )
  }

  getBranch(branchId: string): ExplorationBranch | undefined {
    const row = this.db.prepare('SELECT * FROM exploration_branches WHERE branch_id = ?').get(branchId) as BranchRow | undefined
    return row === undefined ? undefined : toBranchRecord(row)
  }

  getBranchBySession(sessionId: string): ExplorationBranch | undefined {
    const row = this.db.prepare('SELECT * FROM exploration_branches WHERE session_id = ?').get(sessionId) as BranchRow | undefined
    return row === undefined ? undefined : toBranchRecord(row)
  }

  listBranches(runId: string): ExplorationBranch[] {
    const rows = this.db.prepare(
      'SELECT * FROM exploration_branches WHERE run_id = ? ORDER BY created_at_ms ASC, branch_id ASC',
    ).all(runId) as unknown as BranchRow[]
    return rows.map(toBranchRecord)
  }

  // ── blackboard_entries ────────────────────────────────────────────────────

  appendBoardEntry(entry: Omit<BoardEntry, 'seq'>): BoardEntry {
    const res = this.db.prepare(
      `INSERT INTO blackboard_entries (
        entry_id, run_id, branch_id, kind, title, content, evidence_refs_json, source_trust, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.entryId,
      entry.runId,
      entry.branchId,
      entry.kind,
      entry.title,
      entry.content,
      JSON.stringify(entry.evidenceRefs),
      entry.sourceTrust,
      entry.createdAtMs,
    )
    const seq = Number(res.lastInsertRowid)
    return { seq, ...entry, evidenceRefs: [...entry.evidenceRefs] }
  }

  listBoardEntries(
    runId: string,
    opts?: { afterSeq?: number; kind?: BoardEntryKind; limit?: number; tail?: boolean },
  ): BoardEntry[] {
    const clauses: string[] = ['run_id = ?']
    const params: Array<string | number> = [runId]
    if (opts?.afterSeq !== undefined && Number.isFinite(opts.afterSeq)) {
      clauses.push('seq > ?')
      params.push(Math.floor(opts.afterSeq))
    }
    if (opts?.kind !== undefined) {
      clauses.push('kind = ?')
      params.push(opts.kind)
    }
    const limit = opts?.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.min(200, Math.floor(opts.limit))
      : 50
    params.push(limit)
    const tail = opts?.tail === true
    const rows = this.db.prepare(
      `SELECT * FROM blackboard_entries WHERE ${clauses.join(' AND ')} ORDER BY seq ${tail ? 'DESC' : 'ASC'} LIMIT ?`,
    ).all(...params) as unknown as BoardRow[]
    const entries = rows.map(toBoardRecord)
    return tail ? entries.reverse() : entries
  }

  countBoardEntries(runId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) c FROM blackboard_entries WHERE run_id = ?').get(runId) as { c: number }
    return row.c
  }

  // ── exploration_episode_links ─────────────────────────────────────────────

  linkEpisode(link: ExplorationEpisodeLink): void {
    this.db.prepare(
      `INSERT INTO exploration_episode_links (
        episode_id, run_id, branch_id, branch_role, branch_outcome, contrast_winner_episode_id, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(episode_id) DO UPDATE SET
        branch_outcome = excluded.branch_outcome,
        contrast_winner_episode_id = excluded.contrast_winner_episode_id`,
    ).run(
      link.episodeId,
      link.runId,
      link.branchId,
      link.branchRole,
      link.branchOutcome,
      link.contrastWinnerEpisodeId ?? null,
      link.createdAtMs,
    )
  }

  listEpisodeLinks(runId: string): ExplorationEpisodeLink[] {
    const rows = this.db.prepare(
      'SELECT * FROM exploration_episode_links WHERE run_id = ? ORDER BY created_at_ms ASC, episode_id ASC',
    ).all(runId) as unknown as EpisodeLinkRow[]
    return rows.map(toEpisodeLinkRecord)
  }

  updateWinnerContrast(runId: string, winnerBranchId: string, winnerEpisodeId?: string): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare(
        `UPDATE exploration_episode_links
         SET branch_outcome = 'winner'
         WHERE run_id = ? AND branch_id = ?`,
      ).run(runId, winnerBranchId)
      if (winnerEpisodeId !== undefined) {
        this.db.prepare(
          `UPDATE exploration_episode_links
           SET branch_outcome = CASE WHEN branch_outcome IN ('dead_end', 'pruned', 'failed') THEN branch_outcome ELSE 'loser' END,
               contrast_winner_episode_id = ?
           WHERE run_id = ? AND branch_id != ?`,
        ).run(winnerEpisodeId, runId, winnerBranchId)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  close(): void {
    this.db.close()
  }
}
