/**
 * Soft-RSI LLM 反事实轨迹反思器（`prts evolve diagnose --llm` / 空闲自动反思）：
 *
 * 位于 `src/runtime/rsi-reflector.ts`（`src/evolve/llm-reflector.ts` 纯 re-export），
 * 保持 `src/runtime/` 零反向依赖 `src/evolve/`（AB1–AB4）。
 *
 * 宪法护栏（L0 不可绕过）：
 * - 硬隐私 + Pool C 封印边界：先过滤再拼 prompt，私有/Pool C 样本绝不进入模型输入；
 * - 硬成本边界：强制经过 `CostArbiter('shadow-replay')` 与 `maxBudgetUsd`；
 * - 硬权限边界：只产出 `tier = 'soft'` 的提案（拒绝 `cordis-plugin` / `hard`），
 *   所有提案均须进入 `candidate` 并通过 `runEvolutionGate` 双门禁才能灰度；
 * - 防幻觉防域污染：`sourceRefs` 严格限定为真实输入 `episodeId`（及合法 `refines:<assetId>`），
 *   `sourceDomains` 严格裁剪为输入样本实际出现过的域集合。
 */
import type { CostArbiter } from '../cost/arbiter.ts'
import { priceOf } from '../cost/pricing.ts'
import type { PriceTable } from '../cost/types.ts'
import type { ExplorationEpisodeLink } from '../exploration/types.ts'
import { extractJsonArray, type GeneratorUsage } from '../memory/generate.ts'
import type { EpisodeRecord, EpisodeToolTrace } from './episode-recorder.ts'
import { CANONICAL_STRUCTURAL_TAGS } from './meta-asset-inject.ts'
import { isSealedPoolCRef, type DiagnosisItem } from './rsi-diagnosis.ts'
import type {
  AssetKind,
  MetaAssetProposal,
  MetaAssetSnapshot,
} from '../skills/meta-graph.ts'

export interface ReflectGenerator {
  readonly model: string
  generateWithUsage(prompt: string): Promise<{ text: string; usage?: GeneratorUsage }>
}

export interface LlmReflectOptions {
  episodes: readonly EpisodeRecord[]
  generator: ReflectGenerator
  /** 已有活跃/灰度/候选资产（用于去重与 `refines:<assetId>` 演进提示）。 */
  existingAssets?: readonly MetaAssetSnapshot[]
  /** 需避开的已存在标题（例如同期规则诊断提案标题）。 */
  excludeTitles?: readonly string[]
  /** 可选多分支探索反事实对照关联（winner vs dead_end / auto-repair）。 */
  explorationLinks?: readonly ExplorationEpisodeLink[]
  /** 是否执行第二步过拟合/泛化 Critique 审查（默认 false 保单测兼容；调度器设为 true）。 */
  enableCritique?: boolean
  arbiter?: CostArbiter
  price?: PriceTable
  maxBudgetUsd?: number
  maxProposals?: number
  maxClusters?: number
  slowMs?: number
  toolHeavyCalls?: number
}

export interface LlmReflectResult {
  llmCalled: boolean
  model: string
  abortedByBudget: boolean
  abortReason?: string
  skippedPrivate: number
  skippedSealed: number
  analyzedEpisodes: number
  contrastPairsAnalyzed: number
  clustersAnalyzed: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  spentUsd: number
  rejectedCount: number
  critiqueDroppedCount?: number
  items: DiagnosisItem[]
  proposals: MetaAssetProposal[]
}

const ALLOWED_SOFT_KINDS: ReadonlySet<string> = new Set(['methodology', 'antipattern', 'skill'])
const SAFE_TAG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

function formatTraceCompact(traces: readonly EpisodeToolTrace[], maxSteps = 12): string {
  if (traces.length === 0) return '(no tools)'
  const head = traces.slice(0, maxSteps).map((t) => {
    const status = t.ok
      ? 'ok'
      : `${t.errorCode ?? 'ERR'}${t.errorSummary ? `:${t.errorSummary.slice(0, 48)}` : ''}`
    return `${t.seq}:${t.toolName}(${status},${Math.round(t.durationMs)}ms)`
  })
  if (traces.length > maxSteps) head.push(`...+${traces.length - maxSteps}more`)
  return head.join(' -> ')
}

