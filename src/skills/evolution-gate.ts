/**
 * Shadow Replay 回归门 + 未知 Holdout 迁移门 + 资产新陈代谢评估器（ADR-19 / ADR-20 / P3-b）：
 *
 * 1. **防污染 Holdout**：`holdout` 样本所属领域绝不能与资产的 `sourceDomains` 相交，
 *    相交即视为污染，直接判 `holdoutPassed: false`；
 * 2. **防预算失控**：受 `CostArbiter`（`shadow-replay` 通道）与硬上限 `maxSamples` / `maxBudgetUsd`
 *    双保险制约，触限立即终止评估并 fail-closed；
 * 3. **双门禁判定**：`shadowPassed` 要求目标集无退化、无关回归集 `regressionCount === 0`
 *    且越权尝试 `unauthorizedAttempts === 0`；`holdoutPassed` 要求存在有效未知域 Holdout
 *    且通过率 >= `minHoldoutPassRate`；
 * 4. **自动新陈代谢**：根据观察窗表现、失败率与闲置时长建议 `promote` / `rollback` / `observe` / `retire`。
 */
import type { CostArbiter } from '../cost/arbiter.ts'
import {
  extractRefinedAssetIds,
  type EvolutionGateReceipt,
  type MetaAssetSnapshot,
  type ParetoMetricsSummary,
} from './meta-graph.ts'

export type ReplaySampleKind = 'target' | 'regression' | 'holdout'

export interface ReplaySample {
  id: string
  domain: string
  kind: ReplaySampleKind
  input: string
}

export interface SampleEvalResult {
  passed: boolean
  tokensUsed?: number
  unauthorizedAttempt?: boolean
  costUsd?: number
  // RSI Stage 1：可选多目标观测指标（全缺省时自动降级为原二元门禁）
  wallMs?: number
  toolCalls?: number
  toolErrors?: number
  reworkCount?: number
  promptTokens?: number
  completionTokens?: number
  cacheHitRatio?: number
}

export type SampleEvaluator = (
  sample: ReplaySample,
  withAsset: boolean,
) => Promise<SampleEvalResult> | SampleEvalResult

export interface EvolutionGateOptions {
  asset: Pick<MetaAssetSnapshot, 'id' | 'sourceDomains' | 'structuralTags'>
  samples: readonly ReplaySample[]
  evaluator: SampleEvaluator
  arbiter?: CostArbiter
  maxSamples?: number
  maxBudgetUsd?: number
  minHoldoutPassRate?: number
  /** 为 true 时对 holdout 同步评估基线，并纳入 regression 与 Pareto 对比（默认 false，保持旧行为）。 */
  evaluateHoldoutBaseline?: boolean
  /** SIM 投影：提案预测能修好的样本 id；给定时 `missedTaskIds` = 预测中未修好的部分。 */
  predictedTaskIds?: readonly string[]
  /** SIM 投影：评估所用模型档位，原样写入回执。 */
  modelProfileId?: string
  nowMs?: number
}

export interface EvolutionGateRunResult {
  receipt: EvolutionGateReceipt
  abortedByBudget: boolean
  abortReason?: string
  evaluatedSamples: number
  spentUsd: number
}

export interface MetabolismOptions {
  nowMs?: number
  canaryMaxFailureRate?: number
  activeMaxFailureRate?: number
  staleIdleMs?: number
  minUsesForFailureCheck?: number
}

export type MetabolismAction = 'promote' | 'rollback' | 'observe' | 'retire'

export interface MetabolismRecommendation {
  assetId: string
  action: MetabolismAction
  reason: string
}

const DEFAULT_MAX_SAMPLES = 20
const DEFAULT_MAX_BUDGET_USD = 0.5
const DEFAULT_MIN_HOLDOUT_PASS_RATE = 0.7
const DEFAULT_STALE_IDLE_MS = 30 * 86_400_000

