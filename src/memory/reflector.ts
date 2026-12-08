/**
 * 记忆模块：后台 Reflector（M2 · 热层观察账本压缩与保底）。
 *
 * 职责：
 * - 监控热层 `mem_observations`（`tier IN ('active','reflected')` 且 `source_trust != 'external'`）的 token 占用；
 * - 超过 `maxTokens * triggerMultiplier` 或条数超限时，按 `entity_key` 合并碎片观察为演进式 `reflected` 条目，
 *   并集继承全部 `source_turn_ids` / `source_fact_ids`；
 * - 落库前走 `baseSeq` 乐观并发检查，冲突则整批作废不覆盖；
 * - 合并后仍超预算（或无模型降级）时，严格按 `P2 最旧 → P1 最旧` 降级为 `tier = 'archived'`，
 *   `P0`（硬约束、核心项目目标、用户显式强调事项）永不自动归档。
 */
import type { TextGenerator } from './generate.ts'
import type { MemoryStore } from './store.ts'
import { parseTime } from './time.ts'
import type { ObservationPriority } from './observer.ts'
import type { ObservationRow, RecordObservationInput } from './types.ts'

export const DEFAULT_TIER1_OBS_BUDGET = 3000
const DEFAULT_TRIGGER_MULTIPLIER = 1.2
const DEFAULT_MAX_ACTIVE_COUNT = 60
export const DEFAULT_MIN_ENTITY_FRAGMENTS = 3

export interface RunReflectorOptions {
  generator?: TextGenerator
  maxTokens?: number
  triggerMultiplier?: number
  maxActiveCount?: number
  /** 同 (personaScope, entityKey) 碎片条数达到此阈值且提供 generator 时，未超预算也可触发演进合并（<=0 禁用，默认 3）。 */
  minEntityFragmentCount?: number
  estimateTokens?: (text: string) => number
}

export interface RunReflectorResult {
  triggered: boolean
  mergedGroups: number
  createdCount: number
  archivedCount: number
  abortedOnConflict: boolean
  tokensBefore: number
  tokensAfter: number
}

function defaultEstimateTokens(text: string): number {
  return Math.ceil(text.length / 2)
}

function estimateObsTokens(obs: readonly ObservationRow[], estimate: (s: string) => number): number {
  let total = 0
  for (const o of obs) {
    total += estimate(`[${o.priority} | ${o.entityKey}] ${o.summary}`) + 6
  }
  return total
}

function resolveBudget(explicit?: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit)
  const raw = process.env.PRTS_TIER1_OBS_BUDGET
  if (raw !== undefined && raw.trim() !== '') {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 100 && n <= 32_000) return Math.floor(n)
  }
  return DEFAULT_TIER1_OBS_BUDGET
}

function priorityRank(p: ObservationPriority): number {
  if (p === 'P0') return 0
  if (p === 'P1') return 1
  return 2
}

function buildReflectorPrompt(groups: Array<{ entity: string; items: ObservationRow[] }>): string {
  const blocks = groups.map((g) => {
    const lines = g.items.map((it) => {
      const dt = it.eventDateRaw ?? (it.eventDateMs ? new Date(it.eventDateMs).toISOString().slice(0, 10) : 'unknown')
      return `  - [${dt} | ${it.priority}] ${it.summary}`
    })
    return `实体「${g.entity}」：\n${lines.join('\n')}`
  })
  return `你是 PRTS 的记忆整理器（Reflector）。下面每个实体下有多条零散观察，请把同一实体的多条观察合并为 1 条致密、保留关键路径/数值/版本号与完整演进链的观察。

只返回 JSON 对象：
{"merged":[{"entity":"与输入完全一致的实体名","priority":"P0|P1|P2","eventDate":"YYYY-MM-DD 或 null","summary":"合并后的客观摘要（严格跟随原文主语言）"}]}

规则：
- 每个实体最多输出 1 条合并观察，必须保留「最初态度/起点 → 关键转折 → 最新状态」完整演进链，严禁只留最新阶段而丢掉初始立场或路径/数值/日期；
- priority 取该组内最高优先级（P0 > P1 > P2）；
- eventDate 写该组最新事件的 YYYY-MM-DD；

待合并观察：
${blocks.join('\n\n')}`
}

