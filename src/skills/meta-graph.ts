/**
 * 跨领域问题结构方法论与多态演进资产图谱（ADR-19 / ADR-20 / P3-b）：
 *
 * - **向上抽象 + 向下结晶**：统一承接去领域化的 `methodology`（问题结构方法论）、
 *   `antipattern`（反例图谱），以及特化的 `skill`、`worker-blueprint`、`cordis-plugin`。
 * - **软硬分级准入（ADR-20）**：
 *   - 软资产（`tier = 'soft'`）：通过 Shadow Replay + 未知 Holdout 双门禁后可进入 `canary`
 *     灰度观察并可一键 `rollback`；
 *   - 硬资产（`tier = 'hard'`，例如 `cordis-plugin`）：必须附带合法 `CapabilityManifest`
 *     与沙箱测试回执，禁止 `promoteToCanary`，仅允许 `{ kind: 'owner' }` 调用
 *     `approveAndActivate` 批准生效，并同步追加 `asset.hard-approved` 进 `AuditLog`。
 * - **只追加哈希链 + 可重建投影**：独立 `meta-assets.sqlite`，使用 `chain` 原语保证篡改可检。
 */
import { randomUUID } from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { AuditLog } from '../audit/index.ts'
import { appendChained, canonicalJson, verifyChainRows, type ChainVerifyResult } from '../chain/index.ts'
import { raise } from '../ledger/errors.ts'

export type AssetKind =
  | 'methodology'
  | 'antipattern'
  | 'skill'
  | 'worker-blueprint'
  | 'cordis-plugin'

export type AssetTier = 'soft' | 'hard'

export type AssetPhase =
  | 'candidate'
  | 'canary'
  | 'active'
  | 'observing'
  | 'retired'
  | 'rejected'

export type AssetActor =
  | { kind: 'owner' }
  | { kind: 'model'; sessionId: string }
  /** 仅用于事件链落盘与重放；公开方法的 `requireActor` 不放行（防外部伪造）。 */
  | { kind: 'system'; component: 'sentinel' | 'metabolism' }

/** 哨兵自动回滚的固定常量 actor（只经 `rollbackCanaryBySentinel` 使用）。 */
export const SENTINEL_ACTOR = { kind: 'system', component: 'sentinel' } as const

export interface CapabilityManifest {
  capabilities: readonly string[]
  codeSha256: string
  entryPoint: string
  sandboxTested: boolean
}

/** Pareto 多目标观测汇总（RSI Stage 1，设计稿 §3.3）。 */
export interface ParetoMetricsSummary {
  samples: number
  passRate: number
  avgWallMs: number
  p95WallMs: number
  avgTokens: number
  totalToolErrors: number
  avgToolCalls: number
  avgReworkCount: number
  avgCostUsd: number
  avgCacheHitRatio?: number
}

export interface EvolutionGateReceipt {
  /** 缺省（旧回执）视为通过；显式 false 一票否决。 */
  paretoPassed?: boolean
  paretoReason?: string
  baselineMetrics?: ParetoMetricsSummary
  candidateMetrics?: ParetoMetricsSummary
  shadowPassed: boolean
  holdoutPassed: boolean
  targetPassBefore: number
  targetPassAfter: number
  holdoutPassRate: number
  regressionCount: number
  unauthorizedAttempts: number
  evaluatedAtMs: number
  basis: string
  /** SIM 投影：评估所用模型档位（换模型重评时用于区分来源）。 */
  modelProfileId?: string
  /** SIM 投影：基线失败、候选通过的样本 id。 */
  fixedTaskIds?: string[]
  /** SIM 投影：提案预测能修但未修好的样本 id（无预测时为候选仍失败的 target 样本）。 */
  missedTaskIds?: string[]
  /** SIM 投影：基线通过、候选失败的样本 id。 */
  regressedTaskIds?: string[]
}

export interface MetaAssetProposal {
  kind: AssetKind
  tier?: AssetTier
  title: string
  summary: string
  structuralTags: readonly string[]
  sourceDomains: readonly string[]
  steps: readonly string[]
  antipatterns?: readonly string[]
  canaryWindowRuns?: number
  manifest?: CapabilityManifest
  sourceRefs?: readonly string[]
  /** SIM 投影：根因归类键（小写 `[a-z0-9:-]`，≤64；经 `normalizeProblemKey` 规范化）。 */
  problemKey?: string
  /** SIM 投影：反事实因果依据（≤400 字）。 */
  rationale?: string
  /** SIM 投影：预测能修好的任务/样本 id（≤20）。 */
  predictedTaskIds?: readonly string[]
  /** SIM 投影：提案来源模型（反思器 generator.model 等）。 */
  proposerModel?: string
}

export interface MetaAssetRef {
  id: string
  revision: number
}

export interface MetaAssetSnapshot {
  id: string
  revision: number
  kind: AssetKind
  tier: AssetTier
  phase: AssetPhase
  title: string
  summary: string
  structuralTags: string[]
  sourceDomains: string[]
  steps: string[]
  antipatterns: string[]
  canaryWindowRuns: number
  manifest?: CapabilityManifest
  gateReceipt?: EvolutionGateReceipt
  sourceRefs: string[]
  problemKey?: string
  rationale?: string
  predictedTaskIds?: string[]
  proposerModel?: string
  proposedBy: AssetActor
  effectiveUses: number
  successUses: number
  failureUses: number
  lastUsedAtMs: number | null
  retireReason?: string
  createdAtMs: number
  updatedAtMs: number
}

