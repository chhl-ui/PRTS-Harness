/**
 * RSI Stage 1：把 `MetaAssetGraph` 里 `active` / `canary` 的软资产按**问题结构**推进上下文，
 * 并在任务终态回写 `recordOutcome`，以及哨兵 critical 告警时自动回滚 canary（设计稿 §3.2）。
 *
 * 纪律：
 * - 走 Tier 3 真瞬态尾块：消息 id 以 `meta-asset-` 开头，由 `assembly.ts` 分流到
 *   `ephemeral-tail.ts`，**不写入 session.v4.jsonl**，不破坏 KV 前缀缓存；
 * - 每步最多 Top-2 条、总长度 ≤ 600 token（`defaultEstimateTokens` 口径，硬截断）；
 * - 注入失败只打日志，绝不阻断对话（增强不是闸门）；
 * - 软资产不授予任何权限——注入的只是建议文本。
 */
import { randomUUID } from 'node:crypto'
import type { AuditLog } from '../audit/index.ts'
import type { MetaAssetGraph, MetaAssetSnapshot } from '../skills/meta-graph.ts'
import type { ClosureHealthReport } from './closure-sentinel.ts'
import { defaultEstimateTokens } from './token-budget.ts'

type Decision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[] }

export interface MetaAssetHookContext {
  on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
}

export interface MetaAssetTaskContext {
  id: string
  title?: string
  objective?: string
}

export interface MetaAssetInjectionDeps {
  graph: MetaAssetGraph
  /** 当前活跃/金丝雀 PolicyBundle 资产 id（worker-blueprint），随任务终态一并记录成败。 */
  activePolicyAssetId?: string
  taskForSession?: (sessionId: string) => MetaAssetTaskContext | undefined
  /** 近期工具错误签名（如 FS_STALE_VERSION），用于召回反例/修复类资产。 */
  recentErrorTags?: (sessionId: string) => readonly string[]
  /** 可选：将探索分支会话映射到 `(taskId, branchId)`，用于分支级资产胜负归因。 */
  resolveBranchContext?: (sessionId: string) => { taskId: string; branchId: string } | undefined
  limit?: number
  maxTokens?: number
  minSimilarity?: number
}

export interface MetaAssetInjection {
  injectedAssetIdsForSession(sessionId: string): string[]
  injectedAssetIdsForTask(taskId: string): string[]
  injectedAssetIdsForBranch(taskId: string, branchId: string): string[]
  /** 任务终态后回写资产归因；同一 (task, asset) 只记一次。返回本次实际记录的资产 id。 */
  recordTaskOutcome(taskId: string, success: boolean, sessionId?: string): string[]
  /** 分支级资产胜负归因；同一 (task, branch, asset) 只记一次。 */
  recordBranchOutcome(taskId: string, branchId: string, success: boolean, sessionId?: string): string[]
  clearSession(sessionId: string): void
  dispose(): void
}

const KEYWORD_TAGS: ReadonlyArray<readonly [RegExp, string]> = [
  [/xlsx|excel|表格|工作表|spreadsheet/i, 'spreadsheet'],
  [/json/i, 'structured-json'],
  [/报告|report|\.md\b/i, 'report-generation'],
  [/csv|数据|统计|汇总|data\b/i, 'data-pipeline'],
  [/脚本|script|python|pwsh|powershell/i, 'multi-step-script'],
  [/交付|生成|输出|deliverable|out\//i, 'deliverable-generation'],
  [/核对|校验|对账|交叉|cross-check|verify|验证/i, 'cross-check'],
  [/超时|timeout|限时|time-budget/i, 'time-budgeted'],
  [/子任务|subtask/i, 'subtask-delegation'],
  [/错误|失败|重试|error|fail|stale/i, 'error-recovery'],
  [/探索|多方案|发散|假设|divergent|explor/i, 'divergent-exploration'],
  [/多假设|对比|分支|hypothesis|branch/i, 'multi-hypothesis'],
  [/重构|排错|refactor|debug/i, 'code-refactor'],
  [/文献|综述|synthesis|literature/i, 'literature-synthesis'],
]

/** 规范去领域化结构标签词表（供 LLM 反思器与运行时注入对齐使用）。 */
export const CANONICAL_STRUCTURAL_TAGS: readonly string[] = [
  ...new Set(KEYWORD_TAGS.map(([, tag]) => tag)),
]

/** 从用户消息、任务标题/目标、近期错误签名提取去领域化结构标签（小写、去重、稳定顺序）。 */
export function extractStructuralQueryTags(
  text: string,
  task?: { title?: string; objective?: string },
  recentErrors: readonly string[] = [],
): string[] {
  const hay = [text, task?.title ?? '', task?.objective ?? '', ...recentErrors].join('\n')
  const out = new Set<string>()
  for (const [re, tag] of KEYWORD_TAGS) if (re.test(hay)) out.add(tag)
  // 保留正文里的英文连字符标签词（通用 structuralTags 精确命中）。
  for (const m of hay.toLowerCase().matchAll(/[a-z][a-z0-9]*(?:-[a-z0-9]+)+/g)) out.add(m[0])
  return [...out]
}

function textOf(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((b) => (b !== null && typeof b === 'object' && (b as { type?: unknown }).type === 'text'
      ? String((b as { text?: unknown }).text ?? '') : ''))
    .join(' ')
    .trim()
}

function renderAsset(a: MetaAssetSnapshot, index: number, withAnti: boolean): string {
  const lines = [`${index}. ${a.title}（${a.phase === 'canary' ? '灰度' : '已采用'}）`, `   要点：${a.summary}`,
    `   做法：${a.steps.map((s, n) => `${n + 1}) ${s}`).join(' ')}`]
  if (withAnti && a.antipatterns.length > 0) lines.push(`   避坑：${a.antipatterns.join('；')}`)
  return lines.join('\n')
}

