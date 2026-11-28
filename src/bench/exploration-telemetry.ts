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

export interface ExplorationBoardEntryTelemetry {
  entryId: string
  kind: string
  title: string
  content: string
  evidenceRefs: string[]
  sourceTrust: string
  createdAtMs: number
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
  /** 分支会话内 usage chunk 数（近似 assistant turn 数）。 */
  turnCount?: number
  inputTokens?: number
  outputTokens?: number
  toolCallCount?: number
  toolErrorCount?: number
  boardPostAttempts?: number
  boardPostSuccesses?: number
  firstBoardPostAtMs?: number
  lastBoardPostAtMs?: number
  /** branch-timeout 且没有一次成功黑板写入；测量字段，不代表已自动剪枝。 */
  noBlackboardProgress?: boolean
  /** 分支自己写入共享黑板的条目摘要；报告自包含，不依赖临时 dataRoot。 */
  boardEntries?: ExplorationBoardEntryTelemetry[]
}

export interface ExplorationBranchToolCallTelemetry {
  name: string
  sessionId?: string
  isError: boolean
  atMs?: number
}

export interface ExplorationBranchUsageTelemetry {
  turnCount: number
  inputTokens: number
  outputTokens: number
}
