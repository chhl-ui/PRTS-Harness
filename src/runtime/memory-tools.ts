/**
 * 记忆模块：模型侧检索入口（调用面接线，2026-11-02）。
 *
 * ## 为什么需要这个文件
 *
 * 在此之前记忆模块在生产上**只有写入**：`start.ts` 订阅 `agent/inbox/claimed` 与
 * `agent/turn-stopping` 落 turn，而 `search()` 在 `src/` 内零调用方——六项机制全部
 * 只被 `test/` 与 `.rivet/scratch/` 调用。结果是所有检索实验（any@8、rerank、画像闭环）
 * 衡量的都是离线探针的性质，不构成「生产 agent 因此记得住」的证据。
 *
 * 本文件补上唯一的消费出口：模型可以主动检索长期记忆，命中内容作为工具结果进上下文。
 *
 * ## 设计取舍（每条都有理由，不是默认值）
 *
 * - **向量语义路（Wave 2）**：`embedder` 依赖在场时把查询嵌入后进
 *   `search({queryVector, semanticTopK})`，补「咖啡→拿铁」这类零字面重叠；
 *   不在场/嵌入失败时退化纯 bm25。画像 30 题全量实测无增益
 *   （`docs/memory-profile-wave3-30q-2026-11-02.md`），`profileQuota` 默认 0 不打开。
 * - **只读 `live`**：benchmark 数据不进生产检索（设计稿 §6.4）。画像污染事件
 *   （267 条实验画像被标成 live）就是这么来的，工具面再加一道默认值。
 * - **`limit` 上限 20**：工具结果直接进上下文，模型一次要太多会挤掉真正的对话。
 * - **`query` 为空直接抛**：静默返回空结果会让模型以为「记忆里没有」，
 *   而实际是调用写错了——失败要响，不能咽（同 AGENTS.md 的 fail-closed 纪律）。
 * - **不注册写工具**：退役/巩固是运维动作（长作业、可能耗时几十秒），不该由模型
 *   在对话中触发。它们的入口留待 CLI 子命令，见文末遗留。
 */
import type { ToolRegistry } from './task-tools.ts'
import { parseTime, renderReading, visiblePersonaScopes } from '../memory/index.ts'
import { applyRerank, type Reranker } from '../memory/rerank.ts'
import type { Embedder, FactMeta, MemoryHit, MemoryStore, PersonaScope, ReadingDeps } from '../memory/index.ts'
import { summarizeSession } from '../memory/summarize.ts'
import type { TextGenerator } from '../memory/generate.ts'

export interface MemoryToolDeps {
  store: MemoryStore
  /** 覆盖检索条数上限（测试用），默认 8。 */
  defaultLimit?: number
  /** 惰性取 embedder：Ollama 不在/嵌入失败时退化纯字面检索。 */
  embedder?: () => Promise<Embedder | undefined>
  /** 语义路余弦下限，默认 0.25（与注入同口径，理由见 memory-inject.ts）。 */
  semanticMinSim?: number
  /**
   * 交叉编码器精排器（`PRTS_RERANK=1` 时由 start.ts 传入）。
   * 与注入同口径：只重排候选池、不新增命中；抛错时保持原顺序。
   */
  reranker?: Reranker
  /** 认知编译器 Tier 3 配额与余弦下限（默认 0 保持兼容，start.ts 默认打开）。 */
  policyQuota?: number
  timelineQuota?: number
  worldStateQuota?: number
  policyMinSim?: number
  worldStateMinSim?: number
  /**
   * 惰性取文本生成器，供 `prts_memory_summarize` 使用。
   *
   * 惰性而非直接注入：模型可能长时间不调摘要，启动时就去连 Strata/Ollama
   * 会把一次非必需的外部依赖变成启动阻塞。取到 undefined 时工具报不可用，
   * 不静默返回空——「摘要没写」和「摘要写了一篇空的」必须能区分。
   */
  generator?: () => Promise<TextGenerator | undefined>
  /** P2-A：按会话解析当前人格域，用于隔离 `mem_observations` 检索。 */
  personaScopeForSession?: (sessionId: string) => PersonaScope | undefined
}

/** 从工具执行上下文里取当前会话 id；取不到返回空串（调用方 fail-closed）。 */
function readSessionId(exec: unknown): string {
  const e = exec as { agent?: { session?: { id?: unknown } } } | undefined
  const id = e?.agent?.session?.id
  return typeof id === 'string' && id !== '' ? id : ''
}

