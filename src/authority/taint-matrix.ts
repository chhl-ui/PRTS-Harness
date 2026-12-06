/**
 * 入境污点单调传染与 Capability × Taint 交叉能力矩阵（ADR-15 / E4 / P2-d）。
 *
 * - 信任分级偏序：`external < local < owner`；任何合并/派生必须取 `minTrust(...)`，绝不静默洗白；
 * - 交叉能力矩阵：当会话命中 `'external'` 污点时，沙箱工作区内的日常科研读写/计算放行，
 *   但以下三类跨边界动作**强制旁路持久 Grant 与 `PRTS_NET_ALLOW` 白名单，升级为逐次 Ask**：
 *   1. `net-egress`：任意出境网络请求；
 *   2. `outside-workspace-or-device`：工作区外写/删、或 `system:*` 设备与系统控制；
 *   3. `high-privilege-mutation`：写入高权记忆/技能/人格/配置/策略工具，或 `exec:*` 提权执行。
 */

export type TrustLevel = 'owner' | 'local' | 'external'

const TRUST_RANK: Record<TrustLevel, number> = {
  external: 0,
  local: 1,
  owner: 2,
}

/** 严格单调取最小信任等级（偏序 external < local < owner）；空入参默认为 `'local'`。 */
export function minTrust(...levels: readonly TrustLevel[]): TrustLevel {
  if (levels.length === 0) return 'local'
  let cur: TrustLevel = 'owner'
  for (const lv of levels) {
    if (TRUST_RANK[lv] < TRUST_RANK[cur]) {
      cur = lv
    }
  }
  return cur
}

export interface TaintRecord {
  taintId: string
  sessionId: string
  source: string
  trust: 'external'
  note?: string
  markedAtMs: number
}

export type TaintCrossBoundaryCategory =
  | 'net-egress'
  | 'outside-workspace-or-device'
  | 'high-privilege-mutation'

export const HIGH_PRIVILEGE_TOOL_PREFIXES = [
  'prts_memory_',
  'prts_skill_',
  'prts_persona_',
  'prts_config_',
  'prts_policy_',
  'prts_intent_',
] as const

const READ_ONLY_TOOL_SUFFIX_RE = /_(?:list|search|get|recall|read|view|inspect|evaluate|status|query)$/i
const EXPLICIT_HIGH_PRIVILEGE_TOOLS = new Set([
  'prts_session_archive',
])

export interface TaintClassifyOptions {
  /** 由所有者在 MCP 配置中显式声明为只读无副作用的 MCP 工具判定回调（缺省 fail-closed）。 */
  readonly isReadOnlyMcpTool?: (toolName: string) => boolean
}

/** 判定工具是否为高权记忆/技能/人格/配置变更动作或外部 MCP 写/未分级调用（只读本地检索与显式只读 MCP 除外）。 */
export function isHighPrivilegeMutationTool(
  toolName: string,
  opts?: TaintClassifyOptions,
): boolean {
  const name = toolName.trim()
  if (name === '') return false
  // 外部 MCP 工具默认视为跨进程/外部系统写变更（fail-closed）；仅所有者显式声明的只读 MCP 工具
  // 在受污染会话中免除强制旁路持久 Grant（无 Grant 仍需审批，且 EgressFirewall 仍全量拦截）。
  if (name.startsWith('mcp__')) {
    return opts?.isReadOnlyMcpTool?.(name) === true ? false : true
  }
  if (EXPLICIT_HIGH_PRIVILEGE_TOOLS.has(name)) return true
  if (READ_ONLY_TOOL_SUFFIX_RE.test(name)) return false
  return HIGH_PRIVILEGE_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix))
}

/** 根据能力种类与是否在工作区内判定是否落入污点交叉高危跨边界分类。 */
export function classifyTaintCrossBoundary(
  capKind: string,
  capArg: string,
  inWorkspace: boolean,
  opts?: TaintClassifyOptions,
): TaintCrossBoundaryCategory | null {
  switch (capKind) {
    case 'net':
      return 'net-egress'
    case 'fs.write':
      return inWorkspace ? null : 'outside-workspace-or-device'
    case 'fs.delete':
    case 'system':
      return 'outside-workspace-or-device'
    case 'exec':
      return 'high-privilege-mutation'
    case 'tool':
      return isHighPrivilegeMutationTool(capArg, opts) ? 'high-privilege-mutation' : null
    default:
      return null
  }
}
