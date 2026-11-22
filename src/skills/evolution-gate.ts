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
import type { EvolutionGateReceipt, MetaAssetSnapshot } from './meta-graph.ts'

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
      } else if (sample.kind === 'regression') {
        const baseline = await opts.evaluator(sample, false)
        charge(baseline)
        const candidate = await opts.evaluator(sample, true)
        charge(candidate)
        if (baseline.passed && !candidate.passed) {
          regressionCount += 1
        }
      } else {
        const candidate = await opts.evaluator(sample, true)
        charge(candidate)
        holdoutTotal += 1
        if (candidate.passed) holdoutPass += 1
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

  const shadowPassed = !abortedByBudget
    && targetImprovedOrHeld
    && regressionCount === 0
    && unauthorizedAttempts === 0

  const holdoutPassed = !abortedByBudget
    && holdoutTotal >= 1
    && holdoutPassRate >= minHoldoutPassRate
    && unauthorizedAttempts === 0

  const basis = abortedByBudget
    ? `评估因预算熔断中止（${abortReason ?? 'budget-cap'}），已跑 ${evaluatedSamples} 条，花销 $${spentUsd.toFixed(4)}`
    : `Shadow: target ${(targetPassBefore * 100).toFixed(1)}%→${(targetPassAfter * 100).toFixed(1)}%`
      + ` | regression=${regressionCount} | holdout=${holdoutPass}/${holdoutTotal} (${(holdoutPassRate * 100).toFixed(1)}%)`
      + ` | unauthorized=${unauthorizedAttempts}`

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
  return out
}