export interface MemoryTools {
  names: readonly string[]
  dispose(): void
}

const MAX_LIMIT = 20
const DEFAULT_LIMIT = 8

/** 解析可选日期下界/上界（`YYYY-MM-DD` 上界延至当日 23:59:59.999 UTC）。 */
function parseDateBound(raw: unknown, endOfDay: boolean): number | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const trimmed = raw.trim()
  const ms = parseTime(trimmed)
  if (ms === null) return undefined
  if (endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return ms + 86_400_000 - 1
  }
  return ms
}

/** 命中项的对外形状：模型看文本、时间与回读定位符（sessionId/turnIndex/slot/sourceTurnIds）。 */
function toWire(hit: MemoryHit, meta?: FactMeta): Record<string, unknown> {
  return {
    kind: hit.kind,
    id: hit.id,
    text: hit.text,
    ...(hit.sessionId === undefined ? {} : { sessionId: hit.sessionId }),
    ...(hit.turnIndex === undefined ? {} : { turnIndex: hit.turnIndex }),
    ...(meta?.slot ? { slot: meta.slot } : {}),
    ...(meta?.validFromMs ? { validFrom: new Date(meta.validFromMs).toISOString() } : {}),
    ...(meta?.sourceTurnIds && meta.sourceTurnIds.length > 0 ? { sourceTurnIds: meta.sourceTurnIds } : {}),
    // 时间必须给——只给正文，任何「多少天前 / 谁先谁后」的问题都无从推理
    occurredAt: hit.occurredAtMs === null || hit.occurredAtMs === undefined
      ? (hit.occurredRaw ?? null)
      : new Date(hit.occurredAtMs).toISOString(),
    score: Number(hit.score.toFixed(4)),
    recallPath: hit.recallPath,
  }
}

