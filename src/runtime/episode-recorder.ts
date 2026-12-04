/**
 * RSI 黑匣子（设计稿 §3.1）：把一次回合/任务的执行切片只追加写入独立
 * `<dataRoot>/episodes.sqlite`，供离线诊断（`prts evolve diagnose`）使用。
 *
 * 纪律：
 * - 只追加，不反向污染会话日志、账本、记忆；
 * - 隐私硬边界：真实博士对话默认 `privacyTier = 'private'`，诊断侧必须 `excludePrivate`；
 *   只有显式 `benchmark` / `synthetic` 才会被采用，其余一律回落 `private`；
 * - 记录失败只吞掉（观测不得阻断对话）。
 */
import { randomUUID } from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { extractStructuralQueryTags } from './meta-asset-inject.ts'
import { isToolCallError } from './pwsh-error-guard.ts'

export type EpisodePrivacyTier = 'benchmark' | 'synthetic' | 'private'
export type EpisodeOutcomeVerdict = 'pass' | 'fail' | 'partial' | 'cancelled'
export type EpisodeTerminalVerdict = Exclude<EpisodeOutcomeVerdict, 'partial'>

export interface EpisodeToolTrace {
  seq: number
  toolName: string
  ok: boolean
  errorCode?: string
  errorSummary?: string
  durationMs: number
  isSubtask?: boolean
}

export interface EpisodeRecord {
  episodeId: string
  sessionId: string
  taskId?: string
  domain: string
  structuralTags: string[]
  privacyTier: EpisodePrivacyTier
  /** 同任务前一次失败或次优尝试的 episodeId，用于失败→修复对比归因。 */
  supersedesEpisodeId?: string
  modelProfileId: string
  outcomeVerdict: EpisodeOutcomeVerdict
  failureSignatures: string[]
  wallMs: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  costUsd: number
  toolCalls: number
  toolErrors: number
  reworkCount: number
  injectedAssetIds: string[]
  toolTraces: EpisodeToolTrace[]
  transcriptRef: string
  createdAtMs: number
}

export type EpisodeRecordInput = Omit<EpisodeRecord, 'episodeId' | 'createdAtMs'> & {
  episodeId?: string
  createdAtMs?: number
}

export interface EpisodeQueryOptions {
  privacyTiers?: readonly EpisodePrivacyTier[]
  excludePrivate?: boolean
  domain?: string
  taskId?: string
  sessionId?: string
  outcomeVerdict?: EpisodeOutcomeVerdict
  sinceMs?: number
  limit?: number
}

const PRIVACY_TIERS: ReadonlySet<string> = new Set(['benchmark', 'synthetic', 'private'])
const VERDICTS: ReadonlySet<string> = new Set(['pass', 'fail', 'partial', 'cancelled'])
const TERMINAL_VERDICTS: ReadonlySet<string> = new Set(['pass', 'fail', 'cancelled'])

