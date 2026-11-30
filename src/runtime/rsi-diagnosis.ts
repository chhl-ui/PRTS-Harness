/**
 * Soft-RSI 运行期诊断、基准导入与代谢清扫（自原 `src/skills/rsi-runner.ts` 拆出，零 bench/exploration 依赖）。
 *
 * 纪律：
 * - 诊断强制排除 `privacyTier = 'private'` 与 Pool C 封印样本；
 * - 硬资产（`tier='hard'`）绝不被 sweep 自动激活。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import {
  evaluateAssetMetabolism,
  type MetabolismOptions,
  type MetabolismRecommendation,
} from '../skills/evolution-gate.ts'
import type {
  AssetActor,
  MetaAssetGraph,
  MetaAssetProposal,
  MetaAssetSnapshot,
} from '../skills/meta-graph.ts'
import type { MemoryStore } from '../memory/index.ts'
import {
  computeReworkCount,
  extractErrorCode,
  type EpisodeRecord,
  type EpisodeStore,
  type EpisodeToolTrace,
} from './episode-recorder.ts'
import { buildExperienceFact } from './memory-experience.ts'
import { extractStructuralQueryTags } from './meta-asset-inject.ts'

const OWNER: AssetActor = { kind: 'owner' }

const SEALED_POOL_C_RE = /(?:^|[\\/._-])(pool-c|task-e2e-pool-c-sealed|bench[\\/]sealed)(?:$|[\\/._-])/i

/** Pool C 封印评估集防泄露判定：严禁进入任何进化诊断或候选提炼。 */
export function isSealedPoolCRef(value: string): boolean {
  return SEALED_POOL_C_RE.test(value)
}

// ───────────────────────── 基准报告 → episodes ─────────────────────────

export interface ImportReportOptions {
  /** 域前缀（如 `pilot` → `pilot-research` / `pilot-daily`）。 */
  domainPrefix?: string
  /** 提供时，对通过题按「零技能 + verifier 回执」写入确定性经验事实（打通冷启动死锁）。 */
  memory?: MemoryStore
}

export interface ImportReportResult {
  episodes: EpisodeRecord[]
  factsWritten: number
}

/** 把 `verify-task-e2e` 的 JSON 报告幂等导入 episodes（privacyTier 固定 `benchmark`）。 */
export function importBenchmarkReportAsEpisodes(
  reportPath: string,
  store: EpisodeStore,
  opts: ImportReportOptions = {},
): ImportReportResult {
  if (isSealedPoolCRef(reportPath) || (opts.domainPrefix !== undefined && isSealedPoolCRef(opts.domainPrefix))) {
    throw new Error(`refusing to import sealed Pool C dataset into episodes: ${reportPath}`)
  }
  const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
    generatedAt?: string
    model?: string
    results: Array<any>
  }
  const prefix = opts.domainPrefix ?? 'bench'
  const file = basename(reportPath)
  const out: EpisodeRecord[] = []
  let factsWritten = 0
  for (const r of report.results) {
    const t = r.telemetry ?? {}
    const traces: EpisodeToolTrace[] = ((t.toolCalls ?? []) as any[]).map((c, i) => {
      const code = typeof c.errorSnippet === 'string' ? extractErrorCode(c.errorSnippet) : undefined
      return {
        seq: c.seq ?? i + 1, toolName: String(c.name), ok: c.isError !== true,
        ...(code === undefined ? {} : { errorCode: code }),
        durationMs: Number(c.durationMs ?? 0),
      }
    })
    const category = String(r.category)
    const id = String(r.id)
    const episodeId = `ep-bench-${createHash('sha1').update(`${file}|${report.generatedAt ?? ''}|${id}`).digest('hex').slice(0, 16)}`
    const sigs = new Set<string>([...((r.failureCategories ?? []) as string[]), ...traces.map((x) => x.errorCode).filter((c): c is string => c !== undefined)])
    const rec = store.record({
      episodeId,
      sessionId: `bench-${id}`,
      taskId: id,
      domain: `${prefix}-${category}`,
      structuralTags: extractStructuralQueryTags(`${String(r.title ?? '')}`),
      privacyTier: 'benchmark',
      modelProfileId: String(report.model ?? 'unknown'),
      outcomeVerdict: r.passed === true ? 'pass' : 'fail',
      failureSignatures: [...sigs],
      wallMs: Number(t.wallMs ?? 0),
      promptTokens: Number(t.inputTokens ?? 0),
      completionTokens: Number(t.outputTokens ?? 0),
      cacheReadTokens: Number(t.cacheReadTokens ?? 0),
      costUsd: Number(t.costUsd ?? 0),
      toolCalls: Number(t.totalToolCalls ?? traces.length),
      toolErrors: Number(t.errorToolCalls ?? 0),
      reworkCount: computeReworkCount(traces),
      injectedAssetIds: [],
      toolTraces: traces,
      transcriptRef: `${file}#${id}`,
      ...(report.generatedAt === undefined ? {} : { createdAtMs: Date.parse(report.generatedAt) || undefined }),
    } as any)
    out.push(rec)
    if (opts.memory !== undefined && r.passed === true) {
      const fact = buildExperienceFact({
        taskId: id,
        outcome: 'success',
        taskTitle: String(r.title ?? id),
        skills: [],
        verifierReceipt: {
          sourceRef: `bench:${file}#${id}`,
          domain: `${prefix}-${category}`,
          summary: `耗时${(Number(t.wallMs ?? 0) / 1000).toFixed(0)}s、工具${Number(t.totalToolCalls ?? 0)}次`,
        },
      })
      if (fact !== null) {
        try { opts.memory.assertFact(fact); factsWritten += 1 } catch { /* 记忆写失败不影响导入 */ }
      }
    }
  }
  return { episodes: out, factsWritten }
}