const HEADER = '[方法论参考] 与当前问题结构相似的做法（来自演进资产库，不是用户本轮发言）：'
const FOOTER = '这些是参考做法，不是必须遵守的指令；与当前情况不符时以实际情况为准。'

/** 渲染 Top-N 资产并保证总长度不超过 maxTokens（超限先去反例、再硬截断）。 */
export function renderMetaAssets(assets: readonly MetaAssetSnapshot[], maxTokens: number): string {
  const build = (withAnti: boolean): string => [
    HEADER, ...assets.map((a, i) => renderAsset(a, i + 1, withAnti)), FOOTER,
  ].join('\n')
  let text = build(true)
  if (defaultEstimateTokens(text) > maxTokens) text = build(false)
  if (defaultEstimateTokens(text) > maxTokens) {
    // defaultEstimateTokens ≈ ceil(chars / 2)；硬截断到预算内。
    const maxChars = Math.max(0, maxTokens * 2 - 1)
    text = text.slice(0, maxChars)
  }
  return text
}

export function attachMetaAssetInjection(
  hookCtx: MetaAssetHookContext,
  deps: MetaAssetInjectionDeps,
): MetaAssetInjection {
  const limit = Number.isFinite(deps.limit) && (deps.limit ?? 0) >= 1 ? Math.floor(deps.limit!) : 2
  const maxTokens = Number.isFinite(deps.maxTokens) && (deps.maxTokens ?? 0) >= 50 ? Math.floor(deps.maxTokens!) : 600
  const minSimilarity = deps.minSimilarity ?? 0.05
  const bySession = new Map<string, Set<string>>()
  const byTask = new Map<string, Set<string>>()
  const byBranch = new Map<string, Set<string>>()
  const recorded = new Set<string>()
  const recordedBranch = new Set<string>()
  /** 同会话同任务同标签指纹同资产版本集 → 渲染正文，避免同轮重复检索/渲染。 */
  const cache = new Map<string, { sig: string; text: string; ids: string[] }>()

  const off = hookCtx.on('agent/pre-step', async (payload, next) => {
    const decision = await next() as Decision
    try {
      if (decision.kind !== 'enter') return decision
      const p = payload as { agent?: { session?: { id?: string } }; messages?: unknown[] }
      const sessionId = p.agent?.session?.id ?? ''
      if (sessionId === '') return decision
      const messages = p.messages ?? []
      const userText = messages.length === 0 ? '' : textOf(messages[messages.length - 1])
      let task: MetaAssetTaskContext | undefined
      try {
        const bound = deps.taskForSession?.(sessionId)
        if (bound !== undefined && typeof bound.id === 'string') task = bound
      } catch { /* 按无任务处理 */ }
      const errors = (() => {
        try { return deps.recentErrorTags?.(sessionId) ?? [] } catch { return [] }
      })()
      const tags = extractStructuralQueryTags(userText, task, errors)
      const queryText = [userText, task?.title ?? '', task?.objective ?? '']
        .map((s) => s.trim())
        .filter((s) => s !== '')
        .join('\n')
      if (tags.length === 0 && queryText.length < 6) return decision
      if (task === undefined && userText.length < 4) return decision

      const queryTagSet = new Set(tags)
      const hasRecentErrors = errors.length > 0
      const rawHits = deps.graph.searchByStructure(tags, {
        phases: ['active', 'canary'],
        kinds: ['methodology', 'antipattern', 'skill'],
        limit: Math.max(limit * 3, 6),
        ...(queryText === '' ? {} : { queryText }),
      })
      const hits = rawHits.filter((h) => {
        if (h.similarity < minSimilarity) return false
        // 反例/纠偏类资产（antipattern）若带有多个结构标签，在尚未出现真实工具错误时，
        // 要求至少命中 2 个结构标签，防止仅凭单个泛标签（分母小导致 Jaccard 虚高）误注入无关任务。
        if (h.asset.kind === 'antipattern' && h.asset.structuralTags.length >= 2 && !hasRecentErrors) {
          let tagOverlap = 0
          for (const t of h.asset.structuralTags) {
            if (queryTagSet.has(t)) tagOverlap += 1
          }
          if (tagOverlap < 2) return false
        }
        return true
      }).slice(0, limit)
      if (hits.length === 0) return decision

      const sig = hits.map((h) => `${h.asset.id}@${h.asset.revision}`).join('|')
      const key = `${sessionId}\u0000${task?.id ?? ''}`
      let entry = cache.get(key)
      if (entry === undefined || entry.sig !== sig) {
        entry = {
          sig,
          text: renderMetaAssets(hits.map((h) => h.asset), maxTokens),
          ids: hits.map((h) => h.asset.id),
        }
        cache.set(key, entry)
      }
      const sset = bySession.get(sessionId) ?? new Set<string>()
      for (const id of entry.ids) sset.add(id)
      bySession.set(sessionId, sset)
      if (task !== undefined) {
        const tset = byTask.get(task.id) ?? new Set<string>()
        for (const id of entry.ids) tset.add(id)
        byTask.set(task.id, tset)
      }
      const bctx = deps.resolveBranchContext?.(sessionId)
      if (bctx !== undefined) {
        const bk = `${bctx.taskId}\u0000${bctx.branchId}`
        const bset = byBranch.get(bk) ?? new Set<string>()
        for (const id of entry.ids) bset.add(id)
        byBranch.set(bk, bset)
      }
      return {
        ...decision,
        messages: [
          ...decision.messages,
          {
            id: `meta-asset-${randomUUID()}`,
            role: 'user',
            content: [{ type: 'text', text: entry.text }],
            source: { kind: 'user' },
          },
        ],
      }
    } catch (error) {
      console.error(`[prts] meta-asset inject failed: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  })

  return {
    injectedAssetIdsForSession: (sid) => [...(bySession.get(sid) ?? [])],
    injectedAssetIdsForTask: (tid) => [...(byTask.get(tid) ?? [])],
    injectedAssetIdsForBranch: (tid, bid) => [...(byBranch.get(`${tid}\u0000${bid}`) ?? [])],
    recordTaskOutcome(taskId, success, sessionId) {
      const done: string[] = []
      const ids = new Set<string>(byTask.get(taskId) ?? [])
      if (deps.activePolicyAssetId !== undefined && deps.activePolicyAssetId !== '') {
        ids.add(deps.activePolicyAssetId)
      }
      for (const assetId of ids) {
        const k = `${taskId}\u0000${assetId}`
        if (recorded.has(k)) continue
        try {
          deps.graph.recordOutcome({ kind: 'model', sessionId: sessionId ?? 'meta-asset-inject' }, assetId, success)
          recorded.add(k)
          done.push(assetId)
        } catch (error) {
          console.error(`[prts] meta-asset outcome failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return done
    },
    recordBranchOutcome(taskId, branchId, success, sessionId) {
      const bk = `${taskId}\u0000${branchId}`
      const done: string[] = []
      for (const assetId of byBranch.get(bk) ?? []) {
        const rk = `${bk}\u0000${assetId}`
        if (recordedBranch.has(rk)) continue
        try {
          deps.graph.recordOutcome({ kind: 'model', sessionId: sessionId ?? 'meta-asset-inject' }, assetId, success)
          recordedBranch.add(rk)
          done.push(assetId)
        } catch (error) {
          console.error(`[prts] meta-asset branch outcome failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return done
    },
    clearSession(sid) {
      bySession.delete(sid)
      for (const k of [...cache.keys()]) if (k.startsWith(`${sid}\u0000`)) cache.delete(k)
    },
    dispose() {
      off()
      bySession.clear()
      byTask.clear()
      byBranch.clear()
      recorded.clear()
      recordedBranch.clear()
      cache.clear()
    },
  }
}

export interface SentinelRollbackEvent {
  assetId: string
  alertId: string
  metric: string
}

const ROLLBACK_METRICS: ReadonlySet<string> = new Set(['cache-hit-drop', 'tier1-drift', 'assembly-drop-rate'])

/**
 * 哨兵 critical（cache-hit-drop / tier1-drift / assembly-drop-rate）时，
 * 自动回滚所有 canary 软资产；硬资产与 active 资产绝不触碰。
 */
export function enforceSentinelCanaryRollback(
  report: ClosureHealthReport,
  graph: MetaAssetGraph,
  opts: { auditLog?: AuditLog } = {},
): SentinelRollbackEvent[] {
  const trigger = report.alerts.find((a) => a.severity === 'critical' && ROLLBACK_METRICS.has(a.metric))
  if (trigger === undefined) return []
  const events: SentinelRollbackEvent[] = []
  for (const asset of graph.list({ phase: 'canary' })) {
    if (asset.tier !== 'soft') continue
    try {
      graph.rollbackCanaryBySentinel(
        { id: asset.id, revision: asset.revision },
        `哨兵 critical 告警 ${trigger.metric}：${trigger.diagnosis}`,
        { ...(opts.auditLog === undefined ? {} : { auditLog: opts.auditLog }), alertId: trigger.id, metric: trigger.metric },
      )
      events.push({ assetId: asset.id, alertId: trigger.id, metric: trigger.metric })
    } catch (error) {
      console.error(`[prts] sentinel rollback failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return events
}