/** 仅显式 benchmark / synthetic 被采用；其余（含空、拼写错误）一律安全回落 private。 */
export function resolveEpisodePrivacyTier(raw?: string): EpisodePrivacyTier {
  const v = raw?.trim().toLowerCase()
  if (v === 'benchmark' || v === 'synthetic') return v
  return 'private'
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS episodes (
  episode_id            TEXT PRIMARY KEY,
  session_id            TEXT NOT NULL,
  task_id               TEXT,
  domain                TEXT NOT NULL,
  structural_tags_json  TEXT NOT NULL,
  privacy_tier          TEXT NOT NULL CHECK (privacy_tier IN ('benchmark','synthetic','private')),
  supersedes_episode_id TEXT,
  model_profile_id      TEXT NOT NULL,
  outcome_verdict       TEXT NOT NULL CHECK (outcome_verdict IN ('pass','fail','partial','cancelled')),
  failure_signatures_json TEXT NOT NULL,
  wall_ms               INTEGER NOT NULL,
  prompt_tokens         INTEGER NOT NULL,
  completion_tokens     INTEGER NOT NULL,
  cache_read_tokens     INTEGER NOT NULL,
  cost_usd              REAL NOT NULL,
  tool_calls            INTEGER NOT NULL,
  tool_errors           INTEGER NOT NULL,
  rework_count          INTEGER NOT NULL,
  injected_asset_ids_json TEXT NOT NULL,
  tool_traces_json      TEXT NOT NULL,
  transcript_ref        TEXT NOT NULL,
  created_at_ms         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_episodes_privacy ON episodes(privacy_tier, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_episodes_domain ON episodes(domain, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_episodes_task ON episodes(task_id, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_episodes_session ON episodes(session_id);
`

interface EpisodeRow {
  episode_id: string
  session_id: string
  task_id: string | null
  domain: string
  structural_tags_json: string
  privacy_tier: string
  supersedes_episode_id: string | null
  model_profile_id: string
  outcome_verdict: string
  failure_signatures_json: string
  wall_ms: number
  prompt_tokens: number
  completion_tokens: number
  cache_read_tokens: number
  cost_usd: number
  tool_calls: number
  tool_errors: number
  rework_count: number
  injected_asset_ids_json: string
  tool_traces_json: string
  transcript_ref: string
  created_at_ms: number
}

function nonEmpty(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`episode.${field} must be a non-empty string`)
  return v.trim()
}

function nonNegInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0
}

function toRecord(r: EpisodeRow): EpisodeRecord {
  return {
    episodeId: r.episode_id,
    sessionId: r.session_id,
    ...(r.task_id === null ? {} : { taskId: r.task_id }),
    domain: r.domain,
    structuralTags: JSON.parse(r.structural_tags_json) as string[],
    privacyTier: r.privacy_tier as EpisodePrivacyTier,
    ...(r.supersedes_episode_id === null ? {} : { supersedesEpisodeId: r.supersedes_episode_id }),
    modelProfileId: r.model_profile_id,
    outcomeVerdict: r.outcome_verdict as EpisodeOutcomeVerdict,
    failureSignatures: JSON.parse(r.failure_signatures_json) as string[],
    wallMs: r.wall_ms,
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
    cacheReadTokens: r.cache_read_tokens,
    costUsd: r.cost_usd,
    toolCalls: r.tool_calls,
    toolErrors: r.tool_errors,
    reworkCount: r.rework_count,
    injectedAssetIds: JSON.parse(r.injected_asset_ids_json) as string[],
    toolTraces: JSON.parse(r.tool_traces_json) as EpisodeToolTrace[],
    transcriptRef: r.transcript_ref,
    createdAtMs: r.created_at_ms,
  }
}

export class EpisodeStore {
  private readonly db: DatabaseSync

  private constructor(db: DatabaseSync) {
    this.db = db
  }

  static open(dbPath: string): EpisodeStore {
    if (typeof dbPath !== 'string' || dbPath === '') throw new Error('episodes dbPath must be non-empty string')
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(SCHEMA)
    return new EpisodeStore(db)
  }

  /** 纯只读打开（绝不创建库、不切 WAL、不执行建表 DDL），适用于只读检查受保护目录。 */
  static openReadOnly(dbPath: string): EpisodeStore {
    if (typeof dbPath !== 'string' || dbPath === '') throw new Error('episodes dbPath must be non-empty string')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    return new EpisodeStore(db)
  }

  close(): void {
    try { this.db.close() } catch { /* 已关闭 */ }
  }

  /** 只追加；同 episodeId 重复写入是幂等 no-op（返回已存在的那条）。 */
  record(input: EpisodeRecordInput): EpisodeRecord {
    const sessionId = nonEmpty(input.sessionId, 'sessionId')
    const domain = nonEmpty(input.domain, 'domain')
    const modelProfileId = nonEmpty(input.modelProfileId, 'modelProfileId')
    if (!PRIVACY_TIERS.has(input.privacyTier)) throw new Error(`episode.privacyTier invalid: ${String(input.privacyTier)}`)
    if (!VERDICTS.has(input.outcomeVerdict)) throw new Error(`episode.outcomeVerdict invalid: ${String(input.outcomeVerdict)}`)
    const episodeId = input.episodeId === undefined ? `ep-${randomUUID()}` : nonEmpty(input.episodeId, 'episodeId')
    const createdAtMs = input.createdAtMs ?? Date.now()
    this.db.prepare(
      `INSERT OR IGNORE INTO episodes (
         episode_id, session_id, task_id, domain, structural_tags_json, privacy_tier,
         supersedes_episode_id, model_profile_id, outcome_verdict, failure_signatures_json,
         wall_ms, prompt_tokens, completion_tokens, cache_read_tokens, cost_usd,
         tool_calls, tool_errors, rework_count, injected_asset_ids_json, tool_traces_json,
         transcript_ref, created_at_ms
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      episodeId,
      sessionId,
      input.taskId ?? null,
      domain,
      JSON.stringify(input.structuralTags ?? []),
      input.privacyTier,
      input.supersedesEpisodeId ?? null,
      modelProfileId,
      input.outcomeVerdict,
      JSON.stringify(input.failureSignatures ?? []),
      nonNegInt(input.wallMs),
      nonNegInt(input.promptTokens),
      nonNegInt(input.completionTokens),
      nonNegInt(input.cacheReadTokens),
      typeof input.costUsd === 'number' && Number.isFinite(input.costUsd) && input.costUsd >= 0 ? input.costUsd : 0,
      nonNegInt(input.toolCalls),
      nonNegInt(input.toolErrors),
      nonNegInt(input.reworkCount),
      JSON.stringify(input.injectedAssetIds ?? []),
      JSON.stringify(input.toolTraces ?? []),
      typeof input.transcriptRef === 'string' ? input.transcriptRef : '',
      createdAtMs,
    )
    const got = this.get(episodeId)
    if (got === undefined) throw new Error(`episode ${episodeId} vanished after write`)
    return got
  }

  get(episodeId: string): EpisodeRecord | undefined {
    const row = this.db.prepare('SELECT * FROM episodes WHERE episode_id = ?').get(episodeId) as EpisodeRow | undefined
    return row === undefined ? undefined : toRecord(row)
  }

  list(opts: EpisodeQueryOptions = {}): EpisodeRecord[] {
    const { where, params } = this.buildWhere(opts)
    const limit = Math.max(1, Math.floor(opts.limit ?? 200))
    const rows = this.db.prepare(
      `SELECT * FROM episodes ${where} ORDER BY created_at_ms DESC, rowid DESC LIMIT ${limit}`,
    ).all(...params) as unknown as EpisodeRow[]
    return rows.map(toRecord)
  }

  count(opts: EpisodeQueryOptions = {}): number {
    const { where, params } = this.buildWhere(opts)
    const row = this.db.prepare(`SELECT COUNT(*) AS c FROM episodes ${where}`).get(...params) as { c: number }
    return row.c
  }

  /**
   * 单调终态收敛：仅把 `taskId` 最新一条仍处于 `'partial'` 的 episode 更新为终态
   * (`'pass' | 'fail' | 'cancelled'`)；已是终态的记录不可改写，且不触碰轨迹/token/隐私字段。
   */
  finalizeLatestForTask(taskId: string, verdict: EpisodeTerminalVerdict): EpisodeRecord | undefined {
    const tid = nonEmpty(taskId, 'taskId')
    if (!TERMINAL_VERDICTS.has(verdict)) {
      throw new Error(`episode.outcomeVerdict must be a terminal verdict (pass|fail|cancelled), got: ${String(verdict)}`)
    }
    const latest = this.db.prepare(
      'SELECT episode_id, outcome_verdict FROM episodes WHERE task_id = ? ORDER BY created_at_ms DESC, rowid DESC LIMIT 1',
    ).get(tid) as { episode_id: string; outcome_verdict: string } | undefined
    if (latest === undefined || latest.outcome_verdict !== 'partial') return undefined
    const res = this.db.prepare(
      `UPDATE episodes SET outcome_verdict = ? WHERE episode_id = ? AND outcome_verdict = 'partial'`,
    ).run(verdict, latest.episode_id)
    if (Number(res.changes ?? 0) === 0) return undefined
    return this.get(latest.episode_id)
  }

  private buildWhere(opts: EpisodeQueryOptions): { where: string; params: SQLInputValue[] } {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (opts.privacyTiers !== undefined) {
      const tiers = opts.privacyTiers.filter((t) => PRIVACY_TIERS.has(t))
      if (tiers.length === 0) {
        clauses.push('1 = 0')
      } else {
        clauses.push(`privacy_tier IN (${tiers.map(() => '?').join(',')})`)
        params.push(...tiers)
      }
    }
    // 硬隐私边界：与 privacyTiers 叠加而非替代。
    if (opts.excludePrivate === true) clauses.push(`privacy_tier != 'private'`)
    if (opts.domain !== undefined) { clauses.push('domain = ?'); params.push(opts.domain) }
    if (opts.taskId !== undefined) { clauses.push('task_id = ?'); params.push(opts.taskId) }
    if (opts.sessionId !== undefined) { clauses.push('session_id = ?'); params.push(opts.sessionId) }
    if (opts.outcomeVerdict !== undefined) { clauses.push('outcome_verdict = ?'); params.push(opts.outcomeVerdict) }
    if (opts.sinceMs !== undefined) { clauses.push('created_at_ms >= ?'); params.push(opts.sinceMs) }
    return { where: clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`, params }
  }
}

const REWORK_TOOLS: ReadonlySet<string> = new Set(['edit', 'write', 'pwsh', 'bash'])

/**
 * 返工次数：
 * - 失败后紧接着再调同一工具 → 每次 +1；
 * - 同类（edit/write/pwsh/bash）同名工具连续 ≥3 次 → 超出 2 次的部分各 +1。
 * 两条规则按调用位置去重，同一次调用不会重复计数。
 */
export function computeReworkCount(traces: readonly EpisodeToolTrace[]): number {
  const marked = new Set<number>()
  for (let i = 1; i < traces.length; i += 1) {
    const prev = traces[i - 1]!
    const cur = traces[i]!
    if (!prev.ok && prev.toolName === cur.toolName) marked.add(i)
  }
  let runStart = 0
  for (let i = 1; i <= traces.length; i += 1) {
    const same = i < traces.length && traces[i]!.toolName === traces[runStart]!.toolName
    if (same) continue
    const len = i - runStart
    if (len >= 3 && REWORK_TOOLS.has(traces[runStart]!.toolName)) {
      for (let k = runStart + 2; k < i; k += 1) marked.add(k)
    }
    runStart = i
  }
  return marked.size
}

/** 从工具错误文本抽 `FS_STALE_VERSION` 一类大写下划线错误码。 */
export function extractErrorCode(text: string): string | undefined {
  const m = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/.exec(text)
  return m === null ? undefined : m[1]
}

/** 剥离绝对路径、UUID、长 token/密钥与换行，生成 ≤120 字符的脱敏错误摘要。 */
export function sanitizeErrorSummary(raw: string): string {
  return raw
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, '<path>')
    .replace(/\/(?:Users|home|tmp|var|etc|opt|mnt|c)\/[^\s"'`]+/g, '<path>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b(?:sk-|key-|token=)[A-Za-z0-9._-]{8,}\b/gi, '<secret>')
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '<token>')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
}

export interface EpisodeRecorderDeps {
  ctx: { on(name: string, fn: (exec: unknown, next: () => unknown) => unknown): () => void }
  events?: { on(name: string, fn: (...args: unknown[]) => void): () => void }
  store: EpisodeStore
  modelProfileId: string
  /** 缺省 'private'。 */
  privacyTier?: EpisodePrivacyTier
  taskForSession?: (sessionId: string) => { id: string; title?: string; phase?: string } | undefined
  /** 用量 → 美元；缺省 0。 */
  priceUsd?: (usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }) => number
  /** 按会话路由精确计费（优先于 `priceUsd`）。 */
  priceForSession?: (sessionId: string, usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }) => number
  getInjectedAssetIds?: (sessionId: string) => readonly string[]
  /** true 时无绑定任务的回合也落盘（domain = 'unbound'）。默认 false。 */
  recordUnboundTurns?: boolean
  /** true 时无绑定任务但达到显著多步/出错门槛的回合落盘为 `private / unbound-work`。 */
  recordUnboundSignificantTurns?: boolean
  /** 显著无绑定回合的最少工具步数（默认 3）。 */
  significantMinToolCalls?: number
  now?: () => number
}

interface TurnState {
  startedAtMs: number
  traces: EpisodeToolTrace[]
  calls: Map<string, number>
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  costUsd: number
  errorCodes: Set<string>
}

export interface EpisodeRecorder {
  /** 当前回合已采集的切片（诊断/测试用）。 */
  snapshot(sessionId: string): { toolCalls: number; toolErrors: number; reworkCount: number } | undefined
  lastEpisodeId(sessionId: string): string | undefined
  /** 所有者 `/accept` / `/reject` / `/cancel` 裁决后，把该任务最新 `partial` episode 单调收敛为终态。 */
  finalizeTaskOutcome(taskId: string, verdict: EpisodeTerminalVerdict): EpisodeRecord | undefined
  dispose(): void
}

function sidOf(payload: unknown): string | undefined {
  const id = (payload as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

export function attachEpisodeRecorder(deps: EpisodeRecorderDeps): EpisodeRecorder {
  const now = deps.now ?? Date.now
  const tier = deps.privacyTier ?? 'private'
  const turns = new Map<string, TurnState>()
  const lastBySession = new Map<string, string>()
  const lastByTask = new Map<string, string>()

  const fresh = (): TurnState => ({
    startedAtMs: now(), traces: [], calls: new Map(), inputTokens: 0, outputTokens: 0,
    cacheReadTokens: 0, costUsd: 0, errorCodes: new Set(),
  })
  const stateOf = (sid: string): TurnState => {
    let s = turns.get(sid)
    if (s === undefined) { s = fresh(); turns.set(sid, s) }
    return s
  }

  const offExec = deps.ctx.on('tools/execute', (execution: unknown, next: () => unknown) => {
    try {
      const exec = execution as { callId?: unknown; agent?: { session?: { id?: string } } }
      const sid = exec.agent?.session?.id
      if (typeof sid === 'string' && sid !== '') stateOf(sid).calls.set(String(exec.callId), now())
    } catch { /* 观测失败不阻断工具 */ }
    return next()
  })

  const offResult = deps.events?.on('tools/result', ((execution: unknown, result: unknown) => {
    try {
      const exec = execution as { callId?: unknown; name?: unknown; agent?: { session?: { id?: string } } }
      const sid = exec.agent?.session?.id
      if (typeof sid !== 'string' || sid === '') return
      const st = stateOf(sid)
      const key = String(exec.callId)
      const started = st.calls.get(key) ?? now()
      st.calls.delete(key)
      const res = result as { isError?: boolean; content?: unknown } | undefined
      const name = String(exec.name ?? 'unknown')
      const isErr = isToolCallError(name, res)
      let errorCode: string | undefined
      let errorSummary: string | undefined
      if (isErr) {
        const text = Array.isArray(res?.content)
          ? (res!.content as Array<{ text?: unknown }>).map((b) => String(b?.text ?? '')).join(' ')
          : String(res?.content ?? '')
        errorCode = extractErrorCode(text.slice(0, 400))
        if (errorCode !== undefined) st.errorCodes.add(errorCode)
        const cleaned = sanitizeErrorSummary(text.slice(0, 400))
        if (cleaned !== '') errorSummary = cleaned
      }
      st.traces.push({
        seq: st.traces.length + 1,
        toolName: name,
        ok: !isErr,
        ...(errorCode === undefined ? {} : { errorCode }),
        ...(errorSummary === undefined ? {} : { errorSummary }),
        durationMs: Math.max(0, now() - started),
        ...(name === 'prts_subtask' ? { isSubtask: true } : {}),
      })
    } catch { /* 观测失败静默 */ }
  }) as never)

  const offUsage = deps.events?.on('agent/assistant-stream', ((payload: unknown) => {
    try {
      const p = payload as { frame?: { type?: string; chunk?: { type?: string; usage?: {
        inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } } } }
      const chunk = p.frame?.chunk
      if (p.frame?.type !== 'chunk' || chunk?.type !== 'usage' || chunk.usage === undefined) return
      const sid = sidOf(payload)
      if (sid === undefined) return
      const u = chunk.usage
      const st = stateOf(sid)
      st.inputTokens += u.inputTokens ?? 0
      st.outputTokens += u.outputTokens ?? 0
      st.cacheReadTokens += u.cacheReadTokens ?? 0
      const usageObj = {
        inputTokens: u.inputTokens ?? 0,
        outputTokens: u.outputTokens ?? 0,
        ...(u.cacheReadTokens === undefined ? {} : { cacheReadTokens: u.cacheReadTokens }),
        ...(u.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: u.cacheWriteTokens }),
      }
      if (deps.priceForSession !== undefined) {
        st.costUsd += deps.priceForSession(sid, usageObj)
      } else if (deps.priceUsd !== undefined) {
        st.costUsd += deps.priceUsd(usageObj)
      }
    } catch { /* 观测失败静默 */ }
  }) as never)

  const offClaim = deps.events?.on('agent/inbox/claimed', ((payload: unknown) => {
    const sid = sidOf(payload)
    if (sid !== undefined) turns.set(sid, fresh())
  }) as never)

  const offStop = deps.events?.on('agent/turn-stopping', ((payload: unknown) => {
    try {
      const sid = sidOf(payload)
      if (sid === undefined) return
      const st = turns.get(sid)
      turns.delete(sid)
      if (st === undefined) return
      const task = deps.taskForSession?.(sid)
      const errors = st.traces.filter((t) => !t.ok).length
      const minSigCalls = deps.significantMinToolCalls ?? 3
      const allowSignificantUnbound = deps.recordUnboundSignificantTurns === true
        && (st.traces.length >= minSigCalls || errors > 0)
      if (task === undefined && deps.recordUnboundTurns !== true && !allowSignificantUnbound) return
      if (st.traces.length === 0 && task === undefined) return
      const phase = task?.phase
      const verdict: EpisodeOutcomeVerdict = phase === 'done'
        ? 'pass'
        : phase === 'failed' ? 'fail' : phase === 'cancelled' ? 'cancelled' : 'partial'
      const prev = task === undefined ? undefined : lastByTask.get(task.id)
      const rec = deps.store.record({
        sessionId: sid,
        ...(task === undefined ? {} : { taskId: task.id }),
        domain: task === undefined ? (allowSignificantUnbound ? 'unbound-work' : 'unbound') : 'task',
        structuralTags: extractStructuralQueryTags('', task, [...st.errorCodes]),
        privacyTier: tier,
        ...(prev === undefined ? {} : { supersedesEpisodeId: prev }),
        modelProfileId: deps.modelProfileId,
        outcomeVerdict: verdict,
        failureSignatures: [...st.errorCodes],
        wallMs: Math.max(0, now() - st.startedAtMs),
        promptTokens: st.inputTokens,
        completionTokens: st.outputTokens,
        cacheReadTokens: st.cacheReadTokens,
        costUsd: st.costUsd,
        toolCalls: st.traces.length,
        toolErrors: errors,
        reworkCount: computeReworkCount(st.traces),
        injectedAssetIds: [...(deps.getInjectedAssetIds?.(sid) ?? [])],
        toolTraces: st.traces,
        transcriptRef: `session:${sid}`,
      })
      lastBySession.set(sid, rec.episodeId)
      if (task !== undefined) lastByTask.set(task.id, rec.episodeId)
    } catch (error) {
      console.error(`[prts] episode record failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }) as never)

  return {
    snapshot(sessionId: string) {
      const st = turns.get(sessionId)
      if (st === undefined) return undefined
      return {
        toolCalls: st.traces.length,
        toolErrors: st.traces.filter((t) => !t.ok).length,
        reworkCount: computeReworkCount(st.traces),
      }
    },
    lastEpisodeId: (sessionId: string) => lastBySession.get(sessionId),
    finalizeTaskOutcome(taskId: string, verdict: EpisodeTerminalVerdict): EpisodeRecord | undefined {
      try {
        return deps.store.finalizeLatestForTask(taskId, verdict)
      } catch (error) {
        console.error(`[prts] episode finalize failed: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    },
    dispose() {
      offExec()
      offResult?.()
      offUsage?.()
      offClaim?.()
      offStop?.()
      turns.clear()
    },
  }
}