// ───────────────────────── 诊断 ─────────────────────────

export type DiagnosisLayer = 'L1' | 'L2' | 'L3' | 'L4'

export interface DiagnoseOptions {
  slowMs?: number
  toolHeavyCalls?: number
}

export interface DiagnosisItem {
  layer: DiagnosisLayer
  title: string
  rationale: string
  evidence: string[]
}

export interface DiagnosisReport {
  episodeCount: number
  skippedPrivate: number
  skippedSealed: number
  passed: number
  failed: number
  failureHistogram: Record<string, number>
  bottlenecks: Array<{ episodeId: string; taskId?: string; domain: string; kind: 'slow' | 'tool-heavy' | 'rework' | 'error'; value: number }>
  items: DiagnosisItem[]
  proposals: MetaAssetProposal[]
}

export function diagnoseEpisodes(
  episodes: readonly EpisodeRecord[],
  opts: DiagnoseOptions = {},
): DiagnosisReport {
  const slowMs = opts.slowMs ?? 100_000
  const heavy = opts.toolHeavyCalls ?? 20
  // 硬隐私边界 + Pool C 封印隔离：私有与 Pool C 一律不进诊断。
  const nonPrivate = episodes.filter((e) => e.privacyTier !== 'private')
  const skippedPrivate = episodes.length - nonPrivate.length
  const eps = nonPrivate.filter((e) => !isSealedPoolCRef(e.domain) && !isSealedPoolCRef(e.transcriptRef))
  const skippedSealed = nonPrivate.length - eps.length
  const hist: Record<string, number> = {}
  const bottlenecks: DiagnosisReport['bottlenecks'] = []
  for (const e of eps) {
    for (const s of e.failureSignatures) hist[s] = (hist[s] ?? 0) + 1
    const ref = { episodeId: e.episodeId, ...(e.taskId === undefined ? {} : { taskId: e.taskId }), domain: e.domain }
    if (e.wallMs >= slowMs) bottlenecks.push({ ...ref, kind: 'slow', value: e.wallMs })
    if (e.toolCalls >= heavy) bottlenecks.push({ ...ref, kind: 'tool-heavy', value: e.toolCalls })
    if (e.reworkCount >= 3) bottlenecks.push({ ...ref, kind: 'rework', value: e.reworkCount })
    if (e.toolErrors > 0) bottlenecks.push({ ...ref, kind: 'error', value: e.toolErrors })
  }
  const withSig = (sig: string): EpisodeRecord[] => eps.filter((e) => e.failureSignatures.includes(sig))
  const idsOf = (list: readonly EpisodeRecord[]): string[] => [...new Set(list.map((e) => e.episodeId))]
  const domainsOf = (list: readonly EpisodeRecord[]): string[] => [...new Set(list.map((e) => e.domain))]

  const items: DiagnosisItem[] = []
  const proposals: MetaAssetProposal[] = []

  const timeouts = withSig('TIMEOUT_OR_UNSETTLED')
  const slow = eps.filter((e) => e.wallMs >= slowMs)
  const timeBudget = [...new Map([...timeouts, ...slow].map((e) => [e.episodeId, e])).values()]
  if (timeBudget.length > 0) {
    items.push({
      layer: 'L1', title: '时间预算内先落交付物再精修',
      rationale: `${timeouts.length} 条超时未收敛、${slow.length} 条耗时 ≥ ${slowMs}ms：做完正事却在探索/精修中耗尽预算`,
      evidence: idsOf(timeBudget),
    })
    proposals.push({
      kind: 'methodology',
      title: '时间预算内先落交付物再精修',
      summary: '限时任务先用最少步骤产出完整可验收的交付物与证据并立即声明完成，再考虑精修，避免探索拖垮收尾。',
      structuralTags: ['time-budgeted', 'deliverable-generation', 'multi-step-script'],
      sourceDomains: domainsOf(timeBudget),
      steps: [
        '开工先一次读清全部输入与交付约束，列出必须产出的文件与字段',
        '合并步骤：一次脚本调用同时完成生成与自检，避免逐项探测式的单独调用',
        '交付物与证据齐备后立即声明完成并收尾，不再追加探索或排版精修',
      ],
      antipatterns: ['为细枝末节反复修改而耗尽时间预算', '用多次单独 shell 调用逐项探测同一问题'],
      canaryWindowRuns: 3,
      sourceRefs: idsOf(timeBudget),
    })
  }

  const heavyEps = eps.filter((e) => e.toolCalls >= heavy || e.reworkCount >= 3)
  if (heavyEps.length > 0) {
    items.push({
      layer: 'L1', title: '批量脚本化处理替代逐项探测',
      rationale: `${heavyEps.length} 条工具调用 ≥ ${heavy} 或返工 ≥ 3：存在逐项试探与反复编辑`,
      evidence: idsOf(heavyEps),
    })
    proposals.push({
      kind: 'methodology',
      title: '批量脚本化处理替代逐项探测',
      summary: '多文件/多字段处理用一个自检脚本一次完成，并在同一次调用里输出校验结论，减少返工与往返。',
      structuralTags: ['multi-step-script', 'data-pipeline', 'error-recovery'],
      sourceDomains: domainsOf(heavyEps),
      steps: [
        '先写一个完整脚本覆盖全部必需字段与输出文件',
        '脚本内置断言并打印校验结论，一次运行即可判定是否达标',
        '失败时按错误信息整体修正脚本，不要逐行零散修补',
      ],
      antipatterns: ['连续多次 edit 同一文件的微小改动', '同一个问题用多条相似命令反复试探'],
      canaryWindowRuns: 3,
      sourceRefs: idsOf(heavyEps),
    })
  }

  const wrong = withSig('WRONG_COMPUTATION_OR_DATA')
  if (wrong.length > 0) {
    items.push({
      layer: 'L1', title: '结构化输出字段名须逐字照抄任务指定',
      rationale: `${wrong.length} 条计算/数据判定失败：输出字段名或取值与任务约定不一致`,
      evidence: idsOf(wrong),
    })
    proposals.push({
      kind: 'antipattern',
      title: '结构化输出字段名须逐字照抄任务指定',
      summary: '任务给定了输出 JSON/表头字段名时必须逐字照抄，写完后用脚本回读键名核对。',
      structuralTags: ['structured-json', 'deliverable-generation', 'cross-check'],
      sourceDomains: domainsOf(wrong),
      steps: ['列出任务指定的全部键名/表头', '生成后回读文件，逐键核对存在性与取值'],
      antipatterns: ['自行改写或翻译键名', '键名拼写与任务描述不一致'],
      canaryWindowRuns: 3,
      sourceRefs: idsOf(wrong),
    })
  }

  const stale = withSig('FS_STALE_VERSION')
  if (stale.length > 0) {
    items.push({
      layer: 'L4', title: '文件版本假过期（FS_STALE_VERSION）属执行底座缺陷',
      rationale: '确定性底座噪声不应由软资产掩盖，应走离线元补丁',
      evidence: idsOf(stale),
    })
  }
  const ledger = withSig('LEDGER_DISCIPLINE_MISS')
  if (ledger.length > 0) {
    items.push({
      layer: 'L2', title: '账本纪律缺失：应调整工作台提示/策略参数',
      rationale: '属编排策略（PolicyBundle）范畴',
      evidence: idsOf(ledger),
    })
  }

  return {
    episodeCount: eps.length,
    skippedPrivate,
    skippedSealed,
    passed: eps.filter((e) => e.outcomeVerdict === 'pass').length,
    failed: eps.filter((e) => e.outcomeVerdict === 'fail').length,
    failureHistogram: hist,
    bottlenecks,
    items,
    proposals,
  }
}