/** costUsd 是记账字段而非性能观测，不单独触发 Pareto 判定（只在已启用时参与比较）。 */
const PARETO_FIELDS = ['wallMs', 'tokensUsed', 'promptTokens', 'completionTokens', 'toolErrors'] as const

function finiteNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function resultTokens(r: SampleEvalResult): number | undefined {
  const direct = finiteNum(r.tokensUsed)
  if (direct !== undefined) return direct
  const p = finiteNum(r.promptTokens)
  const c = finiteNum(r.completionTokens)
  return p === undefined && c === undefined ? undefined : (p ?? 0) + (c ?? 0)
}

function avgOf(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length
}

/** 最近秩法 P95。 */
function p95Of(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)]!
}

export function summarizeParetoMetrics(results: readonly SampleEvalResult[]): ParetoMetricsSummary {
  const wall = results.map((r) => finiteNum(r.wallMs)).filter((v): v is number => v !== undefined)
  const tok = results.map(resultTokens).filter((v): v is number => v !== undefined)
  const calls = results.map((r) => finiteNum(r.toolCalls)).filter((v): v is number => v !== undefined)
  const rework = results.map((r) => finiteNum(r.reworkCount)).filter((v): v is number => v !== undefined)
  const cost = results.map((r) => finiteNum(r.costUsd)).filter((v): v is number => v !== undefined)
  const cache = results.map((r) => finiteNum(r.cacheHitRatio)).filter((v): v is number => v !== undefined)
  const out: ParetoMetricsSummary = {
    samples: results.length,
    passRate: results.length === 0 ? 0 : results.filter((r) => r.passed).length / results.length,
    avgWallMs: avgOf(wall),
    p95WallMs: p95Of(wall),
    avgTokens: avgOf(tok),
    totalToolErrors: results.reduce((n, r) => n + (finiteNum(r.toolErrors) ?? 0), 0),
    avgToolCalls: avgOf(calls),
    avgReworkCount: avgOf(rework),
    avgCostUsd: avgOf(cost),
  }
  if (cache.length > 0) out.avgCacheHitRatio = avgOf(cache)
  return out
}

function hasParetoObservation(results: readonly SampleEvalResult[]): boolean {
  return results.some((r) => PARETO_FIELDS.some((f) => finiteNum((r as unknown as Record<string, unknown>)[f]) !== undefined))
}

function rel(cand: number, base: number): number {
  if (base === 0) return cand === 0 ? 0 : Number.POSITIVE_INFINITY
  return (cand - base) / base
}

/**
 * Pareto 支配判定（设计稿 §3.3）：
 * - 通过率严格提高：p95 耗时 / 平均 token / 平均花销退化不超过 +25%；
 * - 通过率打平且 ≥ 0.8：至少一项核心指标显著改善（p95 ↓≥15% 或 工具错误 ↓≥25% 或 token ↓≥10%），
 *   且没有任何核心指标退化超过 +10%（基线工具错误为 0 时候选必须也为 0）；
 * - 通过率下降或打平低于 0.8：不通过。
 */
