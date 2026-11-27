/**
 * Pool E 探索分支遥测共享类型。
 *
 * 报告必须在临时 dataRoot 被清理后仍可复盘：分支分段计时之外，
 * 同时保留生效预算与生命周期时间戳。
 */
export interface ExplorationBudgetTelemetry {
  maxBranches: number
  maxConcurrent: number
  maxRoundsPerBranch: number
  maxTotalCostUsd: number
  maxWallMs: number
  branchTimeoutMs?: number
}

export interface ExplorationBranchTimingTelemetry {
  runId: string
  branchId: string
  role: string
  status: string
  createdAtMs?: number
  startedAtMs?: number
  finishedAtMs?: number
  errorCode?: string
  budget?: ExplorationBudgetTelemetry
  queueWaitMs?: number
  resourceWaitMs?: number
  setupMs?: number
  executionMs?: number
}