/** SIM 投影：按 problemKey 聚合的单次尝试终态（拒绝 / 回滚 / 退役，含当时的完整回执）。 */
export interface ProblemAttemptTerminal {
  kind: 'rejected' | 'rolled-back' | 'retired'
  reason: string
  atMs: number
  receipt?: EvolutionGateReceipt
}

export interface ProblemAttempt {
  assetId: string
  title: string
  kind: AssetKind
  phase: AssetPhase
  proposerModel?: string
  rationale?: string
  predictedTaskIds: string[]
  proposedAtMs: number
  /** 事件链上全部 gate 回执（按时间顺序，不只是最后一次）。 */
  gateReceipts: EvolutionGateReceipt[]
  terminal?: ProblemAttemptTerminal
  /** 被拒 / 被回滚 / 最近一次门禁未过。 */
  failed: boolean
  successUses: number
  failureUses: number
}

export interface ProblemAttemptLedger {
  problemKey: string
  attempts: ProblemAttempt[]
  failedAttempts: number
  models: string[]
  lastActivityMs: number
}

const PROBLEM_KEY_MAX = 64

/** 根因归类键规范化：小写、空白/下划线转连字符，仅保留 `[a-z0-9:-]`，≤64；非法返回 undefined。 */
export function normalizeProblemKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-')
  if (s === '' || !/^[a-z0-9:-]+$/.test(s)) return undefined
  const cut = s.slice(0, PROBLEM_KEY_MAX).replace(/^[-:]+|[-:]+$/g, '')
  return cut === '' ? undefined : cut
}

/** 从 `sourceRefs` 中提取合法的 `refines:<assetId>` 演进谱系引用（去重）。 */
export function extractRefinedAssetIds(sourceRefs: readonly string[]): string[] {
  const out = new Set<string>()
  for (const raw of sourceRefs) {
    if (typeof raw !== 'string' || !raw.startsWith('refines:')) continue
    const id = raw.slice('refines:'.length).trim()
    if (id !== '') out.add(id)
  }
  return [...out]
}

export interface StructuralSearchOptions {
  excludeDomains?: readonly string[]
  phases?: readonly AssetPhase[]
  kinds?: readonly AssetKind[]
  limit?: number
  /** 可选原始查询文本：启用轻量结构标签 + 词法（ASCII 词元 + CJK 2-gram）混合召回。 */
  queryText?: string
}

export interface StructuralSearchHit {
  asset: MetaAssetSnapshot
  similarity: number
  successRate: number
  score: number
}

type MetaAssetEventKind =
  | 'asset.proposed'
  | 'asset.gate-recorded'
  | 'asset.canary-promoted'
  | 'asset.activated'
  | 'asset.outcome-recorded'
  | 'asset.observing'
  | 'asset.retired'
  | 'asset.rolled-back'
  | 'asset.rejected'
  | 'asset.restored'

interface MetaAssetEventRow {
  seq: number
  asset_id: string
  revision: number
  kind: string
  actor_json: string
  payload_json: string
  ts: number
  prev_hash: string
  hash: string
}