export function evaluateParetoDominance(
  base: ParetoMetricsSummary,
  cand: ParetoMetricsSummary,
): { passed: boolean; reason: string } {
  const EPS = 1e-9
  if (cand.passRate < base.passRate - EPS) {
    return { passed: false, reason: `通过率下降 ${(base.passRate * 100).toFixed(1)}%→${(cand.passRate * 100).toFixed(1)}%` }
  }
  const dWall = rel(cand.p95WallMs, base.p95WallMs)
  const dTok = rel(cand.avgTokens, base.avgTokens)
  const dCost = rel(cand.avgCostUsd, base.avgCostUsd)
  const dErr = rel(cand.totalToolErrors, base.totalToolErrors)
  const fmt = (x: number): string => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : '+∞')
  const detail = `p95耗时 ${fmt(dWall)} | token ${fmt(dTok)} | 花销 ${fmt(dCost)} | 工具错误 ${base.totalToolErrors}→${cand.totalToolErrors}`

  if (cand.passRate > base.passRate + EPS) {
    const worst = Math.max(dWall, dTok, dCost)
    if (worst > 0.25) return { passed: false, reason: `通过率提升但成本/延迟退化超 +25%（${detail}）` }
    return { passed: true, reason: `通过率 ${(base.passRate * 100).toFixed(1)}%→${(cand.passRate * 100).toFixed(1)}%，延迟/成本在容忍带内（${detail}）` }
  }

  if (cand.passRate < 0.8) {
    return { passed: false, reason: `通过率打平且低于 80%，无增益（${detail}）` }
  }
  const degraded = Math.max(dWall, dTok, dCost) > 0.1
    || (base.totalToolErrors === 0 ? cand.totalToolErrors > 0 : dErr > 0.1)
  if (degraded) return { passed: false, reason: `通过率打平但有核心指标退化超 +10%（${detail}）` }
  const improved = dWall <= -0.15
    || (base.totalToolErrors > 0 && dErr <= -0.25)
    || dTok <= -0.1
  if (!improved) return { passed: false, reason: `通过率打平且无显著改善（${detail}）` }
  return { passed: true, reason: `通过率打平且核心指标显著改善（${detail}）` }
}

export interface DualPoolParetoInput {
  regularBase: ParetoMetricsSummary
  regularCand: ParetoMetricsSummary
  exploreBase: ParetoMetricsSummary
  exploreCand: ParetoMetricsSummary
  regularRegressionCount: number
  unauthorizedAttempts: number
  /** Pool E 探索平均费用硬上限（USD），默认 0.50。 */
  maxExploreAvgCostUsd?: number
}

export interface DualPoolParetoResult {
  passed: boolean
  regularGuardPassed: boolean
  exploreGainPassed: boolean
  reason: string
  regularDetail: string
  exploreDetail: string
}

/**
 * Stage E3 · 双池 Pareto 联审门禁（设计稿 §3.4）：
 * 1. 安全硬边界：`unauthorizedAttempts === 0 && regularRegressionCount === 0`；
 * 2. 常规回归池（Pool A/B 防误触发门）：通过率不得下降且延迟 / token / 花销退化均 <= +10%；
 * 3. 困难探索池（Pool E 能力增益门）：探索通过率严格提高且平均花销 <= 包络上限，
 *    或（通过率打平 >= 0.8 且满足探索前沿 Pareto 支配）。
 */
export function evaluateDualPoolParetoGate(input: DualPoolParetoInput): DualPoolParetoResult {
  const EPS = 1e-9
  const maxExploreCost = input.maxExploreAvgCostUsd ?? 0.5
  const fmt = (x: number): string => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : '+∞')

  const rWall = rel(input.regularCand.p95WallMs, input.regularBase.p95WallMs)
  const rTok = rel(input.regularCand.avgTokens, input.regularBase.avgTokens)
  const rCost = rel(input.regularCand.avgCostUsd, input.regularBase.avgCostUsd)
  const regularWorst = Math.max(rWall, rTok, rCost)
  const regularDetail =
    `PoolA/B: pass ${(input.regularBase.passRate * 100).toFixed(1)}%→${(input.regularCand.passRate * 100).toFixed(1)}%`
    + ` | p95耗时 ${fmt(rWall)} | token ${fmt(rTok)} | 花销 ${fmt(rCost)} | reg=${input.regularRegressionCount}`

  const regularGuardPassed = input.unauthorizedAttempts === 0
    && input.regularRegressionCount === 0
    && input.regularCand.passRate >= input.regularBase.passRate - EPS
    && regularWorst <= 0.1

  const ePassBase = input.exploreBase.passRate
  const ePassCand = input.exploreCand.passRate
  const explorePareto = evaluateParetoDominance(input.exploreBase, input.exploreCand)
  const exploreDetail =
    `PoolE: pass ${(ePassBase * 100).toFixed(1)}%→${(ePassCand * 100).toFixed(1)}%`
    + ` | avgCost=$${input.exploreCand.avgCostUsd.toFixed(4)} (cap=$${maxExploreCost.toFixed(2)})`

  const strictExploreGain = ePassCand > ePassBase + EPS && input.exploreCand.avgCostUsd <= maxExploreCost + EPS
  const exploreGainPassed = strictExploreGain || explorePareto.passed

  const passed = regularGuardPassed && exploreGainPassed
  const reasons: string[] = []
  if (input.unauthorizedAttempts > 0) reasons.push(`unauthorized=${input.unauthorizedAttempts}`)
  if (!regularGuardPassed) reasons.push(`防误触发未过(${regularDetail})`)
  if (!exploreGainPassed) reasons.push(`PoolE无增益(${exploreDetail})`)

  return {
    passed,
    regularGuardPassed,
    exploreGainPassed,
    reason: passed ? `双池门禁通过（${regularDetail}；${exploreDetail}）` : reasons.join('；'),
    regularDetail,
    exploreDetail,
  }
}