interface ContrastPair {
  before: EpisodeRecord
  after: EpisodeRecord
}

interface BottleneckCluster {
  key: string
  domain: string
  signature: string
  episodes: EpisodeRecord[]
}

function buildContrastPairs(eps: readonly EpisodeRecord[]): ContrastPair[] {
  const byId = new Map(eps.map((e) => [e.episodeId, e]))
  const pairs: ContrastPair[] = []
  for (const after of eps) {
    if (after.supersedesEpisodeId === undefined) continue
    const before = byId.get(after.supersedesEpisodeId)
    if (before === undefined) continue
    pairs.push({ before, after })
  }
  pairs.sort((a, b) => {
    const score = (p: ContrastPair): number =>
      (p.before.outcomeVerdict !== 'pass' && p.after.outcomeVerdict === 'pass' ? 2 : 0)
      + (p.before.toolErrors > p.after.toolErrors ? 1 : 0)
    return score(b) - score(a) || b.after.createdAtMs - a.after.createdAtMs
  })
  return pairs.slice(0, 6)
}

function buildBottleneckClusters(
  eps: readonly EpisodeRecord[],
  slowMs: number,
  heavy: number,
  maxClusters: number,
): BottleneckCluster[] {
  const map = new Map<string, BottleneckCluster>()
  for (const e of eps) {
    const isInteresting = e.outcomeVerdict === 'fail'
      || e.toolErrors > 0
      || e.reworkCount >= 2
      || e.wallMs >= slowMs
      || e.toolCalls >= heavy
    if (!isInteresting) continue
    const sig = e.failureSignatures[0]
      ?? (e.toolErrors > 0 ? 'TOOL_ERROR' : e.reworkCount >= 2 ? 'REWORK' : e.wallMs >= slowMs ? 'SLOW' : 'TOOL_HEAVY')
    const key = `${e.domain}::${sig}`
    const cur = map.get(key)
    if (cur === undefined) {
      map.set(key, { key, domain: e.domain, signature: sig, episodes: [e] })
    } else if (cur.episodes.length < 3) {
      cur.episodes.push(e)
    }
  }
  return [...map.values()]
    .sort((a, b) => b.episodes.length - a.episodes.length || a.key.localeCompare(b.key))
    .slice(0, maxClusters)
}

function buildExplorationContrastLines(
  links: readonly ExplorationEpisodeLink[],
  epById: ReadonlyMap<string, EpisodeRecord>,
): string[] {
  if (links.length === 0) return []
  const byRun = new Map<string, ExplorationEpisodeLink[]>()
  for (const l of links) {
    if (!epById.has(l.episodeId)) continue
    const arr = byRun.get(l.runId) ?? []
    arr.push(l)
    byRun.set(l.runId, arr)
  }
  const out: string[] = []
  for (const [runId, list] of byRun) {
    if (list.length < 2 && list.every((x) => x.contrastWinnerEpisodeId === undefined)) continue
    out.push(`- 探索运行 ${runId}:`)
    for (const l of list.slice(0, 4)) {
      const ep = epById.get(l.episodeId)!
      out.push(
        `  * branch=${l.branchId}(${l.branchRole}/${l.branchOutcome}) ep=${ep.episodeId}`
        + `${l.contrastWinnerEpisodeId ? ` vs ${l.contrastWinnerEpisodeId}` : ''}`
        + ` trace=${formatTraceCompact(ep.toolTraces, 8)}`,
      )
    }
    if (out.length >= 20) break
  }
  return out
}

