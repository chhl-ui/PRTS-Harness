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
import { renderReading } from '../memory/index.ts'
import { applyRerank, type Reranker } from '../memory/rerank.ts'
import type { Embedder, MemoryHit, MemoryStore, ReadingDeps } from '../memory/index.ts'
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

/** 命中项的对外形状：模型看文本与时间，回溯看 id。 */
function toWire(hit: MemoryHit): Record<string, unknown> {
  return {
    kind: hit.kind,
    id: hit.id,
    text: hit.text,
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
      '检索长期记忆：过去对话的原文片段，按相关度排序，每条带发生时间。'
      + '当问题涉及「之前 / 上次 / 曾经 / 我一向」这类跨会话信息，或需要确认博士的既有偏好与约束时使用。'
      + '返回的是原文片段而非摘要，回答时据此判断，不要编造未在结果中出现的内容。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '检索词，用问题里的关键实体或话题，不要整句照抄',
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
    execute: async (args: unknown): Promise<unknown> => {
      const a = (args ?? {}) as { query?: unknown; limit?: unknown }
      const query = typeof a.query === 'string' ? a.query.trim() : ''
      if (query === '') {
        throw new Error('prts_memory_recall: query 不能为空——空 query 会被当成「没有相关记忆」')
      }
      const raw = typeof a.limit === 'number' && Number.isFinite(a.limit) ? Math.floor(a.limit) : defaultLimit
      const limit = Math.min(MAX_LIMIT, Math.max(1, raw))

      let queryVector: number[] | undefined
      if (deps.embedder !== undefined) {
        try {
          const emb = await deps.embedder()
          if (emb !== undefined) queryVector = (await emb.embed([query]))[0]
        } catch { /* 嵌入失败降级纯字面检索，不吞工具的可用性 */ }
      }
      // 有精排器时先扩池（limit*3）再重排截回；没有则维持原口径，一行不变。
      const pool = deps.reranker === undefined ? limit : Math.min(MAX_LIMIT * 3, limit * 3)
      const policyQuota = deps.policyQuota ?? 0
      const timelineQuota = deps.timelineQuota ?? 0
      const worldStateQuota = deps.worldStateQuota ?? 0
      const policyMinSim = deps.policyMinSim ?? 0.50
      const worldStateMinSim = deps.worldStateMinSim ?? 0.52
      let hits = deps.store.search({
        text: query,
        limit: pool,
        // 显式写死 live：默认值在 store 里已是 ['live']，工具面再钉一次，
        // 避免将来有人改默认值把评测数据带进生产检索。
        includeOrigin: ['live'],
        ...(policyQuota > 0 ? { policyQuota, policyMinSim } : {}),
        ...(timelineQuota > 0 ? { timelineQuota } : {}),
        ...(worldStateQuota > 0 ? { worldStateQuota, worldStateMinSim } : {}),
        ...(queryVector === undefined ? {} : { queryVector, semanticTopK: pool, semanticMinSim: deps.semanticMinSim ?? 0.25 }),
      })

      if (deps.reranker !== undefined && hits.length > 1) {
        try {
          const scores = await deps.reranker.score(query, hits.map((h) => h.text))
          hits = applyRerank(hits, scores).slice(0, limit)
        } catch (error) {
          console.error(`[prts] memory tool rerank failed — 用原始顺序: ${error instanceof Error ? error.message : String(error)}`)
          hits = hits.slice(0, limit)
        }
      }

      // 阅读阶段（roadmap P1）：命中按主题/会话归组成卡，与注入同一渲染。
      // 元数据补查失败降级平铺——归组是增强不是闸门。
      let reading: ReadingDeps = {}
      if (hits.length > 0) {
        const factIds = hits.filter((h) => h.kind === 'fact').map((h) => h.id)
        const turnIds = hits.filter((h) => h.kind === 'turn').map((h) => h.id)
        try {
          reading = {
            ...(factIds.length > 0 ? { factMeta: deps.store.factMeta(factIds) } : {}),
            ...(turnIds.length > 0 ? { turnEntities: deps.store.turnEntities(turnIds) } : {}),
          }
        } catch { /* 元数据补查失败退回平铺 */ }
      }
      const rendered = renderReading(hits, reading)
      const body = hits.length === 0
        ? `记忆检索「${query}」没有命中。可能确实没记过，也可能换一组关键词再试。`
        : `记忆检索「${query}」命中 ${hits.length} 条（${rendered.grouped ? '已按主题/会话归组' : '按相关度排序'}）：\n${rendered.body}`

      // 用进废退：模型真的拿到了这些记忆才算「用过」。只强化 fact——
      // turn 没有重要性列，强化它没有落点。
      // 失败只打日志：记忆是辅助，不能因为回写失败让模型拿不到检索结果。
      const factIds = [...new Set(hits.filter((h) => h.kind === 'fact').map((h) => h.id))]
      if (factIds.length > 0) {
        try {
          deps.store.reinforceFacts({ actor: 'system', factIds })
        } catch (error) {
          console.error(`[prts] memory reinforce failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      return { message: body, hits: hits.map(toWire) }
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