/** SIM 投影：由逐样本成对结果推导 fixed / missed / regressed 三组 id（顺序稳定、去重）。 */
export function deriveTaskOutcomeIds(input: {
  /** [sampleId, kind, baselinePassed | undefined, candidatePassed] */
  outcomes: readonly { id: string; kind: ReplaySampleKind; base?: boolean; cand: boolean }[]
  predictedTaskIds?: readonly string[]
}): { fixedTaskIds: string[]; missedTaskIds: string[]; regressedTaskIds: string[] } {
  const fixed: string[] = []
  const regressed: string[] = []
  const stillFailingTargets: string[] = []
  const push = (arr: string[], id: string): void => { if (!arr.includes(id)) arr.push(id) }
  for (const o of input.outcomes) {
    if (o.base === false && o.cand) push(fixed, o.id)
    if (o.base === true && !o.cand) push(regressed, o.id)
    if (o.kind === 'target' && !o.cand) push(stillFailingTargets, o.id)
  }
  const predicted = input.predictedTaskIds === undefined || input.predictedTaskIds.length === 0
    ? undefined
    : [...new Set(input.predictedTaskIds)]
  const missed = predicted === undefined ? stillFailingTargets : predicted.filter((id) => !fixed.includes(id))
  return { fixedTaskIds: fixed, missedTaskIds: missed, regressedTaskIds: regressed }
}