function buildReflectionPrompt(opts: {
  pairs: readonly ContrastPair[]
  clusters: readonly BottleneckCluster[]
  explorationLines: readonly string[]
  existingAssets: readonly MetaAssetSnapshot[]
  underperformingAssetIds: ReadonlySet<string>
  allowedDomains: readonly string[]
  maxProposals: number
}): string {
  const lines: string[] = [
    '你是 PRTS 非参数自我改进（Soft-RSI）的离线反事实轨迹反思器。',
    '任务：阅读以下【已脱敏且非私有】的任务执行切片与失败→修复对照，提炼可跨任务复用的 L1 软方法论或反例提案。',
    '',
    '硬性约束（违反任意一条提案将被自动丢弃）：',
    `1. 仅输出一个合法 JSON 数组，最多 ${opts.maxProposals} 条提案；若没有明确可迁移规律，输出 []。`,
    '2. 每条提案字段：kind（仅限 "methodology" | "antipattern" | "skill"）、title（10~32字中文）、summary（1~2句，不出现具体题目名/私有路径）、structuralTags（2~5个小写英文连字符标签，至少包含 1 个规范标签）、sourceDomains（仅从下方允许域中选择）、steps（2~4条可执行短句）、antipatterns（1~3条反例短句）、sourceRefs（引用下方真实 episodeId；若改进某个旧资产，可追加 "refines:<assetId>"）、rationale（简述反事实因果依据）。',
    '3. 严禁提议硬能力插件（cordis-plugin）、严禁修改安全权限或校验器、严禁编造不存在的 episodeId 或 domain。',
    `4. 规范 structuralTags 词表：${CANONICAL_STRUCTURAL_TAGS.join(', ')}`,
    `5. 允许的 sourceDomains：${opts.allowedDomains.join(', ')}`,
    '',
  ]

  if (opts.pairs.length > 0) {
    lines.push('## 一、同任务修复对照对（before -> after）')
    for (const p of opts.pairs) {
      const b = p.before
      const a = p.after
      lines.push(
        `- [domain=${a.domain}] BEFORE ${b.episodeId}(${b.outcomeVerdict}, wall=${b.wallMs}ms, tools=${b.toolCalls}, err=${b.toolErrors}, rework=${b.reworkCount}, sigs=[${b.failureSignatures.join(',')}], assets=[${b.injectedAssetIds.join(',')}])`
        + `\n  before_trace: ${formatTraceCompact(b.toolTraces)}`
        + `\n  AFTER  ${a.episodeId}(${a.outcomeVerdict}, wall=${a.wallMs}ms, tools=${a.toolCalls}, err=${a.toolErrors}, rework=${a.reworkCount}, sigs=[${a.failureSignatures.join(',')}], assets=[${a.injectedAssetIds.join(',')}])`
        + `\n  after_trace:  ${formatTraceCompact(a.toolTraces)}`,
      )
    }
    lines.push('')
  }

  if (opts.clusters.length > 0) {
    lines.push('## 二、失败与高成本瓶颈簇')
    for (const c of opts.clusters) {
      lines.push(`- 簇 [${c.domain} / ${c.signature}]（${c.episodes.length} 条样本）：`)
      for (const e of c.episodes) {
        lines.push(
          `  * ${e.episodeId}(${e.outcomeVerdict}, wall=${e.wallMs}ms, tools=${e.toolCalls}, err=${e.toolErrors}, rework=${e.reworkCount}, tags=[${e.structuralTags.join(',')}], sigs=[${e.failureSignatures.join(',')}], assets=[${e.injectedAssetIds.join(',')}])`
          + ` trace: ${formatTraceCompact(e.toolTraces)}`,
        )
      }
    }
    lines.push('')
  }

  if (opts.explorationLines.length > 0) {
    lines.push('## 三、多分支探索反事实对照（winner vs dead_end / 自纠）')
    lines.push(...opts.explorationLines)
    lines.push('')
  }

  const activeOrCanary = opts.existingAssets.filter((a) => a.phase === 'active' || a.phase === 'canary' || a.phase === 'candidate')
  if (activeOrCanary.length > 0) {
    lines.push('## 四、已有资产（避免重复；标有 [需审视] 的资产在本批样本中伴随失败，可提出 refines:<id> 修订版）')
    for (const a of activeOrCanary.slice(0, 12)) {
      const flag = opts.underperformingAssetIds.has(a.id) ? ' [需审视]' : ''
      lines.push(`- ${a.id} [${a.phase}]${flag} ${a.title} | tags=[${a.structuralTags.join(',')}] | uses=${a.effectiveUses}(成${a.successUses}/败${a.failureUses})`)
    }
    lines.push('')
  }

  lines.push('请直接输出 JSON 数组：')
  return lines.join('\n')
}

