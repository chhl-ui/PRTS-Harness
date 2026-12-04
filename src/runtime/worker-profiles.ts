/**
 * 专才 Worker Role Blueprint（4 类角色单一数据源）：
 *
 * - `researcher`：严格只读侦察（学术 / KB / 代码检索），本地 `$0` 优先、低思考档；
 * - `coder`：工程写入与测试（隔离目录或 git worktree），云端优先、高思考档；
 * - `analyst`：数值 / 数据 / 脚本分析（独立子目录），云端优先、高思考档；
 * - `verifier`：Clean-Room 源码读隔离盲验裁判，云端优先、高思考档。
 */
import { L0_SAFE_SUBTASK_TOOLS } from '../skills/policy-bundle.ts'
import { VERIFIER_ALLOWED_TOOLS } from './clean-room-verifier.ts'

export type WorkerProfileId = 'researcher' | 'coder' | 'analyst' | 'verifier'
export type WorkerRoutePreference = 'local-prefer' | 'cloud-prefer'
export type WorkerIsolationKind = 'readonly' | 'subtask-dir' | 'worktree-or-dir' | 'verifier'

export interface WorkerProfileDefinition {
  readonly id: WorkerProfileId
  readonly label: string
  readonly defaultRoute: WorkerRoutePreference
  readonly reasoningEffort: 'low' | 'high'
  readonly isolation: WorkerIsolationKind
  readonly allowedTools: readonly string[]
  readonly systemGuidance: string
}

export const RESEARCHER_ALLOWED_TOOLS = [
  'read',
  'glob',
  'grep',
  'working_directory',
  'prts_kb_search',
  'prts_kb_read_chunk',
  'prts_doc_inspect',
  'prts_board_post',
  'prts_board_read',
] as const

export const WORKER_PROFILES: Readonly<Record<WorkerProfileId, WorkerProfileDefinition>> = {
  researcher: {
    id: 'researcher',
    label: '只读调研员 (researcher)',
    defaultRoute: 'local-prefer',
    reasoningEffort: 'low',
    isolation: 'readonly',
    allowedTools: RESEARCHER_ALLOWED_TOOLS,
    systemGuidance:
      '你是只读调研专才：严禁修改任何文件；每条关键结论必须附带具体文件路径/行号或 [kb:kb://...#chunk-N] 证据；'
      + '若 2-3 个不同检索模式均无命中，直接如实汇报“未找到（已证无）”并停止空转。',
  },
  coder: {
    id: 'coder',
    label: '工程实现员 (coder)',
    defaultRoute: 'cloud-prefer',
    reasoningEffort: 'high',
    isolation: 'worktree-or-dir',
    allowedTools: L0_SAFE_SUBTASK_TOOLS,
    systemGuidance:
      '你是工程实现专才：只能在分配给你的隔离工作目录或 worktree 内改动，严禁触碰主工作区；'
      + '修改后必须实跑最小相关测试或校验命令并附上真实命令与退出码。',
  },
  analyst: {
    id: 'analyst',
    label: '数值分析员 (analyst)',
    defaultRoute: 'cloud-prefer',
    reasoningEffort: 'high',
    isolation: 'subtask-dir',
    allowedTools: L0_SAFE_SUBTASK_TOOLS,
    systemGuidance:
      '你是数值与科研分析专才：只能在隔离工作目录写入脚本与最终交付物；'
      + '脚本须一次写全运行，交付前核对字段名、物理量纲与独立守恒律/解析式误差。',
  },
  verifier: {
    id: 'verifier',
    label: 'Clean-Room 盲验裁判 (verifier)',
    defaultRoute: 'cloud-prefer',
    reasoningEffort: 'high',
    isolation: 'verifier',
    allowedTools: VERIFIER_ALLOWED_TOOLS,
    systemGuidance:
      '你是 Clean-Room 盲验裁判：已隔离求解源码，只能基于题面物理/数学定义与独立算法复算产物并给出 VERDICT: PASS/FAIL。',
  },
}

export function resolveWorkerProfile(input: {
  profile?: WorkerProfileId | undefined
  role?: 'general' | 'verify' | 'background' | 'scout' | 'deep' | undefined
} = {}): WorkerProfileDefinition {
  if (input.profile !== undefined && input.profile in WORKER_PROFILES) {
    return WORKER_PROFILES[input.profile]
  }
  switch (input.role) {
    case 'scout':
      return WORKER_PROFILES.researcher
    case 'verify':
      return WORKER_PROFILES.verifier
    case 'deep':
    case 'general':
    case 'background':
    default:
      return WORKER_PROFILES.analyst
  }
}

export function resolveProfileAllowedTools(
  profile: WorkerProfileDefinition,
  policyAllowedTools?: readonly string[],
): readonly string[] {
  if (profile.id === 'researcher' || profile.id === 'verifier') {
    return [...profile.allowedTools]
  }
  if (policyAllowedTools !== undefined && policyAllowedTools.length > 0) {
    return [...policyAllowedTools]
  }
  return [...profile.allowedTools]
}