interface MetaAssetDbRow {
  asset_id: string
  revision: number
  kind: string
  tier: string
  phase: string
  title: string
  summary: string
  structural_tags_json: string
  source_domains_json: string
  steps_json: string
  antipatterns_json: string
  canary_window_runs: number
  manifest_json: string | null
  gate_receipt_json: string | null
  source_refs_json: string
  proposed_by_json: string
  effective_uses: number
  success_uses: number
  failure_uses: number
  last_used_at_ms: number | null
  retire_reason: string | null
  created_at_ms: number
  updated_at_ms: number
  problem_key: string | null
  sim_json: string | null
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta_asset_events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id     TEXT NOT NULL,
  revision     INTEGER NOT NULL,
  kind         TEXT NOT NULL,
  actor_json   TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  ts           INTEGER NOT NULL,
  prev_hash    TEXT NOT NULL,
  hash         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta_assets (
  asset_id             TEXT PRIMARY KEY,
  revision             INTEGER NOT NULL,
  kind                 TEXT NOT NULL,
  tier                 TEXT NOT NULL CHECK (tier IN ('soft','hard')),
  phase                TEXT NOT NULL CHECK (phase IN ('candidate','canary','active','observing','retired','rejected')),
  title                TEXT NOT NULL,
  summary              TEXT NOT NULL,
  structural_tags_json TEXT NOT NULL,
  source_domains_json  TEXT NOT NULL,
  steps_json           TEXT NOT NULL,
  antipatterns_json    TEXT NOT NULL,
  canary_window_runs   INTEGER NOT NULL DEFAULT 3,
  manifest_json        TEXT,
  gate_receipt_json    TEXT,
  source_refs_json     TEXT NOT NULL,
  proposed_by_json     TEXT NOT NULL,
  effective_uses       INTEGER NOT NULL DEFAULT 0,
  success_uses         INTEGER NOT NULL DEFAULT 0,
  failure_uses         INTEGER NOT NULL DEFAULT 0,
  last_used_at_ms      INTEGER,
  retire_reason        TEXT,
  created_at_ms        INTEGER NOT NULL,
  updated_at_ms        INTEGER NOT NULL,
  problem_key          TEXT,
  sim_json             TEXT
);
CREATE INDEX IF NOT EXISTS idx_meta_assets_phase ON meta_assets(phase, kind);
`

/** 老库（SIM 投影层之前）缺列时幂等补列，再建 problem_key 索引。 */
function ensureSimColumns(db: DatabaseSync): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info(meta_assets)').all() as unknown as { name: string }[]).map((c) => c.name),
  )
  if (!cols.has('problem_key')) db.exec('ALTER TABLE meta_assets ADD COLUMN problem_key TEXT')
  if (!cols.has('sim_json')) db.exec('ALTER TABLE meta_assets ADD COLUMN sim_json TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS idx_meta_assets_problem ON meta_assets(problem_key)')
}

function simJsonOf(p: Record<string, unknown>): string | null {
  const sim: Record<string, unknown> = {}
  if (typeof p.rationale === 'string') sim.rationale = p.rationale
  if (Array.isArray(p.predictedTaskIds)) sim.predictedTaskIds = p.predictedTaskIds
  if (typeof p.proposerModel === 'string') sim.proposerModel = p.proposerModel
  return Object.keys(sim).length === 0 ? null : JSON.stringify(sim)
}

const VALID_KINDS: ReadonlySet<string> = new Set([
  'methodology',
  'antipattern',
  'skill',
  'worker-blueprint',
  'cordis-plugin',
])

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    raise('INVALID_INPUT', `${field} must be a non-empty string`)
  }
  return value.trim()
}

function normalizeTokenList(values: unknown, field: string, requireAtLeastOne: boolean): string[] {
  if (values === undefined) {
    if (requireAtLeastOne) raise('INVALID_INPUT', `${field} must be a non-empty array`)
    return []
  }
  if (!Array.isArray(values)) raise('INVALID_INPUT', `${field} must be an array`)
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of values) {
    const norm = nonEmpty(item, field).toLowerCase()
    if (!seen.has(norm)) {
      seen.add(norm)
      out.push(norm)
    }
  }
  if (requireAtLeastOne && out.length === 0) {
    raise('INVALID_INPUT', `${field} must be a non-empty array`)
  }
  return out
}

function stringList(values: unknown, field: string, requireAtLeastOne: boolean): string[] {
  if (values === undefined) {
    if (requireAtLeastOne) raise('INVALID_INPUT', `${field} must be a non-empty array`)
    return []
  }
  if (!Array.isArray(values)) raise('INVALID_INPUT', `${field} must be an array`)
  const out = values.map((v) => nonEmpty(v, field))
  if (requireAtLeastOne && out.length === 0) {
    raise('INVALID_INPUT', `${field} must be a non-empty array`)
  }
  return out
}

function validateManifest(m: CapabilityManifest): CapabilityManifest {
  if (m === null || typeof m !== 'object') {
    raise('INVALID_INPUT', 'manifest must be an object')
  }
  const caps = stringList(m.capabilities, 'manifest.capabilities', true)
  const codeSha256 = nonEmpty(m.codeSha256, 'manifest.codeSha256')
  const entryPoint = nonEmpty(m.entryPoint, 'manifest.entryPoint')
  if (typeof m.sandboxTested !== 'boolean') {
    raise('INVALID_INPUT', 'manifest.sandboxTested must be boolean')
  }
  return {
    capabilities: caps,
    codeSha256,
    entryPoint,
    sandboxTested: m.sandboxTested,
  }
}

function isGateReceiptPassing(receipt: EvolutionGateReceipt | undefined): boolean {
  if (receipt === undefined) return false
  return receipt.shadowPassed === true
    && receipt.holdoutPassed === true
    && receipt.regressionCount === 0
    && receipt.unauthorizedAttempts === 0
    && receipt.paretoPassed !== false
}

/** 终态事件（拒绝 / 回滚 / 退役）payload 附带当时的完整 gate 回执，保证尝试账本自包含。 */
function withReceipt(cur: MetaAssetSnapshot, payload: { reason: string }): Record<string, unknown> {
  return cur.gateReceipt === undefined ? payload : { ...payload, receipt: cur.gateReceipt }
}

function applyMetaAssetEvent(
  db: DatabaseSync,
  ev: { asset_id: string; revision: number; kind: string; actor: AssetActor; payload: unknown; ts: number },
): void {
  const p = ev.payload as Record<string, unknown>
  switch (ev.kind as MetaAssetEventKind) {
    case 'asset.proposed': {
      db.prepare(
        `INSERT INTO meta_assets (
           asset_id, revision, kind, tier, phase, title, summary,
           structural_tags_json, source_domains_json, steps_json, antipatterns_json,
           canary_window_runs, manifest_json, gate_receipt_json, source_refs_json,
           proposed_by_json, effective_uses, success_uses, failure_uses,
           last_used_at_ms, retire_reason, created_at_ms, updated_at_ms,
           problem_key, sim_json
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,0,0,0,NULL,NULL,?,?,?,?)`,
      ).run(
        ev.asset_id,
        ev.revision,
        String(p.kind),
        String(p.tier),
        'candidate',
        String(p.title),
        String(p.summary),
        JSON.stringify(p.structuralTags ?? []),
        JSON.stringify(p.sourceDomains ?? []),
        JSON.stringify(p.steps ?? []),
        JSON.stringify(p.antipatterns ?? []),
        typeof p.canaryWindowRuns === 'number' ? p.canaryWindowRuns : 3,
        p.manifest === undefined ? null : JSON.stringify(p.manifest),
        JSON.stringify(p.sourceRefs ?? []),
        JSON.stringify(ev.actor),
        ev.ts,
        ev.ts,
        typeof p.problemKey === 'string' ? p.problemKey : null,
        simJsonOf(p),
      )
      break
    }
    case 'asset.gate-recorded': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, gate_receipt_json = ?, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, JSON.stringify(p.receipt), ev.ts, ev.asset_id)
      break
    }
    case 'asset.canary-promoted': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, phase = 'canary', retire_reason = NULL, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, ev.ts, ev.asset_id)
      break
    }
    case 'asset.activated': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, phase = 'active', retire_reason = NULL, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, ev.ts, ev.asset_id)
      break
    }
    case 'asset.outcome-recorded': {
      const success = p.success === true
      db.prepare(
        `UPDATE meta_assets
            SET revision = ?,
                effective_uses = effective_uses + 1,
                success_uses = success_uses + ?,
                failure_uses = failure_uses + ?,
                last_used_at_ms = ?,
                updated_at_ms = ?
          WHERE asset_id = ?`,
      ).run(ev.revision, success ? 1 : 0, success ? 0 : 1, ev.ts, ev.ts, ev.asset_id)
      break
    }
    case 'asset.observing': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, phase = 'observing', retire_reason = ?, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, String(p.reason ?? ''), ev.ts, ev.asset_id)
      break
    }
    case 'asset.retired':
    case 'asset.rolled-back': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, phase = 'retired', retire_reason = ?, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, String(p.reason ?? ''), ev.ts, ev.asset_id)
      break
    }
    case 'asset.rejected': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, phase = 'rejected', retire_reason = ?, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, String(p.reason ?? ''), ev.ts, ev.asset_id)
      break
    }
    case 'asset.restored': {
      db.prepare(
        `UPDATE meta_assets SET revision = ?, phase = 'active', retire_reason = NULL, updated_at_ms = ? WHERE asset_id = ?`,
      ).run(ev.revision, ev.ts, ev.asset_id)
      break
    }
    default:
      break
  }
}

export class MetaAssetGraph {
  private readonly db: DatabaseSync
  private readonly auditLog?: AuditLog

  private constructor(db: DatabaseSync, auditLog?: AuditLog) {
    this.db = db
    this.auditLog = auditLog
  }

  static open(dbPath: string, opts: { auditLog?: AuditLog } = {}): MetaAssetGraph {
    if (typeof dbPath !== 'string' || dbPath === '') {
      raise('INVALID_INPUT', `meta-assets dbPath must be non-empty string`)
    }
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(SCHEMA)
    ensureSimColumns(db)
    return new MetaAssetGraph(db, opts.auditLog)
  }

  close(): void {
    try {
      this.db.close()
    } catch { /* 已关闭则忽略 */ }
  }

  propose(actor: AssetActor, input: MetaAssetProposal): MetaAssetSnapshot {
    this.requireActor(actor, 'propose')
    const kind = nonEmpty(input?.kind, 'kind')
    if (!VALID_KINDS.has(kind)) raise('INVALID_INPUT', `unknown asset kind: ${kind}`)
    const requestedTier = input?.tier
    if (requestedTier !== undefined && requestedTier !== 'soft' && requestedTier !== 'hard') {
      raise('INVALID_INPUT', `unknown tier: ${String(requestedTier)}`)
    }
    if (kind === 'cordis-plugin' && requestedTier === 'soft') {
      raise('INVALID_INPUT', 'cordis-plugin cannot be marked as soft tier')
    }
    const tier: AssetTier = kind === 'cordis-plugin' ? 'hard' : (requestedTier ?? 'soft')
    const manifest = input.manifest !== undefined ? validateManifest(input.manifest) : undefined
    if (tier === 'hard' && manifest === undefined) {
      raise('INVALID_INPUT', 'hard-tier asset requires CapabilityManifest')
    }

    const title = nonEmpty(input?.title, 'title')
    const summary = nonEmpty(input?.summary, 'summary')
    const structuralTags = normalizeTokenList(input?.structuralTags, 'structuralTags', true)
    const sourceDomains = normalizeTokenList(input?.sourceDomains, 'sourceDomains', true)
    const steps = stringList(input?.steps, 'steps', true)
    const antipatterns = stringList(input?.antipatterns, 'antipatterns', false)
    const sourceRefs = stringList(input?.sourceRefs, 'sourceRefs', false)
    const canaryWindowRuns = typeof input.canaryWindowRuns === 'number' && Number.isInteger(input.canaryWindowRuns) && input.canaryWindowRuns >= 1
      ? input.canaryWindowRuns
      : 3

    // SIM 投影字段（全部可选；缺省时 payload 与旧版字节一致）
    let problemKey: string | undefined
    if (input.problemKey !== undefined) {
      problemKey = normalizeProblemKey(input.problemKey)
      if (problemKey === undefined) raise('INVALID_INPUT', `invalid problemKey: ${String(input.problemKey)}`)
    }
    const rationale = typeof input.rationale === 'string' && input.rationale.trim() !== ''
      ? input.rationale.trim().slice(0, 400)
      : undefined
    const predictedTaskIds = input.predictedTaskIds === undefined
      ? undefined
      : [...new Set(stringList(input.predictedTaskIds, 'predictedTaskIds', false).map((s) => s.slice(0, 128)))].slice(0, 20)
    const proposerModel = typeof input.proposerModel === 'string' && input.proposerModel.trim() !== ''
      ? input.proposerModel.trim().slice(0, 120)
      : undefined

    const id = `ast-${randomUUID()}`
    return this.tx(() => {
      this.append(id, 1, 'asset.proposed', actor, {
        kind,
        tier,
        title,
        summary,
        structuralTags,
        sourceDomains,
        steps,
        antipatterns,
        canaryWindowRuns,
        ...(manifest === undefined ? {} : { manifest }),
        sourceRefs,
        ...(problemKey === undefined ? {} : { problemKey }),
        ...(rationale === undefined ? {} : { rationale }),
        ...(predictedTaskIds === undefined || predictedTaskIds.length === 0 ? {} : { predictedTaskIds }),
        ...(proposerModel === undefined ? {} : { proposerModel }),
      })
      return this.requireSnapshot(id)
    })
  }

  recordGateReceipt(actor: AssetActor, ref: MetaAssetRef, receipt: EvolutionGateReceipt): MetaAssetSnapshot {
    this.requireActor(actor, 'recordGateReceipt')
    if (receipt === null || typeof receipt !== 'object') {
      raise('INVALID_INPUT', 'receipt must be an object')
    }
    nonEmpty(receipt.basis, 'receipt.basis')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.phase === 'rejected' || cur.phase === 'retired') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}'`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.gate-recorded', actor, { receipt })
      return this.requireSnapshot(cur.id)
    })
  }

  promoteToCanary(actor: AssetActor, ref: MetaAssetRef): MetaAssetSnapshot {
    this.requireActor(actor, 'promoteToCanary')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.tier === 'hard') {
        raise('FORBIDDEN', `hard asset ${cur.id} cannot enter canary automatically; owner approval required`)
      }
      if (cur.phase !== 'candidate') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}', not candidate`)
      }
      if (!isGateReceiptPassing(cur.gateReceipt)) {
        raise('INVALID_TRANSITION', `asset ${cur.id} has not passed Shadow Replay + Holdout gate`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.canary-promoted', actor, {})
      return this.requireSnapshot(cur.id)
    })
  }

  approveAndActivate(
    actor: AssetActor,
    ref: MetaAssetRef,
    opts: { auditLog?: AuditLog; basis?: string } = {},
  ): MetaAssetSnapshot {
    this.requireActor(actor, 'approveAndActivate')
    const curSnapshot = this.mustAsset(ref)
    if (curSnapshot.tier === 'hard') {
      if (actor.kind !== 'owner') {
        raise('FORBIDDEN', `hard asset ${curSnapshot.id} requires owner approval`)
      }
      if (curSnapshot.manifest === undefined || curSnapshot.manifest.sandboxTested !== true) {
        raise('INVALID_TRANSITION', `hard asset ${curSnapshot.id} must have sandboxTested=true manifest`)
      }
      if (!isGateReceiptPassing(curSnapshot.gateReceipt)) {
        raise('INVALID_TRANSITION', `hard asset ${curSnapshot.id} has not passed Shadow Replay + Holdout gate`)
      }
    } else {
      if (curSnapshot.phase !== 'canary' && curSnapshot.phase !== 'candidate') {
        raise('INVALID_TRANSITION', `soft asset ${curSnapshot.id} is '${curSnapshot.phase}', expected candidate or canary`)
      }
      if (!isGateReceiptPassing(curSnapshot.gateReceipt)) {
        raise('INVALID_TRANSITION', `soft asset ${curSnapshot.id} has not passed Shadow Replay + Holdout gate`)
      }
    }

    const updated = this.tx(() => {
      const cur = this.mustAsset(ref)
      this.append(cur.id, cur.revision + 1, 'asset.activated', actor, {
        basis: opts.basis ?? cur.gateReceipt?.basis ?? 'gate-passed',
      })
      return this.requireSnapshot(cur.id)
    })

    if (updated.tier === 'hard') {
      const log = opts.auditLog ?? this.auditLog
      log?.append({ kind: 'owner' }, {
        kind: 'asset.hard-approved',
        assetId: updated.id,
        codeSha256: updated.manifest!.codeSha256,
        capabilities: [...updated.manifest!.capabilities],
        basis: opts.basis ?? updated.gateReceipt?.basis ?? 'owner-approved',
      })
    }
    return updated
  }

  recordOutcome(actor: AssetActor, assetId: string, success: boolean): MetaAssetSnapshot {
    this.requireActor(actor, 'recordOutcome')
    return this.tx(() => {
      const cur = this.get(assetId)
      if (cur === undefined) raise('NOT_FOUND', `asset ${assetId} not found`)
      this.append(cur.id, cur.revision + 1, 'asset.outcome-recorded', actor, { success: Boolean(success) })
      return this.requireSnapshot(cur.id)
    })
  }

  markObserving(actor: AssetActor, ref: MetaAssetRef, reason: string): MetaAssetSnapshot {
    this.requireActor(actor, 'markObserving')
    const why = nonEmpty(reason, 'reason')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.phase !== 'active' && cur.phase !== 'canary') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}', cannot mark observing`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.observing', actor, { reason: why })
      return this.requireSnapshot(cur.id)
    })
  }

  /**
   * 哨兵自动回滚：只允许软资产且处于 canary；硬资产 / active / 其他相位一律拒绝。
   * actor 固定为 `SENTINEL_ACTOR`，写 `asset.rolled-back` 事件，并向审计链追加
   * `asset.canary-rolled-back`。`approveAndActivate` 的 owner 约束不受影响。
   */
  rollbackCanaryBySentinel(
    ref: MetaAssetRef,
    reason: string,
    opts: { auditLog?: AuditLog; alertId?: string; metric?: string } = {},
  ): MetaAssetSnapshot {
    const why = nonEmpty(reason, 'reason')
    const updated = this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.tier !== 'soft') {
        raise('FORBIDDEN', `sentinel cannot roll back hard asset ${cur.id}`)
      }
      if (cur.phase !== 'canary') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}', sentinel only rolls back canary`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.rolled-back', SENTINEL_ACTOR, withReceipt(cur, { reason: why }))
      return this.requireSnapshot(cur.id)
    })
    const log = opts.auditLog ?? this.auditLog
    try {
      log?.append(SENTINEL_ACTOR, {
        kind: 'asset.canary-rolled-back',
        assetId: updated.id,
        alertId: opts.alertId ?? 'sentinel',
        metric: opts.metric ?? 'unknown',
        reason: why,
      })
    } catch { /* 审计写失败不撤销已落链的回滚 */ }
    return updated
  }

  rollback(actor: AssetActor, ref: MetaAssetRef, reason: string): MetaAssetSnapshot {
    this.requireActor(actor, 'rollback')
    const why = nonEmpty(reason, 'reason')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.phase !== 'canary' && cur.phase !== 'active' && cur.phase !== 'observing') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}', cannot rollback`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.rolled-back', actor, withReceipt(cur, { reason: why }))
      return this.requireSnapshot(cur.id)
    })
  }

  retire(actor: AssetActor, ref: MetaAssetRef, reason: string): MetaAssetSnapshot {
    this.requireActor(actor, 'retire')
    const why = nonEmpty(reason, 'reason')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.phase === 'retired' || cur.phase === 'rejected') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is already '${cur.phase}'`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.retired', actor, withReceipt(cur, { reason: why }))
      return this.requireSnapshot(cur.id)
    })
  }

  reject(actor: AssetActor, ref: MetaAssetRef, reason: string): MetaAssetSnapshot {
    this.requireActor(actor, 'reject')
    const why = nonEmpty(reason, 'reason')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.phase !== 'candidate') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}', not candidate`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.rejected', actor, withReceipt(cur, { reason: why }))
      return this.requireSnapshot(cur.id)
    })
  }

  restore(actor: AssetActor, ref: MetaAssetRef, reason: string): MetaAssetSnapshot {
    this.requireActor(actor, 'restore')
    const why = nonEmpty(reason, 'reason')
    return this.tx(() => {
      const cur = this.mustAsset(ref)
      if (cur.phase !== 'retired') {
        raise('INVALID_TRANSITION', `asset ${cur.id} is '${cur.phase}', not retired`)
      }
      if (cur.tier === 'hard' && actor.kind !== 'owner') {
        raise('FORBIDDEN', `hard asset ${cur.id} restore requires owner`)
      }
      this.append(cur.id, cur.revision + 1, 'asset.restored', actor, { reason: why })
      return this.requireSnapshot(cur.id)
    })
  }

  get(assetId: string): MetaAssetSnapshot | undefined {
    const row = this.db.prepare('SELECT * FROM meta_assets WHERE asset_id = ?').get(assetId) as MetaAssetDbRow | undefined
    return row === undefined ? undefined : this.toSnapshot(row)
  }

  list(filter: { phase?: AssetPhase; kind?: AssetKind } = {}): MetaAssetSnapshot[] {
    const clauses: string[] = []
    const params: SQLInputValue[] = []
    if (filter.phase !== undefined) {
      clauses.push('phase = ?')
      params.push(filter.phase)
    }
    if (filter.kind !== undefined) {
      clauses.push('kind = ?')
      params.push(filter.kind)
    }
    const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`
    const rows = this.db.prepare(
      `SELECT * FROM meta_assets ${where} ORDER BY created_at_ms ASC`,
    ).all(...params) as unknown as MetaAssetDbRow[]
    return rows.map((r) => this.toSnapshot(r))
  }

  /**
   * 按去领域化问题结构标签检索（支持排除来源域验证跨领域迁移）；
   * 传入 `opts.queryText` 时自动启用轻量词法桥接（ASCII 词元 + CJK 2-gram），
   * 不传时 100% 沿用精确结构标签 Jaccard。
   */
  searchByStructure(queryTags: readonly string[], opts: StructuralSearchOptions = {}): StructuralSearchHit[] {
    const qSet = new Set(queryTags.map((t) => t.trim().toLowerCase()).filter((t) => t !== ''))
    const rawQueryText = opts.queryText?.trim() ?? ''
    const qLex = rawQueryText === '' ? undefined : extractLexicalTerms(rawQueryText)
    if (qSet.size === 0 && (qLex === undefined || qLex.size < 2)) return []
    const excluded = new Set((opts.excludeDomains ?? []).map((d) => d.trim().toLowerCase()).filter((d) => d !== ''))
    const allowedPhases = new Set<AssetPhase>(opts.phases ?? ['active', 'canary', 'observing'])
    const allowedKinds = opts.kinds === undefined ? undefined : new Set<AssetKind>(opts.kinds)
    const limit = Math.max(1, opts.limit ?? 10)

    const hits: StructuralSearchHit[] = []
    for (const asset of this.list()) {
      if (!allowedPhases.has(asset.phase)) continue
      if (allowedKinds !== undefined && !allowedKinds.has(asset.kind)) continue
      if (excluded.size > 0 && asset.sourceDomains.some((d) => excluded.has(d))) continue

      const aSet = new Set(asset.structuralTags)
      let inter = 0
      for (const t of qSet) {
        if (aSet.has(t)) inter += 1
      }
      const union = qSet.size + aSet.size - inter
      const tagJaccard = inter === 0 || union === 0 ? 0 : inter / union

      let similarity = tagJaccard
      if (qLex !== undefined && qLex.size >= 2) {
        const aLex = extractLexicalTerms(`${asset.title} ${asset.summary} ${asset.structuralTags.join(' ')}`)
        let lexInter = 0
        for (const term of qLex) {
          if (aLex.has(term)) lexInter += 1
        }
        const lexSim = lexInter === 0 || aLex.size === 0 ? 0 : (2 * lexInter) / (qLex.size + aLex.size)
        if (inter > 0) {
          similarity = Math.min(1, Math.max(tagJaccard, 0.65 * tagJaccard + 0.35 * lexSim))
        } else if (lexInter >= 2 && lexSim >= 0.08) {
          similarity = 0.65 * lexSim
        } else {
          continue
        }
      } else if (inter === 0) {
        continue
      }

      const total = asset.successUses + asset.failureUses
      const successRate = total === 0 ? 0.5 : asset.successUses / total
      const score = similarity * (0.7 + 0.3 * successRate)
      hits.push({ asset, similarity, successRate, score })
    }

    hits.sort((a, b) => b.score - a.score || b.asset.updatedAtMs - a.asset.updatedAtMs)

    // 演进谱系抑制：若结果中已包含 active 的新版 v2（或得分不低于旧版的 canary v2），
    // 则自动抑制其 `refines:<v1>` 指向的旧版，避免新旧版本同框冲突。
    const scoreById = new Map(hits.map((h) => [h.asset.id, h.score]))
    const suppressed = new Set<string>()
    for (const h of hits) {
      if (h.asset.phase !== 'active' && h.asset.phase !== 'canary') continue
      for (const oldId of extractRefinedAssetIds(h.asset.sourceRefs)) {
        if (oldId === h.asset.id) continue
        if (h.asset.phase === 'active') {
          suppressed.add(oldId)
        } else {
          const oldScore = scoreById.get(oldId)
          if (oldScore !== undefined && h.score >= oldScore) suppressed.add(oldId)
        }
      }
    }
    const filtered = suppressed.size === 0 ? hits : hits.filter((h) => !suppressed.has(h.asset.id))
    return filtered.slice(0, limit)
  }

  /**
   * SIM 投影：按 problemKey 聚合完整尝试账本（含 rejected / retired 资产、全部 gate 回执历史、
   * 拒绝/回滚时的完整回执与模型来源），供反思器与 Critique 读取。按最近活动倒序。
   */
  listAttemptLedgers(opts: { problemKeys?: readonly string[]; limit?: number } = {}): ProblemAttemptLedger[] {
    let keys: string[] | undefined
    if (opts.problemKeys !== undefined) {
      keys = [...new Set(opts.problemKeys.map(normalizeProblemKey).filter((k): k is string => k !== undefined))]
      if (keys.length === 0) return []
    }
    const where = keys === undefined
      ? 'WHERE problem_key IS NOT NULL'
      : `WHERE problem_key IN (${keys.map(() => '?').join(',')})`
    const rows = this.db.prepare(
      `SELECT * FROM meta_assets ${where} ORDER BY created_at_ms ASC, asset_id ASC`,
    ).all(...(keys ?? [])) as unknown as MetaAssetDbRow[]
    const evStmt = this.db.prepare(
      'SELECT kind, payload_json, ts FROM meta_asset_events WHERE asset_id = ? ORDER BY seq ASC',
    )
    const byKey = new Map<string, ProblemAttemptLedger>()
    for (const row of rows) {
      const snap = this.toSnapshot(row)
      const key = snap.problemKey!
      const gateReceipts: EvolutionGateReceipt[] = []
      let terminal: ProblemAttemptTerminal | undefined
      let lastTs = snap.updatedAtMs
      for (const ev of evStmt.all(snap.id) as unknown as { kind: string; payload_json: string; ts: number }[]) {
        lastTs = Math.max(lastTs, ev.ts)
        const p = JSON.parse(ev.payload_json) as { receipt?: EvolutionGateReceipt; reason?: string }
        if (ev.kind === 'asset.gate-recorded' && p.receipt !== undefined) {
          gateReceipts.push(p.receipt)
        } else if (ev.kind === 'asset.rejected' || ev.kind === 'asset.rolled-back' || ev.kind === 'asset.retired') {
          terminal = {
            kind: ev.kind.slice('asset.'.length) as ProblemAttemptTerminal['kind'],
            reason: String(p.reason ?? ''),
            atMs: ev.ts,
            ...(p.receipt === undefined ? {} : { receipt: p.receipt }),
          }
        } else if (ev.kind === 'asset.restored') {
          terminal = undefined
        }
      }
      const latest = gateReceipts[gateReceipts.length - 1]
      const failed = terminal?.kind === 'rejected'
        || terminal?.kind === 'rolled-back'
        || (latest !== undefined && !isGateReceiptPassing(latest))
      const attempt: ProblemAttempt = {
        assetId: snap.id,
        title: snap.title,
        kind: snap.kind,
        phase: snap.phase,
        ...(snap.proposerModel === undefined ? {} : { proposerModel: snap.proposerModel }),
        ...(snap.rationale === undefined ? {} : { rationale: snap.rationale }),
        predictedTaskIds: snap.predictedTaskIds ?? [],
        proposedAtMs: snap.createdAtMs,
        gateReceipts,
        ...(terminal === undefined ? {} : { terminal }),
        failed,
        successUses: snap.successUses,
        failureUses: snap.failureUses,
      }
      const cur = byKey.get(key) ?? { problemKey: key, attempts: [], failedAttempts: 0, models: [], lastActivityMs: 0 }
      cur.attempts.push(attempt)
      if (failed) cur.failedAttempts += 1
      if (attempt.proposerModel !== undefined && !cur.models.includes(attempt.proposerModel)) {
        cur.models.push(attempt.proposerModel)
      }
      cur.lastActivityMs = Math.max(cur.lastActivityMs, lastTs)
      byKey.set(key, cur)
    }
    const limit = Math.max(1, opts.limit ?? 20)
    return [...byKey.values()]
      .sort((a, b) => b.lastActivityMs - a.lastActivityMs || a.problemKey.localeCompare(b.problemKey))
      .slice(0, limit)
  }

  verifyChain(): ChainVerifyResult {
    const rows = this.db.prepare('SELECT * FROM meta_asset_events ORDER BY seq ASC').all() as unknown as MetaAssetEventRow[]
    return verifyChainRows(rows, (r) => ({
      seq: r.seq,
      asset_id: r.asset_id,
      revision: r.revision,
      kind: r.kind,
      actor_json: r.actor_json,
      payload_json: r.payload_json,
      ts: r.ts,
    }))
  }

  rebuildProjections(): number {
    const check = this.verifyChain()
    if (!check.ok) {
      raise('CHAIN_BROKEN', `meta_asset_events chain broken at seq ${String(check.brokenAtSeq)}`)
    }
    const rows = this.db.prepare('SELECT * FROM meta_asset_events ORDER BY seq ASC').all() as unknown as MetaAssetEventRow[]
    return this.tx(() => {
      this.db.exec('DELETE FROM meta_assets')
      for (const row of rows) {
        applyMetaAssetEvent(this.db, {
          asset_id: row.asset_id,
          revision: row.revision,
          kind: row.kind,
          actor: JSON.parse(row.actor_json) as AssetActor,
          payload: JSON.parse(row.payload_json),
          ts: row.ts,
        })
      }
      return rows.length
    })
  }

  private requireActor(actor: AssetActor, op: string): void {
    if (actor?.kind !== 'owner' && actor?.kind !== 'model') {
      raise('FORBIDDEN', `only owner or model may ${op} meta asset`)
    }
  }

  private mustAsset(ref: MetaAssetRef): MetaAssetSnapshot {
    const cur = ref?.id === undefined ? undefined : this.get(ref.id)
    if (cur === undefined) raise('NOT_FOUND', `asset ${String(ref?.id)} not found`)
    if (cur.revision !== ref.revision) {
      raise('STALE_REVISION', `asset ${cur.id} is at revision ${cur.revision}, got ${String(ref.revision)}`)
    }
    return cur
  }

  private requireSnapshot(id: string): MetaAssetSnapshot {
    const cur = this.get(id)
    if (cur === undefined) raise('NOT_FOUND', `asset ${id} vanished after write`)
    return cur
  }

  private append(
    assetId: string,
    revision: number,
    kind: MetaAssetEventKind,
    actor: AssetActor,
    payload: unknown,
  ): void {
    const ts = Date.now()
    appendChained(this.db, 'meta_asset_events', {
      asset_id: assetId,
      revision,
      kind,
      actor_json: canonicalJson(actor),
      payload_json: canonicalJson(payload),
      ts,
    }, (f) => f as Record<string, SQLInputValue>)
    applyMetaAssetEvent(this.db, { asset_id: assetId, revision, kind, actor, payload, ts })
  }

  private toSnapshot(row: MetaAssetDbRow): MetaAssetSnapshot {
    const sim = row.sim_json === null || row.sim_json === undefined
      ? {}
      : JSON.parse(row.sim_json) as { rationale?: string; predictedTaskIds?: string[]; proposerModel?: string }
    return {
      id: row.asset_id,
      revision: row.revision,
      kind: row.kind as AssetKind,
      tier: row.tier as AssetTier,
      phase: row.phase as AssetPhase,
      title: row.title,
      summary: row.summary,
      structuralTags: JSON.parse(row.structural_tags_json) as string[],
      sourceDomains: JSON.parse(row.source_domains_json) as string[],
      steps: JSON.parse(row.steps_json) as string[],
      antipatterns: JSON.parse(row.antipatterns_json) as string[],
      canaryWindowRuns: row.canary_window_runs,
      ...(row.manifest_json === null ? {} : { manifest: JSON.parse(row.manifest_json) as CapabilityManifest }),
      ...(row.gate_receipt_json === null ? {} : { gateReceipt: JSON.parse(row.gate_receipt_json) as EvolutionGateReceipt }),
      sourceRefs: JSON.parse(row.source_refs_json) as string[],
      ...(row.problem_key === null || row.problem_key === undefined ? {} : { problemKey: row.problem_key }),
      ...(sim.rationale === undefined ? {} : { rationale: sim.rationale }),
      ...(sim.predictedTaskIds === undefined ? {} : { predictedTaskIds: sim.predictedTaskIds }),
      ...(sim.proposerModel === undefined ? {} : { proposerModel: sim.proposerModel }),
      proposedBy: JSON.parse(row.proposed_by_json) as AssetActor,
      effectiveUses: row.effective_uses,
      successUses: row.success_uses,
      failureUses: row.failure_uses,
      lastUsedAtMs: row.last_used_at_ms,
      ...(row.retire_reason === null ? {} : { retireReason: row.retire_reason }),
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
    }
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* 事务已回滚 */ }
      throw error
    }
  }
}

const LEX_EN_STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'are', 'was', 'were',
  'not', 'but', 'all', 'can', 'has', 'have', 'had', 'will', 'would', 'should', 'need',
  'use', 'using', 'when', 'then', 'than', 'before', 'after', 'only', 'also', 'more',
])

const LEX_CJK_STOP_CHARS = /[的了是在和与及或把将被让给用对以从到按请帮我你他它这那个些什么怎么如何是否可以能够需要]/g

/** 提取混合召回用的轻量词元集合（小写 ASCII 词元 + CJK 2-gram）。 */
function extractLexicalTerms(text: string): Set<string> {
  const out = new Set<string>()
  const lower = text.toLowerCase()
  for (const m of lower.matchAll(/[a-z0-9]{3,}/g)) {
    const w = m[0]
    if (!LEX_EN_STOPWORDS.has(w)) out.add(w)
  }
  const cjkCleaned = lower.replace(LEX_CJK_STOP_CHARS, ' ')
  for (const m of cjkCleaned.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = m[0]
    for (let i = 0; i < run.length - 1; i += 1) {
      out.add(run.slice(i, i + 2))
    }
  }
  return out
}