function buildCritiquePrompt(proposals: readonly MetaAssetProposal[], existingAssets: readonly MetaAssetSnapshot[]): string {
  const candJson = JSON.stringify(proposals.map((p, idx) => ({
    index: idx,
    kind: p.kind,
    title: p.title,
    summary: p.summary,
    steps: p.steps,
    sourceRefs: p.sourceRefs,
  })))
  const existingTitles = existingAssets
    .filter((a) => a.phase !== 'rejected' && a.phase !== 'retired')
    .slice(0, 12)
    .map((a) => a.title)
    .join('；')
  return [
    '你是 PRTS 过拟合与泛化审查员。请审查以下候选软资产，剔除：① 仅适用于单题特例（硬编码文件名/具体题面数值）；② 与已有资产语义高度重复；③ 缺少可验证因果依据的提案。',
    existingTitles ? `已有资产标题参考：${existingTitles}` : '',
    `候选列表：${candJson}`,
    '请仅输出保留的 index 对象 JSON 数组，例如 [{"index":0,"keep":true},{"index":1,"keep":false}]。',
  ].filter(Boolean).join('\n')
}

function cleanStringList(raw: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const s = item.trim().replace(/\s+/g, ' ').slice(0, maxLen)
    if (s === '' || seen.has(s)) continue
    seen.add(s)
    out.push(s)
    if (out.length >= maxItems) break
  }
  return out
}

function normalizeTitleKey(title: string): string {
  return title.trim().toLowerCase().replace(/[\s\-_:：（）()【】\[\]，。、]+/g, '')
}

