/**
 * Tier 3 步级/会话级轻量协同状态（纯内存，零 SQLite / 零外部依赖）。
 *
 * 用于打通多条独立注入链与工具执行层之间的实时配合：
 * 1. `memory-inject` 与 `proactive-recall` 互相同步本会话已注入记忆 id，
 *    避免主记忆与主动回忆在同一轮或相邻轮重复抛出同一条事实；
 * 2. 收集本回合 `tools/result` 失败签名并转为去领域化错误标签，供 `meta-asset-inject`
 *    在下一步定向召回反例/避坑类演进资产（回合结束 `turn/end` 自动清空，避免陈旧污染）；
 * 3. 提供会话清场接口（随 `session/disposed` / `dispose` 一并回收）。
 */

const MAX_ERROR_TAGS_PER_SESSION = 6

/** 从失败工具名与报错正文提取去领域化错误标签（供 `meta-asset-inject` 召回避坑资产）。 */
export function extractToolErrorTags(toolName: string, errorText: string): string[] {
  const tags = new Set<string>(['error-recovery'])
  const sample = errorText.slice(0, 400)
  // 捕获全大写错误码（如 FS_STALE_VERSION / FS_NOT_OBSERVED / EACCES / ENOENT）并归一为连字符标签
  for (const m of sample.matchAll(/\b([A-Z][A-Z0-9]{1,}(?:_[A-Z0-9]+)+)\b/g)) {
    tags.add(m[1]!.toLowerCase().replace(/_/g, '-'))
  }
  if (/\b(?:timeout|etimedout)\b|超时/i.test(sample)) tags.add('time-budgeted')
  if (/\b(?:eacces|eperm|forbidden|denied)\b|权限|拒绝/i.test(sample)) tags.add('permission-denied')
  if (/\b(?:enoent|not_found)\b|不存在|找不到/i.test(sample)) tags.add('missing-path')
  if (/\b(?:json|syntaxerror|parse)\b/i.test(sample)) tags.add('structured-json')
  const cleanTool = toolName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (cleanTool !== '') tags.add(`tool-err-${cleanTool}`)
  return [...tags].slice(0, MAX_ERROR_TAGS_PER_SESSION)
}

export interface StepCoordinator {
  /** 登记记忆主通道已注入的 hitId 集合。 */
  markMemoryIds(sessionId: string, ids: readonly string[]): void
  /** 登记主动回忆已选中的 factId。 */
  markProactiveId(sessionId: string, memoryId: string): void
  /** 供主动回忆过滤：返回本会话主记忆已注入的 id 集合。 */
  memoryIdsFor(sessionId: string): ReadonlySet<string> | undefined
  /** 供主记忆过滤：返回本会话主动回忆已提起的 id 集合。 */
  proactiveIdsFor(sessionId: string): ReadonlySet<string> | undefined
  /** 登记本回合一次工具失败对应的去领域化错误标签。 */
  recordToolError(sessionId: string, toolName: string, errorText: string): void
  /** 返回本会话当前回合积累的近期错误标签（无错误时返回空数组）。 */
  recentErrorTagsFor(sessionId: string): readonly string[]
  /** 回合结束清空本回合错误标签，防止陈旧报错污染后续无关话题。 */
  clearTurnErrors(sessionId: string): void
  clearSession(sessionId: string): void
  dispose(): void
}

export function createStepCoordinator(): StepCoordinator {
  const memoryBySession = new Map<string, Set<string>>()
  const proactiveBySession = new Map<string, Set<string>>()
  const errorsBySession = new Map<string, string[]>()

  return {
    markMemoryIds(sessionId, ids) {
      if (sessionId === '' || ids.length === 0) return
      let set = memoryBySession.get(sessionId)
      if (set === undefined) {
        set = new Set<string>()
        memoryBySession.set(sessionId, set)
      }
      for (const id of ids) {
        if (typeof id === 'string' && id !== '') set.add(id)
      }
    },

    markProactiveId(sessionId, memoryId) {
      if (sessionId === '' || memoryId === '') return
      let set = proactiveBySession.get(sessionId)
      if (set === undefined) {
        set = new Set<string>()
        proactiveBySession.set(sessionId, set)
      }
      set.add(memoryId)
    },

    memoryIdsFor(sessionId) {
      if (sessionId === '') return undefined
      return memoryBySession.get(sessionId)
    },

    proactiveIdsFor(sessionId) {
      if (sessionId === '') return undefined
      return proactiveBySession.get(sessionId)
    },

    recordToolError(sessionId, toolName, errorText) {
      if (sessionId === '') return
      const incoming = extractToolErrorTags(toolName, errorText)
      const merged = new Set<string>(errorsBySession.get(sessionId) ?? [])
      for (const tag of incoming) merged.add(tag)
      errorsBySession.set(sessionId, [...merged].slice(-MAX_ERROR_TAGS_PER_SESSION))
    },

    recentErrorTagsFor(sessionId) {
      if (sessionId === '') return []
      return errorsBySession.get(sessionId) ?? []
    },

    clearTurnErrors(sessionId) {
      if (sessionId === '') return
      errorsBySession.delete(sessionId)
    },

    clearSession(sessionId) {
      if (sessionId === '') return
      memoryBySession.delete(sessionId)
      proactiveBySession.delete(sessionId)
      errorsBySession.delete(sessionId)
    },

    dispose() {
      memoryBySession.clear()
      proactiveBySession.clear()
      errorsBySession.clear()
    },
  }
}