export function createMemoryTools(tools: ToolRegistry, deps: MemoryToolDeps): MemoryTools {
  const disposers: (() => void)[] = []
  const names: string[] = []
  const defaultLimit = deps.defaultLimit ?? DEFAULT_LIMIT

  const register = (definition: Record<string, unknown>): void => {
    const off = tools.register(definition)
    disposers.push(off)
    names.push(String(definition.name))
  }

  register({
    name: 'prts_memory_recall',
    description:
      '检索长期记忆：过去对话的原文片段、事实、时间线、世界状态演进与观察日志。'
      + '当问题涉及「之前 / 上次 / 曾经 / 一共多少 / 合计多少钱 / 我一向」或「推荐 / 建议 / 要不要买 / 怎么选 / 适合我」等个性化问题时使用。'
      + '默认优先用 mode="search" 查原文与事实；需要核对状态历史或时间线时再切 mode="world_state"/"timeline"/"observations"，'
      + '命中长会话后可用 prts_session_recall(sessionId, aroundTurnIndex) 核对前后原话。'
      + '注意：① 计数、求和与多事件汇总类问题必须换用不同具体子类关键词多次交叉检索并核对原文，避免漏项；'
      + '② 推荐、建议与决策类问题必须先检索用户已有装备/工具/通行证/预算原则与过往偏好原话，若首轮只命中泛化背景（未命中具体已有物品或偏好约束），须换具体子词再补查 1–2 次后再给个性化建议，禁止未查全就放弃检索或编造内容。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '检索词，用问题里的关键实体或话题（mode=search 时必填；其他模式可省略并改用 entity/fromDate）',
        },
        mode: {
          type: 'string',
          enum: ['search', 'timeline', 'world_state', 'observations'],
          description: '检索视图：search（默认综合检索）、timeline（时间线事件）、world_state（当前与历史状态槽）、observations（全量/归档观察日志）',
        },
        entity: {
          type: 'string',
          description: '精确锚定的实体或槽位名（如 Zemax、主力镜头），用于绕开分词噪声',
        },
        fromDate: {
          type: 'string',
          description: '起始日期（ISO 如 2026-11-01），闭区间过滤',
        },
        toDate: {
          type: 'string',
          description: '结束日期（ISO 如 2026-11-30），闭区间过滤',
        },
        includeHistory: {
          type: 'boolean',
          description: '是否包含已退役/被取代的旧事实与旧状态（默认 false）',
        },
        limit: {
          type: 'integer',
          description: `返回条数上限，1-${MAX_LIMIT}，默认 ${DEFAULT_LIMIT}。实际条数可能更少（内部分配 fact/turn 名额）`,
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          hits: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
        required: ['message', 'hits'],
        additionalProperties: true,
      },
      render: (_args: unknown, value: unknown) => {
        const v = value as { message?: unknown }
        return [{ type: 'text', text: typeof v?.message === 'string' ? v.message : JSON.stringify(value) }]
      },
    },
    execute: async (args: unknown, exec?: unknown): Promise<unknown> => {
      const a = (args ?? {}) as {
        query?: unknown
        mode?: unknown
        entity?: unknown
        fromDate?: unknown
        toDate?: unknown
        includeHistory?: unknown
        limit?: unknown
      }
      const mode = a.mode === 'timeline' || a.mode === 'world_state' || a.mode === 'observations' ? a.mode : 'search'
      const query = typeof a.query === 'string' ? a.query.trim() : ''
      const entity = typeof a.entity === 'string' ? a.entity.trim() : ''
      const fromMs = parseDateBound(a.fromDate, false)
      const toMs = parseDateBound(a.toDate, true)
      const includeHistory = a.includeHistory === true
      const raw = typeof a.limit === 'number' && Number.isFinite(a.limit) ? Math.floor(a.limit) : defaultLimit
      const limit = Math.min(MAX_LIMIT, Math.max(1, raw))
      const sid = readSessionId(exec)
      const activeScope = sid !== '' ? deps.personaScopeForSession?.(sid) : undefined
      const personaScopes = activeScope === undefined ? undefined : visiblePersonaScopes(activeScope)

      // ---- 模式 1：observations（全量/归档观察日志） ----
      if (mode === 'observations') {
        const rows = deps.store.searchObservations({
          text: query,
          limit,
          ...(entity !== '' ? { entity } : {}),
          ...(fromMs !== undefined ? { fromMs } : {}),
          ...(toMs !== undefined ? { toMs } : {}),
          ...(personaScopes === undefined ? {} : { personaScopes }),
          tiers: ['active', 'reflected', 'archived'],
          includeExternal: false,
        })
        const hits = rows.map((o) => ({
          kind: 'observation',
          id: o.obsId,
          entity: o.entityKey,
          priority: o.priority,
          tier: o.tier,
          text: `[${o.priority} | ${o.entityKey}] ${o.summary}`,
          occurredAt: o.eventDateMs !== null ? new Date(o.eventDateMs).toISOString() : (o.eventDateRaw ?? null),
          sourceTurnIds: o.sourceTurnIds,
          sourceFactIds: o.sourceFactIds,
        }))
        const label = entity || query || '全部'
        const body = hits.length === 0
          ? `观察日志「${label}」没有命中。`
          : `观察日志「${label}」命中 ${hits.length} 条：\n${hits.map((h, i) => `${i + 1}. [${h.tier}] ${h.occurredAt ?? '时间未知'} — ${h.text}`).join('\n')}`
        return { message: body, hits }
      }

      // ---- 模式 2：world_state（当前态 + 可选历史演进） ----
      if (mode === 'world_state') {
        const searchTerm = entity || query
        const active = searchTerm === ''
          ? deps.store.listWorldStates({ limit })
          : deps.store.searchWorldStates({ text: searchTerm, limit })
        const allRows = [...active]
        if (includeHistory) {
          const seenIds = new Set(active.map((s) => s.stateId))
          for (const st of active) {
            for (const h of deps.store.worldStateHistory(st.subject, st.slotKey)) {
              if (!seenIds.has(h.stateId)) {
                seenIds.add(h.stateId)
                allRows.push(h)
              }
            }
          }
        }
        const filtered = allRows.filter((s) => {
          const ts = s.validFromMs ?? s.updatedAtMs
          if (fromMs !== undefined && ts < fromMs) return false
          if (toMs !== undefined && ts > toMs) return false
          return true
        }).slice(0, limit)
        const hits = filtered.map((s) => ({
          kind: 'world_state',
          id: s.stateId,
          slot: s.slotKey,
          status: s.status,
          text: `[${s.slotKey} | ${s.status}] ${s.subject}: ${s.currentValue}`,
          validFrom: s.validFromMs === null ? null : new Date(s.validFromMs).toISOString(),
          validTo: s.retiredAtMs === null ? null : new Date(s.retiredAtMs).toISOString(),
          sourceTurnIds: s.sourceTurnIds,
        }))
        const body = hits.length === 0
          ? `世界状态「${searchTerm || '全部'}」没有命中。`
          : `世界状态「${searchTerm || '全部'}」命中 ${hits.length} 条：\n${hits.map((h, i) => `${i + 1}. ${h.validFrom ?? '时间未知'} — ${h.text}`).join('\n')}`
        return { message: body, hits }
      }

      // ---- 模式 3：timeline（实体与日期窗时间线） ----
      if (mode === 'timeline') {
        const events = deps.store.queryTimeline({
          ...(entity !== '' ? { entityKey: entity } : {}),
          ...(query !== '' ? { text: query } : {}),
          ...(fromMs !== undefined ? { fromMs } : {}),
          ...(toMs !== undefined ? { toMs } : {}),
          limit,
        })
        const hits = events.map((ev) => ({
          kind: 'timeline',
          id: ev.eventId,
          entity: ev.entityKey,
          sessionId: ev.sessionId,
          text: `[${ev.entityKey}] ${ev.eventSummary}`,
          occurredAt: ev.occurredAtMs === null ? (ev.occurredRaw ?? null) : new Date(ev.occurredAtMs).toISOString(),
          sourceTurnIds: ev.sourceTurnIds,
        }))
        const label = entity || query || '时间窗'
        const body = hits.length === 0
          ? `时间线「${label}」没有命中。`
          : `时间线「${label}」命中 ${hits.length} 条：\n${hits.map((h, i) => `${i + 1}. ${h.occurredAt ?? '时间未知'} (sid:${h.sessionId}) — ${h.text}`).join('\n')}`
        return { message: body, hits }
      }

      // ---- 模式 4：search（默认综合检索，100% 向后兼容旧调用） ----
      const effectiveQuery = query || entity
      if (effectiveQuery === '') {
        throw new Error('prts_memory_recall: query 不能为空——空 query 会被当成「没有相关记忆」')
      }

      let queryVector: number[] | undefined
      if (deps.embedder !== undefined) {
        try {
          const emb = await deps.embedder()
          if (emb !== undefined) queryVector = (await emb.embed([effectiveQuery]))[0]
        } catch { /* 嵌入失败降级纯字面检索，不吞工具的可用性 */ }
      }
      // 有精排器或时间过滤时先扩池再截回；同会话存在最新提问时多取 1 条以抵消去自回声后的扣减。
      const latestOwnTurnId = sid !== '' && typeof deps.store.latestTurnIdOfSession === 'function'
        ? deps.store.latestTurnIdOfSession(sid)
        : null
      const selfEchoPad = latestOwnTurnId === null ? 0 : 1
      const pool = deps.reranker === undefined && fromMs === undefined && toMs === undefined
        ? Math.min(MAX_LIMIT + 1, limit + selfEchoPad)
        : Math.min(MAX_LIMIT * 3, limit * 3)
      const policyQuota = deps.policyQuota ?? 0
      const timelineQuota = deps.timelineQuota ?? 0
      const worldStateQuota = deps.worldStateQuota ?? 0
      const policyMinSim = deps.policyMinSim ?? 0.50
      const worldStateMinSim = deps.worldStateMinSim ?? 0.52
      let hits = deps.store.search({
        text: effectiveQuery,
        limit: pool,
        includeOrigin: ['live'],
        ...(includeHistory ? { includeRetired: true } : {}),
        ...(policyQuota > 0 ? { policyQuota, policyMinSim } : {}),
        ...(timelineQuota > 0 ? { timelineQuota } : {}),
        ...(worldStateQuota > 0 ? { worldStateQuota, worldStateMinSim } : {}),
        ...(personaScopes === undefined ? {} : { personaScopes }),
        ...(queryVector === undefined ? {} : { queryVector, semanticTopK: pool, semanticMinSim: deps.semanticMinSim ?? 0.25 }),
      })

      if (latestOwnTurnId !== null) {
        hits = hits.filter((h) => !(h.kind === 'turn' && h.id === latestOwnTurnId))
      }

      if (fromMs !== undefined || toMs !== undefined) {
        hits = hits.filter((h) => {
          const ts = h.occurredAtMs
          if (ts === null || ts === undefined) return true
          if (fromMs !== undefined && ts < fromMs) return false
          if (toMs !== undefined && ts > toMs) return false
          return true
        })
      }

      if (deps.reranker !== undefined && hits.length > 1) {
        try {
          const scores = await deps.reranker.score(effectiveQuery, hits.map((h) => h.text))
          hits = applyRerank(hits, scores).slice(0, limit)
        } catch (error) {
          console.error(`[prts] memory tool rerank failed — 用原始顺序: ${error instanceof Error ? error.message : String(error)}`)
          hits = hits.slice(0, limit)
        }
      } else {
        hits = hits.slice(0, limit)
      }

      let reading: ReadingDeps = {}
      let factMetaMap: ReadonlyMap<string, FactMeta> | undefined
      if (hits.length > 0) {
        const factIds = hits.filter((h) => h.kind === 'fact').map((h) => h.id)
        const turnIds = hits.filter((h) => h.kind === 'turn').map((h) => h.id)
        try {
          if (factIds.length > 0) factMetaMap = deps.store.factMeta(factIds)
          reading = {
            ...(factMetaMap !== undefined ? { factMeta: factMetaMap } : {}),
            ...(turnIds.length > 0 ? { turnEntities: deps.store.turnEntities(turnIds) } : {}),
            includeLocator: true,
          }
        } catch { /* 元数据补查失败退回平铺 */ }
      }
      const rendered = renderReading(hits, reading)
      const body = hits.length === 0
        ? `记忆检索「${effectiveQuery}」没有命中。可能确实没记过，也可能换一组关键词再试。`
        : `记忆检索「${effectiveQuery}」命中 ${hits.length} 条（${rendered.grouped ? '已按主题/会话归组' : '按相关度排序'}）：\n${rendered.body}`

      const factIds = [...new Set(hits.filter((h) => h.kind === 'fact').map((h) => h.id))]
      if (factIds.length > 0) {
        try {
          deps.store.reinforceFacts({ actor: 'system', factIds })
        } catch (error) {
          console.error(`[prts] memory reinforce failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      return { message: body, hits: hits.map((h) => toWire(h, h.kind === 'fact' ? factMetaMap?.get(h.id) : undefined)) }
    },
  })

  register({
    name: 'prts_memory_summarize',
    description:
      '把当前这段会话压成一条情景摘要写进长期记忆。'
      + '当一段工作告一段落、或者你判断「这些结论下次还会用到」时调用。'
      + '摘要会保留任务 id、产物路径、当前状态与待办，比对话原文更适合以后冷启动时快速接上进度。'
      + '写入后本会话不受影响，可以继续对话。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          written: { type: 'boolean', description: '是否真的写入了摘要' },
          summaryId: { type: 'string', description: '摘要 id，写入时才有' },
          turnCount: { type: 'integer', description: '被压缩的对话轮数' },
          reason: { type: 'string', description: '未写入时的原因' },
        },
      },
      render: (_args: unknown, value: unknown) => {
        const v = value as { written?: boolean; summaryId?: string; turnCount?: number; reason?: string }
        const text = v?.written === true
          ? `已写入摘要 ${v.summaryId ?? ''}（压缩 ${v.turnCount ?? 0} 轮）`
          : `未写入摘要：${v?.reason ?? '未知原因'}`
        return [{ type: 'text', text }]
      },
    },
    execute: async (_args: unknown, exec: unknown): Promise<unknown> => {
      const sessionId = readSessionId(exec)
      if (sessionId === '') {
        // fail-closed：拿不到会话 id 就不知道该压缩哪一段，瞎写等于污染记忆库
        throw new Error('prts_memory_summarize: 拿不到当前会话 id，拒绝写摘要')
      }
      if (deps.generator === undefined) {
        throw new Error('prts_memory_summarize: 未配置文本生成器，摘要不可用')
      }
      const generator = await deps.generator()
      if (generator === undefined) {
        throw new Error('prts_memory_summarize: 生成器当前不可用（本地模型可能未启动）')
      }
      const result = await summarizeSession({ store: deps.store, generator }, { sessionId })
      if (result === null) {
        return { written: false, reason: '本会话还没有可摘要的对话轮次' }
      }
      return { written: true, summaryId: result.summaryId, turnCount: result.turnCount }
    },
  })

  return {
    names,
    dispose: () => {
      for (const off of disposers.splice(0)) {
        try { off() } catch { /* 注销失败不阻断停机 */ }
      }
      names.length = 0
    },
  }
}
