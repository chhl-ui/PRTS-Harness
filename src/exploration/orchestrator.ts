/**
 * 宿主托管确定性协作编排辅助（Phase 2 · M3）：
 *
 * 1. Clean-Room 自纠闭环：当 `autoRepairRounds === 1` 且首轮盲验无 `pass` 时，
 *    挑选结构校验通过但逻辑/数值未过盲验的候选分支，带着 Clean-Room 精确失败反馈
 *    做最多 1 轮定向修复并复跑盲验；
 * 2. 竞速探索裁剪辅助：在 `strategy === 'race'` 下首个有效候选完成时，剪枝同跑兄弟分支。
 */
import type { ExplorationStore } from './store.ts'
import type { ExplorationBranch } from './types.ts'

export const MIN_REPAIR_REMAINING_WALL_MS = 45_000

export interface RepairCandidatePick {
  branchId: string
  feedback: string
  artifactPaths: string[]
}

export function clampAutoRepairRounds(raw: unknown): 0 | 1 {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0
  return Math.floor(raw) >= 1 ? 1 : 0
}

export function shouldTriggerAutoRepair(opts: {
  autoRepairRounds: 0 | 1
  hasPassingRow: boolean
  remainingWallMs: number
  repairableCandidate?: RepairCandidatePick
}): boolean {
  if (opts.autoRepairRounds < 1) return false
  if (opts.hasPassingRow) return false
  if (opts.remainingWallMs < MIN_REPAIR_REMAINING_WALL_MS) return false
  return opts.repairableCandidate !== undefined
}

export function buildRepairInstruction(branch: ExplorationBranch, feedback: string): string {
  return [
    `[宿主定向自纠 · 第 1 轮（分支 ${branch.branchId}）]`,
    '你的候选产物未通过 Clean-Room 盲验。请根据以下独立复算失败项精准修正问题并重新生成产物：',
    feedback.slice(0, 800),
    '修正后务必验证产物已落盘且更新黑板（prts_board_post）。',
  ].join('\n')
}

export function listRaceSiblingsToPrune(
  store: ExplorationStore,
  runId: string,
  winnerBranchId: string,
): ExplorationBranch[] {
  return store.listBranches(runId).filter(
    (b) => b.branchId !== winnerBranchId
      && b.role === 'deep'
      && (b.status === 'queued' || b.status === 'running'),
  )
}