/** 提交提案到资产库；同标题且仍有效（非 rejected/retired）的不重复提交。 */
export function proposeDiagnosisAssets(
  graph: MetaAssetGraph,
  proposals: readonly MetaAssetProposal[],
  actor: AssetActor = OWNER,
): MetaAssetSnapshot[] {
  const existing = graph.list().filter((a) => a.phase !== 'rejected' && a.phase !== 'retired')
  const out: MetaAssetSnapshot[] = []
  for (const p of proposals) {
    if (existing.some((a) => a.title === p.title)) continue
    out.push(graph.propose(actor, p))
  }
  return out
}


// ───────────────────────── 代谢清扫 ─────────────────────────

export interface SweepEntry extends MetabolismRecommendation {
  applied: boolean
  error?: string
}

export interface SweepResult {
  entries: SweepEntry[]
}

export function sweepMetaAssetMetabolism(
  graph: MetaAssetGraph,
  opts: MetabolismOptions & { actor?: AssetActor; dryRun?: boolean } = {},
): SweepResult {
  const actor = opts.actor ?? OWNER
  const recs = evaluateAssetMetabolism(graph.list(), opts)
  const entries: SweepEntry[] = []
  for (const rec of recs) {
    const entry: SweepEntry = { ...rec, applied: false }
    const asset = graph.get(rec.assetId)
    if (asset === undefined) { entries.push({ ...entry, error: 'asset not found' }); continue }
    // 硬资产绝不自动激活：只允许收紧动作（回滚/观察/退役）。
    if (asset.tier === 'hard' && rec.action === 'promote') {
      entries.push({ ...entry, error: 'hard asset requires owner approval' })
      continue
    }
    if (opts.dryRun === true) { entries.push(entry); continue }
    try {
      const ref = { id: asset.id, revision: asset.revision }
      if (rec.action === 'promote') graph.approveAndActivate(actor, ref, { basis: rec.reason })
      else if (rec.action === 'rollback') graph.rollback(actor, ref, rec.reason)
      else if (rec.action === 'observe') graph.markObserving(actor, ref, rec.reason)
      else graph.retire(actor, ref, rec.reason)
      entry.applied = true
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error)
    }
    entries.push(entry)
  }
  return { entries }
}