interface ParsedMergedItem {
  entity: string
  priority: ObservationPriority
  eventDateMs: number | null
  eventDateRaw: string | null
  summary: string
}

function parseReflectorOutput(raw: string): ParsedMergedItem[] {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    return []
  }
  const arr = (parsed as { merged?: unknown })?.merged
  if (!Array.isArray(arr)) return []
  const out: ParsedMergedItem[] = []
  for (const item of arr) {
    if (item === null || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const entity = typeof o.entity === 'string' ? o.entity.trim() : ''
    const summary = typeof o.summary === 'string' ? o.summary.trim() : ''
    if (entity === '' || summary === '') continue
    const priority: ObservationPriority = o.priority === 'P0' || o.priority === 'P1' || o.priority === 'P2' ? o.priority : 'P1'
    const rawDate = typeof o.eventDate === 'string' && o.eventDate.trim() !== '' ? o.eventDate.trim() : null
    const eventDateMs = rawDate ? parseTime(rawDate) : null
    out.push({ entity: entity.slice(0, 60), priority, eventDateMs, eventDateRaw: rawDate, summary: summary.slice(0, 320) })
  }
  return out
}

/**
 * 运行一次热层观察账本 Reflector 压缩与预算裁剪。
 */
export async function runReflector(
  store: MemoryStore,
  opts: RunReflectorOptions = {},
): Promise<RunReflectorResult> {
  const estimate = opts.estimateTokens ?? defaultEstimateTokens
  const maxTokens = resolveBudget(opts.maxTokens)
  const triggerMultiplier = opts.triggerMultiplier ?? DEFAULT_TRIGGER_MULTIPLIER
  const maxActiveCount = opts.maxActiveCount ?? DEFAULT_MAX_ACTIVE_COUNT
  const minFragments = opts.minEntityFragmentCount ?? DEFAULT_MIN_ENTITY_FRAGMENTS

  const hot = store.listHotObservations({ limit: 500 })
  const tokensBefore = estimateObsTokens(hot, estimate)
  const overBudget = tokensBefore > maxTokens * triggerMultiplier || hot.length > maxActiveCount
  const hasEntityFragments = opts.generator !== undefined && minFragments > 0 && (() => {
    const counts = new Map<string, number>()
    for (const o of hot) {
      const k = `${o.personaScope}\0${o.entityKey}`
      const next = (counts.get(k) ?? 0) + 1
      if (next >= minFragments) return true
      counts.set(k, next)
    }
    return false
  })()

  if (!overBudget && !hasEntityFragments) {
    return {
      triggered: false,
      mergedGroups: 0,
      createdCount: 0,
      archivedCount: 0,
      abortedOnConflict: false,
      tokensBefore,
      tokensAfter: tokensBefore,
    }
  }

  let mergedGroups = 0
  let createdCount = 0
  let archivedCount = 0

  // 1) 若提供生成器且存在多条同 (personaScope, entity_key) 碎片，按人格域分桶语义合并（受 baseSeq 乐观锁保护）
  if (opts.generator !== undefined) {
    const byScope = new Map<ObservationRow['personaScope'], ObservationRow[]>()
    for (const o of hot) {
      const list = byScope.get(o.personaScope) ?? []
      list.push(o)
      byScope.set(o.personaScope, list)
    }
    for (const [personaScope, scopeHot] of byScope.entries()) {
      const byEntity = new Map<string, ObservationRow[]>()
      for (const o of scopeHot) {
        const list = byEntity.get(o.entityKey) ?? []
        list.push(o)
        byEntity.set(o.entityKey, list)
      }
      const groupThreshold = overBudget ? 2 : Math.max(2, minFragments)
      const candidates = [...byEntity.entries()]
        .filter(([, items]) => items.length >= groupThreshold)
        .slice(0, 8)
        .map(([entity, items]) => ({ entity, items }))

      if (candidates.length === 0) continue
      const baseSeq = store.headSeq()
      const allSourceTurnIds = [...new Set(candidates.flatMap((c) => c.items.flatMap((i) => i.sourceTurnIds)))]
      let raw = ''
      try {
        raw = await opts.generator.generate(buildReflectorPrompt(candidates))
      } catch {
        raw = ''
      }
      const parsed = raw === '' ? [] : parseReflectorOutput(raw)
      if (parsed.length === 0) continue
      const archiveIds: string[] = []
      const create: RecordObservationInput[] = []
      const groupMap = new Map(candidates.map((c) => [c.entity, c.items]))
      for (const m of parsed) {
        const items = groupMap.get(m.entity)
        if (items === undefined || items.length < 2) continue
        const bestPriority = items.reduce<ObservationPriority>(
          (acc, cur) => (priorityRank(cur.priority) < priorityRank(acc) ? cur.priority : acc),
          m.priority,
        )
        const unionTurnIds = [...new Set(items.flatMap((i) => i.sourceTurnIds))]
        const unionFactIds = [...new Set(items.flatMap((i) => i.sourceFactIds))]
        const latestEventMs = m.eventDateMs ?? items.reduce<number | null>(
          (acc, cur) => (cur.eventDateMs !== null && (acc === null || cur.eventDateMs > acc) ? cur.eventDateMs : acc),
          null,
        )
        archiveIds.push(...items.map((i) => i.obsId))
        create.push({
          entityKey: m.entity,
          summary: m.summary,
          priority: bestPriority,
          personaScope,
          tier: 'reflected',
          eventDateMs: latestEventMs,
          eventDateRaw: m.eventDateRaw,
          sourceTurnIds: unionTurnIds,
          sourceFactIds: unionFactIds,
          supersedesObsId: items[items.length - 1]?.obsId ?? null,
        })
        mergedGroups++
      }
      if (create.length > 0) {
        const commit = store.applyReflectionCommit({
          baseSeq,
          sourceTurnIds: allSourceTurnIds,
          archiveIds,
          create,
        })
        if (commit.conflicted) {
          const afterConflict = estimateObsTokens(store.listHotObservations({ limit: 500 }), estimate)
          return {
            triggered: true,
            mergedGroups: 0,
            createdCount: 0,
            archivedCount: 0,
            abortedOnConflict: true,
            tokensBefore,
            tokensAfter: afterConflict,
          }
        }
        createdCount += create.length
        archivedCount += archiveIds.length
      }
    }
  }

  // 2) 确定性保底裁剪：仍超 maxTokens 时，严格按 P2 最旧 → P1 最旧 降级为 archived；P0 永不自动归档
  const currentHot = store.listHotObservations({ limit: 500 })
  let currentTokens = estimateObsTokens(currentHot, estimate)
  if (currentTokens > maxTokens) {
    const evictOrder = [
      ...currentHot.filter((o) => o.priority === 'P2'),
      ...currentHot.filter((o) => o.priority === 'P1'),
    ]
    const toArchive: string[] = []
    for (const o of evictOrder) {
      if (currentTokens <= maxTokens) break
      toArchive.push(o.obsId)
      currentTokens -= estimate(`[${o.priority} | ${o.entityKey}] ${o.summary}`) + 6
    }
    if (toArchive.length > 0) {
      archivedCount += store.archiveObservations(toArchive)
    }
  }

  const tokensAfter = estimateObsTokens(store.listHotObservations({ limit: 500 }), estimate)
  return {
    triggered: true,
    mergedGroups,
    createdCount,
    archivedCount,
    abortedOnConflict: false,
    tokensBefore,
    tokensAfter,
  }
}