export async function reflectEpisodesWithLlm(opts: LlmReflectOptions): Promise<LlmReflectResult> {
  const slowMs = opts.slowMs ?? 100_000
  const heavy = opts.toolHeavyCalls ?? 20
  const maxProposals = Math.max(1, Math.min(6, Math.floor(opts.maxProposals ?? 3)))
  const maxClusters = Math.max(1, Math.min(8, Math.floor(opts.maxClusters ?? 4)))

  // 硬隐私 + Pool C 封印边界（绝对先于任何汇总或 prompt 构造）
  const nonPrivate = opts.episodes.filter((e) => e.privacyTier !== 'private')
  const skippedPrivate = opts.episodes.length - nonPrivate.length
  const eps = nonPrivate.filter((e) => !isSealedPoolCRef(e.domain) && !isSealedPoolCRef(e.transcriptRef))
  const skippedSealed = nonPrivate.length - eps.length

  const emptyResult = (over: Partial<LlmReflectResult> = {}): LlmReflectResult => ({
    llmCalled: false,
    model: opts.generator.model,
    abortedByBudget: false,
    skippedPrivate,
    skippedSealed,
    analyzedEpisodes: eps.length,
    contrastPairsAnalyzed: 0,
    clustersAnalyzed: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    spentUsd: 0,
    rejectedCount: 0,
    items: [],
    proposals: [],
    ...over,
  })

  if (eps.length === 0) return emptyResult()

  const pairs = buildContrastPairs(eps)
  const clusters = buildBottleneckClusters(eps, slowMs, heavy, maxClusters)
  const epById = new Map(eps.map((e) => [e.episodeId, e]))
  const explorationLines = buildExplorationContrastLines(opts.explorationLinks ?? [], epById)
  if (pairs.length === 0 && clusters.length === 0 && explorationLines.length === 0) {
    return emptyResult()
  }

  // CostArbiter 硬门禁预检与并发租约
  if (opts.maxBudgetUsd !== undefined && opts.maxBudgetUsd <= 0) {
    return emptyResult({
      abortedByBudget: true,
      abortReason: 'maxBudgetUsd <= 0',
      contrastPairsAnalyzed: pairs.length,
      clustersAnalyzed: clusters.length,
    })
  }
  const lease = opts.arbiter?.acquire('shadow-replay')
  if (lease !== undefined && !lease.ok) {
    return emptyResult({
      abortedByBudget: true,
      abortReason: lease.message,
      contrastPairsAnalyzed: pairs.length,
      clustersAnalyzed: clusters.length,
    })
  }

  const existingAssets = opts.existingAssets ?? []
  const existingAssetIds = new Set(existingAssets.map((a) => a.id))
  const underperformingAssetIds = new Set<string>()
  for (const e of eps) {
    if (e.outcomeVerdict === 'fail' || e.toolErrors > 0) {
      for (const aid of e.injectedAssetIds) {
        if (existingAssetIds.has(aid)) underperformingAssetIds.add(aid)
      }
    }
  }

  const allowedDomains = [...new Set(eps.map((e) => e.domain.trim().toLowerCase()).filter(Boolean))]
  const allowedDomainSet = new Set(allowedDomains)

  const prompt = buildReflectionPrompt({
    pairs,
    clusters,
    explorationLines,
    existingAssets,
    underperformingAssetIds,
    allowedDomains,
    maxProposals,
  })

  let rawOut: { text: string; usage?: GeneratorUsage }
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let spentUsd = 0
  try {
    rawOut = await opts.generator.generateWithUsage(prompt)
    inputTokens = rawOut.usage?.inputTokens ?? 0
    outputTokens = rawOut.usage?.outputTokens ?? 0
    cacheReadTokens = rawOut.usage?.cacheReadTokens ?? 0
    spentUsd = opts.price === undefined
      ? 0
      : priceOf({ inputTokens, outputTokens, cacheReadTokens }, opts.price)
    if (spentUsd > 0) {
      lease?.recordUsd(spentUsd)
    }
  } finally {
    lease?.release()
  }

  const existingTitleKeys = new Set<string>([
    ...existingAssets
      .filter((a) => a.phase !== 'rejected' && a.phase !== 'retired')
      .map((a) => normalizeTitleKey(a.title)),
    ...(opts.excludeTitles ?? []).map(normalizeTitleKey),
  ])

  const rawItems = extractJsonArray(rawOut.text)
  let proposals: MetaAssetProposal[] = []
  let items: DiagnosisItem[] = []
  let rejectedCount = 0

  for (const entry of rawItems) {
    if (proposals.length >= maxProposals) break
    if (entry === null || typeof entry !== 'object') {
      rejectedCount += 1
      continue
    }
    const obj = entry as Record<string, unknown>

    // 严禁 hard 越权
    if (obj.tier !== undefined && obj.tier !== 'soft') {
      rejectedCount += 1
      continue
    }
    if (typeof obj.kind !== 'string' || !ALLOWED_SOFT_KINDS.has(obj.kind)) {
      rejectedCount += 1
      continue
    }
    const kind = obj.kind as AssetKind
    const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 80) : ''
    const summary = typeof obj.summary === 'string' ? obj.summary.trim().slice(0, 260) : ''
    if (title.length < 4 || summary.length < 8) {
      rejectedCount += 1
      continue
    }

    const titleKey = normalizeTitleKey(title)
    if (existingTitleKeys.has(titleKey)) {
      rejectedCount += 1
      continue
    }

    const rawRefs = Array.isArray(obj.sourceRefs) ? obj.sourceRefs : []
    const validEpisodeRefs: string[] = []
    const validRefineRefs: string[] = []
    for (const r of rawRefs) {
      if (typeof r !== 'string') continue
      const ref = r.trim()
      if (epById.has(ref) && !validEpisodeRefs.includes(ref)) {
        validEpisodeRefs.push(ref)
      } else if (ref.startsWith('refines:')) {
        const aid = ref.slice('refines:'.length)
        if (existingAssetIds.has(aid) && !validRefineRefs.includes(ref)) {
          validRefineRefs.push(ref)
        }
      }
    }
    if (validEpisodeRefs.length === 0) {
      rejectedCount += 1
      continue
    }

    const rawDomains = Array.isArray(obj.sourceDomains) ? obj.sourceDomains : []
    const validDomains = [...new Set(
      rawDomains
        .filter((d): d is string => typeof d === 'string')
        .map((d) => d.trim().toLowerCase())
        .filter((d) => allowedDomainSet.has(d) && !isSealedPoolCRef(d)),
    )]
    const derivedDomains = validDomains.length > 0
      ? validDomains
      : [...new Set(validEpisodeRefs.map((id) => epById.get(id)!.domain.trim().toLowerCase()))]
    if (derivedDomains.length === 0) {
      rejectedCount += 1
      continue
    }

    const steps = cleanStringList(obj.steps, 6, 200)
    if (steps.length === 0) {
      rejectedCount += 1
      continue
    }
    const antipatterns = cleanStringList(obj.antipatterns, 5, 160)

    const rawTags = Array.isArray(obj.structuralTags) ? obj.structuralTags : []
    const structuralTags = [...new Set(
      rawTags
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length >= 2 && t.length <= 48 && SAFE_TAG_RE.test(t)),
    )].slice(0, 6)
    if (structuralTags.length === 0) {
      rejectedCount += 1
      continue
    }

    const sourceRefs = [...validEpisodeRefs, ...validRefineRefs]
    const rationale = typeof obj.rationale === 'string' && obj.rationale.trim() !== ''
      ? obj.rationale.trim().slice(0, 240)
      : `LLM 反事实反思（${opts.generator.model}，基于 ${validEpisodeRefs.length} 条非私有样本）`

    existingTitleKeys.add(titleKey)
    proposals.push({
      kind,
      tier: 'soft',
      title,
      summary,
      structuralTags,
      sourceDomains: derivedDomains,
      steps,
      antipatterns,
      canaryWindowRuns: 3,
      sourceRefs,
    })
    items.push({
      layer: 'L1',
      title: `[LLM] ${title}`,
      rationale,
      evidence: sourceRefs,
    })
  }

  let critiqueDroppedCount = 0
  const budgetRemaining = opts.maxBudgetUsd === undefined || spentUsd < opts.maxBudgetUsd
  if (opts.enableCritique === true && proposals.length > 0 && budgetRemaining) {
    try {
      const critiqueOut = await opts.generator.generateWithUsage(buildCritiquePrompt(proposals, existingAssets))
      const cIn = critiqueOut.usage?.inputTokens ?? 0
      const cOut = critiqueOut.usage?.outputTokens ?? 0
      const cCache = critiqueOut.usage?.cacheReadTokens ?? 0
      inputTokens += cIn
      outputTokens += cOut
      cacheReadTokens += cCache
      if (opts.price !== undefined) {
        spentUsd += priceOf({ inputTokens: cIn, outputTokens: cOut, cacheReadTokens: cCache }, opts.price)
      }
      const decisions = extractJsonArray(critiqueOut.text)
      if (decisions.length > 0) {
        const dropIndices = new Set<number>()
        for (const d of decisions) {
          if (d !== null && typeof d === 'object') {
            const rec = d as { index?: unknown; keep?: unknown }
            if (typeof rec.index === 'number' && rec.keep === false) {
              dropIndices.add(rec.index)
            }
          }
        }
        if (dropIndices.size > 0) {
          critiqueDroppedCount = dropIndices.size
          proposals = proposals.filter((_, idx) => !dropIndices.has(idx))
          items = items.filter((_, idx) => !dropIndices.has(idx))
        }
      }
    } catch { /* Critique 失败不阻断已过白名单校验的提案 */ }
  }

  return {
    llmCalled: true,
    model: opts.generator.model,
    abortedByBudget: false,
    skippedPrivate,
    skippedSealed,
    analyzedEpisodes: eps.length,
    contrastPairsAnalyzed: pairs.length,
    clustersAnalyzed: clusters.length,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    spentUsd,
    rejectedCount,
    ...(opts.enableCritique === true ? { critiqueDroppedCount } : {}),
    items,
    proposals,
  }
}