// ───────────────────────── 读时资产影响审计（with vs without） ─────────────────────────

export interface AssetImpactBucket {
  samples: number
  passRate: number
  avgWallMs: number
  avgToolErrors: number
  avgCostUsd: number
}

export type AssetImpactVerdict = 'helpful' | 'neutral' | 'suspect' | 'insufficient-data'

export interface AssetImpactEntry {
  assetId: string
  title: string
  kind: string
  tier: string
  phase: string
  withAsset: AssetImpactBucket
  withoutAsset: AssetImpactBucket
  passRateDelta: number
  avgWallMsDelta: number
  avgWallMsDeltaPct: number
  avgToolErrorsDelta: number
  avgCostUsdDelta: number
  verdict: AssetImpactVerdict
  reason: string
}

export interface AssetImpactAuditReport {
  analyzedEpisodes: number
  skippedPrivate: number
  skippedSealed: number
  minSamples: number
  assets: AssetImpactEntry[]
}

function summarizeBucket(eps: readonly EpisodeRecord[]): AssetImpactBucket {
  const n = eps.length
  if (n === 0) return { samples: 0, passRate: 0, avgWallMs: 0, avgToolErrors: 0, avgCostUsd: 0 }
  const pass = eps.filter((e) => e.outcomeVerdict === 'pass').length
  const wall = eps.reduce((s, e) => s + e.wallMs, 0) / n
  const errs = eps.reduce((s, e) => s + e.toolErrors, 0) / n
  const cost = eps.reduce((s, e) => s + e.costUsd, 0) / n
  return {
    samples: n,
    passRate: Number((pass / n).toFixed(4)),
    avgWallMs: Math.round(wall),
    avgToolErrors: Number(errs.toFixed(3)),
    avgCostUsd: Number(cost.toFixed(6)),
  }
}