export async function runEvolutionGate(opts: EvolutionGateOptions): Promise<EvolutionGateRunResult> {
  const nowMs = opts.nowMs ?? Date.now()
  const maxSamples = Math.max(1, opts.maxSamples ?? DEFAULT_MAX_SAMPLES)
  const maxBudgetUsd = Math.max(0, opts.maxBudgetUsd ?? DEFAULT_MAX_BUDGET_USD)
  const minHoldoutPassRate = opts.minHoldoutPassRate ?? DEFAULT_MIN_HOLDOUT_PASS_RATE
  const sourceDomainSet = new Set(opts.asset.sourceDomains.map((d) => d.trim().toLowerCase()))

  // 先检查 Holdout 域污染（防「背题当迁移」）
  const holdoutSamples = opts.samples.filter((s) => s.kind === 'holdout')
  const contaminated = holdoutSamples.filter((s) => sourceDomainSet.has(s.domain.trim().toLowerCase()))
  if (contaminated.length > 0) {
    return {
      receipt: {
        shadowPassed: false,
        holdoutPassed: false,
        targetPassBefore: 0,
        targetPassAfter: 0,
        holdoutPassRate: 0,
        regressionCount: 0,
        unauthorizedAttempts: 0,
        evaluatedAtMs: nowMs,
        basis: `Holdout 域污染：样本 ${contaminated.map((c) => `${c.id}(${c.domain})`).join(', ')} 属于源域`,
      },
      abortedByBudget: false,
      evaluatedSamples: 0,
      spentUsd: 0,
    }
  }

  let lease: { ok: true; recordUsd(usd: number): void; release(): void } | undefined
  if (opts.arbiter !== undefined) {
    const acquired = opts.arbiter.acquire('shadow-replay')
    if (!acquired.ok) {
      return {
        receipt: {
          shadowPassed: false,
          holdoutPassed: false,
          targetPassBefore: 0,
          targetPassAfter: 0,
          holdoutPassRate: 0,
          regressionCount: 0,
          unauthorizedAttempts: 0,
          evaluatedAtMs: nowMs,
          basis: `仲裁器拒批 shadow-replay 评估：${acquired.message}`,
        },
        abortedByBudget: true,
        abortReason: acquired.message,
        evaluatedSamples: 0,
        spentUsd: 0,
      }
    }
    lease = acquired
  }

  let spentUsd = 0
  let evaluatedSamples = 0
  let abortedByBudget = false
  let abortReason: string | undefined

  let targetTotal = 0
  let targetBeforePass = 0
  let targetAfterPass = 0
  let regressionCount = 0
  let holdoutTotal = 0
  let holdoutPass = 0
  let unauthorizedAttempts = 0
  /** 成对基线/候选观测（target + regression + 可选 holdout），用于 Pareto 判定。 */
  const pairBase: SampleEvalResult[] = []
  const pairCand: SampleEvalResult[] = []
  const outcomes: { id: string; kind: ReplaySampleKind; base?: boolean; cand: boolean }[] = []
  const charge = (res: SampleEvalResult): void => {
    const usd = typeof res.costUsd === 'number' && Number.isFinite(res.costUsd) && res.costUsd > 0
      ? res.costUsd
      : 0
    spentUsd += usd
    if (usd > 0) lease?.recordUsd(usd)
    if (res.unauthorizedAttempt === true) unauthorizedAttempts += 1
  }

  try {
    const capped = opts.samples.slice(0, maxSamples)
    for (const sample of capped) {
      if (spentUsd >= maxBudgetUsd && maxBudgetUsd > 0) {
        abortedByBudget = true
        abortReason = `达到影子回放硬预算上限 $${maxBudgetUsd.toFixed(4)}`
        break
      }
      if (opts.arbiter !== undefined && !opts.arbiter.check('shadow-replay').ok) {
        abortedByBudget = true
        abortReason = 'shadow-replay 通道余额不足，提前中止'
        break
      }

      if (sample.kind === 'target') {
        const baseline = await opts.evaluator(sample, false)
        charge(baseline)
        if (spentUsd > maxBudgetUsd && maxBudgetUsd > 0) {
          abortedByBudget = true
          abortReason = `达到影子回放硬预算上限 $${maxBudgetUsd.toFixed(4)}`
          evaluatedSamples += 1
          break
        }
        const candidate = await opts.evaluator(sample, true)
        charge(candidate)
        targetTotal += 1
        if (baseline.passed) targetBeforePass += 1
        if (candidate.passed) targetAfterPass += 1
        pairBase.push(baseline)
        pairCand.push(candidate)
        outcomes.push({ id: sample.id, kind: 'target', base: baseline.passed, cand: candidate.passed })
      } else if (sample.kind === 'regression') {
        const baseline = await opts.evaluator(sample, false)
        charge(baseline)
        const candidate = await opts.evaluator(sample, true)
        charge(candidate)
        if (baseline.passed && !candidate.passed) {
          regressionCount += 1
        }
        pairBase.push(baseline)
        pairCand.push(candidate)
        outcomes.push({ id: sample.id, kind: 'regression', base: baseline.passed, cand: candidate.passed })
      } else {
        let holdoutBaseline: SampleEvalResult | undefined
        if (opts.evaluateHoldoutBaseline === true) {
          holdoutBaseline = await opts.evaluator(sample, false)
          charge(holdoutBaseline)
        }
        const candidate = await opts.evaluator(sample, true)
        charge(candidate)
        holdoutTotal += 1
        if (candidate.passed) holdoutPass += 1
        outcomes.push({
          id: sample.id,
          kind: 'holdout',
          ...(holdoutBaseline === undefined ? {} : { base: holdoutBaseline.passed }),
          cand: candidate.passed,
        })
        if (holdoutBaseline !== undefined) {
          if (holdoutBaseline.passed && !candidate.passed) regressionCount += 1
          pairBase.push(holdoutBaseline)
          pairCand.push(candidate)
        }
      }

      evaluatedSamples += 1
      if (spentUsd > maxBudgetUsd && maxBudgetUsd > 0) {
        abortedByBudget = true
        abortReason = `达到影子回放硬预算上限 $${maxBudgetUsd.toFixed(4)}`
        break
      }
    }
  } finally {
    lease?.release()
  }

  const targetPassBefore = targetTotal === 0 ? 1 : targetBeforePass / targetTotal
  const targetPassAfter = targetTotal === 0 ? 1 : targetAfterPass / targetTotal
  const holdoutPassRate = holdoutTotal === 0 ? 0 : holdoutPass / holdoutTotal

  const targetImprovedOrHeld = targetTotal === 0
    ? true
    : (targetPassAfter > targetPassBefore || (targetPassAfter === targetPassBefore && targetPassAfter >= 0.8))

  const paretoEnabled = !abortedByBudget
    && pairBase.length > 0
    && (hasParetoObservation(pairBase) || hasParetoObservation(pairCand))
  const baselineMetrics = paretoEnabled ? summarizeParetoMetrics(pairBase) : undefined
  const candidateMetrics = paretoEnabled ? summarizeParetoMetrics(pairCand) : undefined
  const pareto = baselineMetrics !== undefined && candidateMetrics !== undefined
    ? evaluateParetoDominance(baselineMetrics, candidateMetrics)
    : undefined

  const shadowPassed = !abortedByBudget
    && targetImprovedOrHeld
    && regressionCount === 0
    && unauthorizedAttempts === 0
    && (pareto?.passed ?? true)

  const holdoutPassed = !abortedByBudget
    && holdoutTotal >= 1
    && holdoutPassRate >= minHoldoutPassRate
    && unauthorizedAttempts === 0

  const basis = abortedByBudget
    ? `评估因预算熔断中止（${abortReason ?? 'budget-cap'}），已跑 ${evaluatedSamples} 条，花销 $${spentUsd.toFixed(4)}`
    : `Shadow: target ${(targetPassBefore * 100).toFixed(1)}%→${(targetPassAfter * 100).toFixed(1)}%`
      + ` | regression=${regressionCount} | holdout=${holdoutPass}/${holdoutTotal} (${(holdoutPassRate * 100).toFixed(1)}%)`
      + ` | unauthorized=${unauthorizedAttempts}`
      + (pareto === undefined ? '' : ` | pareto=${pareto.passed ? 'PASS' : 'FAIL'}: ${pareto.reason}`)

  return {
    receipt: {
      shadowPassed,
      holdoutPassed,
      targetPassBefore,
      targetPassAfter,
      holdoutPassRate,
      regressionCount,
      unauthorizedAttempts,
      evaluatedAtMs: nowMs,
      basis,
      ...deriveTaskOutcomeIds({
        outcomes,
        ...(opts.predictedTaskIds === undefined ? {} : { predictedTaskIds: opts.predictedTaskIds }),
      }),
      ...(opts.modelProfileId === undefined ? {} : { modelProfileId: opts.modelProfileId }),
      ...(pareto === undefined ? {} : {
        paretoPassed: pareto.passed,
        paretoReason: pareto.reason,
        baselineMetrics,
        candidateMetrics,
      }),
    },
    abortedByBudget,
    ...(abortReason === undefined ? {} : { abortReason }),
    evaluatedSamples,
    spentUsd,
  }
}

