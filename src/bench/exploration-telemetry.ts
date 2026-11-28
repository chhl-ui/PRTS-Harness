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

export interface ExplorationEvidenceArtifactTelemetry {
  /** 黑板条目中的原始 evidenceRef 字符串。 */
  ref: string
  status: 'captured' | 'missing' | 'outside-workspace' | 'too-large' | 'binary' | 'non-file' | 'read-error'
  /** 相对任务工作区路径；越界引用不输出 resolved path。 */
  path?: string
  sizeBytes?: number
  sha256?: string
  /** UTF-8 文本前段快照（有界），供报告离线复核脚本/数值输出。 */
  textSnippet?: string
  truncated?: boolean
}

export interface ExplorationBoardEntryTelemetry {
  entryId: string
  kind: string
  title: string
  content: string
  evidenceRefs: string[]
  sourceTrust: string
  createdAtMs: number
  /** evidenceRefs 指向的受控工作区文件快照；只在评测收集时显式提供 workspace 才存在。 */
  evidenceArtifacts?: ExplorationEvidenceArtifactTelemetry[]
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
  /** deep 分支隔离目录内的小型文本产物快照（有界、跳过 .git/node_modules/密钥类文件）。 */
  workdirArtifacts?: ExplorationEvidenceArtifactTelemetry[]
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
