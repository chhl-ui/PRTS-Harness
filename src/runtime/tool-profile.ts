/**
 * Tier 0 动态工具面裁剪（基于 DSH `tools.register(def, { when })` 步级条件准入）。
 *
 * 三档粗粒度可见性（仅随会话绑定任务 / 探索单状态跃迁，避免单步抖动破坏 Prompt Cache）：
 * - Chat 档（无绑定非终态任务，且非探索分支）：隐藏 11 个任务执行工具 + 9 个探索/黑板工具（43 → 23）
 * - Task 档（有绑定非终态任务，且无探索单）：激活 11 个任务执行工具 + `prts_explore_start`，继续隐藏 8 个探索中后段工具（43 → 35）
 * - Exploration 档（绑定任务存在探索单，或当前会话为探索分支）：全部可见（探索分支自身仍受 `createWorkerAgent` `tools.restrict` 收窄）
 *
 * `PRTS_TOOL_PROFILE=full` 回退全量 43 工具；`startRuntime().toolNames` 始终返回全部已注册工具名。
 */

export type ToolProfileMode = 'adaptive' | 'full'

export interface SessionToolProfileState {
  /** 当前会话是否已绑定未终结任务。 */
  hasBoundTask: boolean
  /** 当前绑定任务的相位（缺省视作 active，向后兼容）。 */
  taskPhase?: 'draft' | 'active' | 'verifying' | 'blocked' | 'paused'
  /** 当前绑定任务是否存在可重试步骤（failed / unknown；缺省 false）。 */
  hasRetryableSteps?: boolean
  /** 当前会话绑定任务是否已创建过探索单（任一阶段）。 */
  hasExplorationRun: boolean
  /** 当前会话自身是否为探索分支会话。 */
  isExplorationSession: boolean
  /** 当前会话是否为受深度=1 约束的子会话。 */
  isSubagent: boolean
  /** 知识库是否存在 ≥1 篇文档（缺省 true，向后兼容）。 */
  hasKbDocuments?: boolean
  /** 技能库是否存在 candidate 候选技能（缺省 true，向后兼容）。 */
  hasCandidateSkills?: boolean
  /** 技能库是否存在 active 活跃技能（缺省 true，向后兼容）。 */
  hasActiveSkills?: boolean
  /** 技能库是否存在 retired 已退役技能（缺省 true，向后兼容）。 */
  hasRetiredSkills?: boolean
}

/** 仅在会话已绑定未终结任务时才可调用的 11 个任务执行工具（无绑定任务时调用必报错）。 */
export const TASK_EXECUTION_TOOLS: readonly string[] = [
  'prts_task_note',
  'prts_task_set_resume',
  'prts_task_step_begin',
  'prts_task_step_end',
  'prts_task_step_retry',
  'prts_task_add_evidence',
  'prts_task_claim_done',
  'prts_task_block',
  'prts_task_unblock',
  'prts_task_pause',
  'prts_task_resume',
]

/** 探索入口工具：仅在主会话已绑定未终结任务时可见。 */
export const EXPLORATION_START_TOOLS: readonly string[] = [
  'prts_explore_start',
]

/** 探索中后段与共享黑板工具：仅在绑定任务已有探索单或自身为探索分支时可见。 */
export const EXPLORATION_ACTIVE_TOOLS: readonly string[] = [
  'prts_explore_status',
  'prts_explore_board',
  'prts_explore_prune',
  'prts_explore_promote',
  'prts_explore_adjudicate',
  'prts_explore_steer',
  'prts_board_post',
  'prts_board_read',
]

/** 仅主会话可见（Chat/Task/Exploration 全档可用，子会话隐藏以守住深度=1）。 */
export const PRIMARY_ONLY_TOOLS: readonly string[] = [
  'prts_fanout',
]

/** 知识库工具：仅在知识库存在 ≥1 篇已导入文档时可见（空库时隐藏）。 */
export const KB_TOOLS: readonly string[] = [
  'prts_kb_search',
  'prts_kb_read_chunk',
]

/** 技能候选评估/采纳/否决工具：仅在技能库存在 candidate 技能时可见。 */
export const SKILL_CANDIDATE_TOOLS: readonly string[] = [
  'prts_skill_evaluate',
  'prts_skill_adopt',
  'prts_skill_reject',
]

/** 技能退役工具：仅在技能库存在 active 技能时可见。 */
export const SKILL_ACTIVE_TOOLS: readonly string[] = [
  'prts_skill_retire',
]

/** 技能恢复工具：仅在技能库存在 retired 技能时可见。 */
export const SKILL_RETIRED_TOOLS: readonly string[] = [
  'prts_skill_restore',
]

/** 技能列表工具：仅在技能库非空（存在任意状态技能）时可见。 */
export const SKILL_LIST_TOOLS: readonly string[] = [
  'prts_skill_list',
]