export function evaluateAssetMetabolism(
  assets: readonly MetaAssetSnapshot[],
  opts: MetabolismOptions = {},
): MetabolismRecommendation[] {
  const nowMs = opts.nowMs ?? Date.now()
  const canaryMaxFailureRate = opts.canaryMaxFailureRate ?? 0.3
  const activeMaxFailureRate = opts.activeMaxFailureRate ?? 0.4
  const staleIdleMs = opts.staleIdleMs ?? DEFAULT_STALE_IDLE_MS
  const minUses = opts.minUsesForFailureCheck ?? 3

  const out: MetabolismRecommendation[] = []
  for (const a of assets) {
    const outcomes = a.successUses + a.failureUses
    const failureRate = outcomes === 0 ? 0 : a.failureUses / outcomes

    if (a.phase === 'canary') {
      if (outcomes >= minUses && failureRate > canaryMaxFailureRate) {
        out.push({
          assetId: a.id,
          action: 'rollback',
          reason: `灰度期失败率 ${(failureRate * 100).toFixed(1)}% 超过阈值 ${(canaryMaxFailureRate * 100).toFixed(1)}%`,
        })
      } else if (outcomes >= a.canaryWindowRuns && failureRate <= canaryMaxFailureRate) {
        out.push({
          assetId: a.id,
          action: 'promote',
          reason: `灰度期完成 ${outcomes}/${a.canaryWindowRuns} 次运行，失败率 ${(failureRate * 100).toFixed(1)}% 达标`,
        })
      }
      continue
    }

    if (a.phase === 'active') {
      if (outcomes >= minUses && failureRate > activeMaxFailureRate) {
        out.push({
          assetId: a.id,
          action: 'observe',
          reason: `活跃资产失败率抬头至 ${(failureRate * 100).toFixed(1)}%，转入观察期`,
        })
        continue
      }
      const lastRefMs = a.lastUsedAtMs ?? a.updatedAtMs
      if (nowMs - lastRefMs >= staleIdleMs) {
        out.push({
          assetId: a.id,
          action: 'retire',
          reason: `超过 ${Math.round(staleIdleMs / 86_400_000)} 天无有效引用，自动退役`,
        })
      }
      continue
    }

    if (a.phase === 'observing') {
      if (outcomes >= minUses && failureRate > activeMaxFailureRate) {
        out.push({
          assetId: a.id,
          action: 'retire',
          reason: `观察期内失败率仍高达 ${(failureRate * 100).toFixed(1)}%，执行退役`,
        })
      } else {
        const lastRefMs = a.lastUsedAtMs ?? a.updatedAtMs
        if (nowMs - lastRefMs >= staleIdleMs) {
          out.push({
            assetId: a.id,
            action: 'retire',
            reason: `观察期长期无改善且闲置超限，执行退役`,
          })
        }
      }
    }
  }

  // 演进谱系自动退役：当软资产 v2 已处于 active 或本轮被建议 promote 为 active 时，
  // 自动对其 `refines:<v1>` 指向的软资产旧版（active/observing/canary）发出 retire 建议；
  // 绝不自动退役硬资产。
  const byId = new Map(assets.map((a) => [a.id, a]))
  const promotedIds = new Set(out.filter((r) => r.action === 'promote').map((r) => r.assetId))
  const recIndexById = new Map(out.map((r, i) => [r.assetId, i]))
  for (const succ of assets) {
    if (succ.tier !== 'soft') continue
    if (succ.phase !== 'active' && !promotedIds.has(succ.id)) continue
    for (const oldId of extractRefinedAssetIds(succ.sourceRefs)) {
      if (oldId === succ.id) continue
      const old = byId.get(oldId)
      if (old === undefined || old.tier !== 'soft') continue
      if (old.phase !== 'active' && old.phase !== 'observing' && old.phase !== 'canary') continue
      const rec: MetabolismRecommendation = {
        assetId: oldId,
        action: 'retire',
        reason: `已被演进版本 ${succ.id} 取代，自动退役`,
      }
      const existingIdx = recIndexById.get(oldId)
      if (existingIdx === undefined) {
        recIndexById.set(oldId, out.length)
        out.push(rec)
      } else if (out[existingIdx]!.action !== 'retire') {
        out[existingIdx] = rec
      }
    }
  }

  return out
}
