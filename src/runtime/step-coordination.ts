/**
 * Tier 3 步级/会话级轻量协同状态（纯内存，零 SQLite / 零外部依赖）。
 *
 * 用于解决多条独立注入链之间的信息重复：
 * 1. `memory-inject` 与 `proactive-recall` 互相同步本会话已注入记忆 id，
 *    避免主记忆与主动回忆在同一轮或相邻轮重复抛出同一条事实；
 * 2. 提供会话清场接口（随 `assembly.clearSession` / `dispose` 一并回收）。
 */

export interface StepCoordinator {
  /** 登记记忆主通道已注入的 hitId 集合。 */
  markMemoryIds(sessionId: string, ids: readonly string[]): void
  /** 登记主动回忆已选中的 factId。 */
  markProactiveId(sessionId: string, memoryId: string): void
  /** 供主动回忆过滤：返回本会话主记忆已注入的 id 集合。 */
  memoryIdsFor(sessionId: string): ReadonlySet<string> | undefined
  /** 供主记忆过滤：返回本会话主动回忆已提起的 id 集合。 */
  proactiveIdsFor(sessionId: string): ReadonlySet<string> | undefined
  clearSession(sessionId: string): void
  dispose(): void
}

export function createStepCoordinator(): StepCoordinator {
  const memoryBySession = new Map<string, Set<string>>()
  const proactiveBySession = new Map<string, Set<string>>()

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

    clearSession(sessionId) {
      if (sessionId === '') return
      memoryBySession.delete(sessionId)
      proactiveBySession.delete(sessionId)
    },

    dispose() {
      memoryBySession.clear()
      proactiveBySession.clear()
    },
  }
}