const TASK_EXEC_SET: ReadonlySet<string> = new Set(TASK_EXECUTION_TOOLS)
const EXP_START_SET: ReadonlySet<string> = new Set(EXPLORATION_START_TOOLS)
const EXP_ACTIVE_SET: ReadonlySet<string> = new Set(EXPLORATION_ACTIVE_TOOLS)
const PRIMARY_ONLY_SET: ReadonlySet<string> = new Set(PRIMARY_ONLY_TOOLS)
const KB_SET: ReadonlySet<string> = new Set(KB_TOOLS)
const SKILL_CANDIDATE_SET: ReadonlySet<string> = new Set(SKILL_CANDIDATE_TOOLS)
const SKILL_ACTIVE_SET: ReadonlySet<string> = new Set(SKILL_ACTIVE_TOOLS)
const SKILL_RETIRED_SET: ReadonlySet<string> = new Set(SKILL_RETIRED_TOOLS)
const SKILL_LIST_SET: ReadonlySet<string> = new Set(SKILL_LIST_TOOLS)

export function resolveToolProfileMode(raw: string | undefined = process.env.PRTS_TOOL_PROFILE): ToolProfileMode {
  return (raw ?? '').trim().toLowerCase() === 'full' ? 'full' : 'adaptive'
}

export function isToolGatedByProfile(toolName: string): boolean {
  return TASK_EXEC_SET.has(toolName)
    || EXP_START_SET.has(toolName)
    || EXP_ACTIVE_SET.has(toolName)
    || PRIMARY_ONLY_SET.has(toolName)
    || KB_SET.has(toolName)
    || SKILL_CANDIDATE_SET.has(toolName)
    || SKILL_ACTIVE_SET.has(toolName)
    || SKILL_RETIRED_SET.has(toolName)
    || SKILL_LIST_SET.has(toolName)
}

export function isToolVisibleInProfile(toolName: string, state: SessionToolProfileState): boolean {
  if (PRIMARY_ONLY_SET.has(toolName)) {
    return !state.isSubagent
  }
  if (KB_SET.has(toolName)) {
    return state.hasKbDocuments !== false
  }
  if (SKILL_CANDIDATE_SET.has(toolName)) {
    return state.hasCandidateSkills !== false
  }
  if (SKILL_ACTIVE_SET.has(toolName)) {
    return state.hasActiveSkills !== false
  }
  if (SKILL_RETIRED_SET.has(toolName)) {
    return state.hasRetiredSkills !== false
  }
  if (SKILL_LIST_SET.has(toolName)) {
    return state.hasCandidateSkills !== false
      || state.hasActiveSkills !== false
      || state.hasRetiredSkills !== false
  }
  if (TASK_EXEC_SET.has(toolName)) {
    if (!state.hasBoundTask) return false
    const phase = state.taskPhase ?? 'active'
    if (toolName === 'prts_task_unblock') return phase === 'blocked'
    if (toolName === 'prts_task_resume') return phase === 'paused'
    if (toolName === 'prts_task_step_retry') return state.hasRetryableSteps === true
    if (toolName === 'prts_task_claim_done') return phase !== 'verifying'
    return true
  }
  if (EXP_START_SET.has(toolName)) {
    return state.hasBoundTask && !state.isSubagent
  }
  if (EXP_ACTIVE_SET.has(toolName)) {
    return state.isExplorationSession || state.hasExplorationRun
  }
  return true
}

export interface RegisterWithOptions {
  register(definition: unknown, options?: { when?: (context: unknown) => boolean | Promise<boolean> }): () => void
}

export interface ProfiledToolRegistryDeps {
  mode: ToolProfileMode
  stateForSession: (sessionId: string) => SessionToolProfileState
}

function sessionIdFromActivation(context: unknown): string {
  const id = (context as { agent?: { session?: { id?: string } } } | undefined)?.agent?.session?.id
  return typeof id === 'string' ? id : ''
}

/**
 * 包装底层 DSH `tools` 服务：在 `adaptive` 模式下为受控 `prts_*` 工具自动附加步级 `when` 准入，
 * 无需修改任何 `create*Tools` 工厂签名，也不影响全局 `toolNames` 清单与隔离单测。
 */
export function createProfiledToolRegistry<T extends RegisterWithOptions>(
  base: T,
  deps: ProfiledToolRegistryDeps,
): T {
  if (deps.mode === 'full') return base
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop !== 'register') {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      }
      return (definition: unknown, options?: { when?: (context: unknown) => boolean | Promise<boolean> }): (() => void) => {
        const name = String((definition as { name?: unknown } | undefined)?.name ?? '')
        if (!isToolGatedByProfile(name)) {
          return options === undefined ? target.register(definition) : target.register(definition, options)
        }
        const existingWhen = options?.when
        const when = (context: unknown): boolean | Promise<boolean> => {
          const sid = sessionIdFromActivation(context)
          // 缺失 sessionId 时 fail-open，避免非标准桩上下文误隐工具。
          if (sid !== '') {
            let state: SessionToolProfileState
            try {
              state = deps.stateForSession(sid)
            } catch {
              return existingWhen === undefined ? true : existingWhen(context)
            }
            if (!isToolVisibleInProfile(name, state)) return false
          }
          return existingWhen === undefined ? true : existingWhen(context)
        }
        return target.register(definition, { ...options, when })
      }
    },
  })
}
