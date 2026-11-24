/** V1-16 费用计量：模型与巩固两个账户分开记账（`docs/reference/` 架构需求 §7）。 */
export { openCostStore } from './store.ts'
export { consolidationPriceFromEnv, priceOf, priceFromEnv, resolveActiveModelPrice, type UsageLike } from './pricing.ts'
export { withGenerationCost, type GenerationCostDeps } from './meter-generation.ts'
export {
  checkCostGate, renderCostReport, resolveCostCap, startOfLocalDay, windowLabel,
  type CostCapConfig, type CostCapResolution, type CostGateResult, type CostReportInput,
} from './gate.ts'
export {
  ALL_ARBITER_LANES,
  createCostArbiter,
  resolveArbiterConfigFromEnv,
  type ArbiterAcquireResult,
  type ArbiterCheckResult,
  type ArbiterDenyReason,
  type ArbiterLane,
  type CostArbiter,
  type CostArbiterConfig,
  type LaneBudgetConfig,
  type LaneSnapshot,
} from './arbiter.ts'
export type {
  CostBucket, CostEntry, CostKind, CostRecordInput, CostStore, CostSummary, CostSummaryQuery, PriceTable,
} from './types.ts'