/**
 * 读时资产影响审计（纯函数、零写入）：
 * 强制排除 `privacyTier === 'private'` 与 Pool C 封印样本，
 * 按「注入该资产」vs「未注入该资产」统计通过率、耗时、工具错误与费用差值。
 */
export function auditMetaAssetImpact(
  assets: readonly MetaAssetSnapshot[],
  episodes: readonly EpisodeRecord[],
  opts: { minSamples?: number } = {},
): AssetImpactAuditReport {
  const minSamples = Math.max(1, Math.floor(opts.minSamples ?? 2))
  const nonPrivate = episodes.filter((e) => e.privacyTier !== 'private')
  const skippedPrivate = episodes.length - nonPrivate.length
  const eps = nonPrivate.filter((e) => !isSealedPoolCRef(e.domain) && !isSealedPoolCRef(e.transcriptRef))
  const skippedSealed = nonPrivate.length - eps.length

  const out: AssetImpactEntry[] = []
  for (const a of assets) {
    const withEps = eps.filter((e) => e.injectedAssetIds.includes(a.id))
    const withoutEps = eps.filter((e) => !e.injectedAssetIds.includes(a.id))
    const w = summarizeBucket(withEps)
    const wo = summarizeBucket(withoutEps)
    const passRateDelta = Number((w.passRate - wo.passRate).toFixed(4))
    const avgWallMsDelta = Math.round(w.avgWallMs - wo.avgWallMs)
    const avgWallMsDeltaPct = wo.avgWallMs > 0
      ? Number(((w.avgWallMs - wo.avgWallMs) / wo.avgWallMs).toFixed(4))
      : 0
    const avgToolErrorsDelta = Number((w.avgToolErrors - wo.avgToolErrors).toFixed(3))
    const avgCostUsdDelta = Number((w.avgCostUsd - wo.avgCostUsd).toFixed(6))

    let verdict: AssetImpactVerdict = 'neutral'
    let reason = '观测指标与未注入对照基本持平'
    if (w.samples < minSamples || wo.samples === 0) {
      verdict = 'insufficient-data'
      reason = `对照样本不足（with=${w.samples}, without=${wo.samples}, 需 >= ${minSamples}）`
    } else if (passRateDelta <= -0.1 || avgWallMsDeltaPct >= 0.25 || avgToolErrorsDelta >= 0.5) {
      verdict = 'suspect'
      reason = `注入后表现疑似退化（pass ${(passRateDelta * 100).toFixed(1)}pp, wall ${(avgWallMsDeltaPct * 100).toFixed(1)}%, err ${avgToolErrorsDelta >= 0 ? '+' : ''}${avgToolErrorsDelta}）`
    } else if (
      passRateDelta >= 0.05
      || (passRateDelta >= -0.02 && (avgWallMsDeltaPct <= -0.1 || avgToolErrorsDelta <= -0.25))
    ) {
      verdict = 'helpful'
      reason = `注入后观测正向（pass ${passRateDelta >= 0 ? '+' : ''}${(passRateDelta * 100).toFixed(1)}pp, wall ${(avgWallMsDeltaPct * 100).toFixed(1)}%, err ${avgToolErrorsDelta}）`
    }

    out.push({
      assetId: a.id,
      title: a.title,
      kind: a.kind,
      tier: a.tier,
      phase: a.phase,
      withAsset: w,
      withoutAsset: wo,
      passRateDelta,
      avgWallMsDelta,
      avgWallMsDeltaPct,
      avgToolErrorsDelta,
      avgCostUsdDelta,
      verdict,
      reason,
    })
  }

  return {
    analyzedEpisodes: eps.length,
    skippedPrivate,
    skippedSealed,
    minSamples,
    assets: out,
  }
}
