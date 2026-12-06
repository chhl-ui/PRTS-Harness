/**
 * 记忆模块：存储与检索。
 *
 * 事实来源是 `memory_events`（只追加哈希链），`mem_facts` 等是投影。
 * 每个变更在一个事务内「追加事件 + 应用投影」，投影只由 `fold.ts` 更新。
 *
 * 第一版只实现 `fact.asserted` 一条纵切（设计稿 §二 的范围）；检索统一走
 * `LIKE`（设计稿 §6.5），转义 `%` / `_` / `\`，不做相关度打分——`LIKE` 是
 * 布尔匹配，排序只用「时近衰减 × (0.5 + importance)」。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { appendChained, sha256hex, verifyChainRows, type ChainVerifyResult } from '../chain/index.ts'
import { applyMemoryEvent } from './fold.ts'
import { cosineSimilarity, decodeVector, encodeVector, type Embedder } from './embedding.ts'
import { MemVectorIndex } from './vector-index.ts'
import { extractEntities } from './extract.ts'
import { writeProfile, writeSummary } from './write.ts'
import { extractFacts, type FactPromptTurn } from './consolidate-facts.ts'
import type { TextGenerator } from './generate.ts'
import {
  readConsolidationCursor, runConsolidation, consolidationStats as readConsolidationStats,
  type ConsolidateOptions, type ConsolidateResult,
} from './consolidate.ts'
import { ensureSessionsBuilt, openMemoryDb } from './schema.ts'
import {
  decayedImportance, shouldRetire, importanceFromValence,
  IMPORTANCE_HALF_LIFE_DAYS, RETIRE_IMPORTANCE_FLOOR, RETIRE_MIN_AGE_DAYS,
  type RetireCandidate,
} from './lifecycle.ts'
import { parseTime } from './time.ts'
import { parseTemporalHints } from './temporal-hints.ts'
import { tokenize } from './tokenize.ts'
import { looksLikeCorrection, normalizeSlotKey } from './correction.ts'
import {
  buildForgetPlan,
  collectSessionForgetIds,
  executeCorrectFact,
  executeForget,
  readBodyForForget,
} from './forget-ops.ts'
import { importLoCoMoData, importLongMemEvalData } from './benchmark-import.ts'
import {
  DEFAULT_FACT_MIN_IMPORTANCE,
  queryFactImportanceStats,
  queryInjectionRecords,
  queryLonelyFacts,
} from './observability-ops.ts'
import {
  detectWritebackConflicts,
  hasProtectedSlotOwner,
  readMemoryHeadSeq,
  type WritebackConflict,
  type WritebackScope,
} from './optimistic-writeback.ts'
import {
  compileCognitiveProjections,
  type CompileCognitiveOptions,
} from './cognitive-compiler.ts'
import {
  compilePolicyRules,
  isPreferenceSeekingQuery,
  listActivePolicyRules,
  searchActivePolicyRules,
  type CompilePolicyOptions,
  type ListPolicyOptions,
  type SearchPolicyOptions,
} from './policy-mem.ts'
import {
  compileTimeline,
  queryTimeline,
  type CompileTimelineOptions,
  type QueryTimelineOptions,
} from './timeline.ts'
import { coerceSourceTrust, isValidSourceTrust, minSourceTrust } from './trust.ts'
import {
  canonicalizeSubjectNorm,
  compileWorldModel,
  findRetiredStateTurnIds,
  getWorldStateHistory,
  isAdditiveWorldSlot,
  listActiveWorldStates,
  searchActiveWorldStates,
  type CompileWorldModelOptions,
  type ListWorldStatesOptions,
  type SearchWorldStatesOptions,
} from './world-model.ts'
import { runObserver, type ObserverTurn } from './observer.ts'
import type {
  ActorKind, AssertFactInput, CognitiveCompileResult, CompileStageResult, ConfirmationBasis, CreateIntentInput,
  FactMeta, ImportStats, InjectionRecord, IntentRow,
  IntentStatus, MemoryEventKind, MemoryEventRow, MemoryHit, MemoryQuery, Origin, PinnedFactView, PolicyRuleRow,
  Provenance, RecallPath,
  RecordInjectionInput, RecordTurnInput, RecentSummary, RecentTurn,
  ForgetPlan, ForgetResult,
  ObservationRow, ObservationTier, PersonaScope, RecordObservationInput,
  SourceTrust, TimelineEventRow, TurnEntityMention, UpdateSpokenOffsetInput, VectorOwnerKind, WorldStateRow,
} from './types.ts'

function collectSourceTurnIds(rows: Array<{ source_turn_ids: string | null }>): string[] {
  const ordered: string[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    if (r.source_turn_ids === null) continue
    try {
      const parsed: unknown = JSON.parse(r.source_turn_ids)
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          if (typeof id === 'string' && id !== '' && !seen.has(id)) {
            seen.add(id)
            ordered.push(id)
          }
        }
      }
    } catch { /* 坏 JSON 当「没有来源」——不让一条脏派生项炸掉整次检索 */ }
  }
  return ordered
}

const SCOPE = 'prts'
const DEFAULT_LIMIT = 20

/**
 * P1a：命中查询时间线索窗口的 turn，分数乘 1.5。
 *
 * 起始值，不是定论——temporal 题占比高但噪声也大，必须过 479 题门（G1）才留。
 * 只作用于 turn（事件），不作用于 fact/摘要：后两者的时间语义不同。
 */
const TEMPORAL_HINT_BOOST = 1.5

/**
 * 事实重要性的基线：`assertFact` 未显式给值时落这个数（`importance ?? 0.5`）。
 * 情绪加权（`importanceFromValence`）在此基础上上下浮动。
 */
export const BASELINE_FACT_IMPORTANCE = 0.5

export { DEFAULT_FACT_MIN_IMPORTANCE } from './observability-ops.ts'

/**
 * 解析 `PRTS_CLOCK_FACT_MIN_IMPORTANCE`。
 *
 * 与 `start.ts` 的 `envNum` 同口径：有限正数才生效，空串 / NaN / 负数 / 0 一律回落默认。
 * 抽到库里是为了让「时钟怎么判」与「`/clock` 怎么显示」用同一个函数——
 * 两处各读一遍 env 会在改配置后出现「显示 0.6、实际按 0.5 判」的分叉。
 */
export function resolveFactMinImportance(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = Number(env.PRTS_CLOCK_FACT_MIN_IMPORTANCE ?? '')
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_FACT_MIN_IMPORTANCE
}

/**
 * 意图触发时刻的合法窗口（V1-14）。
 *
 * 为什么要有下限：太近的时刻会在同一会话内触发，用户刚说完就被"提醒"，是噪声。
 * 为什么要有上限：两年的意图等于没有意图，还会永久占着 pending 表。
 * 这两个数是产品判断，不是物理常量——调整时改这里并同步文档。
 */
const INTENT_MIN_LEAD_MS = 60_000
const INTENT_MAX_LEAD_MS = 2 * 365 * 86_400_000

/** 时间校验：模型解析出的绝对时刻不可全信，这里是硬闸门。 */
function validateFireAt(fireAtMs: number, nowMs: number): void {
  if (!Number.isFinite(fireAtMs)) throw new Error(`intent: 非法的触发时刻 ${String(fireAtMs)}`)
  if (fireAtMs <= nowMs) throw new Error('intent: 触发时刻必须在未来（过去的时间无法触发）')
  if (fireAtMs - nowMs < INTENT_MIN_LEAD_MS) throw new Error('intent: 触发时刻过近，至少 1 分钟之后')
  if (fireAtMs - nowMs > INTENT_MAX_LEAD_MS) throw new Error('intent: 触发时刻过远，最多 2 年')
}

/** `mem_intents` 的原始行（snake_case），只在 store 内部流转。 */
interface RawIntentRow {
  intent_id: string
  condition_raw: string
  action: string
  fire_at_ms: number
  status: string
  created_at_ms: number
  fired_at_ms: number | null
  cancelled_at_ms: number | null
  source_turn_id: string | null
  session_id: string | null
}

function toIntentRow(r: RawIntentRow): IntentRow {
  return {
    intentId: r.intent_id,
    conditionRaw: r.condition_raw,
    action: r.action,
    fireAtMs: r.fire_at_ms,
    status: r.status as IntentStatus,
    createdAtMs: r.created_at_ms,
    firedAtMs: r.fired_at_ms,
    cancelledAtMs: r.cancelled_at_ms,
    sourceTurnId: r.source_turn_id,
    sessionId: r.session_id,
  }
}
/**
 * 时近衰减的权重上限（v2.7）。此前的 `score = recency × ...` 让 recency 成为乘性
 * 因子，实测把 bm25 名次靠前的证据压了下去：纯 FTS 探针 any@8 = 45.1%，
 * 实现只有 36.9%。改成 `1 + w×recency` 后，时间只提供微调，不覆盖 RRF 名次差异。
 *
 * `PRTS_RECENCY_WEIGHT` 可覆盖 w（默认 0.1）：它是「时间该有多大话语权」这一问题的
 * 实验旋钮。实测动机是 knowledge-update 的失败样本——top-5 全是比 gold 更新但无关
 * 的内容，说明时间信号在该题型上是负资产。改默认值之前必须用评测对照，不靠直觉。
 */
const RECENCY_WEIGHT = (() => {
  const raw = Number(process.env.PRTS_RECENCY_WEIGHT ?? '0.1')
  return Number.isFinite(raw) && raw >= 0 ? raw : 0.1
})()

/**
 * 向量路的扫描上限（v2.17）。全量余弦在百千级是毫秒级，但无上限会把 24.6 万条
 * 的库拖进每次查询。超过这个数量就该上 ANN 索引（HNSW / IVF），而不是继续硬扫。
 * 当前上限内扫描一遍的输出是确定的（ORDER BY 固定顺序），不依赖插入次序。
 */
const SEMANTIC_SCAN_CAP = 50_000

/**
 * 扩散候选的 RRF 权重（Wave 4）。
 *
 * 实测依据：与直接命中同权时，250 题上 any@8 从 32.8% 掉到 1.6%（-31.2pp），
 * 而 any@32 只掉 2.8pp。候选没有被删掉，是被扩散顶出了前排——扩散候选的
 * score 系数（1+0.1×overlap）还高于直接命中，于是系统性压过真正匹配的内容。
 *
 * 扩散是「关联证据」而不是「匹配证据」，权重必须显著低于字面/语义命中。
 */
const SPREAD_RRF_WEIGHT = 0.25

/** `LIKE` 通配符转义。不转义时一条含 `%` 的提问会命中全表（设计稿 §6.5）。 */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`)
}

/** 命中几个查询词——`LIKE` 不产生相关度分，这是它的代替品。 */
function countHits(body: string | null, tokens: string[]): number {
  if (!body) return 0
  const lower = body.toLowerCase()
  return tokens.filter((t) => lower.includes(t)).length
}

/** 时近衰减：半衰期 30 天。与 importance 一起构成第一版的全部排序信号。 */
function recency(recordedAtMs: number, nowMs: number): number {
  const days = Math.max(0, (nowMs - recordedAtMs) / 86_400_000)
  return 1 / (1 + days / 30)
}

/**
 * 一行 fact 的折算重要性。
 *
 * `access_count` 是可选的：退役候选查询与生命周期统计不取这一列（它们只看写入强度
 * 与年龄），传进来的行没有该字段时按 0 处理——与没有这一维之前的行为一致。
 */
function rowImportance(
  r: { importance: number; recorded_at_ms: number; access_count?: number },
  nowMs: number,
): number {
  return decayedImportance(r.importance, r.recorded_at_ms, nowMs, IMPORTANCE_HALF_LIFE_DAYS, r.access_count ?? 0)
}

/**
 * `turnEntities` 的查询文本（模块级导出，供计划测试用）。
 *
 * 为什么它值得单独抽出来：`e.scope = ?` 若留在 JOIN 条件上，SQLite 会选
 * 「先扫 scope='prts' 的全部实体、再逐个回查 mentions」——基准库（71.7 万条
 * mentions）上单次 **646ms**；装配每轮调它一次，把 V1-16 端到端 p95 推到 1610ms。
 * 差异无法用行为断言捕捉，只能靠 `EXPLAIN QUERY PLAN`，
 * 见 `test/memory/turn-entities-plan.test.ts`。
 */
export function turnEntitiesSql(idCount: number): string {
  return `SELECT m.turn_id, m.entity_key, e.name, e.mention_count
            FROM mem_mentions m CROSS JOIN mem_entities e ON e.entity_key = m.entity_key
           WHERE m.turn_id IN (${Array.from({ length: idCount }, () => '?').join(',')}) AND e.scope = ?`
}

/** 将人格预设名映射为观察人格域（仅 prts / priestess 拥有专属域，其余归 shared）。 */
export function resolvePersonaScope(preset: string | undefined): PersonaScope {
  if (preset === undefined) return 'shared'
  const norm = preset.trim().toLowerCase()
  if (norm === 'prts') return 'prts'
  if (norm === 'priestess') return 'priestess'
  return 'shared'
}

/** 计算给定人格域可见的观察域列表：专属人格可见 shared + 自身，其余仅可见 shared。 */
export function visiblePersonaScopes(scope: PersonaScope | undefined): readonly PersonaScope[] {
  if (scope === 'prts') return ['shared', 'prts']
  if (scope === 'priestess') return ['shared', 'priestess']
  return ['shared']
}

export class MemoryStore {
  private readonly db: DatabaseSync

  /**
   * 语义检索的内存向量索引。未预热时为空壳——`search` 自动降级回原 SQL 路径
   * （cap 50k，行为与 v2.17 逐字一致）。预热是显式动作，见 `warmVectorIndex()`。
   */
  private readonly vecIndex = new MemVectorIndex()

  // 不用参数属性：项目只允许可擦除语法（AGENTS.md「语法约束」）。
  private constructor(db: DatabaseSync) {
    this.db = db
  }

  static open(path: string): MemoryStore {
    return new MemoryStore(openMemoryDb(path))
  }

  /**
   * 预热向量索引：把 `mem_vectors` 全量解码进 `Float32Array`（本库 1.0 GB / 约 5 秒）。
   *
   * 为什么必须显式：5 秒同步阻塞若发生在首轮注入之前，用户会把它记成「聊天卡了一下」。
   * 调用方应在首轮之后（或进程空闲时）调用；未预热时检索走原 SQL 路径，结果正确但
   * 只覆盖 `SEMANTIC_SCAN_CAP` 之内的向量（本库 19.9% 的 turn）——
   * 实测该上限下混合检索不如纯 bm25，依据见 `docs/memory-recall-criteria-retest-2026-11-03.md`。
   *
   * @returns 实际入索引的条数；0 表示库中没有可用向量。
   */
  warmVectorIndex(): number {
    return this.vecIndex.load(this.db)
  }

  /** 索引状态。诊断用：`ready=false` 时所有语义查询都在走降级路径。 */
  vectorIndexStatus(): { ready: boolean; size: number; dimension: number; skipped: number } {
    return {
      ready: this.vecIndex.isReady,
      size: this.vecIndex.size,
      dimension: this.vecIndex.dimension,
      skipped: this.vecIndex.skippedCount,
    }
  }

  close(): void {
    // 索引常驻 1 GB 级内存，关闭时必须释放，否则同进程内重开多个 store 会累积。
    this.vecIndex.reset()
    this.db.close()
  }

  /**
   * 降级路径：直接从 SQL 扫向量并算余弦（`warmVectorIndex()` 未调用时使用）。
   *
   * 保留 `SEMANTIC_SCAN_CAP` 的截断语义：`ORDER BY owner_kind, owner_id` 是字符串序，
   * `turn` 排在 `fact` / `profile` 之后，本库 24.6 万条 turn 只有 49,167 条能进扫描窗口。
   * 这不是 bug 而是**已知的降级边界**——要走全量必须预热内存索引。
   */
  private scanVectorsSql(
    qv: ArrayLike<number>,
    minSim: number,
  ): Array<{ ownerKind: string; ownerId: string; sim: number }> {
    const vecRows = this.db.prepare(
      `SELECT owner_kind, owner_id, vector FROM mem_vectors
        ORDER BY owner_kind, owner_id LIMIT ?`,
    ).all(SEMANTIC_SCAN_CAP) as unknown as Array<{
      owner_kind: string
      owner_id: string
      vector: Uint8Array
    }>

    const sims: Array<{ ownerKind: string; ownerId: string; sim: number }> = []
    for (const r of vecRows) {
      let v: Float32Array
      try {
        v = decodeVector(r.vector)
      } catch {
        continue // BLOB 损坏：跳过这一条，不让整条检索路失败
      }
      // 维度不符 = 换过模型但没重算：同样跳过。静默跳过是可接受的降级，
      // 但 vectorStats() 必须能把这种情况暴露出来，不能只有「检索变差」这一个症状。
      if (v.length !== qv.length) continue
      const sim = cosineSimilarity(qv, v)
      if (sim >= minSim) sims.push({ ownerKind: r.owner_kind, ownerId: r.owner_id, sim })
    }
    return sims
  }

  /**
   * 写入一条语义事实。
   *
   * 正文（object）外置到 `mem_bodies`，事件 payload 只存 `body_ref` 与
   * `body_sha256`——这样删除时清 body 即可，链保持完整（设计稿 §七 路线 D）。
   */
  assertFact(input: AssertFactInput): string {
    if (input.pinned === true && input.actor !== 'owner') {
      throw new Error('FORBIDDEN: only owner can pin facts')
    }
    if (input.sourceTrust !== undefined && !isValidSourceTrust(input.sourceTrust)) {
      throw new Error(`assertFact: invalid sourceTrust ${String(input.sourceTrust)}`)
    }
    if (input.sourceTrust === 'owner' && input.actor !== 'owner') {
      throw new Error('FORBIDDEN: only owner can write sourceTrust=owner')
    }
    const now = Date.now()
    const factId = `fact-${randomUUID()}`
    const bodyRef = `body-${randomUUID()}`
    const bodySha = sha256hex(input.object)
    const origin: Origin = input.origin ?? 'live'

    const payload = {
      fact_id: factId,
      subject: input.subject,
      predicate: input.predicate,
      // 身份键用于**去重**，不是判定「更新」：含 object 才算同一条事实。
      // 但**不能用 object 明文**——payload 在事件链上，正文外置（路线 D）的全部意义
      // 就是链上只留 body_ref + sha256，链上形状是唯一不可逆点（§八 不变量 9，M14 钉住）。
      // 用 body_sha256 当 object 的指纹：相同正文 → 相同键，不同正文 → 不同键。
      identity_key: `${input.subject.trim().toLowerCase()}|${input.predicate.trim().toLowerCase()}|${bodySha}`,
      body_ref: bodyRef,
      body_sha256: bodySha,
      provenance: input.provenance,
      confirmation_basis: input.confirmationBasis,
      origin,
      confidence: input.confidence ?? null,
      applicable_when: input.applicableWhen ?? null,
      retention_class: input.retentionClass ?? 'clearable',
      source_turn_ids: input.sourceTurnIds ?? [],
      importance: input.importance ?? 0.5,
      valid_from_ms: input.validFromMs ?? null,
      valid_to_ms: input.validToMs ?? null,
      // 规范化后空串统一落 NULL——「无槽」与「空槽」在库层不区分。
      slot: input.slot === undefined ? null : normalizeSlotKey(input.slot) || null,
      ...(input.pinned === true ? { pinned: true } : {}),
      ...(input.sourceTrust === undefined ? {} : { source_trust: input.sourceTrust }),
      // DESIGN-08 记忆↔学习：派生来源（taskId + 结局 seq）只在提供时进载荷。
      // fold 的 fact.asserted 不读这两个字段（投影无对应列）→ 重建不变；
      // 缺省时不写键，旧调用方的载荷逐字节不变。
      ...(input.derivedFromTaskId === undefined ? {} : { derived_from_task_id: input.derivedFromTaskId }),
      ...(input.outcomeSeq === undefined ? {} : { outcome_seq: input.outcomeSeq }),
    }

    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare(
        `INSERT INTO mem_bodies (body_ref, sha256, body, byte_length, written_at_ms)
         VALUES (?,?,?,?,?)`,
      ).run(bodyRef, bodySha, input.object, Buffer.byteLength(input.object, 'utf8'), now)

      this.appendEvent({
        kind: 'fact.asserted',
        actor: input.actor,
        recordedAtMs: now,
        occurredAtMs: payload.valid_from_ms,
        payload,
      })

      // 同槽取代（显式开启才走）：把同 subject|predicate、不同正文的在役旧事实
      // 退役并记 superseded_by。三条闸缺一不可：
      //  - `identity_key <> 新键`：同一句更正被重复抽取时，库里的在役同文行就是
      //    当前值本身，把它退役等于刚记住就忘掉（V1-06 F10 修复的直接回归点）。
      //  - model-inferred 不取代非 model-inferred：模型抽错一句话就把主人明说
      //    （owner-stated）或验证器确认的事实顶掉，是不可接受的失败形态。
      //  - 全部在同一事务内：投影与事件同生共死，重放 rebuild 得到同一结果。
      const slotKey = payload.slot
      if (input.supersedeSameSlot === true && typeof slotKey === 'string' && slotKey !== '') {
        const slot = this.db.prepare(
          `SELECT fact_id, confirmation_basis, pinned FROM mem_facts
             WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
               AND fact_id <> ? AND identity_key <> ?
               AND lower(trim(subject)) = ? AND lower(trim(slot)) = ?`,
        ).all(
          SCOPE, factId, payload.identity_key,
          input.subject.trim().toLowerCase(), slotKey,
        ) as Array<{ fact_id: string; confirmation_basis: string; pinned: number }>
        for (const row of slot) {
          if (row.pinned !== 0 && input.actor !== 'owner') continue
          if (input.confirmationBasis === 'model-inferred' && row.confirmation_basis !== 'model-inferred') continue
          this.appendEvent({
            kind: 'fact.retired',
            actor: input.actor,
            recordedAtMs: now,
            payload: {
              fact_id: row.fact_id,
              reason: `superseded-by-slot: ${factId}`,
              superseded_by: factId,
              ...(typeof payload.valid_from_ms === 'number' && Number.isFinite(payload.valid_from_ms)
                ? { valid_to_ms: payload.valid_from_ms }
                : {}),
            },
          })
        }
      }

      this.db.exec('COMMIT')
      return factId
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  /**
   * 检索。`origin` 默认只含 `'live'`——基准数据不进验收路径（设计稿 §6.4）。
   * 永不返回 `deleted_at_ms` 非空的行；`retired_at_ms` 非空的默认也不返回。
   */
  /** 追加一条事件并把投影、正文在**同一事务**内更新（调用方负责 BEGIN/COMMIT）。 */
  private appendEvent(input: {
    kind: MemoryEventKind
    actor: ActorKind
    recordedAtMs: number
    payload: Record<string, unknown>
    occurredAtMs?: number | null
    occurredRaw?: string | null
  }): void {
    const fields = {
      event_id: `evt-${randomUUID()}`,
      kind: input.kind,
      occurred_at_ms: input.occurredAtMs ?? null,
      occurred_raw: input.occurredRaw ?? null,
      recorded_at_ms: input.recordedAtMs,
      actor_kind: input.actor,
      scope: SCOPE,
      payload_json: JSON.stringify(input.payload),
    }
    const chained = appendChained(this.db, 'memory_events', fields, (f) => ({
      event_id: f.event_id as string,
      kind: f.kind as string,
      occurred_at_ms: f.occurred_at_ms as number | null,
      occurred_raw: f.occurred_raw as string | null,
      recorded_at_ms: f.recorded_at_ms as number,
      actor_kind: f.actor_kind as string,
      scope: f.scope as string,
      payload_json: f.payload_json as string,
      seq: f.seq as number,
      prev_hash: f.prev_hash as string,
      hash: f.hash as string,
    }))
    applyMemoryEvent(this.db, {
      seq: chained.seq,
      event_id: fields.event_id,
      kind: input.kind,
      occurred_at_ms: fields.occurred_at_ms,
      occurred_raw: fields.occurred_raw,
      recorded_at_ms: fields.recorded_at_ms,
      actor_kind: input.actor,
      scope: SCOPE,
      payload_json: fields.payload_json,
      prev_hash: chained.prev_hash,
      hash: chained.hash,
    })
  }

  /**
   * 删除一条事实。
   *
   * 追加两条事件（`memory.deleted` + `deletion.derivative-done`）；投影与正文
   * 在同一事务内更新。**链保持完整**——删除是追加，不是改历史（设计稿 §6.6）。
   */
  deleteFact(input: { actor: ActorKind; factId: string }): string {
    const now = Date.now()
    const deletionId = `del-${randomUUID()}`

    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.appendEvent({
        kind: 'memory.deleted',
        actor: input.actor,
        recordedAtMs: now,
        payload: {
          deletion_id: deletionId,
          target_kind: 'fact',
          target_id: input.factId,
          derivatives: ['body', 'projection'],
        },
      })
      this.appendEvent({
        kind: 'deletion.derivative-done',
        actor: input.actor,
        recordedAtMs: now,
        payload: { deletion_id: deletionId },
      })
      this.db.exec('COMMIT')
      return deletionId
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  /**
   * 生命周期作业：把「已淡忘」的事实置为退役（Wave 5）。
   *
   * 只处理 `origin='live'` 且 `retention_class <> 'permanent'` 的行：
   * - benchmark 是评测数据，不该被生产作业改写；
   * - permanent 是身份性事实，淡忘它等于人格漂移。
   *
   * 幂等：已退役的行不在候选里，重复跑不会追加第二条事件。`dryRun` 只算不写，
   * 用来在真机上先看会退役多少条——退役虽然可逆，但批量改检索可见性之前先看数。
   *
   * 判定用的是 `shouldRetire()` 的**折算后**重要性，`mem_facts.importance` 本身不动
   * （衰减不写回，理由见 lifecycle.ts 头部）。
   */
  retireFacts(opts: {
    actor?: ActorKind
    nowMs?: number
    limit?: number
    dryRun?: boolean
    floor?: number
    minAgeDays?: number
    halfLifeDays?: number
  } = {}): { scanned: number; candidates: RetireCandidate[]; retired: string[] } {
    const nowMs = opts.nowMs ?? Date.now()
    const limit = Math.max(1, opts.limit ?? 500)
    const minAgeDays = opts.minAgeDays ?? RETIRE_MIN_AGE_DAYS
    const floor = opts.floor ?? RETIRE_IMPORTANCE_FLOOR
    const rows = this.db.prepare(
      `SELECT fact_id, importance, recorded_at_ms, retention_class
         FROM mem_facts
        WHERE scope = ? AND origin = 'live'
          AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
          AND retention_class <> 'permanent'
          AND pinned = 0
          AND recorded_at_ms <= ?
        ORDER BY recorded_at_ms ASC
        LIMIT ?`,
    ).all(SCOPE, nowMs - minAgeDays * 86_400_000, limit) as Array<{
      fact_id: string
      importance: number
      recorded_at_ms: number
      retention_class: string
    }>

    const candidates: RetireCandidate[] = []
    for (const r of rows) {
      const c = shouldRetire(
        {
          factId: r.fact_id,
          importance: r.importance,
          recordedAtMs: r.recorded_at_ms,
          retentionClass: r.retention_class,
        },
        nowMs,
        { floor, minAgeDays, halfLifeDays: opts.halfLifeDays },
      )
      if (c !== null) candidates.push(c)
    }
    if (opts.dryRun === true || candidates.length === 0) {
      return { scanned: rows.length, candidates, retired: [] }
    }

    const actor = opts.actor ?? 'system'
    const retired: string[] = []
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const c of candidates) {
        this.appendEvent({
          kind: 'fact.retired',
          actor,
          recordedAtMs: nowMs,
          payload: {
            fact_id: c.factId,
            reason: `importance-decay: ${c.effective.toFixed(4)} < ${floor}`,
            threshold: floor,
            // 判定依据必须进链：只记「退役了」，事后无法复查阈值是否合理。
            effective_importance: Number(c.effective.toFixed(6)),
            age_days: Number(c.ageDays.toFixed(3)),
            importance_at_write: c.importance,
            half_life_days: opts.halfLifeDays ?? IMPORTANCE_HALF_LIFE_DAYS,
          },
        })
        retired.push(c.factId)
      }
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    return { scanned: rows.length, candidates, retired }
  }

  /**
   * 恢复退役项（可逆档）。只处理当前确实处于退役状态的行。
   *
   * 返回**实际恢复条数**：传入已删除（正文已清空）或未退役的 id 不计入。
   * 静默返回 0 会让「我以为恢复了」变成无证据的错觉，调用方要据此判断有没有白跑。
   */
  restoreFacts(input: { actor?: ActorKind; factIds: string[]; reason?: string }): number {
    if (input.factIds.length === 0) return 0
    const now = Date.now()
    const actor = input.actor ?? 'owner'
    const rows = this.db.prepare(
      `SELECT fact_id FROM mem_facts
        WHERE fact_id IN (${input.factIds.map(() => '?').join(',')})
          AND deleted_at_ms IS NULL AND retired_at_ms IS NOT NULL
          AND superseded_by IS NULL`,
    ).all(...input.factIds) as Array<{ fact_id: string }>
    if (rows.length === 0) return 0

    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const r of rows) {
        this.appendEvent({
          kind: 'fact.restored',
          actor,
          recordedAtMs: now,
          payload: { fact_id: r.fact_id, reason: input.reason ?? 'manual-restore' },
        })
      }
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    return rows.length
  }

  /**
   * 用进废退：把「被检索命中」的事实强化一次。
   *
   * 为什么不在 `search()` 里自动做：检索是纯只读路径，写库会让「查一次就改一次库」，
   * 违反读路径无副作用的约定，也让每次检索多一次写事务。改由调用方显式触发——
   * 目前是 `prts_memory_recall` 工具：模型真的拿到了这些记忆才算「用过」。
   *
   * 计数以**绝对量**写进事件，`rebuildProjections()` 后能精确还原。
   * 已删除的事实不参与（正文已清空，强化它没有意义）。
   */
  reinforceFacts(input: { actor?: ActorKind; factIds: string[]; nowMs?: number }): number {
    if (input.factIds.length === 0) return 0
    const now = input.nowMs ?? Date.now()
    const actor = input.actor ?? 'system'
    // 去重：同一个 fact 在一次检索里可能被多路召回，重复计数会把强化效果放大
    const unique = [...new Set(input.factIds)]
    const rows = this.db.prepare(
      `SELECT fact_id, access_count, confirmation_basis, confidence, pinned, proposed_pin FROM mem_facts
        WHERE fact_id IN (${unique.map(() => '?').join(',')}) AND deleted_at_ms IS NULL`,
    ).all(...unique) as Array<{
      fact_id: string
      access_count: number
      confirmation_basis: string
      confidence: number
      pinned: number
      proposed_pin: number
    }>
    if (rows.length === 0) return 0

    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const r of rows) {
        const nextCount = r.access_count + 1
        this.appendEvent({
          kind: 'fact.reinforced',
          actor,
          recordedAtMs: now,
          payload: { fact_id: r.fact_id, access_count: nextCount, last_access_ms: now },
        })
        // M1 半自动晋升提案：高置信推断事实跨 >= 3 次强化后提议 pin（绝不越权置 pinned=1）
        if (
          nextCount >= 3
          && r.pinned === 0
          && r.proposed_pin === 0
          && r.confirmation_basis === 'model-inferred'
          && r.confidence >= 0.75
        ) {
          this.appendEvent({
            kind: 'fact.pin-proposed',
            actor,
            recordedAtMs: now,
            payload: { fact_id: r.fact_id, reason: `auto-reinforced-x${nextCount}` },
          })
        }
      }
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    return rows.length
  }

  /**
   * 生命周期现状。`permanentLive` 单独报出来：它永不退役，混在 live 总数里
   * 会让「为什么退役作业没动那批」看不出原因。
   */
  lifecycleStats(nowMs: number = Date.now()): {
    live: number
    retired: number
    deleted: number
    permanentLive: number
    liveByClass: Array<{ retentionClass: string; live: number }>
    nearestCandidate: RetireCandidate | null
  } {
    const one = (sql: string): number => (this.db.prepare(sql).get(SCOPE) as { c: number }).c
    const live = one(
      "SELECT count(*) c FROM mem_facts WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL",
    )
    const retired = one(
      "SELECT count(*) c FROM mem_facts WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NOT NULL",
    )
    const deleted = one('SELECT count(*) c FROM mem_facts WHERE scope = ? AND deleted_at_ms IS NOT NULL')
    const permanentLive = one(
      "SELECT count(*) c FROM mem_facts WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL AND retention_class = 'permanent'",
    )
    const liveByClass = (this.db.prepare(
      `SELECT retention_class AS retentionClass, count(*) AS live FROM mem_facts
        WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
        GROUP BY retention_class ORDER BY retention_class`,
    ).all(SCOPE) as Array<{ retentionClass: string; live: number }>)

    // 最接近退役的一条：给阈值调参提供依据，避免「跑一次才知道会杀多少」。
    const rows = this.db.prepare(
      `SELECT fact_id, importance, recorded_at_ms, retention_class FROM mem_facts
        WHERE scope = ? AND origin = 'live' AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
          AND retention_class <> 'permanent'`,
    ).all(SCOPE) as Array<{
      fact_id: string
      importance: number
      recorded_at_ms: number
      retention_class: string
    }>
    let nearestCandidate: RetireCandidate | null = null
    for (const r of rows) {
      const effective = rowImportance(r, nowMs)
      if (nearestCandidate === null || effective < nearestCandidate.effective) {
        nearestCandidate = {
          factId: r.fact_id,
          importance: r.importance,
          recordedAtMs: r.recorded_at_ms,
          effective,
          ageDays: Math.max(0, (nowMs - r.recorded_at_ms) / 86_400_000),
        }
      }
    }
    return { live, retired, deleted, permanentLive, liveByClass, nearestCandidate }
  }

  /**
   * 模型层事实抽取（Wave 3 的 fact 部分）。
   *
   * 存在的理由：`assertFact` 此前零生产调用方，`mem_facts` 长期为 0，导致生命周期、
   * 用进废退、检索的 fact 通道全部空转。这里把它接上真实 turn。
   *
   * 三条纪律：
   * - **只抽 `live`**：benchmark 对话不进生产事实库。
   * - **幂等靠去重不靠水位线**：同一句重复抽取写入同一 identity_key，不会产生第二条；
   *   水位线只为省成本，中途失败重跑是安全的。
   * - **水位线按批推进**：一批写完才前进，模型报错时该批不会被跳过。
   *
   * `stop === 'budget'` 表示还有未处理的 turn，再调一次即可。
   */
  async consolidateFacts(opts: {
    generator: TextGenerator
    /** 本次最多处理多少条 turn，默认 200。 */
    limit?: number
    /** 每批多少条 turn 一次 prompt，默认 20。 */
    batchSize?: number
    actor?: ActorKind
    signal?: AbortSignal
    /** 写入冲突最大重试次数，默认 2。 */
    maxConflictRetries?: number
    /**
     * 写入时的情绪效价（-1..1）提供者。
     *
     * **记忆库不 import 情感库**——那是 `emotion/store.ts:24` 明写的隔离约束
     * （「情感不污染事实」）。所以这里只接一个取值函数，由装配层接线：
     * start.ts 传 `() => emotion?.get()?.valence`。
     *
     * 缺席 / 读失败 → 事实落 0.5（旧行为不变）。有值时按
     * `lifecycle.ts:importanceFromValence` 折算，负效价下写入的事实更轻。
     * 入参 `atMs` 为该事实来源 turn 的发生时刻（`occurred_at_ms`）；未记录时为 `undefined`。
     */
    emotionValence?: (atMs?: number) => number | undefined
    /**
     * 将来源会话 id 映射到观察人格域（`shared | prts | priestess`）。
     * 未提供时默认落 `'shared'`。
     */
    resolveSessionPersonaScope?: (sessionId: string) => PersonaScope
}): Promise<{
    turns: number
    extracted: number
    added: number
    skipped: number
    cursor: number
    conflicts: number
    retries: number
    stop: 'done' | 'budget' | 'cancelled' | 'conflict'
  }> {
    const limit = Math.max(1, opts.limit ?? 200)
    const batchSize = Math.max(1, opts.batchSize ?? 20)
    const actor = opts.actor ?? 'system'
    const maxRetries = Math.max(0, Math.floor(opts.maxConflictRetries ?? 2))
    let cursor = this.factCursor()
    const before = this.countFacts()
    const rows = this.db.prepare(
      `SELECT t.rowid AS rid, t.turn_id AS tid, t.session_id AS session_id, t.speaker AS speaker,
              t.occurred_at_ms AS occurred_at_ms, t.source_trust AS source_trust, b.body AS body
         FROM mem_turns t JOIN mem_bodies b ON b.body_ref = t.body_ref
        WHERE t.rowid > ? AND t.deleted_at_ms IS NULL AND t.origin = 'live'
          AND b.body IS NOT NULL AND b.body <> ''
        ORDER BY t.rowid ASC LIMIT ?`,
    ).all(cursor, limit) as Array<{
      rid: number
      tid: string
      session_id: string
      speaker: string
      occurred_at_ms: number | null
      source_trust: string
      body: string
    }>

    let turns = 0
    let extracted = 0
    let skipped = 0
    let conflicts = 0
    let retries = 0
    // 取满 limit 说明后面大概率还有，不要谎报 done
    let stop: 'done' | 'budget' | 'cancelled' | 'conflict' = rows.length < limit ? 'done' : 'budget'
    const isAborted = (): boolean => opts.signal?.aborted === true

    for (let i = 0; i < rows.length; i += batchSize) {
      if (isAborted()) {
        stop = 'cancelled'
        break
      }
      const origBatch = rows.slice(i, i + batchSize)
      const origRids = origBatch.map((r) => r.rid)
      const batchLastRid = origBatch[origBatch.length - 1]!.rid
      const placeholders = origRids.map(() => '?').join(',')
      const selectBatchSql =
        `SELECT t.rowid AS rid, t.turn_id AS tid, t.session_id AS session_id, t.speaker AS speaker,
                t.occurred_at_ms AS occurred_at_ms, t.source_trust AS source_trust, b.body AS body
           FROM mem_turns t JOIN mem_bodies b ON b.body_ref = t.body_ref
          WHERE t.rowid IN (${placeholders})
            AND t.deleted_at_ms IS NULL AND t.origin = 'live'
            AND b.body IS NOT NULL AND b.body <> ''
          ORDER BY t.rowid ASC`

      let abortedOnConflict = false
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (isAborted()) {
          stop = 'cancelled'
          break
        }
        const baseSeq = this.headSeq()
        const batch = this.db.prepare(selectBatchSql).all(...origRids) as typeof rows
        if (batch.length === 0) {
          cursor = batchLastRid
          this.setFactCursor(cursor)
          break
        }
        const promptTurns: ObserverTurn[] = batch.map((r, k) => ({
          index: k,
          speaker: r.speaker,
          text: r.body,
          occurredAtMs: r.occurred_at_ms,
        }))
        // 已登记 slot 喂给模型：跨批次的更正必须复用同一主题名，
        // 否则它自己造近义词（相机→主力相机），旧值漏退役。
        const existingSlots = (this.db.prepare(
          `SELECT DISTINCT slot FROM mem_facts
             WHERE scope = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
               AND slot IS NOT NULL AND slot <> '' LIMIT 200`,
        ).all(SCOPE) as Array<{ slot: string }>).map(r => r.slot)
        const parsed = await runObserver(opts.generator, promptTurns, existingSlots)

        const scope: WritebackScope = {
          sourceTurnIds: batch.map((r) => r.tid),
          slots: [
            ...parsed.facts.map((f) => f.slot).filter((s) => s !== ''),
            ...parsed.preferences.map((p) => p.domain).filter((s) => s !== ''),
          ],
          subjectPredicates: parsed.facts.map(
            (f) => `${f.subject.trim().toLowerCase()}|${f.predicate.trim().toLowerCase()}`,
          ),
        }
        const hitConflicts = this.detectWritebackConflicts(baseSeq, scope)
        if (hitConflicts.length > 0) {
          conflicts++
          if (attempt < maxRetries) {
            retries++
            continue
          }
          abortedOnConflict = true
          stop = 'conflict'
          break
        }

        skipped += parsed.skipped
        extracted += parsed.facts.length + parsed.preferences.length
        // 按来源 turn 的发生时刻（occurred_at_ms）查询当时的情绪效价，同批内相同时间戳缓存复用；
        // 若模型未给有效 sourceIndex，回退到本批最后一条带时间戳的 turn（无则为 undefined）。
        // 读失败按「没有情绪」处理——情绪库打不开不该让巩固整批失败。
        let fallbackBatchAtMs: number | undefined
        for (const r of batch) {
          if (typeof r.occurred_at_ms === 'number' && Number.isFinite(r.occurred_at_ms)) {
            fallbackBatchAtMs = r.occurred_at_ms
          }
        }
        const importanceCache = new Map<number | undefined, number>()
        const importanceForAt = (atMs: number | undefined): number => {
          const hit = importanceCache.get(atMs)
          if (hit !== undefined) return hit
          let valence: number | undefined
          try { valence = opts.emotionValence?.(atMs) } catch { valence = undefined }
          const imp = importanceFromValence(valence)
          importanceCache.set(atMs, imp)
          return imp
        }
        for (const f of parsed.facts) {
          if (hasProtectedSlotOwner(this.db, SCOPE, f.subject, f.slot)) continue
          const srcTurn = f.sourceIndex === null ? undefined : batch[f.sourceIndex]
          const turnAtMs = (typeof srcTurn?.occurred_at_ms === 'number' && Number.isFinite(srcTurn.occurred_at_ms))
            ? srcTurn.occurred_at_ms
            : fallbackBatchAtMs
          const baseImp = importanceForAt(turnAtMs)
          // M1：P0 核心目标/硬约束基准上浮至 0.62（仍钳制在 [0.1, 0.95]），使其可触达 lonelyFacts 门槛
          const factImportance = f.priority === 'P0' ? Math.min(0.95, Math.max(baseImp, 0.62)) : baseImp
          // ADR-15 单调防洗白：巩固事实的 source_trust 必须取来源 turn（若缺失 sourceIndex 则取整批）与 local 的最小值
          const derivedTrust = srcTurn !== undefined
            ? minSourceTrust([coerceSourceTrust(srcTurn.source_trust), 'local'])
            : minSourceTrust([...batch.map((r) => coerceSourceTrust(r.source_trust)), 'local'])
          const validFromMs = f.validFromMs ?? turnAtMs
          const explicitCorrection = srcTurn !== undefined && looksLikeCorrection(srcTurn.body)
          const allowReplace = explicitCorrection || (f.mode === 'replace' && f.slot !== '' && !isAdditiveWorldSlot(f.slot))
          this.assertFact({
            actor,
            subject: f.subject,
            predicate: f.predicate,
            object: f.object,
            slot: f.slot,
            importance: factImportance,
            confidence: f.confidence,
            provenance: 'inferred',
            confirmationBasis: 'model-inferred',
            origin: 'live',
            ...(derivedTrust === 'local' ? {} : { sourceTrust: derivedTrust }),
            ...(validFromMs === undefined ? {} : { validFromMs }),
            ...(f.validFromRaw === null ? {} : { validFromRaw: f.validFromRaw }),
            ...(f.validToMs === null ? {} : { validToMs: f.validToMs }),
            ...(f.validToRaw === null ? {} : { validToRaw: f.validToRaw }),
            ...(srcTurn === undefined ? {} : { sourceTurnIds: [srcTurn.tid] }),
            ...(allowReplace ? { supersedeSameSlot: true } : {}),
          })
        }
        // M1：统一 Observer 抽取的长期偏好顺手落库为 mem_facts，交由 PolicyMem 投影
        for (const p of parsed.preferences) {
          if (hasProtectedSlotOwner(this.db, SCOPE, '博士', p.domain)) continue
          const srcTurn = p.sourceIndex === null ? undefined : batch[p.sourceIndex]
          const turnAtMs = (typeof srcTurn?.occurred_at_ms === 'number' && Number.isFinite(srcTurn.occurred_at_ms))
            ? srcTurn.occurred_at_ms
            : fallbackBatchAtMs
          const derivedTrust = srcTurn !== undefined
            ? minSourceTrust([coerceSourceTrust(srcTurn.source_trust), 'local'])
            : minSourceTrust([...batch.map((r) => coerceSourceTrust(r.source_trust)), 'local'])
          const prefObj = p.appliesWhen ? `${p.statement}（适用：${p.appliesWhen}）` : p.statement
          this.assertFact({
            actor,
            subject: '博士',
            predicate: '偏好',
            object: prefObj,
            slot: p.domain,
            importance: importanceForAt(turnAtMs),
            confidence: p.confidence,
            provenance: 'inferred',
            confirmationBasis: 'model-inferred',
            origin: 'live',
            ...(derivedTrust === 'local' ? {} : { sourceTrust: derivedTrust }),
            ...(turnAtMs === undefined ? {} : { validFromMs: turnAtMs }),
            ...(srcTurn === undefined ? {} : { sourceTurnIds: [srcTurn.tid] }),
          })
        }
        // M2：统一 Observer 抽取的观察同步落入热层观察账本 mem_observations
        for (const obs of parsed.observations) {
          const srcTurn = obs.sourceIndex === null ? undefined : batch[obs.sourceIndex]
          const turnAtMs = (typeof srcTurn?.occurred_at_ms === 'number' && Number.isFinite(srcTurn.occurred_at_ms))
            ? srcTurn.occurred_at_ms
            : fallbackBatchAtMs
          const derivedTrust = srcTurn !== undefined
            ? minSourceTrust([coerceSourceTrust(srcTurn.source_trust), 'local'])
            : minSourceTrust([...batch.map((r) => coerceSourceTrust(r.source_trust)), 'local'])
          const sourceTurnIds = srcTurn !== undefined ? [srcTurn.tid] : batch.map((r) => r.tid)
          const resolveBatchScope = (): PersonaScope => {
            if (opts.resolveSessionPersonaScope === undefined) return 'shared'
            if (srcTurn !== undefined && srcTurn.session_id !== '') {
              return opts.resolveSessionPersonaScope(srcTurn.session_id)
            }
            const scopes = new Set(
              batch
                .map((r) => r.session_id)
                .filter((sid) => sid !== '')
                .map((sid) => opts.resolveSessionPersonaScope!(sid)),
            )
            return scopes.size === 1 ? [...scopes][0]! : 'shared'
          }
          const personaScope: PersonaScope = resolveBatchScope()
          this.recordObservation({
            entityKey: obs.entity,
            summary: obs.summary,
            priority: obs.priority,
            personaScope,
            eventDateMs: obs.eventDateMs ?? turnAtMs ?? null,
            eventDateRaw: obs.eventDateRaw,
            sourceTrust: derivedTrust,
            sourceTurnIds,
          })
        }
        turns += batch.length
        cursor = batchLastRid
        this.setFactCursor(cursor)
        break
      }

      if (stop === 'cancelled' || abortedOnConflict) break
    }

    return { turns, extracted, added: this.countFacts() - before, skipped, cursor, conflicts, retries, stop }
  }

  /**
   * 近期带更正标记的用户 turn（注入层的预留名额数据源，V1-06 F10）。
   *
   * 为什么不走 `search()`：更正句往往不含查询的关键词（「改喝拿铁」里没有「咖啡」），
   * BM25/FTS 在语义检索落地前召不回它；而「主人最近说要改」恰恰是最不能让模型
   * 错过的信号。这里按时间倒序取少量候选，用 `correction.ts` 的同一张词表过滤。
   *
   * 返回 MemoryHit 形状是为了直接进注入管线（sessionId 供同会话过滤）；
   * `recallPath` 标 `'correction'`，审计时能分清它是钉进去的还是检索出来的。
   */
  recentCorrections(opts: { sinceMs?: number; limit?: number; excludeSessionId?: string } = {}): MemoryHit[] {
    const sinceMs = opts.sinceMs ?? Date.now() - 30 * 86_400_000
    // `Math.max(1, NaN)` 仍是 NaN，会被原样带进 SQL 绑定层。同一缺陷模式
    // （`recentTurns` 已按规格回落）：非有限数落回默认值，0/负数的既有语义（→1）不动。
    const rawLimit = opts.limit ?? 5
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.floor(rawLimit)) : 5
    // 多取 10 倍给标记过滤留损耗——更正句是稀疏信号，窗口内绝大多数 turn 会被滤掉。
    const rows = this.db.prepare(
      `SELECT t.turn_id AS id, t.session_id AS sessionId,
              t.occurred_at_ms AS atMs, t.occurred_raw AS raw, b.body AS body
         FROM mem_turns t JOIN mem_bodies b ON b.body_ref = t.body_ref
        WHERE t.scope = ? AND t.origin = 'live' AND t.deleted_at_ms IS NULL
          AND t.speaker = 'user' AND t.occurred_at_ms >= ?
          AND b.body IS NOT NULL AND b.body <> ''
        ORDER BY t.occurred_at_ms DESC LIMIT ?`,
    ).all(SCOPE, sinceMs, limit * 10) as Array<{
      id: string; sessionId: string; atMs: number | null; raw: string | null; body: string
    }>
    const out: MemoryHit[] = []
    for (const r of rows) {
      if (opts.excludeSessionId !== undefined && r.sessionId === opts.excludeSessionId) continue
      if (!looksLikeCorrection(r.body)) continue
      out.push({
        kind: 'turn', id: r.id, score: 0, origin: 'live',
        sessionId: r.sessionId, occurredAtMs: r.atMs,
        ...(r.raw === null ? {} : { occurredRaw: r.raw }),
        text: r.body, recallPath: 'correction',
      })
      if (out.length >= limit) break
    }
    return out
  }

  /**
   * 近期情景：跨会话按**发生时刻**倒序的 turn 切片（⑦ 跨会话连续 S4 的数据基础）。
   *
   * 为什么不走 `search()`：那是相关性检索——没有查询词时「最近」是纯时间语义，
   * 硬塞给 BM25 只会得到按字面重叠排序的结果。这里不筛内容，由调用方决定渲染谁。
   *
   * 过滤口径：
   * - 只 `live`：基准数据的 turn 不进注入/验收路径（设计稿 §6.4）
   * - 已删除、正文为空的跳过：注进去只有壳没有内容
   * - `occurred_at_ms` 为 NULL 的排最后（`COALESCE(..., 0) DESC`）——时间缺失
   *   不等于「很早」，但更不等于「刚刚」，排最后是唯一不撒谎的位置
   */
  /** 返回指定会话最新写入的一条未删除 turn_id（供 prts_memory_recall 过滤当前提问自回声，保留同会话早期轮次）。 */
  latestTurnIdOfSession(sessionId: string, scope = SCOPE): string | null {
    if (sessionId.trim() === '') return null
    const row = this.db.prepare(
      `SELECT turn_id FROM mem_turns
        WHERE scope = ? AND session_id = ? AND deleted_at_ms IS NULL
        ORDER BY turn_index DESC, rowid DESC
        LIMIT 1`,
    ).get(scope, sessionId) as { turn_id?: string } | undefined
    return typeof row?.turn_id === 'string' ? row.turn_id : null
  }

  recentTurns(opts: {
    limit?: number
    sinceMs?: number
    excludeSessionId?: string
    speaker?: string
    excludeSyntheticSessions?: boolean
  } = {}): RecentTurn[] {
    // 非法 limit 回落 1 而不是 0：0 条与「库里没有数据」不可区分，调用方会误读成空库。
    const rawLimit = opts.limit ?? 5
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : 1
    const where: string[] = [
      't.scope = ?',
      "t.origin = 'live'",
      't.deleted_at_ms IS NULL',
      'b.body IS NOT NULL',
      "b.body <> ''",
    ]
    const params: Array<string | number> = [SCOPE]
    if (opts.excludeSyntheticSessions === true) {
      where.push("t.session_id NOT LIKE 'subtask-%'")
      where.push("t.session_id NOT LIKE 'prts-clock-%'")
    }
    if (opts.sinceMs !== undefined && Number.isFinite(opts.sinceMs)) {
      // 非有限数不当窗口用：`>= NaN` 在 SQLite 里恒假，会静默返回空数组。
      where.push('t.occurred_at_ms >= ?')
      params.push(opts.sinceMs)
    }
    if (opts.excludeSessionId !== undefined) {
      where.push('t.session_id <> ?')
      params.push(opts.excludeSessionId)
    }
    if (opts.speaker !== undefined) {
      where.push('t.speaker = ?')
      params.push(opts.speaker)
    }
    const rows = this.db.prepare(
      `SELECT t.turn_id AS turnId, t.session_id AS sessionId, t.turn_index AS turnIndex,
              t.speaker AS speaker, t.occurred_at_ms AS occurredAtMs, b.body AS text
         FROM mem_turns t JOIN mem_bodies b ON b.body_ref = t.body_ref
        WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(t.occurred_at_ms, 0) DESC, t.turn_id
        LIMIT ?`,
    ).all(...params, limit) as Array<{
      turnId: string
      sessionId: string
      turnIndex: number
      speaker: string
      occurredAtMs: number | null
      text: string
    }>
    return rows.map((r) => ({
      turnId: r.turnId,
      sessionId: r.sessionId,
      turnIndex: r.turnIndex,
      speaker: r.speaker,
      text: r.text,
      occurredAtMs: r.occurredAtMs,
    }))
  }

  /**
   * 近期归档摘要：跨会话按生成时刻倒序取 `mem_summaries` 切片（⑦ 跨会话连续 S4）。
   *
   * 默认仅取 `subject_kind = 'session'`（排除 `compaction` 压缩中间态，避免把半截上下文
   * 当成已归档进展），且可按 `excludeSubjectId` / `excludeSyntheticSessions` 排除当前与合成会话。
   */
  recentSummaries(opts: {
    limit?: number
    sinceMs?: number
    subjectKinds?: readonly string[]
    excludeSubjectId?: string
    excludeSyntheticSessions?: boolean
  } = {}): RecentSummary[] {
    const rawLimit = opts.limit ?? 3
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : 1
    const kinds = (opts.subjectKinds ?? ['session']).filter((k) => k.trim() !== '')
    if (kinds.length === 0) return []
    const where: string[] = [
      's.scope = ?',
      "s.origin = 'live'",
      's.deleted_at_ms IS NULL',
      'b.body IS NOT NULL',
      "b.body <> ''",
      `s.subject_kind IN (${kinds.map(() => '?').join(',')})`,
    ]
    const params: Array<string | number> = [SCOPE, ...kinds]
    if (opts.excludeSyntheticSessions === true) {
      where.push("s.subject_id NOT LIKE 'subtask-%'")
      where.push("s.subject_id NOT LIKE 'prts-clock-%'")
    }
    if (opts.sinceMs !== undefined && Number.isFinite(opts.sinceMs)) {
      where.push('s.generated_at_ms >= ?')
      params.push(opts.sinceMs)
    }
    if (opts.excludeSubjectId !== undefined) {
      where.push('s.subject_id <> ?')
      params.push(opts.excludeSubjectId)
    }
    const rows = this.db.prepare(
      `SELECT s.summary_id AS summaryId, s.subject_kind AS subjectKind, s.subject_id AS subjectId,
              s.generated_at_ms AS generatedAtMs, b.body AS text
         FROM mem_summaries s JOIN mem_bodies b ON b.body_ref = s.body_ref
        WHERE ${where.join(' AND ')}
        ORDER BY s.generated_at_ms DESC, s.summary_id
        LIMIT ?`,
    ).all(...params, limit) as Array<{
      summaryId: string
      subjectKind: string
      subjectId: string
      generatedAtMs: number
      text: string
    }>
    return rows.map((r) => ({
      summaryId: r.summaryId,
      subjectKind: r.subjectKind,
      subjectId: r.subjectId,
      text: r.text,
      generatedAtMs: r.generatedAtMs,
    }))
  }

  /**
   * 阅读阶段（`reading.ts`，roadmap P1）的事实元数据二阶补查。
   *
   * 不挂 `MemoryHit`：`search()` 的投影面已横跨四张表，而 subject/slot/
   * sourceTurnIds 只有注入与召回这两个「组织上下文」的消费方才用。
   * IN 查询走主键，调用方按命中条数传参（注入 ≤ limit、召回 ≤ 20），代价可忽略。
   */
  factMeta(factIds: readonly string[]): Map<string, FactMeta> {
    const out = new Map<string, FactMeta>()
    if (factIds.length === 0) return out
    const rows = this.db.prepare(
      `SELECT fact_id, subject, predicate, slot, valid_from_ms, recorded_at_ms, source_turn_ids,
              confidence, applicable_when
         FROM mem_facts
        WHERE scope = ? AND fact_id IN (${factIds.map(() => '?').join(',')})`,
    ).all(SCOPE, ...factIds) as Array<{
      fact_id: string
      subject: string
      predicate: string
      slot: string | null
      valid_from_ms: number | null
      recorded_at_ms: number | null
      source_turn_ids: string | null
      confidence: number | null
      applicable_when: string | null
    }>
    for (const r of rows) {
      let sourceTurnIds: string[] = []
      if (r.source_turn_ids !== null) {
        try {
          const parsed = JSON.parse(r.source_turn_ids) as unknown
          if (Array.isArray(parsed)) sourceTurnIds = parsed.filter((x): x is string => typeof x === 'string')
        } catch { /* 投影损坏时按无来源处理，不阻断阅读阶段 */ }
      }
      out.set(r.fact_id, {
        subject: r.subject, predicate: r.predicate, slot: r.slot,
        validFromMs: r.valid_from_ms, recordedAtMs: r.recorded_at_ms, sourceTurnIds,
        confidence: r.confidence, applicableWhen: r.applicable_when,
      })
    }
    return out
  }

  /**
   * 按 `identity_key` 找在役事实（T1-a 会话卡去重）。
   *
   * `assertFact` 本身不做跨行去重：同一句话重复抽取会插两条事件。会话卡是
   * 周期性重跑的蒸馏产物，必须在写入前自己判重——否则每跑一次就多一份「偏好」，
   * 注入名额被自己复制品挤满。
   */
  factIdByIdentity(subject: string, predicate: string, object: string): string | undefined {
    const key = `${subject.trim().toLowerCase()}|${predicate.trim().toLowerCase()}|${sha256hex(object)}`
    const row = this.db.prepare(
      `SELECT fact_id FROM mem_facts
        WHERE scope = ? AND identity_key = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
        LIMIT 1`,
    ).get(SCOPE, key) as { fact_id: string } | undefined
    return row?.fact_id
  }

  /**
   * turn 命中的实体提及（`mem_mentions` × `mem_entities`）。
   * 阅读阶段拿它做主题卡聚合键；`mentionCount` 供消费方过滤枢纽实体。
   *
   * **SQL 抽成常量是为了让它可被计划测试钉住**：`e.scope = ?` 写成 JOIN 条件时，
   * SQLite 会选「先扫 scope='prts' 的全部实体、再逐个回查 mentions」——基准库上
   * 单次 646ms；`CROSS JOIN` 强制先按 turn_id 筛（1.0ms）。这条差异只能靠
   * `EXPLAIN QUERY PLAN` 断言，所以查询文本必须能被测试拿到。
   * 见 `test/memory/turn-entities-plan.test.ts`。
   */
  turnEntities(turnIds: readonly string[]): Map<string, TurnEntityMention[]> {
    const out = new Map<string, TurnEntityMention[]>()
    if (turnIds.length === 0) return out
    const rows = this.db.prepare(turnEntitiesSql(turnIds.length)).all(...turnIds, SCOPE) as Array<{
      turn_id: string
      entity_key: string
      name: string
      mention_count: number
    }>
    for (const r of rows) {
      const list = out.get(r.turn_id) ?? []
      list.push({ key: r.entity_key, name: r.name, mentionCount: r.mention_count })
      out.set(r.turn_id, list)
    }
    return out
  }

  /** 当前库里的 fact 条数（含已删除）。 */
  countFacts(): number {
    return (this.db.prepare('SELECT count(*) c FROM mem_facts WHERE scope = ?').get(SCOPE) as { c: number }).c
  }

  private factCursor(): number {
    const row = this.db.prepare(
      'SELECT fact_cursor_turn_rowid AS c FROM mem_consolidation WHERE scope = ?',
    ).get(SCOPE) as { c: number } | undefined
    return row?.c ?? 0
  }

  private setFactCursor(rowid: number): void {
    this.db.prepare(
      `INSERT INTO mem_consolidation
         (scope, cursor_turn_rowid, cursor_event_seq, updated_at_ms, budget_spent, fact_cursor_turn_rowid)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(scope) DO UPDATE SET
         fact_cursor_turn_rowid = excluded.fact_cursor_turn_rowid,
         updated_at_ms = excluded.updated_at_ms`,
    ).run(SCOPE, 0, 0, Date.now(), 0, rowid)
  }

  /**
   * 记录一条对话回合。
   *
   * 正文外置到 `mem_bodies`；事件的 `occurred_raw` 保留原始时间串，
   * `occurred_at_ms` 由 `parseTime` 解析——**解析失败也不丢原始串**（设计稿 §6.3）。
   */
  recordTurn(input: RecordTurnInput): string {
    if (input.sourceTrust !== undefined && !isValidSourceTrust(input.sourceTrust)) {
      throw new Error(`recordTurn: invalid sourceTrust ${String(input.sourceTrust)}`)
    }
    if (
      input.spokenOffset !== undefined
      && (typeof input.spokenOffset !== 'number' || !Number.isInteger(input.spokenOffset) || input.spokenOffset < 0)
    ) {
      throw new Error(`recordTurn: spokenOffset 必须是非负整数，收到 ${String(input.spokenOffset)}`)
    }
    const now = Date.now()
    const turnId = input.dedupeKey === undefined
      ? `turn-${randomUUID()}`
      : `turn-${sha256hex(input.dedupeKey).slice(0, 32)}`

    // 幂等：同一 dedupeKey 已存在就直接返回，不重写 body、不追加事件。
    if (this.db.prepare('SELECT 1 AS x FROM mem_turns WHERE turn_id = ?').get(turnId) !== undefined) {
      return turnId
    }
    const bodyRef = `body-${randomUUID()}`
    const bodySha = sha256hex(input.text)
    if (input.occurredAtMs !== undefined && !Number.isFinite(input.occurredAtMs)) {
      throw new Error('recordTurn: occurredAtMs 必须是有限数')
    }
    const occurredAtMs = input.occurredAtMs ?? (input.occurredRaw === undefined ? null : parseTime(input.occurredRaw))
    const occurredRaw = input.occurredRaw ?? (input.occurredAtMs === undefined ? null : new Date(input.occurredAtMs).toISOString())

    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare(
        `INSERT INTO mem_bodies (body_ref, sha256, body, byte_length, written_at_ms)
         VALUES (?,?,?,?,?)`,
      ).run(bodyRef, bodySha, input.text, Buffer.byteLength(input.text, 'utf8'), now)

      this.appendEvent({
        kind: 'turn.recorded',
        actor: input.actor,
        recordedAtMs: now,
        occurredAtMs,
        occurredRaw,
        payload: {
          turn_id: turnId,
          session_id: input.sessionId,
          turn_index: input.turnIndex,
          external_id: input.externalId ?? null,
          speaker: input.speaker,
          body_ref: bodyRef,
          body_sha256: bodySha,
          origin: input.origin ?? 'live',
          is_evidence: input.isEvidence ?? false,
          ...(input.sourceTrust === undefined ? {} : { source_trust: input.sourceTrust }),
          ...(input.spokenOffset === undefined ? {} : { spoken_offset: input.spokenOffset }),
        },
      })
      this.db.exec('COMMIT')
      return turnId
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  /**
   * 补写语音播报打断边界（ADR-16 / P3-c）：
   * 追加 `turn.spoken-offset-updated` 事件并同步更新 `mem_turns.spoken_offset`。
   */
  updateSpokenOffset(input: UpdateSpokenOffsetInput): void {
    if (typeof input.turnId !== 'string' || input.turnId.trim() === '') {
      throw new Error('updateSpokenOffset: turnId 必须是非空字符串')
    }
    if (
      typeof input.spokenOffset !== 'number'
      || !Number.isInteger(input.spokenOffset)
      || input.spokenOffset < 0
    ) {
      throw new Error(`updateSpokenOffset: spokenOffset 必须是非负整数，收到 ${String(input.spokenOffset)}`)
    }
    const existing = this.db.prepare(
      'SELECT turn_id FROM mem_turns WHERE turn_id = ? AND deleted_at_ms IS NULL',
    ).get(input.turnId) as { turn_id: string } | undefined
    if (existing === undefined) {
      throw new Error(`updateSpokenOffset: turn 不存在或已删除 ${input.turnId}`)
    }
    const now = input.recordedAtMs ?? Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.appendEvent({
        kind: 'turn.spoken-offset-updated',
        actor: input.actor,
        recordedAtMs: now,
        payload: {
          turn_id: input.turnId,
          spoken_offset: input.spokenOffset,
        },
      })
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  search(q: MemoryQuery): MemoryHit[] {
    const nowMs = q.nowMs ?? Date.now()
    const origins = q.includeOrigin ?? ['live']
    if (origins.length === 0) return []
    const scope = q.scope ?? SCOPE
    const limit = q.limit ?? DEFAULT_LIMIT
    const tokens = tokenize(q.text)
    if (tokens.length === 0) return []
    // P1a：查询里的时间线索（yesterday / 3 days ago / on 2023-04-10 / in 2023 …）
    // 变成 [fromMs, toMs] 窗口；落在窗口内的 turn 加权，不改过滤（过滤会丢证据）。
    const temporalHints = parseTemporalHints(q.text, q.hintAnchorMs ?? nowMs)
    const temporalBoostFor = (atMs: number | null): number => {
      if (atMs === null || temporalHints.length === 0) return 1
      for (const h of temporalHints) {
        if (atMs >= h.fromMs && atMs <= h.toMs) return TEMPORAL_HINT_BOOST
      }
      return 1
    }

    const cap = limit * 4
    const originSlots = origins.map(() => '?').join(',')
    // 分路的依据是 tokenizer 能力，不是查询语言（2026-11-01 实测）：
    // `trigram` 对 >=3 字符有效（英文子串、中文 3 字以上），对中文 2 字"镜头"恒为 0；
    // `unicode61` / `porter` 连中文 3 字都是 0，所以不用它们。
    const longTokens = tokens.filter((t) => [...t].length >= 3)
    const shortTokens = tokens.filter((t) => [...t].length < 3)

    // 两路的分数尺度不可比（bm25 越小越好 vs 命中词数越大越好），所以只比名次：
    // RRF（Reciprocal Rank Fusion）。§6.5 否决「三路分流」的理由是计分口径不可比，
    // 排名融合是这个顾虑的正面解法，而不是绕开它。
    const RRF_K = 60
    const fused = new Map<string, { hit: MemoryHit; rrf: number }>()
    const mergeRecall = (hits: MemoryHit[], path: RecallPath, weight: number, mode: 'add' | 'max'): void => {
      hits.forEach((h, i) => {
        const add = weight / (RRF_K + i + 1)
        const prev = fused.get(h.id)
        if (prev === undefined) fused.set(h.id, { hit: { ...h, recallPath: path, recallPaths: [path] }, rrf: add })
        else {
          prev.rrf = mode === 'max' ? Math.max(prev.rrf, add) : prev.rrf + add
          // 多路召回时记全来源：只留首次标签会让「向量是否真的立功」无法回答，
          // 而这正是本轮改动要回答的问题。
          const paths = prev.hit.recallPaths ?? [prev.hit.recallPath]
          if (!paths.includes(path)) {
            paths.push(path)
            prev.hit.recallPaths = paths
          }
        }
      })
    }
    const rank = (hits: MemoryHit[], path: RecallPath, weight = 1): void => {
      mergeRecall(hits, path, weight, 'add')
    }
    const rankFloor = (hits: MemoryHit[], path: RecallPath, weight = 1): void => {
      mergeRecall(hits, path, weight, 'max')
    }

    const ftsMatch = longTokens.length === 0
      ? null
      : longTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')

    // ---- 阶段一：session 级粗筛（v2.12）----
    // turn 级从 491 个候选里选 8 个，噪声淹信号（any@8 38.8%）；先定位 session
    // （每题中位 48 选 10）能把搜索空间压到约 100 turn，实测 all@10 80.8%。
    // 注意不能复用 turn 级索引聚合（实测只到 55.8%，低 25pp）——必须是真的 session 索引。
    // 默认关闭（0）：两阶段的**阶段一算法**还没选对。实测把它打开后 any@8 从
    // 38.8% 掉到 34.0%——因为阶段一用 FTS5 bm25 做长文档粗筛，any@3 只有 14.7%，
    // 而离线用「token 重叠 / sqrt(词数)」能到 85.6%（差 5.8 倍）。bm25 的打分被
    // session 聚合文本的长度稀释了。
    // 2026-11-14 实测证伪了「修好阶段一打分就能开」这条路（design-unbounded-context
    // §11.5，探针 scripts/probe-session-stage1.mjs）：那个 85.6% 的口径是「每题中位 48 个
    // 候选里选 3 个」，即题目自带 haystack 内部检索；换算到全库 23,854 个 session 竞争，
    // 同一条打分器的 session any@3 只有 1.0%（gold 首个位次中位 256），比 bm25 直接排序
    // （16.0%）还差一个数量级。bm25 的 top-200 已覆盖 84% 的 gold session——召回不是
    // 短板，**这层尺度下没有可用信号才是**。所以别再改阶段一权重：要动就动候选生成
    // （事实/摘要/向量表示）。
    const sessionLimit = q.sessionLimit ?? 0
    let allowedSessions: string[] | null = null
    if (sessionLimit > 0 && ftsMatch !== null) {
      const sessRows = this.db.prepare(
        `SELECT s.session_id AS sid
           FROM mem_fts_sessions
           JOIN mem_sessions s ON s.rowid = mem_fts_sessions.rowid
          WHERE mem_fts_sessions MATCH ?
            AND s.scope = ? AND s.origin IN (${originSlots})
          ORDER BY bm25(mem_fts_sessions)
          LIMIT ?`,
      ).all(ftsMatch, scope, ...origins, sessionLimit) as Array<{ sid: string }>
      // 阶段一颗粒无收时退回全库，避免「session 索引缺失 → 永远查不到」的静默失效
      if (sessRows.length > 0) allowedSessions = sessRows.map((r) => r.sid)
    }
    const sessionFilter = allowedSessions === null
      ? ''
      : ` AND t.session_id IN (${allowedSessions.map(() => '?').join(',')})`
    const sessionArgs = allowedSessions ?? []

    // ---- 路 1：FTS5 trigram（按 bm25 升序，越小越相关）----
    const ftsFacts: MemoryHit[] = ftsMatch === null ? [] : (
      this.db.prepare(
        `SELECT f.fact_id, f.provenance, f.origin, f.importance, f.recorded_at_ms, f.access_count, b.body
           FROM mem_fts_facts
           JOIN mem_facts f ON f.rowid = mem_fts_facts.rowid
           LEFT JOIN mem_bodies b ON b.body_ref = f.body_ref
          WHERE mem_fts_facts MATCH ?
            AND f.scope = ? AND f.deleted_at_ms IS NULL ${q.includeRetired ? '' : 'AND f.retired_at_ms IS NULL'}
            AND f.origin IN (${originSlots})
          ORDER BY bm25(mem_fts_facts)
          LIMIT ?`,
      ).all(ftsMatch, scope, ...origins, cap) as Array<{
        fact_id: string
        provenance: 'stated' | 'inferred'
        origin: Origin
        importance: number
        recorded_at_ms: number
        body: string | null
      }>
    ).map((r) => ({
      kind: 'fact' as const,
      id: r.fact_id,
      // importance 是写入时的强度，这里是**折算后的有效强度**（Wave 5）：
      // 衰减是纯函数而不是写回，理由见 lifecycle.ts 头部。
      score: (1 + RECENCY_WEIGHT * recency(r.recorded_at_ms, nowMs))
        * (0.5 + rowImportance(r, nowMs)),
      provenance: r.provenance,
      origin: r.origin,
      text: r.body ?? '',
      recallPath: 'fts-trigram' as RecallPath,
    }))

    const ftsTurns: MemoryHit[] = ftsMatch === null ? [] : (
      this.db.prepare(
        `SELECT t.turn_id, t.session_id, t.turn_index, t.external_id, t.origin,
                t.occurred_at_ms, t.occurred_raw, b.body
           FROM mem_fts_turns
           JOIN mem_turns t ON t.rowid = mem_fts_turns.rowid
           LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
          WHERE mem_fts_turns MATCH ?
            AND t.scope = ? AND t.deleted_at_ms IS NULL
            AND t.origin IN (${originSlots})${sessionFilter}
          ORDER BY bm25(mem_fts_turns)
          LIMIT ?`,
      ).all(ftsMatch, scope, ...origins, ...sessionArgs, cap) as unknown as Array<{
        turn_id: string
        session_id: string
        turn_index: number
        external_id: string | null
        origin: Origin
        occurred_at_ms: number | null
        occurred_raw: string | null
        body: string | null
      }>
    ).map((r) => ({
      kind: 'turn' as const,
      id: r.turn_id,
      score: (1 + RECENCY_WEIGHT * (r.occurred_at_ms === null ? 0.5 : recency(r.occurred_at_ms, nowMs))) * temporalBoostFor(r.occurred_at_ms),
      origin: r.origin,
      sessionId: r.session_id,
      turnIndex: r.turn_index,
      ...(r.external_id === null ? {} : { externalId: r.external_id }),
      occurredAtMs: r.occurred_at_ms,
      ...(r.occurred_raw === null ? {} : { occurredRaw: r.occurred_raw }),
      text: r.body ?? '',
      recallPath: 'fts-trigram' as RecallPath,
    }))

    // ---- 画像路（v2.15 闸门）：独立表 + 独立 FTS + 独立名额 ----
    // Wave 0 实测：画像与普通 fact 混池时，37–43 条画像里无关的靠字面匹配挤进 top-8。
    // 身份独立是前提，名额独立是保证——两者缺一，画像永远选不中。
    const profileQuota = q.profileQuota ?? 0
    const profileHits: MemoryHit[] = profileQuota <= 0 || ftsMatch === null ? [] : (
      this.db.prepare(
        `SELECT p.profile_id, p.subject, p.aspect, p.profile_body, p.confidence
           FROM mem_fts_profiles
           JOIN mem_profiles p ON p.rowid = mem_fts_profiles.rowid
          WHERE mem_fts_profiles MATCH ?
            AND p.scope = ? AND p.deleted_at_ms IS NULL
            AND p.origin IN (${originSlots})
          ORDER BY bm25(mem_fts_profiles)
          LIMIT ?`,
      ).all(ftsMatch, scope, ...origins, profileQuota * 4) as Array<{
        profile_id: string
        subject: string
        aspect: string
        profile_body: string
        confidence: number
      }>
    ).map((r) => ({
      kind: 'profile' as const,
      // id 必须带命名空间前缀：`fused` 是按 id 合并的 Map，若 profile 与某条 fact
      // 同 id，后者的 kind 会被吞掉——实测就是「12 条画像命中、最终 0 条进结果」。
      id: `profile-${r.profile_id}`,
      // 画像没有时间衰减——它是归纳产物，不随原对话变旧
      score: 0.5 + r.confidence,
      origin: origins[0] ?? 'live',
      text: r.profile_body,
      recallPath: 'profile' as RecallPath,
    }))

    // ---- 摘要路（Wave B）：情景大意 ----
    // 与画像路同构：独立表、独立 FTS、独立名额。默认 0，保证不开摘要路时基线一字不变。
    const summaryQuota = q.summaryQuota ?? 0
    const summaryRows: Array<{ summary_id: string; body: string | null; source_turn_ids: string | null }> =
      summaryQuota <= 0 || ftsMatch === null ? [] : this.db.prepare(
        `SELECT s.summary_id, b.body, s.source_turn_ids
           FROM mem_fts_summaries
           JOIN mem_summaries s ON s.rowid = mem_fts_summaries.rowid
           LEFT JOIN mem_bodies b ON b.body_ref = s.body_ref
          WHERE mem_fts_summaries MATCH ?
            AND s.scope = ? AND s.deleted_at_ms IS NULL
            AND s.origin IN (${originSlots})
          ORDER BY bm25(mem_fts_summaries)
          LIMIT ?`,
      ).all(ftsMatch, scope, ...origins, summaryQuota * 4) as never
    const summaryHits: MemoryHit[] = summaryRows.map((r) => ({
      kind: 'summary' as const,
      // 命名空间前缀：fused 是按 id 合并的 Map，与 fact 同 id 时 kind 会被吞
      id: `summary-${r.summary_id}`,
      score: 1 + RECENCY_WEIGHT * 0.5,
      origin: origins[0] ?? 'live',
      text: r.body ?? '',
      recallPath: 'fts-trigram' as RecallPath,
    }))

    // ---- 摘要回表（C，2026-11-14）：摘要只是入口，答案在原文 ----
    // 此前摘要命中只产出 `kind:'summary'`，而门禁脚本只统计 `kind === 'turn'`
    // （`scripts/eval-longmemeval-retrieval.mjs`），于是这条路的 any@8 贡献**恒为 0**——
    // 生成再多摘要也测不出来。设计稿 §流式窗口 写的「命中摘要回表取原文」就是这条桥。
    // 权重显著低于直接命中：摘要有损，它是「指路牌」不是「证据本身」
    // （同 spread 的教训——扩散候选与直接命中同权时 any@8 掉 31pp）。
    // 注：基准库 `mem_summaries=0`，本条对 479 题**当前零影响**，G1 不可能因它退化。
    const SUMMARY_EXPAND_WEIGHT = 0.5
    const expandedTurns = this.expandTurnsByIds(
      collectSourceTurnIds(summaryRows),
      scope,
      origins,
      originSlots,
      nowMs,
      temporalBoostFor,
      'summary-expand',
    )

    rank(ftsFacts, 'fts-trigram')
    rank(ftsTurns, 'fts-trigram')
    rank(profileHits, 'profile')
    rank(summaryHits, 'fts-trigram')
    // 回表候选排在摘要之后、权重更低：它们是摘要指向的原文，不是直接命中。
    rank(expandedTurns, 'summary-expand', SUMMARY_EXPAND_WEIGHT)

    // ---- 认知编译器三投影回表展开（P1-e / ADR-02）：默认 0 关闭，保证 479 题基线零漂移 ----
    const POLICY_EXPAND_WEIGHT = 0.15
    const POLICY_SEMANTIC_EXPAND_WEIGHT = 0.94
    const POLICY_FALLBACK_WEIGHT = 0.08
    const collectRuleTurnIds = (rules: readonly PolicyRuleRow[]): string[] => {
      const seen = new Set<string>()
      const ids: string[] = []
      for (const r of rules) {
        // sourceTurnIds 按写入时间正序排列，展开截断时优先取最新 turn（倒序），避免长会话只留开头丢掉后续进展
        for (let i = r.sourceTurnIds.length - 1; i >= 0; i--) {
          const tid = r.sourceTurnIds[i]
          if (tid !== undefined && tid !== '' && !seen.has(tid)) {
            seen.add(tid)
            ids.push(tid)
          }
        }
      }
      return ids
    }
    const policyQuota = q.policyQuota ?? 0
    if (policyQuota > 0) {
      const hasPolicyVec = q.queryVector !== undefined && q.queryVector.length > 0
      if (hasPolicyVec) {
        const matchedRules = searchActivePolicyRules(this.db, {
          text: q.text,
          scope,
          origins,
          limit: 4,
          queryVector: q.queryVector,
          minSim: q.policyMinSim ?? 0.50,
          semanticOnly: true,
        })
        if (matchedRules.length > 0) {
          const policyTurnIds = collectRuleTurnIds(matchedRules).slice(0, 2)
          const policyExpanded = this.expandTurnsByIds(
            policyTurnIds,
            scope,
            origins,
            originSlots,
            nowMs,
            temporalBoostFor,
            'policy-expand',
          )
          if (isPreferenceSeekingQuery(q.text)) {
            rankFloor(policyExpanded, 'policy-expand', POLICY_SEMANTIC_EXPAND_WEIGHT)
          } else {
            rank(policyExpanded, 'policy-expand', POLICY_EXPAND_WEIGHT)
          }
        }
      } else {
        const matchedRules = searchActivePolicyRules(this.db, {
          text: q.text,
          scope,
          origins,
          limit: policyQuota * 2,
        })
        const expandCap = policyQuota * 2
        if (matchedRules.length > 0) {
          const policyTurnIds = collectRuleTurnIds(matchedRules).slice(0, expandCap)
          const policyExpanded = this.expandTurnsByIds(
            policyTurnIds,
            scope,
            origins,
            originSlots,
            nowMs,
            temporalBoostFor,
            'policy-expand',
          )
          rank(policyExpanded, 'policy-expand', POLICY_EXPAND_WEIGHT)
        } else if (isPreferenceSeekingQuery(q.text)) {
          // 仅在查询显式寻求推荐/偏好时才回退到全量活跃偏好规则；寒暄或无关短句不灌入无关旧偏好原文
          const activeRules = listActivePolicyRules(this.db, { scope, origins, limit: policyQuota * 2 })
          const policyTurnIds = collectRuleTurnIds(activeRules).slice(0, expandCap)
          const policyExpanded = this.expandTurnsByIds(
            policyTurnIds,
            scope,
            origins,
            originSlots,
            nowMs,
            temporalBoostFor,
            'policy-expand',
          )
          rank(policyExpanded, 'policy-expand', POLICY_FALLBACK_WEIGHT)
        }
      }
    }

    const TIMELINE_EXPAND_WEIGHT = 0.12
    const timelineQuota = q.timelineQuota ?? 0
    if (timelineQuota > 0) {
      const tlEvents = queryTimeline(this.db, { scope, origins, text: q.text, limit: timelineQuota * 4 })
      const seen = new Set<string>()
      const tlTurnIds: string[] = []
      for (const ev of tlEvents) {
        for (const tid of ev.sourceTurnIds) {
          if (tid !== '' && !seen.has(tid)) {
            seen.add(tid)
            tlTurnIds.push(tid)
          }
        }
      }
      const timelineExpanded = this.expandTurnsByIds(
        tlTurnIds.slice(0, timelineQuota * 2),
        scope,
        origins,
        originSlots,
        nowMs,
        temporalBoostFor,
        'timeline-expand',
      )
      rankFloor(timelineExpanded, 'timeline-expand', TIMELINE_EXPAND_WEIGHT)
    }

    const WORLD_STATE_EXPAND_WEIGHT = 0.25
    const WORLD_STATE_SEMANTIC_EXPAND_WEIGHT = 0.94
    const worldStateQuota = q.worldStateQuota ?? 0
    let retiredWorldTurnIds: Set<string> | null = null
    if (worldStateQuota > 0) {
      const hasWsVec = q.queryVector !== undefined && q.queryVector.length > 0
      const semanticStates = hasWsVec
        ? searchActiveWorldStates(this.db, {
            text: q.text,
            scope,
            origins,
            limit: 4,
            queryVector: q.queryVector,
            minSim: q.worldStateMinSim ?? 0.52,
            semanticOnly: true,
          })
        : []
      const semWsTurnIds: string[] = []
      const semWsTurnSet = new Set<string>()
      for (const st of semanticStates) {
        for (let i = st.sourceTurnIds.length - 1; i >= 0; i--) {
          const tid = st.sourceTurnIds[i]
          if (tid !== undefined && tid !== '' && !semWsTurnSet.has(tid)) {
            semWsTurnSet.add(tid)
            semWsTurnIds.push(tid)
          }
        }
      }
      const topSemWsTurnIds = semWsTurnIds.slice(0, 2)
      const topSemWsTurnSet = new Set(topSemWsTurnIds)
      if (topSemWsTurnIds.length > 0) {
        const wsSemExpanded = this.expandTurnsByIds(
          topSemWsTurnIds,
          scope,
          origins,
          originSlots,
          nowMs,
          temporalBoostFor,
          'world-state-expand',
        )
        rankFloor(wsSemExpanded, 'world-state-expand', WORLD_STATE_SEMANTIC_EXPAND_WEIGHT)
      }

      const matchedStates = searchActiveWorldStates(this.db, {
        text: q.text,
        scope,
        origins,
        limit: worldStateQuota * 2,
      })
      const activeWsTurnIds: string[] = []
      const activeWsTurnSet = new Set<string>(topSemWsTurnSet)
      const pairKeys = new Set<string>()
      const pairs: Array<{ subjectNorm: string; slotKey: string }> = []
      for (const st of [...semanticStates, ...matchedStates]) {
        if (
          st.pinned
          || st.confirmationBasis === 'owner-stated'
          || (st.confirmationBasis === 'model-inferred' && st.sourceTrust !== 'external' && !isAdditiveWorldSlot(st.slotKey))
        ) {
          const subjectNorm = canonicalizeSubjectNorm(st.subject)
          const pk = `${subjectNorm}\u0000${st.slotKey}`
          if (!pairKeys.has(pk)) {
            pairKeys.add(pk)
            pairs.push({ subjectNorm, slotKey: st.slotKey })
          }
        }
        for (let i = st.sourceTurnIds.length - 1; i >= 0; i--) {
          const tid = st.sourceTurnIds[i]
          if (tid !== undefined && tid !== '' && !activeWsTurnSet.has(tid)) {
            activeWsTurnSet.add(tid)
            activeWsTurnIds.push(tid)
          }
        }
      }
      const wsExpanded = this.expandTurnsByIds(
        activeWsTurnIds.slice(0, worldStateQuota * 2),
        scope,
        origins,
        originSlots,
        nowMs,
        temporalBoostFor,
        'world-state-expand',
      )
      if (hasWsVec) rankFloor(wsExpanded, 'world-state-expand', WORLD_STATE_EXPAND_WEIGHT)
      else rank(wsExpanded, 'world-state-expand', WORLD_STATE_EXPAND_WEIGHT)

      if (pairs.length > 0) {
        const retired = findRetiredStateTurnIds(this.db, { scope, origins, pairs })
        for (const activeId of activeWsTurnSet) retired.delete(activeId)
        if (retired.size > 0) retiredWorldTurnIds = retired
      }
    }

    // ---- 路 3：向量语义近邻（v2.17）----
    // 只覆盖派生项（fact / profile）：turn 是 24.6 万级，全量余弦不划算，且 turn 的
    // 瓶颈在粒度不在语义（v2.11：session@3 85.6% vs turn@8 38.8%）。
    // 依据：120 条归纳画像 × 3 道 preference 题，bm25 把目标画像排到 16 / 未命中 / 未命中，
    // 同一批数据换余弦后是 4 / 1 / 14，top-8 可答性 0/3 → 2/3。
    const semanticTopK = q.semanticTopK ?? 0
    const qv = q.queryVector
    if (semanticTopK > 0 && qv !== undefined && qv.length > 0) {
      const minSim = q.semanticMinSim ?? 0
      // 索引就绪 → 内存全量余弦（覆盖全部 24.6 万条 turn 向量）；未就绪 → 降级 SQL 路径。
      const indexed = this.vecIndex.query(qv, semanticTopK, minSim)
      let top: Array<{ ownerKind: string; ownerId: string; sim: number }>
      if (indexed !== null) {
        top = indexed
      } else {
        const sims = this.scanVectorsSql(qv, minSim)
        sims.sort((a, b) => b.sim - a.sim)
        top = sims.slice(0, semanticTopK)
      }

      // 回表取正文：按 top 的顺序重建，rank() 用数组下标当名次，顺序即名次。
      const factIds = top.filter((t) => t.ownerKind === 'fact').map((t) => t.ownerId)
      const profIds = top.filter((t) => t.ownerKind === 'profile').map((t) => t.ownerId)

      const factById = new Map<string, {
        fact_id: string
        provenance: 'stated' | 'inferred'
        origin: Origin
        importance: number
        recorded_at_ms: number
        body: string | null
      }>()
      if (factIds.length > 0) {
        const rows = this.db.prepare(
          `SELECT f.fact_id, f.provenance, f.origin, f.importance, f.recorded_at_ms, f.access_count, b.body
             FROM mem_facts f
             LEFT JOIN mem_bodies b ON b.body_ref = f.body_ref
            WHERE f.fact_id IN (${factIds.map(() => '?').join(',')})
              AND f.scope = ? AND f.deleted_at_ms IS NULL ${q.includeRetired ? '' : 'AND f.retired_at_ms IS NULL'}
              AND f.origin IN (${originSlots})`,
        ).all(...factIds, scope, ...origins) as unknown as Array<{
          fact_id: string
          provenance: 'stated' | 'inferred'
          origin: Origin
          importance: number
          recorded_at_ms: number
          body: string | null
        }>
        for (const r of rows) factById.set(r.fact_id, r)
      }

      const profById = new Map<string, { profile_id: string; profile_body: string; confidence: number }>()
      if (profIds.length > 0) {
        const rows = this.db.prepare(
          `SELECT profile_id, profile_body, confidence FROM mem_profiles
            WHERE profile_id IN (${profIds.map(() => '?').join(',')})
              AND scope = ? AND deleted_at_ms IS NULL
              AND origin IN (${originSlots})`,
        ).all(...profIds, scope, ...origins) as unknown as Array<{
          profile_id: string
          profile_body: string
          confidence: number
        }>
        for (const r of rows) profById.set(r.profile_id, r)
      }

      // turn 回表（2026-11-02）：此前只处理 fact/profile，turn 命中被静默丢弃——
      // 症状与「库里没有向量」完全一样，是最隐蔽的一处断点。
      // id 用裸 turn_id：与 FTS 路同 id，同一个 turn 被两路命中时才能在 `fused` 里合并名次。
      const turnIds = top.filter((t) => t.ownerKind === 'turn').map((t) => t.ownerId)
      const turnById = new Map<string, {
        turn_id: string
        session_id: string
        turn_index: number
        external_id: string | null
        origin: Origin
        occurred_at_ms: number | null
        occurred_raw: string | null
        body: string | null
      }>()
      if (turnIds.length > 0) {
        const rows = this.db.prepare(
          `SELECT t.turn_id, t.session_id, t.turn_index, t.external_id, t.origin,
                  t.occurred_at_ms, t.occurred_raw, b.body
             FROM mem_turns t
             LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
            WHERE t.turn_id IN (${turnIds.map(() => '?').join(',')})
              AND t.scope = ? AND t.deleted_at_ms IS NULL
              AND t.origin IN (${originSlots})`,
        ).all(...turnIds, scope, ...origins) as unknown as Array<{
          turn_id: string
          session_id: string
          turn_index: number
          external_id: string | null
          origin: Origin
          occurred_at_ms: number | null
          occurred_raw: string | null
          body: string | null
        }>
        for (const r of rows) turnById.set(r.turn_id, r)
      }

      const semanticHits: MemoryHit[] = []
      for (const t of top) {
        if (t.ownerKind === 'fact') {
          const r = factById.get(t.ownerId)
          if (r === undefined) continue
          semanticHits.push({
            kind: 'fact',
            id: r.fact_id,
            score: (1 + RECENCY_WEIGHT * recency(r.recorded_at_ms, nowMs))
              * (0.5 + rowImportance(r, nowMs)),
            provenance: r.provenance,
            origin: r.origin,
            text: r.body ?? '',
            recallPath: 'semantic',
          })
        } else if (t.ownerKind === 'profile') {
          const r = profById.get(t.ownerId)
          if (r === undefined) continue
          semanticHits.push({
            kind: 'profile',
            // 同样的命名空间前缀：`fused` 按 id 合并，与 fact 同 id 时 kind 会被吞
            id: `profile-${r.profile_id}`,
            score: 0.5 + r.confidence,
            origin: origins[0] ?? 'live',
            text: r.profile_body,
            recallPath: 'semantic',
          })
        } else if (t.ownerKind === 'turn') {
          const r = turnById.get(t.ownerId)
          if (r === undefined) continue
          semanticHits.push({
            kind: 'turn',
            id: r.turn_id,
            score: (1 + RECENCY_WEIGHT * (r.occurred_at_ms === null ? 0.5 : recency(r.occurred_at_ms, nowMs))) * temporalBoostFor(r.occurred_at_ms),
            origin: r.origin,
            sessionId: r.session_id,
            turnIndex: r.turn_index,
            ...(r.external_id === null ? {} : { externalId: r.external_id }),
            occurredAtMs: r.occurred_at_ms,
            ...(r.occurred_raw === null ? {} : { occurredRaw: r.occurred_raw }),
            text: r.body ?? '',
            recallPath: 'semantic',
          })
        }
      }
      // 权重默认 0.5：等权 RRF 在 benchmark 的 temporal 题上 −11.8pp（roadmap 实测）。
      rank(semanticHits, 'semantic', q.semanticWeight ?? 0.5)
    }

    // ---- 路 2：LIKE 兜底（中文 2 字等短 token；FTS 颗粒无收时用全部 token 再兜一次）----
    // LIKE 兜底的存在理由只有一个：trigram 对中文 2 字恒为 0（设计意图见
    // test/memory/hybrid-search.test.ts 文件头）。判据必须按这个理由写，不能按
    // 「字符数 < 3」——实测（2026-11-05，24.6 万行基准库）：`up` / `am` / `5k` / `gm`
    // 这类英文短词会触发一次全表 LIKE，单条 886–948ms、命中 4.5k–12.2 万行，
    // 而召回价值为零（`up` 命中 87,837 行）。它们把 single-session-assistant 的
    // 996ms/题、preference 的 902ms/题 拖成纯 FTS 题型的 3–5 倍。
    // 英文短词只在 FTS 颗粒无收时兜底：`AI` / `5k` 这类缩写 trigram 同样搜不到。
    const cjkShort = shortTokens.filter((t) => /[\u4e00-\u9fff]/.test(t))
    const likeTokens = cjkShort.length > 0
      ? cjkShort
      : (fused.size === 0 && tokens.length > 0 ? tokens : [])
    if (likeTokens.length > 0) {
      const pats = likeTokens.map((t) => `%${escapeLike(t)}%`)
      // fact 的可检索口径 = subject + predicate + body + slot（与 FTS 建索引的
      // 文本一致）。slot 不能漏：「咖啡/相机」这类 2 字主题名走的就是这条
      // LIKE 兜底（trigram 要 ≥3 字符），漏掉等于 2 字 slot 名不可检索。
      const factConds = likeTokens
        .map(() => "(b.body LIKE ? ESCAPE '\\' OR f.subject LIKE ? ESCAPE '\\' OR f.predicate LIKE ? ESCAPE '\\' OR f.slot LIKE ? ESCAPE '\\')")
        .join(' OR ')
      const turnConds = likeTokens.map(() => "b.body LIKE ? ESCAPE '\\'").join(' OR ')
      const factHitExpr = likeTokens
        .map(() => `(CASE WHEN b.body LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END
                       + CASE WHEN f.subject LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END
                       + CASE WHEN f.predicate LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END
                       + CASE WHEN f.slot LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)`)
        .join(' + ')
      const turnHitExpr = likeTokens
        .map(() => `(CASE WHEN b.body LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)`)
        .join(' + ')

      const hasFtsHits = ftsFacts.length > 0 || ftsTurns.length > 0
      const likeFacts = (this.db.prepare(
        `SELECT f.fact_id, f.provenance, f.origin, f.importance, f.recorded_at_ms, f.access_count, b.body,
                (${factHitExpr}) AS hit_count
           FROM mem_facts f
           LEFT JOIN mem_bodies b ON b.body_ref = f.body_ref
          WHERE f.scope = ? AND f.deleted_at_ms IS NULL ${q.includeRetired ? '' : 'AND f.retired_at_ms IS NULL'}
            AND f.origin IN (${originSlots}) AND (${factConds})
          ORDER BY hit_count DESC, f.recorded_at_ms DESC
          LIMIT ?`,
      ).all(
        ...pats.flatMap((p) => [p, p, p, p]), scope, ...origins,
        ...pats.flatMap((p) => [p, p, p, p]), cap,
      ) as Array<{
        fact_id: string
        provenance: 'stated' | 'inferred'
        origin: Origin
        importance: number
        recorded_at_ms: number
        body: string | null
      }>).map((r) => ({
        kind: 'fact' as const,
        id: r.fact_id,
        score: (1 + RECENCY_WEIGHT * recency(r.recorded_at_ms, nowMs))
          * (0.5 + rowImportance(r, nowMs))
          * (hasFtsHits ? 1 : 1 + countHits(r.body, likeTokens)),
        provenance: r.provenance,
        origin: r.origin,
        text: r.body ?? '',
        recallPath: 'like' as RecallPath,
      }))

      const likeTurns = (this.db.prepare(
        `SELECT t.turn_id, t.session_id, t.turn_index, t.external_id, t.origin,
                t.occurred_at_ms, t.occurred_raw, b.body,
                (${turnHitExpr}) AS hit_count
           FROM mem_turns t
           LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
          WHERE t.scope = ? AND t.deleted_at_ms IS NULL
            AND t.origin IN (${originSlots}) AND (${turnConds})${sessionFilter}
          ORDER BY hit_count DESC, t.occurred_at_ms IS NULL, t.occurred_at_ms DESC
          LIMIT ?`,
      ).all(
        ...pats, scope, ...origins, ...pats, ...sessionArgs, cap,
      ) as unknown as Array<{
        turn_id: string
        session_id: string
        turn_index: number
        external_id: string | null
        origin: Origin
        occurred_at_ms: number | null
        occurred_raw: string | null
        body: string | null
      }>).map((r) => ({
        kind: 'turn' as const,
        id: r.turn_id,
        score: (1 + RECENCY_WEIGHT * (r.occurred_at_ms === null ? 0.5 : recency(r.occurred_at_ms, nowMs)))
          * (hasFtsHits ? 1 : 1 + countHits(r.body, likeTokens))
          * temporalBoostFor(r.occurred_at_ms),
        origin: r.origin,
        sessionId: r.session_id,
        turnIndex: r.turn_index,
        ...(r.external_id === null ? {} : { externalId: r.external_id }),
        occurredAtMs: r.occurred_at_ms,
        ...(r.occurred_raw === null ? {} : { occurredRaw: r.occurred_raw }),
        text: r.body ?? '',
        recallPath: 'like' as RecallPath,
      }))

      // 当长词 FTS5 已命中时，对 2 字中文 LIKE 兜底降权（0.35）且不叠乘无界 countHits：
      // 避免高频 2 字词（如「安装/设置」）在长文里重复出现把稀缺高 IDF 长词（如「iConnect」）挤出 top-K；
      // 纯短词查询（FTS 无命中）保持原权重 1.0 与 countHits。
      const likeWeight = hasFtsHits ? 0.35 : 1
      rank(likeFacts, 'like', likeWeight)
      rank(likeTurns, 'like', likeWeight)
    }

    // ---- 路 4：扩散激活（Wave 4）----
    // 从直接命中的 turn 抽实体当种子 → 沿 mem_links 取 1 跳邻居 → 邻居经
    // mem_mentions 翻译成候选 turn。**不递归**：2 跳在 108 万条边上会爆炸，
    // 且「朋友的朋友」与查询的相关性没有任何证据支持。
    // 放在所有直接路之后：种子必须是已经算过分的命中，否则无从扩散。
    const spreadHops = q.spreadHops ?? 0
    if (spreadHops > 0 && fused.size > 0) {
      const spreadMinWeight = q.spreadMinWeight ?? 2
      const spreadLimit = q.spreadLimit ?? 8
      const spreadSeeds = q.spreadSeeds ?? 5

      const seedTurns = [...fused.values()]
        .filter((x) => x.hit.kind === 'turn')
        .sort((a, b) => b.rrf - a.rrf)
        .slice(0, spreadSeeds)

      const seedKeys = new Set<string>()
      for (const s of seedTurns) {
        for (const e of extractEntities(s.hit.text)) seedKeys.add(e.key)
      }

      const keys = [...seedKeys]
      if (keys.length > 0) {
        const inClause = keys.map(() => '?').join(',')
        const neighbors = new Set<string>()
        // 边是无向的但只存一份（规范化 from_key < to_key），所以两个方向都要查
        for (const r of this.db.prepare(
          `SELECT to_key AS k FROM mem_links
            WHERE from_key IN (${inClause}) AND kind = 'cooccur' AND weight >= ?`,
        ).all(...keys, spreadMinWeight) as unknown as Array<{ k: string }>) neighbors.add(r.k)
        for (const r of this.db.prepare(
          `SELECT from_key AS k FROM mem_links
            WHERE to_key IN (${inClause}) AND kind = 'cooccur' AND weight >= ?`,
        ).all(...keys, spreadMinWeight) as unknown as Array<{ k: string }>) neighbors.add(r.k)
        // 把种子自己剔掉，否则只是把它们再召回一次、白白占名额
        for (const k of keys) neighbors.delete(k)

        const nb = [...neighbors]
        if (nb.length > 0) {
          const nbClause = nb.map(() => '?').join(',')
          // 命中邻居越多的 turn 越可能是扩散目标；*4 是给「已被直接命中」的重复留余量
          const cand = this.db.prepare(
            `SELECT m.turn_id AS turnId, COUNT(*) AS overlap
               FROM mem_mentions m
              WHERE m.entity_key IN (${nbClause})
              GROUP BY m.turn_id
              ORDER BY overlap DESC, m.turn_id
              LIMIT ?`,
          ).all(...nb, spreadLimit * 4) as unknown as Array<{ turnId: string; overlap: number }>

          const want = cand.filter((c) => !fused.has(c.turnId)).slice(0, spreadLimit)
          if (want.length > 0) {
            const rows = this.db.prepare(
              `SELECT t.turn_id, t.session_id, t.turn_index, t.external_id, t.origin,
                      t.occurred_at_ms, t.occurred_raw, b.body
                 FROM mem_turns t
                 LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
                WHERE t.turn_id IN (${want.map(() => '?').join(',')})
                  AND t.scope = ? AND t.deleted_at_ms IS NULL
                  AND t.origin IN (${originSlots})`,
            ).all(...want.map((w) => w.turnId), scope, ...origins) as unknown as Array<{
              turn_id: string
              session_id: string
              turn_index: number
              external_id: string | null
              origin: Origin
              occurred_at_ms: number | null
              occurred_raw: string | null
              body: string | null
            }>
            const byId = new Map(rows.map((r) => [r.turn_id, r]))
            const spreadHits: MemoryHit[] = []
            // 按 overlap 顺序重建——rank() 用数组下标当名次
            for (const w of want) {
              const r = byId.get(w.turnId)
              if (r === undefined) continue
              spreadHits.push({
                kind: 'turn',
                id: r.turn_id,
                // 扩散候选没有字面/语义分，用一个随命中邻居数递增的底分，
                // 让「命中 3 个邻居」比「命中 1 个邻居」排得前
                score: (1 + RECENCY_WEIGHT * (r.occurred_at_ms === null ? 0.5 : recency(r.occurred_at_ms, nowMs)))
                  * (1 + 0.1 * w.overlap) * temporalBoostFor(r.occurred_at_ms),
                origin: r.origin,
                sessionId: r.session_id,
                turnIndex: r.turn_index,
                ...(r.external_id === null ? {} : { externalId: r.external_id }),
                occurredAtMs: r.occurred_at_ms,
                ...(r.occurred_raw === null ? {} : { occurredRaw: r.occurred_raw }),
                text: r.body ?? '',
                recallPath: 'spread',
              })
            }
            // 折扣而不是同权：实测同权时扩散把 any@8 从 32.8% 砸到 1.6%，
            // 而 any@32 只掉 2.8pp——候选没丢，是排序被扩散顶掉了。
            // 扩散是关联证据，不是匹配证据，不该与直接命中平起平坐。
            rank(spreadHits, 'spread', SPREAD_RRF_WEIGHT)
          }
        }
      }
    }

    // 被匹配活跃 WorldState 同槽退役前驱的来源 turn，必须在全部直达路（含 LIKE）之后降权，
    // 防止旧状态字面词多、把取代它的当前活跃状态挤出前列（CC3）。
    if (retiredWorldTurnIds !== null) {
      for (const tid of retiredWorldTurnIds) {
        const entry = fused.get(tid)
        if (entry !== undefined) entry.rrf *= 0.1
      }
    }

    // 分组名额：fact 与 turn 分开取，避免一方挤满（见 MemoryQuery.factQuota 的注释）。
    // 名额是上限不是固定值——fact 不足时缺口给 turn，fact 为空时行为与不带配额完全一致。
    const scored = [...fused.values()]
      .map(({ hit, rrf }) => ({ ...hit, score: rrf * hit.score }))
      .sort((a, b) => b.score - a.score)
    const profiles = scored.filter((h) => h.kind === 'profile').slice(0, profileQuota)
    // 摘要也要独立名额：与 turn 同池竞争时，短文本的命中密度更高，不分名额会把 turn 挤掉
    const summaries = scored.filter((h) => h.kind === 'summary').slice(0, summaryQuota)
    // M2：归档观察独立配额（默认 0 保 479 题检索基线不变）
    const obsQuota = q.obsQuota ?? 0
    const obsHits: MemoryHit[] = obsQuota <= 0
      ? []
      : this.searchObservations({
        text: q.text,
        limit: obsQuota,
        tiers: ['archived'],
        includeExternal: false,
        ...(q.personaScopes === undefined ? {} : { personaScopes: q.personaScopes }),
      }).map((o, idx) => ({
        kind: 'observation' as const,
        id: o.obsId,
        score: 1 / (60 + idx + 1),
        origin: o.origin,
        occurredAtMs: o.eventDateMs,
        ...(o.eventDateRaw === null ? {} : { occurredRaw: o.eventDateRaw }),
        text: `[${o.priority} | ${o.entityKey}] ${o.summary}`,
        recallPath: 'observation' as RecallPath,
      }))
    const reserved = profiles.length + summaries.length + obsHits.length
    const factQuota = q.factQuota ?? Math.ceil((limit - reserved) / 2)
    const facts = scored.filter((h) => h.kind === 'fact').slice(0, factQuota)
    const turnQuota = Math.max(0, limit - reserved - facts.length)
    const rest: MemoryHit[] = []
    const diversityCap = q.diversityCap ?? 0
    if (diversityCap > 0) {
      const perSession = new Map<string, number>()
      for (const h of scored) {
        if (h.kind === 'fact' || h.kind === 'profile' || h.kind === 'summary' || h.kind === 'observation') continue
        if (rest.length >= turnQuota) break
        const sid = h.kind === 'turn' ? (h.sessionId ?? '') : ''
        const used = perSession.get(sid) ?? 0
        if (sid !== '' && used >= diversityCap) continue
        perSession.set(sid, used + 1)
        rest.push(h)
      }
    } else {
      rest.push(...scored.filter((h) => h.kind !== 'fact' && h.kind !== 'profile' && h.kind !== 'summary' && h.kind !== 'observation')
        .slice(0, turnQuota))
    }
    // 分组配额决定「谁入选」，组内已按 score 排好；合并后总量已 <= limit，
    // 不能再全局重排后截断——那会把配额保证的小组整体挤掉（实测 profile 被 fact 挤出）。
    return [...profiles, ...summaries, ...obsHits, ...facts, ...rest].slice(0, limit)
  }

  // ---- M2：热层观察账本（mem_observations + mem_fts_observations） ----

  recordObservation(input: RecordObservationInput): string {
    const obsId = `obs-${randomUUID()}`
    const now = input.observedAtMs ?? Date.now()
    const origin = input.origin ?? 'live'
    const personaScope: PersonaScope = input.personaScope ?? 'shared'
    const tier: ObservationTier = input.tier ?? 'active'
    const priority = input.priority ?? 'P1'
    const sourceTrust = coerceSourceTrust(input.sourceTrust ?? 'local')
    const entityKey = input.entityKey.trim().slice(0, 60)
    const summary = input.summary.trim().slice(0, 320)
    const sourceTurnIds = JSON.stringify([...new Set(input.sourceTurnIds)])
    const sourceFactIds = JSON.stringify([...new Set(input.sourceFactIds ?? [])])

    this.db.exec('BEGIN IMMEDIATE')
    try {
      const info = this.db.prepare(
        `INSERT INTO mem_observations (
           obs_id, scope, origin, persona_scope, tier, priority, entity_key, summary,
           event_date_ms, event_date_raw, observed_at_ms, source_trust,
           source_turn_ids, source_fact_ids, supersedes_obs_id, updated_at_ms
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        obsId, SCOPE, origin, personaScope, tier, priority, entityKey, summary,
        input.eventDateMs ?? null, input.eventDateRaw ?? null, now, sourceTrust,
        sourceTurnIds, sourceFactIds, input.supersedesObsId ?? null, now,
      )
      const ftsBody = `${entityKey} ${summary}`
      this.db.prepare('INSERT INTO mem_fts_observations(rowid, body) VALUES (?, ?)').run(info.lastInsertRowid, ftsBody)
      this.db.exec('COMMIT')
      return obsId
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  private mapObservationRow(r: {
    obs_id: string
    scope: string
    origin: Origin
    persona_scope: PersonaScope
    tier: ObservationTier
    priority: 'P0' | 'P1' | 'P2'
    entity_key: string
    summary: string
    event_date_ms: number | null
    event_date_raw: string | null
    observed_at_ms: number
    source_trust: SourceTrust
    source_turn_ids: string
    source_fact_ids: string
    supersedes_obs_id: string | null
    updated_at_ms: number
  }): ObservationRow {
    const parseArr = (raw: string): string[] => {
      try {
        const v = JSON.parse(raw)
        return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
      } catch { return [] }
    }
    return {
      obsId: r.obs_id,
      scope: r.scope,
      origin: r.origin,
      personaScope: r.persona_scope,
      tier: r.tier,
      priority: r.priority,
      entityKey: r.entity_key,
      summary: r.summary,
      eventDateMs: r.event_date_ms,
      eventDateRaw: r.event_date_raw,
      observedAtMs: r.observed_at_ms,
      sourceTrust: r.source_trust,
      sourceTurnIds: parseArr(r.source_turn_ids),
      sourceFactIds: parseArr(r.source_fact_ids),
      supersedesObsId: r.supersedes_obs_id,
      updatedAtMs: r.updated_at_ms,
    }
  }

  listHotObservations(opts: {
    limit?: number
    personaScope?: PersonaScope
    personaScopes?: readonly PersonaScope[]
    includeArchived?: boolean
    includeExternal?: boolean
    entity?: string
    fromMs?: number
    toMs?: number
  } = {}): ObservationRow[] {
    const limit = Math.max(1, Math.min(500, opts.limit ?? 60))
    const tiers = opts.includeArchived ? "('active','reflected','archived')" : "('active','reflected')"
    const where: string[] = [
      'scope = ?',
      "origin = 'live'",
      'deleted_at_ms IS NULL',
      `tier IN ${tiers}`,
    ]
    const args: Array<string | number> = [SCOPE]
    if (opts.includeExternal !== true) {
      where.push("source_trust <> 'external'")
    }
    if (opts.personaScopes !== undefined && opts.personaScopes.length > 0) {
      where.push(`persona_scope IN (${opts.personaScopes.map(() => '?').join(',')})`)
      args.push(...opts.personaScopes)
    } else if (opts.personaScope !== undefined) {
      where.push('persona_scope = ?')
      args.push(opts.personaScope)
    }
    if (opts.entity !== undefined && opts.entity.trim() !== '') {
      where.push('lower(entity_key) LIKE ?')
      args.push(`%${opts.entity.trim().toLowerCase()}%`)
    }
    if (opts.fromMs !== undefined && Number.isFinite(opts.fromMs)) {
      where.push('COALESCE(event_date_ms, observed_at_ms) >= ?')
      args.push(opts.fromMs)
    }
    if (opts.toMs !== undefined && Number.isFinite(opts.toMs)) {
      where.push('COALESCE(event_date_ms, observed_at_ms) <= ?')
      args.push(opts.toMs)
    }
    const rows = this.db.prepare(
      `SELECT obs_id, scope, origin, persona_scope, tier, priority, entity_key, summary,
              event_date_ms, event_date_raw, observed_at_ms, source_trust,
              source_turn_ids, source_fact_ids, supersedes_obs_id, updated_at_ms
         FROM mem_observations
        WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(event_date_ms, observed_at_ms) ASC, observed_at_ms ASC
        LIMIT ?`,
    ).all(...args, limit) as unknown as Parameters<MemoryStore['mapObservationRow']>[0][]
    return rows.map((r) => this.mapObservationRow(r))
  }

  searchObservations(opts: {
    text: string
    limit?: number
    tiers?: ObservationTier[]
    personaScopes?: readonly PersonaScope[]
    entity?: string
    fromMs?: number
    toMs?: number
    includeExternal?: boolean
  }): ObservationRow[] {
    const limit = Math.max(1, Math.min(100, opts.limit ?? 10))
    const tiers = opts.tiers && opts.tiers.length > 0 ? opts.tiers : ['active', 'reflected', 'archived']
    const tierClause = `o.tier IN (${tiers.map(() => '?').join(',')})`
    const tokens = tokenize(opts.text).filter((t) => t.length >= 2)
    const whereBase: string[] = [
      'o.scope = ?',
      "o.origin = 'live'",
      'o.deleted_at_ms IS NULL',
      tierClause,
    ]
    const baseArgs: Array<string | number> = [SCOPE, ...tiers]
    if (opts.includeExternal !== true) whereBase.push("o.source_trust <> 'external'")
    if (opts.personaScopes !== undefined && opts.personaScopes.length > 0) {
      whereBase.push(`o.persona_scope IN (${opts.personaScopes.map(() => '?').join(',')})`)
      baseArgs.push(...opts.personaScopes)
    }
    if (opts.entity !== undefined && opts.entity.trim() !== '') {
      whereBase.push('lower(o.entity_key) LIKE ?')
      baseArgs.push(`%${opts.entity.trim().toLowerCase()}%`)
    }
    if (opts.fromMs !== undefined && Number.isFinite(opts.fromMs)) {
      whereBase.push('COALESCE(o.event_date_ms, o.observed_at_ms) >= ?')
      baseArgs.push(opts.fromMs)
    }
    if (opts.toMs !== undefined && Number.isFinite(opts.toMs)) {
      whereBase.push('COALESCE(o.event_date_ms, o.observed_at_ms) <= ?')
      baseArgs.push(opts.toMs)
    }

    const found = new Map<string, ObservationRow>()
    // 1) FTS5 trigram（针对 >= 3 字符词）
    const ftsTokens = tokens.filter((t) => t.length >= 3).slice(0, 8)
    if (ftsTokens.length > 0) {
      const matchExpr = ftsTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
      try {
        const ftsRows = this.db.prepare(
          `SELECT o.obs_id, o.scope, o.origin, o.persona_scope, o.tier, o.priority, o.entity_key, o.summary,
                  o.event_date_ms, o.event_date_raw, o.observed_at_ms, o.source_trust,
                  o.source_turn_ids, o.source_fact_ids, o.supersedes_obs_id, o.updated_at_ms
             FROM mem_fts_observations f
             JOIN mem_observations o ON o.rowid = f.rowid
            WHERE mem_fts_observations MATCH ? AND ${whereBase.join(' AND ')}
            ORDER BY bm25(mem_fts_observations) ASC
            LIMIT ?`,
        ).all(matchExpr, ...baseArgs, limit) as unknown as Parameters<MemoryStore['mapObservationRow']>[0][]
        for (const r of ftsRows) found.set(r.obs_id, this.mapObservationRow(r))
      } catch { /* FTS 解析异常时回落 LIKE */ }
    }

    // 2) LIKE 兜底（覆盖 2 字中文与短词）
    if (found.size < limit && tokens.length > 0) {
      const pats = tokens.slice(0, 6).map((t) => `%${escapeLike(t)}%`)
      const likeConds = pats.map(() => "(o.entity_key LIKE ? ESCAPE '\\' OR o.summary LIKE ? ESCAPE '\\')").join(' OR ')
      const likeRows = this.db.prepare(
        `SELECT o.obs_id, o.scope, o.origin, o.persona_scope, o.tier, o.priority, o.entity_key, o.summary,
                o.event_date_ms, o.event_date_raw, o.observed_at_ms, o.source_trust,
                o.source_turn_ids, o.source_fact_ids, o.supersedes_obs_id, o.updated_at_ms
           FROM mem_observations o
          WHERE ${whereBase.join(' AND ')} AND (${likeConds})
          ORDER BY COALESCE(o.event_date_ms, o.observed_at_ms) DESC
          LIMIT ?`,
      ).all(...baseArgs, ...pats.flatMap((p) => [p, p]), limit) as unknown as Parameters<MemoryStore['mapObservationRow']>[0][]
      for (const r of likeRows) {
        if (!found.has(r.obs_id)) found.set(r.obs_id, this.mapObservationRow(r))
      }
    }

    // 3) 若查询词为空但给了 entity/日期范围，直接按时间列出
    if (found.size === 0 && tokens.length === 0) {
      const rows = this.db.prepare(
        `SELECT o.obs_id, o.scope, o.origin, o.persona_scope, o.tier, o.priority, o.entity_key, o.summary,
                o.event_date_ms, o.event_date_raw, o.observed_at_ms, o.source_trust,
                o.source_turn_ids, o.source_fact_ids, o.supersedes_obs_id, o.updated_at_ms
           FROM mem_observations o
          WHERE ${whereBase.join(' AND ')}
          ORDER BY COALESCE(o.event_date_ms, o.observed_at_ms) DESC
          LIMIT ?`,
      ).all(...baseArgs, limit) as unknown as Parameters<MemoryStore['mapObservationRow']>[0][]
      for (const r of rows) found.set(r.obs_id, this.mapObservationRow(r))
    }

    return [...found.values()].slice(0, limit)
  }

  archiveObservations(obsIds: readonly string[]): number {
    if (obsIds.length === 0) return 0
    const now = Date.now()
    const placeholders = obsIds.map(() => '?').join(',')
    const info = this.db.prepare(
      `UPDATE mem_observations SET tier = 'archived', updated_at_ms = ?
        WHERE obs_id IN (${placeholders}) AND deleted_at_ms IS NULL AND tier <> 'archived'`,
    ).run(now, ...obsIds)
    return Number(info.changes ?? 0)
  }

  applyReflectionCommit(opts: {
    baseSeq: number
    sourceTurnIds: string[]
    archiveIds: string[]
    create: RecordObservationInput[]
  }): { ok: boolean; conflicted?: boolean } {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const conflicts = this.detectWritebackConflicts(opts.baseSeq, { sourceTurnIds: opts.sourceTurnIds })
      if (conflicts.length > 0) {
        this.db.exec('ROLLBACK')
        return { ok: false, conflicted: true }
      }
      const now = Date.now()
      if (opts.archiveIds.length > 0) {
        const ph = opts.archiveIds.map(() => '?').join(',')
        this.db.prepare(
          `UPDATE mem_observations SET tier = 'archived', updated_at_ms = ?
            WHERE obs_id IN (${ph}) AND deleted_at_ms IS NULL`,
        ).run(now, ...opts.archiveIds)
      }
      const insertStmt = this.db.prepare(
        `INSERT INTO mem_observations (
           obs_id, scope, origin, persona_scope, tier, priority, entity_key, summary,
           event_date_ms, event_date_raw, observed_at_ms, source_trust,
           source_turn_ids, source_fact_ids, supersedes_obs_id, updated_at_ms
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      const ftsStmt = this.db.prepare('INSERT INTO mem_fts_observations(rowid, body) VALUES (?, ?)')
      for (const input of opts.create) {
        const obsId = `obs-${randomUUID()}`
        const entityKey = input.entityKey.trim().slice(0, 60)
        const summary = input.summary.trim().slice(0, 320)
        const info = insertStmt.run(
          obsId, SCOPE, input.origin ?? 'live', input.personaScope ?? 'shared',
          input.tier ?? 'reflected', input.priority ?? 'P1', entityKey, summary,
          input.eventDateMs ?? null, input.eventDateRaw ?? null, input.observedAtMs ?? now,
          coerceSourceTrust(input.sourceTrust ?? 'local'),
          JSON.stringify([...new Set(input.sourceTurnIds)]),
          JSON.stringify([...new Set(input.sourceFactIds ?? [])]),
          input.supersedesObsId ?? null, now,
        )
        ftsStmt.run(info.lastInsertRowid, `${entityKey} ${summary}`)
      }
      this.db.exec('COMMIT')
      return { ok: true }
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  /**
   * 批量写入向量（v2.17）。同一 `(owner_kind, owner_id)` 覆盖。
   *
   * 必须在一个事务里写完：分批提交会留下「一半 fact 是新模型向量、一半是旧模型」的
   * 中间态，而检索会静默跳过维度不符的那一半——症状只是「变差」，不报错。
   */
  putVectors(
    entries: Array<{ ownerKind: VectorOwnerKind; ownerId: string; vector: ArrayLike<number> }>,
    model: string,
  ): number {
    if (entries.length === 0) return 0
    const now = Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const stmt = this.db.prepare(
        `INSERT INTO mem_vectors (owner_kind, owner_id, model, dim, vector, updated_at_ms)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(owner_kind, owner_id) DO UPDATE SET
           model = excluded.model, dim = excluded.dim,
           vector = excluded.vector, updated_at_ms = excluded.updated_at_ms`,
      )
      for (const e of entries) {
        stmt.run(e.ownerKind, e.ownerId, model, e.vector.length, encodeVector(e.vector), now)
      }
      this.db.exec('COMMIT')
      // 索引已就绪时增量并入：调度器会持续补向量，每批都重载 5 秒不划算。
      // 未就绪或维度不符时 upsert 自行降级（语义检索退回 SQL 路径），不抛错。
      this.vecIndex.upsert(entries)
      return entries.length
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  /**
   * 给还没有向量的派生项补生成向量。
   *
   * 文本口径**必须与 FTS 索引一致**（fact = subject + predicate + body）。否则 bm25 与
   * 向量比较的其实是两段不同文本，融合结果就无法归因——本会话反复踩的就是这个坑
   * （v2.10 假上界、v2.12 离线/实现不一致、v2.16 探针自写排序）。
   *
   * 失败只影响单批：已成功的批次照常入库，不推进的部分下次重跑会自然被选中。
   */
  async embedPending(opts: {
    embedder: Embedder
    limit?: number
    kinds?: VectorOwnerKind[]
  }): Promise<{ embedded: number; failed: number }> {
    const limit = opts.limit ?? 200
    const kinds = opts.kinds ?? ['fact', 'profile']
    const pending: Array<{ ownerKind: VectorOwnerKind; ownerId: string; text: string }> = []

    if (kinds.includes('fact')) {
      const rows = this.db.prepare(
        `SELECT f.fact_id AS id, f.subject || ' ' || f.predicate || ' ' || COALESCE(b.body,'') AS text
           FROM mem_facts f
           LEFT JOIN mem_bodies b ON b.body_ref = f.body_ref
           LEFT JOIN mem_vectors v ON v.owner_kind = 'fact' AND v.owner_id = f.fact_id
          WHERE f.deleted_at_ms IS NULL AND f.retired_at_ms IS NULL
            AND (v.owner_id IS NULL OR v.model != ?)
          ORDER BY f.fact_id
          LIMIT ?`,
      ).all(opts.embedder.model, limit) as unknown as Array<{ id: string; text: string }>
      for (const r of rows) pending.push({ ownerKind: 'fact', ownerId: r.id, text: r.text })
    }

    const room = limit - pending.length
    if (kinds.includes('profile') && room > 0) {
      const rows = this.db.prepare(
        `SELECT p.profile_id AS id, p.profile_body AS text
           FROM mem_profiles p
           LEFT JOIN mem_vectors v ON v.owner_kind = 'profile' AND v.owner_id = p.profile_id
          WHERE p.deleted_at_ms IS NULL AND (v.owner_id IS NULL OR v.model != ?)
          ORDER BY p.profile_id
          LIMIT ?`,
      ).all(opts.embedder.model, room) as unknown as Array<{ id: string; text: string }>
      for (const r of rows) pending.push({ ownerKind: 'profile', ownerId: r.id, text: r.text })
    }

    // turn（2026-11-02 新增）：24.6 万级主检索对象。默认不含：全量向量化约 44 分钟，
    // 不能因为类型允许就让例行补齐突然跑满一小时。要 turn 必须显式传 `kinds: ['turn']`。
    // 文本口径 = body，与 `mem_fts_turns` 索引的列完全一致（fold.ts:150 写的也是 body）——
    // 口径不一致会让 bm25 与向量比较两段不同文本，融合结果无法归因（裁过三次）。
    // 排序用 rowid：24.6 万条时走主键顺序，且与批量向量化脚本的断点续跑顺序一致。
    const roomTurn = limit - pending.length
    if (kinds.includes('turn') && roomTurn > 0) {
      const rows = this.db.prepare(
        `SELECT t.turn_id AS id, b.body AS text
           FROM mem_turns t
           LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
           LEFT JOIN mem_vectors v ON v.owner_kind = 'turn' AND v.owner_id = t.turn_id
          WHERE t.deleted_at_ms IS NULL AND b.body IS NOT NULL
            AND (v.owner_id IS NULL OR v.model != ?)
          ORDER BY t.rowid
          LIMIT ?`,
      ).all(opts.embedder.model, roomTurn) as unknown as Array<{ id: string; text: string }>
      for (const r of rows) pending.push({ ownerKind: 'turn', ownerId: r.id, text: r.text })
    }

    const roomPolicy = limit - pending.length
    if (kinds.includes('policy_rule') && roomPolicy > 0) {
      const rows = this.db.prepare(
        `SELECT r.rule_id AS id,
                r.domain || ' ' || r.rule_text || COALESCE(' ' || r.applies_when, '') AS text
           FROM mem_policy_rules r
           LEFT JOIN mem_vectors v ON v.owner_kind = 'policy_rule' AND v.owner_id = r.rule_id
          WHERE r.deleted_at_ms IS NULL AND r.retired_at_ms IS NULL
            AND (v.owner_id IS NULL OR v.model != ?)
          ORDER BY r.rule_id
          LIMIT ?`,
      ).all(opts.embedder.model, roomPolicy) as unknown as Array<{ id: string; text: string }>
      for (const r of rows) pending.push({ ownerKind: 'policy_rule', ownerId: r.id, text: r.text })
    }

    const roomWorld = limit - pending.length
    if (kinds.includes('world_state') && roomWorld > 0) {
      const rows = this.db.prepare(
        `SELECT w.state_id AS id,
                w.subject || ' ' || w.slot_key || ' ' || w.current_value AS text
           FROM mem_world_states w
           LEFT JOIN mem_vectors v ON v.owner_kind = 'world_state' AND v.owner_id = w.state_id
          WHERE w.deleted_at_ms IS NULL AND w.status = 'active' AND w.retired_at_ms IS NULL
            AND (v.owner_id IS NULL OR v.model != ?)
          ORDER BY w.state_id
          LIMIT ?`,
      ).all(opts.embedder.model, roomWorld) as unknown as Array<{ id: string; text: string }>
      for (const r of rows) pending.push({ ownerKind: 'world_state', ownerId: r.id, text: r.text })
    }

    if (pending.length === 0) return { embedded: 0, failed: 0 }

    let embedded = 0
    let failed = 0
    // 单批 32 条：本机 bge-m3 单条约 20ms，32 条仍在一次请求的合理区间内
    const BATCH = 32
    for (let i = 0; i < pending.length; i += BATCH) {
      const batch = pending.slice(i, i + BATCH)
      let vecs: number[][]
      try {
        vecs = await opts.embedder.embed(batch.map((b) => b.text))
      } catch {
        failed += batch.length
        continue
      }
      const entries = batch.map((b, j) => ({ ownerKind: b.ownerKind, ownerId: b.ownerId, vector: vecs[j] }))
      const usable = entries.filter((e) => e.vector !== undefined && e.vector.length > 0)
      embedded += this.putVectors(usable, opts.embedder.model)
      failed += entries.length - usable.length
    }
    return { embedded, failed }
  }

  /** 向量覆盖情况——排查「为什么向量路没效果」时第一个要看的东西。 */
  // ---- V1-14 前瞻记忆：意图 ----

  /**
   * 建一条前瞻意图。时间校验是硬闸门（见 `validateFireAt`）——
   * 中文时间解析走「模型给绝对时刻 + 本地校验」（`docs/design-intent-memory-v1-14.md` 决策 1），
   * 模型的时间算术不可全信，越界一律拒绝而不是静默接受。
   */
  createIntent(input: CreateIntentInput): string {
    const now = Date.now()
    validateFireAt(input.fireAtMs, now)
    const conditionRaw = input.conditionRaw.trim()
    const action = input.action.trim()
    if (conditionRaw === '') throw new Error('intent: condition_raw 不能为空')
    if (action === '') throw new Error('intent: action 不能为空')
    const intentId = `int-${randomUUID()}`
    this.appendEvent({
      kind: 'intent.created',
      actor: input.actor,
      recordedAtMs: now,
      payload: {
        intent_id: intentId,
        condition_raw: conditionRaw,
        action,
        fire_at_ms: input.fireAtMs,
        created_at_ms: now,
        source_turn_id: input.sourceTurnId ?? null,
      },
    })
    return intentId
  }

  /**
   * 取消未触发的意图。
   *
   * 终态纪律：已 fired 的拒绝（状态不可倒退）；已 cancelled 的**幂等无操作**，
   * 且不改写首次记录的 `cancelled_at_ms`——重复取消不该让历史时刻漂移。
   */
  cancelIntent(input: { actor: ActorKind; intentId: string }): void {
    const row = this.getIntent(input.intentId)
    if (row === undefined) throw new Error(`intent: 不存在 ${input.intentId}`)
    if (row.status === 'fired') throw new Error('intent: 已触发的意图不能取消（状态不可倒退）')
    if (row.status === 'cancelled') return
    this.appendEvent({
      kind: 'intent.cancelled',
      actor: input.actor,
      recordedAtMs: Date.now(),
      payload: { intent_id: input.intentId, cancelled_at_ms: Date.now() },
    })
  }

  /**
   * 记一次**投递**。`firedAtMs` 是实际触发时刻，可能与计划时刻差很远
   * （方案 B：进程不在时下次启动补发）。非 pending 状态视为无操作——补触发可能重放。
   *
   * `sessionId` 是这条提醒被念给的那个会话。留痕只能由「真的进了本轮的 messages」
   * 触发（`intent-trigger.ts` 的 `markDelivered`），所以这个参数不是装饰：
   * 没有它，事后无法回答「这条提醒到底有没有说出口、说给了谁」。
   */
  markFired(input: { actor: ActorKind; intentId: string; firedAtMs: number; sessionId?: string }): void {
    const row = this.getIntent(input.intentId)
    if (row === undefined) throw new Error(`intent: 不存在 ${input.intentId}`)
    if (row.status !== 'pending') return
    this.appendEvent({
      kind: 'intent.fired',
      actor: input.actor,
      recordedAtMs: Date.now(),
      payload: {
        intent_id: input.intentId,
        fired_at_ms: input.firedAtMs,
        session_id: input.sessionId ?? null,
      },
    })
  }

  getIntent(intentId: string): IntentRow | undefined {
    const row = this.db.prepare(
      `SELECT intent_id, condition_raw, action, fire_at_ms, status, created_at_ms,
              fired_at_ms, cancelled_at_ms, source_turn_id, session_id
         FROM mem_intents WHERE intent_id = ?`,
    ).get(intentId) as unknown as RawIntentRow | undefined
    return row === undefined ? undefined : toIntentRow(row)
  }

  listIntents(opts: { status?: IntentStatus } = {}): IntentRow[] {
    const base = `SELECT intent_id, condition_raw, action, fire_at_ms, status, created_at_ms,
                         fired_at_ms, cancelled_at_ms, source_turn_id, session_id
                    FROM mem_intents`
    const rows = (opts.status === undefined
      ? this.db.prepare(`${base} ORDER BY created_at_ms DESC`).all()
      : this.db.prepare(`${base} WHERE status = ? ORDER BY created_at_ms DESC`).all(opts.status)) as unknown as RawIntentRow[]
    return rows.map(toIntentRow)
  }

  /**
   * 已到点、仍 pending 的意图，按计划时刻升序。
   * W3 的调度器在启动时用它做补触发，运行中用同一个查询判断是否到点。
   */
  dueIntents(nowMs: number): IntentRow[] {
    const rows = this.db.prepare(
      `SELECT intent_id, condition_raw, action, fire_at_ms, status, created_at_ms,
              fired_at_ms, cancelled_at_ms, source_turn_id, session_id
         FROM mem_intents
        WHERE status = 'pending' AND fire_at_ms <= ?
        ORDER BY fire_at_ms ASC`,
    ).all(nowMs) as unknown as RawIntentRow[]
    return rows.map(toIntentRow)
  }

  /**
   * **惦记着的事**：重要、且很久没被提起的事实。
   *
   * 这是给时钟（`wake-clock.ts`）的第三路数据源，也是唯一一条**不看时间截止**的：
   * 到期意图看 `fire_at_ms`、停滞任务看 `updatedAt`，而这里看的是 `importance`
   * ——「这件事在我心里有分量，而且我很久没想起它了」。
   *
   * 在此之前 `importance` 只是一个存着的字段：`9980ad5` 给它装上了赋值者
   * （情绪效价决定写入强度），但没有人读它。这个查询是第一个读者。
   *
   * ## 为什么这次是真的「像人」一点了
   *
   * 闹钟的触发理由是「时间到了」，这里的触发理由是「我惦记」。同一个定时器，
   * 读的东西不一样，说出来的话就不一样。
   *
   * ## 为什么阈值默认高于基线
   *
   * 默认 `minImportance = 0.6`，高于 `assertFact` 的 0.5 兜底。基线重要性的事实
   * 是「记下了但不特别」——把它们全算进候选，等于每次 tick 都可能念叨一件普通旧事。
   * 想让旧数据也参与，得先回填 importance（另一步）。
   *
   * **2026-11-14 实测（挂账核查）**：生产 59 条有效事实里 49 条 >0.5，最高 **0.542**、
   * 无一条 ≥0.6——也就是说这条路径在生产上**当前不会触发**。原因不是 bug：
   * `importance = 0.5 + valence × 0.35`，0.542 对应巩固那一刻 valence≈+0.12，
   * 属于弱正向噪声，把阈值降到 0.5 只会让它念叨「读取 secrets 密钥」这类操作细节。
   * 因此**保持阈值不变**，改为可观测：`/clock` 打出候选数与当前最高重要性
   * （`factImportanceStats`），让「没有可惦记的事」与「路径坏了」能分开。
   * 解冻条件：出现 consolidation 时 valence ≥ ~0.29 的事实（importance ≥ 0.6）。
   *
   * `access_count` 不参与筛选：它衡量「被用过几次」，而这里要的是「多久没碰」。
   * 两者混进一个分数会让「常用但很久没提」和「重要但没碰过」分不开。
   */
  lonelyFacts(opts: {
    nowMs: number
    /** 重要性下限，默认 `DEFAULT_FACT_MIN_IMPORTANCE`（0.6，高于基线 0.5）。 */
    minImportance?: number
    /** 至少多久没被访问过，默认 14 天。NULL 的 last_access_ms 视为「从未提起」。 */
    minIdleMs?: number
    /** 最多几条，默认 5。 */
    limit?: number
  }): Array<{ factId: string; text: string; importance: number; lastAccessMs: number | null }> {
    return queryLonelyFacts(this.db, SCOPE, opts)
  }

  /**
   * 惦记路径的可观测量（2026-11-14 挂账核查后补）。
   */
  factImportanceStats(opts: {
    nowMs: number
    minImportance?: number
    minIdleMs?: number
  }): { active: number; maxImportance: number | null; eligible: number; minImportance: number } {
    return queryFactImportanceStats(this.db, SCOPE, opts)
  }

  vectorStats(): Array<{ ownerKind: string; model: string; count: number }> {
    return this.db.prepare(
      `SELECT owner_kind AS ownerKind, model, COUNT(*) AS count
         FROM mem_vectors GROUP BY owner_kind, model ORDER BY owner_kind, model`,
    ).all() as unknown as Array<{ ownerKind: string; model: string; count: number }>
  }

  /**
   * 写入一条归纳画像（Wave 3）。
   *
   * 为什么单独一张表而不是塞进 mem_facts：`gold` 是画像不是事实——实测同一批 10 题，
   * fact 组 1/10、画像组 4/10，差别只在产物形态。混进 fact 池还会被字面匹配挤掉
   * （v2.15 的画像闸门就是为此而加）。
   *
   * 传 `profileId` 时是幂等覆盖，便于巩固管线重跑同一批 turn。
   */
  putProfile(input: {
    subject: string
    aspect: string
    profileText: string
    evidenceFactIds?: string[]
    confidence?: number
    origin?: Origin
    profileId?: string
  }): string {
    // 实现抽到 write.ts：巩固管线只拿得到 DatabaseSync、拿不到 store 实例，
    // 两处各写一份 SQL 迟早漂移（FTS 少同步一行就静默查不到）。
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const id = writeProfile(this.db, input)
      this.db.exec('COMMIT')
      return id
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  /**
   * 写入一条情景摘要（Wave B）。
   *
   * 在此之前 `mem_summaries` 是**零写入**：表建了、`rebuildProjections` 里会清它，
   * 但全仓没有一处往里写。正文走 `mem_bodies`（与 fact/turn 同一条外置路线），
   * FTS 在同一事务里同步——不同步的话摘要条目永远检索不到。
   */
  putSummary(input: {
    subjectKind: string
    subjectId: string
    text: string
    sourceTurnIds?: string[]
    origin?: Origin
    summaryId?: string
  }): string {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const id = writeSummary(this.db, input)
      this.db.exec('COMMIT')
      return id
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }


  /**
   * 博士最后一次真实发言的时刻（§G2 ④ 长时间未见的判定数据源）。
   *
   * 排除 `prts-clock-*` / `subtask-*`：这两类合成会话的 user 消息也落
   * mem_turns（时钟 followup、子任务派工），不排除的话系统自己说话会把
   * 「未见时长」清零。occurred_at_ms 为 NULL 的行不算「见过」——时间缺失
   * 不能当成在场。
   */
  lastOwnerTurnAtMs(): number | undefined {
    const row = this.db.prepare(
      `SELECT MAX(t.occurred_at_ms) AS lastAtMs
         FROM mem_turns t
        WHERE t.scope = ? AND t.speaker = 'user' AND t.deleted_at_ms IS NULL
          AND t.occurred_at_ms IS NOT NULL
          AND t.session_id NOT LIKE 'prts-clock-%'
          AND t.session_id NOT LIKE 'subtask-%'`,
    ).get(SCOPE) as { lastAtMs: number | null }
    return row.lastAtMs === null ? undefined : row.lastAtMs
  }

  /**
   * 按会话取 turn（含正文），供摘要生成使用。
   *
   * 正文走 `mem_bodies`（与 `readBodyForForget` 同一条外置路线），所以这里 LEFT JOIN。
   * 顺序按 `turn_index` 升序——摘要要顺着对话推进读，倒序会把结论放在最前面。
   */
  turnsForSession(sessionId: string, opts: { limit?: number } = {}): Array<{
    turnId: string
    turnIndex: number
    speaker: string
    text: string
    occurredAtMs: number | null
    sourceTrust: SourceTrust
    spokenOffset: number | null
  }> {
    const rows = this.db.prepare(
      `SELECT t.turn_id AS turnId, t.turn_index AS turnIndex, t.speaker AS speaker, t.occurred_at_ms AS occurredAtMs,
              t.source_trust AS sourceTrust, t.spoken_offset AS spokenOffset, b.body AS body
         FROM mem_turns t LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
        WHERE t.scope = ? AND t.session_id = ? AND t.deleted_at_ms IS NULL
        ORDER BY t.turn_index ASC LIMIT ?`,
    ).all(SCOPE, sessionId, opts.limit ?? 40) as Array<{
      turnId: string
      turnIndex: number
      speaker: string
      occurredAtMs: number | null
      sourceTrust: string
      spokenOffset: number | null
      body: string | null
    }>
    return rows.map((r) => ({
      turnId: r.turnId,
      turnIndex: r.turnIndex,
      speaker: r.speaker,
      text: r.body ?? '',
      occurredAtMs: r.occurredAtMs,
      sourceTrust: coerceSourceTrust(r.sourceTrust),
      spokenOffset: r.spokenOffset ?? null,
    }))
  }

  /**
   * M3：按中心轮次取邻域对话窗口 `[centerIndex - radius, centerIndex + radius]`，
   * 解决长会话（>40 轮）后段原文无法回读的断桥。`radius` 默认 6，上限 20。
   */
  turnsAroundSessionIndex(
    sessionId: string,
    centerIndex: number,
    radius = 6,
  ): Array<{
    turnId: string
    turnIndex: number
    speaker: string
    text: string
    occurredAtMs: number | null
    sourceTrust: SourceTrust
  }> {
    const center = Math.max(0, Math.floor(centerIndex))
    const r = Math.max(0, Math.min(20, Math.floor(radius)))
    const lo = Math.max(0, center - r)
    const hi = center + r
    const rows = this.db.prepare(
      `SELECT t.turn_id AS turnId, t.turn_index AS turnIndex, t.speaker AS speaker,
              t.occurred_at_ms AS occurredAtMs, t.source_trust AS sourceTrust, b.body AS body
         FROM mem_turns t LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
        WHERE t.scope = ? AND t.session_id = ? AND t.deleted_at_ms IS NULL
          AND t.turn_index >= ? AND t.turn_index <= ?
        ORDER BY t.turn_index ASC`,
    ).all(SCOPE, sessionId, lo, hi) as Array<{
      turnId: string
      turnIndex: number
      speaker: string
      occurredAtMs: number | null
      sourceTrust: string
      body: string | null
    }>
    return rows.map((row) => ({
      turnId: row.turnId,
      turnIndex: row.turnIndex,
      speaker: row.speaker,
      text: row.body ?? '',
      occurredAtMs: row.occurredAtMs,
      sourceTrust: coerceSourceTrust(row.sourceTrust),
    }))
  }

  /**
   * 列出现有会话（按最近活动倒序），每个带轮数与首条消息；M3 支持可选日期区间过滤。
   */
  sessionsWithTurns(
    limit = 20,
    opts: { fromMs?: number; toMs?: number } = {},
  ): Array<{
    sessionId: string
    turnCount: number
    lastAtMs: number | null
    firstText: string
  }> {
    const having: string[] = []
    const havingArgs: number[] = []
    if (opts.fromMs !== undefined && Number.isFinite(opts.fromMs)) {
      having.push('MAX(t.occurred_at_ms) >= ?')
      havingArgs.push(opts.fromMs)
    }
    if (opts.toMs !== undefined && Number.isFinite(opts.toMs)) {
      having.push('MAX(t.occurred_at_ms) <= ?')
      havingArgs.push(opts.toMs)
    }
    const havingClause = having.length > 0 ? `HAVING ${having.join(' AND ')}` : ''
    const rows = this.db.prepare(
      `SELECT t.session_id AS sessionId,
              COUNT(*) AS turnCount,
              MAX(t.occurred_at_ms) AS lastAtMs,
              (SELECT b2.body FROM mem_turns t2
                 LEFT JOIN mem_bodies b2 ON b2.body_ref = t2.body_ref
                WHERE t2.scope = t.scope AND t2.session_id = t.session_id
                  AND t2.deleted_at_ms IS NULL
                ORDER BY t2.turn_index ASC LIMIT 1) AS firstText
         FROM mem_turns t
        WHERE t.scope = ? AND t.deleted_at_ms IS NULL
        GROUP BY t.session_id
        ${havingClause}
        ORDER BY lastAtMs DESC
        LIMIT ?`,
    ).all(SCOPE, ...havingArgs, limit) as Array<{
      sessionId: string
      turnCount: number
      lastAtMs: number | null
      firstText: string | null
    }>
    return rows.map((r) => ({
      sessionId: r.sessionId,
      turnCount: r.turnCount,
      lastAtMs: r.lastAtMs,
      firstText: r.firstText ?? '',
    }))
  }

  /** 取一条摘要的来源轮次 id（`source_turn_ids` 存的是 JSON 数组串）。 */
  summarySourceTurns(summaryId: string): string[] {    const row = this.db.prepare(
      'SELECT source_turn_ids AS s FROM mem_summaries WHERE summary_id = ?',
    ).get(summaryId) as { s: string | null } | undefined
    if (row?.s == null || row.s === '') return []
    try {
      const parsed: unknown = JSON.parse(row.s)
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
    } catch {
      return []
    }
  }

  /** 统计摘要数量。 */
  countSummaries(opts: { origin?: Origin } = {}): number {
    const row = (opts.origin === undefined
      ? this.db.prepare('SELECT COUNT(*) AS c FROM mem_summaries WHERE scope = ? AND deleted_at_ms IS NULL').get(SCOPE)
      : this.db.prepare('SELECT COUNT(*) AS c FROM mem_summaries WHERE scope = ? AND deleted_at_ms IS NULL AND origin = ?').get(SCOPE, opts.origin)) as { c: number }
    return row.c
  }

  /** 统计画像数量——排查「画像路为什么没结果」时先看这个。 */
  countProfiles(opts: { origin?: Origin } = {}): number {
    const sql = opts.origin === undefined
      ? 'SELECT COUNT(*) AS c FROM mem_profiles WHERE scope = ? AND deleted_at_ms IS NULL'
      : 'SELECT COUNT(*) AS c FROM mem_profiles WHERE scope = ? AND deleted_at_ms IS NULL AND origin = ?'
    const row = (opts.origin === undefined
      ? this.db.prepare(sql).get(SCOPE)
      : this.db.prepare(sql).get(SCOPE, opts.origin)) as { c: number }
    return row.c
  }

  /**
   * 跑一批巩固（Wave 2，规则部分）：实体抽取 + 共现边 + 主题计数 + 水位线。
   *
   * 不调模型，零 API 成本。达到 `maxTurns` 而仍有剩余时 `stopped === 'budget'`，
   * 调用方循环调用即可接着跑；取消（`signal`）只在批边界生效，不会留下半成品。
   */
  consolidateRules(opts: ConsolidateOptions = {}): ConsolidateResult {
    return runConsolidation(this.db, opts)
  }

  /** 巩固水位线与产出规模。 */
  consolidationStats(scope?: string): ReturnType<typeof readConsolidationStats> {
    return readConsolidationStats(this.db, scope)
  }

  /** 当前巩固游标（最后一条已处理 turn 的 rowid）。 */
  consolidationCursor(scope?: string): number {
    return readConsolidationCursor(this.db, scope)
  }

  /**
   * 导入 LoCoMo 结构（`locomo10.json`）。
   */
  importLoCoMo(data: unknown): ImportStats {
    return importLoCoMoData((input) => this.recordTurn(input), data)
  }

  /**
   * 导入 LongMemEval 结构（`longmemeval_oracle.json` 等）。
   */
  importLongMemEval(data: unknown): ImportStats {
    return importLongMemEvalData((input) => this.recordTurn(input), data)
  }

  // ------------------------------------------------------------ P0-2a：所有者删除与纠正

  /** 只读删除计划：级联见 docs/design-memory-forget.md §1。不存在/已删 → notFound，不报错。 */
  planForget(ids: string[]): ForgetPlan {
    return buildForgetPlan(this.db, ids)
  }

  /** 供 forgetFlow 的会话日志扫描读正文——只在删除执行前有效。 */
  readBodyForForget(kind: 'turn' | 'fact' | 'summary' | 'profile', id: string): string | null {
    return readBodyForForget(this.db, kind, id)
  }

  /**
   * 所有者删除：事务内重算 plan 后执行——plan→forget 间的写入（巩固、新 turn）
   * 会被重新级联进来，不会漏删。
   */
  forget(ids: string[], actor: ActorKind = 'owner'): ForgetResult {
    return executeForget(this.db, this.vecIndex, (e) => this.appendEvent(e), ids, actor)
  }

  /** 只读规划会话级记忆库级联删除（turn + 衍生事实/会话卡/摘要/投影/向量）。 */
  planForgetSession(sessionIds: string[]): ForgetPlan {
    return this.planForget(collectSessionForgetIds(this.db, sessionIds))
  }

  /**
   * 所有者按会话删除记忆库原文并级联清理衍生心智卡/事实/摘要/投影/向量（仅 owner）。
   * 对应会话在库中无任何活跃 turn/summary 时返回空计划（ok: true）。
   */
  forgetSessionTurns(sessionIds: string[], actor: ActorKind = 'owner'): ForgetResult {
    if (actor !== 'owner') {
      throw new Error('FORBIDDEN: only owner can forget session turns')
    }
    const ids = collectSessionForgetIds(this.db, sessionIds)
    if (ids.length === 0) {
      return {
        ok: true,
        plan: {
          turns: [],
          facts: [],
          profiles: [],
          summaries: [],
          policyRules: [],
          timelineEvents: [],
          worldStates: [],
          observations: [],
          vectors: 0,
          mentions: 0,
          orphanEntities: 0,
          sessionsToRebuild: [],
          notFound: [],
          causeOf: {},
        },
      }
    }
    return this.forget(ids, actor)
  }

  /** 所有者纠正：新 fact 顶替旧值；旧行退役且记 superseded_by（可逆）。turn 只能删不能改。 */
  correctFact(input: { factId: string; object: string; actor?: ActorKind }): string {
    return executeCorrectFact(this.db, (e) => this.appendEvent(e), input)
  }

  private assertFactEligible(factId: string, requireNotRetired: boolean, op: string): void {
    const row = this.db.prepare(
      'SELECT deleted_at_ms, retired_at_ms FROM mem_facts WHERE fact_id = ?',
    ).get(factId) as { deleted_at_ms: number | null; retired_at_ms: number | null } | undefined
    if (row === undefined || row.deleted_at_ms !== null) {
      throw new Error(`${op}：${factId} 不存在或已删除`)
    }
    if (requireNotRetired && row.retired_at_ms !== null) {
      throw new Error(`${op}：${factId} 已退役`)
    }
  }

  private appendFactLifecycleTx(
    kind: 'fact.pinned' | 'fact.unpinned' | 'fact.pin-proposed',
    actor: ActorKind,
    payload: Record<string, unknown>,
  ): void {
    const now = Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.appendEvent({ kind, actor, recordedAtMs: now, payload })
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  /** 仅 owner 可永久钉住一条未删未退役的事实（L3 遗忘豁免）。 */
  pinFact(input: { actor: ActorKind; factId: string; reason?: string }): void {
    if (input.actor !== 'owner') throw new Error('FORBIDDEN: only owner can pin facts')
    this.assertFactEligible(input.factId, true, 'pinFact')
    const reason = input.reason?.trim()
    this.appendFactLifecycleTx('fact.pinned', input.actor, {
      fact_id: input.factId,
      ...(reason !== undefined && reason !== '' ? { reason } : {}),
    })
  }

  /** 仅 owner 可解除钉住（目标需存在且未删除）。 */
  unpinFact(input: { actor: ActorKind; factId: string; reason?: string }): void {
    if (input.actor !== 'owner') throw new Error('FORBIDDEN: only owner can unpin facts')
    this.assertFactEligible(input.factId, false, 'unpinFact')
    const reason = input.reason?.trim()
    this.appendFactLifecycleTx('fact.unpinned', input.actor, {
      fact_id: input.factId,
      ...(reason !== undefined && reason !== '' ? { reason } : {}),
    })
  }

  /** 允许 model/system/owner 提议钉住：仅标记 proposed_pin，绝不越权置 pinned=1。 */
  proposePinFact(input: { actor: ActorKind; factId: string; reason: string }): void {
    const reason = input.reason.trim()
    if (reason === '') throw new Error('proposePinFact: reason must be non-empty')
    this.assertFactEligible(input.factId, true, 'proposePinFact')
    this.appendFactLifecycleTx('fact.pin-proposed', input.actor, {
      fact_id: input.factId,
      reason,
    })
  }

  private queryPinViews(whereClause: string, limit?: number): PinnedFactView[] {
    const cap = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100
    const rows = this.db.prepare(
      `SELECT f.fact_id, f.subject, f.predicate, COALESCE(b.body, '') AS body,
              f.slot, f.provenance, f.confirmation_basis, f.pinned, f.proposed_pin,
              f.source_trust, f.recorded_at_ms
         FROM mem_facts f
         LEFT JOIN mem_bodies b ON b.body_ref = f.body_ref
        WHERE f.scope = ? AND f.origin = 'live' AND f.deleted_at_ms IS NULL
          AND f.retired_at_ms IS NULL AND ${whereClause}
        ORDER BY f.recorded_at_ms DESC, f.fact_id ASC
        LIMIT ?`,
    ).all(SCOPE, cap) as Array<{
      fact_id: string
      subject: string
      predicate: string
      body: string
      slot: string | null
      provenance: Provenance
      confirmation_basis: ConfirmationBasis
      pinned: number
      proposed_pin: number
      source_trust: string
      recorded_at_ms: number
    }>
    return rows.map((r) => ({
      factId: r.fact_id,
      subject: r.subject,
      predicate: r.predicate,
      object: r.body,
      slot: r.slot,
      provenance: r.provenance,
      confirmationBasis: r.confirmation_basis,
      pinned: r.pinned !== 0,
      proposedPin: r.proposed_pin !== 0,
      sourceTrust: coerceSourceTrust(r.source_trust),
      recordedAtMs: r.recorded_at_ms,
    }))
  }

  listPinnedFacts(opts: { limit?: number } = {}): PinnedFactView[] {
    return this.queryPinViews('f.pinned = 1', opts.limit)
  }

  listProposedPins(opts: { limit?: number } = {}): PinnedFactView[] {
    return this.queryPinViews('f.proposed_pin = 1 AND f.pinned = 0', opts.limit)
  }

  /** 只读查询某条 (subject, predicate, object) 当前是否已有未删未退役的事实。 */
  findActiveFact(
    subject: string,
    predicate: string,
    object: string,
  ): { factId: string; pinned: boolean; proposedPin: boolean } | null {
    const bodySha = sha256hex(object)
    const identityKey = `${subject.trim().toLowerCase()}|${predicate.trim().toLowerCase()}|${bodySha}`
    const row = this.db.prepare(
      `SELECT fact_id, pinned, proposed_pin
         FROM mem_facts
        WHERE scope = ? AND identity_key = ? AND deleted_at_ms IS NULL AND retired_at_ms IS NULL
        LIMIT 1`,
    ).get(SCOPE, identityKey) as { fact_id: string; pinned: number; proposed_pin: number } | undefined
    if (row === undefined) return null
    return {
      factId: row.fact_id,
      pinned: row.pinned !== 0,
      proposedPin: row.proposed_pin !== 0,
    }
  }

  /** 只读查询主题目录（`mem_topics`），供 Tier 1 开场快照与诊断复用。 */
  listTopics(opts: { limit?: number } = {}): Array<{
    topic: string
    entryCount: number
    lastSeenMs: number | null
    sourceKind: string
  }> {
    const cap = typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.floor(opts.limit)
      : 20
    const rows = this.db.prepare(
      `SELECT topic, entry_count, last_seen_ms, source_kind
         FROM mem_topics
        WHERE scope = ?
        ORDER BY entry_count DESC, COALESCE(last_seen_ms, 0) DESC, topic ASC
        LIMIT ?`,
    ).all(SCOPE, cap) as Array<{
      topic: string
      entry_count: number
      last_seen_ms: number | null
      source_kind: string
    }>
    return rows.map((r) => ({
      topic: r.topic,
      entryCount: r.entry_count,
      lastSeenMs: r.last_seen_ms,
      sourceKind: r.source_kind,
    }))
  }

  rebuildProjections(): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      // 全文索引也是投影：重建时先清空，再由 applyMemoryEvent 逐条重建。
      this.db.exec('DELETE FROM mem_fts_sessions; DELETE FROM mem_sessions; DELETE FROM mem_fts_turns; DELETE FROM mem_fts_facts; DELETE FROM mem_turns; DELETE FROM mem_facts; DELETE FROM mem_deletions')
      // mem_topics / mem_profiles / mem_summaries 都不在清理范围内：它们由巩固管线写入，
      // 与 mem_profiles 同类，是**链外派生项**而不是事件序列的纯函数（巩固依赖 turn 正文，
      // 而正文外置在 mem_bodies）。这里删掉它们会造成难查的丢失：游标不跟着重置，
      // 巩固不会重算已跳过的 turn，派生项于是永久消失且无任何报错。
      const rows = this.db.prepare('SELECT * FROM memory_events ORDER BY seq')
        .all() as unknown as MemoryEventRow[]
      for (const r of rows) applyMemoryEvent(this.db, r)
      // 重放时逐 turn 重算 session 会退化成 O(n²)；这里一次性补齐。
      this.db.exec('DELETE FROM mem_fts_sessions; DELETE FROM mem_sessions;')
      ensureSessionsBuilt(this.db, true)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  /**
   * 记录一次记忆注入的清单（工作区装配 ⑧ 的第一刀，`docs/context-assembly-status.md` 三-S2）。
   *
   * **只观测，不决策**：写一条事件，不改任何投影行（`fold.ts` 里是显式 no-op）。
   * 不记录正文——这条链只追加不可改，正文写进去就删不掉；要内容按 `hit_ids` 回投影取。
   *
   * 代价（评审时称量过，不是没想过）：
   * - `memory_events` 每轮多一条，与 `turn.recorded` 同量级，不是数量级变化；
   * - 链断即记忆面 fail-closed 的暴露面不会因多一种 kind 扩大——同一写入路径、同一哈希链；
   * - `rebuildProjections` 重放要多扫过这些行，所以它们必须能被 fold 安全跳过（已接住）。
   *
   * 收益：将来标定注入预算时有真实分布可用（`usedChars`），而不是拍一个常量。
   */
  recordInjection(input: RecordInjectionInput): void {
    const now = Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.appendEvent({
        kind: 'injection.recorded',
        // actor 固定 system：这是宿主自己的观测，不是主人或模型的发言。
        actor: 'system',
        recordedAtMs: now,
        payload: {
          session_id: input.sessionId,
          turn: input.turn,
          step: input.step,
          injected: input.injected,
          hit_ids: [...input.hitIds],
          kinds: { ...input.kinds },
          used_chars: input.usedChars,
          limit: input.limit,
          outcome: input.outcome,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(input.chain === undefined ? {} : { chain: input.chain }),
          ...(input.chains === undefined ? {} : { chains: [...input.chains] }),
          ...(input.droppedChains === undefined ? {} : { dropped_chains: [...input.droppedChains] }),
          ...(input.ephemeralChains === undefined ? {} : { ephemeral_chains: [...input.ephemeralChains] }),
          ...(input.budgetTokens === undefined ? {} : { budget_tokens: input.budgetTokens }),
          ...(input.tierTokens === undefined ? {} : { tier_tokens: { ...input.tierTokens } }),
          ...(input.tier1Version === undefined ? {} : { tier1_version: input.tier1Version }),
          ...(input.entries === undefined ? {} : { entries: input.entries.map((entry) => ({ ...entry })) }),
          ...(input.cacheReadTokens === undefined ? {} : { cache_read_tokens: input.cacheReadTokens }),
          ...(input.toolDomainSwitch === undefined ? {} : { tool_domain_switch: input.toolDomainSwitch }),
        },
      })
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  /**
   * 读回注入清单，用于事后解释「她当时为什么这么说」与将来的预算标定。
   */
  injectionRecords(opts: { sessionId?: string; outcome?: 'injected' | 'skipped'; limit?: number } = {}): InjectionRecord[] {
    return queryInjectionRecords(this.db, opts)
  }

  /** 读取当前 `memory_events` 链尾 seq（P1-d 乐观并发基线）。 */
  headSeq(): number {
    return readMemoryHeadSeq(this.db)
  }

  /** 检测自 `baseSeq` 之后发生的事件是否与写回作用域冲突。 */
  detectWritebackConflicts(baseSeq: number, scope: WritebackScope): WritebackConflict[] {
    return detectWritebackConflicts(this.db, baseSeq, scope)
  }

  /** P1-e PolicyMem：编译偏好与行为规则（带 base_seq 乐观并发与 trust 传染）。 */
  compilePolicyRules(opts: CompilePolicyOptions = {}): Promise<CompileStageResult> {
    return compilePolicyRules(this.db, opts)
  }

  /** P1-e PolicyMem：查询当前在役规则。 */
  listPolicyRules(opts: ListPolicyOptions = {}): PolicyRuleRow[] {
    return listActivePolicyRules(this.db, opts)
  }

  /** 按查询相关性检索在役 PolicyMem 规则。 */
  searchPolicyRules(opts: SearchPolicyOptions): PolicyRuleRow[] {
    return searchActivePolicyRules(this.db, opts)
  }

  /** P1-e Timeline：从跨会话对话与事实编译时间线骨架。 */
  compileTimeline(opts: CompileTimelineOptions = {}): CompileStageResult {
    return compileTimeline(this.db, opts)
  }

  /** P1-e Timeline：按实体/关键词按时间升序查询整链事件（无日期查询友好）。 */
  queryTimeline(opts: QueryTimelineOptions): TimelineEventRow[] {
    return queryTimeline(this.db, opts)
  }

  /** P1-e WorldModel：同槽折叠为活跃状态图（L2 旧值退役 + previous_state_id 链）。 */
  compileWorldModel(opts: CompileWorldModelOptions = {}): CompileStageResult {
    return compileWorldModel(this.db, opts)
  }

  /** P1-e WorldModel：查询活跃状态快照（已排除 retired）。 */
  listWorldStates(opts: ListWorldStatesOptions = {}): WorldStateRow[] {
    return listActiveWorldStates(this.db, opts)
  }

  /** 按查询相关性检索活跃 WorldModel 状态。 */
  searchWorldStates(opts: SearchWorldStatesOptions): WorldStateRow[] {
    return searchActiveWorldStates(this.db, opts)
  }

  /** P1-e WorldModel：查询某主题某槽位的完整状态演进史。 */
  worldStateHistory(
    subject: string,
    slotKey: string,
    opts: { scope?: string; origin?: Origin; origins?: Origin[] } = {},
  ): WorldStateRow[] {
    return getWorldStateHistory(this.db, subject, slotKey, opts)
  }

  /** P1-e：顺序运行 PolicyMem → Timeline → WorldModel 三阶段认知编译器。 */
  compileCognitiveProjections(opts: CompileCognitiveOptions = {}): Promise<CognitiveCompileResult> {
    return compileCognitiveProjections(this.db, opts)
  }

  private expandTurnsByIds(
    turnIds: readonly string[],
    scope: string,
    origins: readonly Origin[],
    originSlots: string,
    nowMs: number,
    temporalBoostFor: (atMs: number | null) => number,
    recallPath: RecallPath,
  ): MemoryHit[] {
    const ordered: string[] = []
    const seen = new Set<string>()
    for (const id of turnIds) {
      if (id !== '' && !seen.has(id)) {
        seen.add(id)
        ordered.push(id)
      }
    }
    if (ordered.length === 0) return []
    const rows = this.db.prepare(
      `SELECT t.turn_id, t.session_id, t.turn_index, t.external_id, t.origin,
              t.occurred_at_ms, t.occurred_raw, b.body
         FROM mem_turns t
         LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
        WHERE t.turn_id IN (${ordered.map(() => '?').join(',')})
          AND t.scope = ? AND t.deleted_at_ms IS NULL
          AND t.origin IN (${originSlots})`,
    ).all(...ordered, scope, ...origins) as unknown as Array<{
      turn_id: string
      session_id: string
      turn_index: number
      external_id: string | null
      origin: Origin
      occurred_at_ms: number | null
      occurred_raw: string | null
      body: string | null
    }>
    const byId = new Map(rows.map((r) => [r.turn_id, r]))
    const out: MemoryHit[] = []
    for (const id of ordered) {
      const r = byId.get(id)
      if (r === undefined) continue
      out.push({
        kind: 'turn',
        id: r.turn_id,
        score: (1 + RECENCY_WEIGHT * (r.occurred_at_ms === null ? 0.5 : recency(r.occurred_at_ms, nowMs)))
          * temporalBoostFor(r.occurred_at_ms),
        origin: r.origin,
        sessionId: r.session_id,
        turnIndex: r.turn_index,
        ...(r.external_id === null ? {} : { externalId: r.external_id }),
        occurredAtMs: r.occurred_at_ms,
        ...(r.occurred_raw === null ? {} : { occurredRaw: r.occurred_raw }),
        text: r.body ?? '',
        recallPath,
      })
    }
    return out
  }

  /** 链校验。投影是事件序列的纯函数，链断则投影不可信。 */
  verifyChain(): ChainVerifyResult {
    const rows = this.db.prepare(
      `SELECT seq, prev_hash, hash, event_id, kind, occurred_at_ms, occurred_raw,
              recorded_at_ms, actor_kind, scope, payload_json
         FROM memory_events ORDER BY seq`,
    ).all() as unknown as Array<MemoryEventRow & { seq: number }>
    return verifyChainRows(rows, (r) => ({
      // appendChained 把 seq 一起算进 hash（chainHash(prev, {...fields, seq})），
      // toFields 必须还原同一个字段集，否则每条都会重算不一致。
      seq: r.seq,
      event_id: r.event_id,
      kind: r.kind,
      occurred_at_ms: r.occurred_at_ms,
      occurred_raw: r.occurred_raw,
      recorded_at_ms: r.recorded_at_ms,
      actor_kind: r.actor_kind,
      scope: r.scope,
      payload_json: r.payload_json,
    }))
  }
}
