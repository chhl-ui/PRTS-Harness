/**
 * 会话级云端 / 本地模型路由控制器与热切执行器（S2）。
 *
 * 职责：
 * 1. 维护每个会话的路由模式（`auto` | `local` | `cloud`）与当前生效目标（`local` | `cloud`）；
 * 2. 监听 `tools/result`：在 `auto` 模式下喂给 `HybridRouter`，连续报错达阈值且通过
 *    云端 Key + `$5/月` 硬顶 + `CostArbiter('focus')` 三道硬闸时，立即调用 live
 *    `agent.model.select({ provider, model, reasoningEffort })` 热切云端；
 * 3. 任务/回合级自动回落：自动升云会话在绑定 `active` 任务期内保持云端避免抖动，
 *    任务离开 `active` 或无绑定任务在 `turn/end` 时自动回落本地并重置连错计数；
 * 4. 暴露手动 `/route` 与 `owner/mutate('model.route')` 热切接口，及按会话精确取价钩子。
 */
import type { PriceTable } from '../cost/index.ts'
import type { TaskSnapshot } from '../ledger/index.ts'
import type { HybridRouter, HybridRouterStatus } from './hybrid-router.ts'
import { isToolCallError } from './pwsh-error-guard.ts'
import {
  isLocalProviderRoute,
  resolvePriceForProvider,
  type RouteEndpoints,
} from './route-providers.ts'

export type RouteMode = 'auto' | 'local' | 'cloud'
export type RouteTarget = 'local' | 'cloud'

export interface RouteAgentLike {
  session?: { id?: string }
  model?: {
    current?(): { provider: string; model: string; reasoningEffort?: string } | undefined
    select?(sel: { provider: string; model: string; reasoningEffort?: string }): void
  }
}

export interface RouteSessionSnapshot {
  mode: RouteMode
  activeTarget: RouteTarget
  provider: string
  model: string
  escalated: boolean
  escalatedForTaskId: string | null
  consecutiveErrors: number
  cloudAvailable: boolean
  localAvailable: boolean
  monthlySpentUsd: number
  monthlyCapUsd: number
  remainingUsd: number
  escalations: number
  blockedByBudget: number
  lastReason: string
}

export interface RouteSwitchResult {
  ok: boolean
  changed: boolean
  snapshot: RouteSessionSnapshot
  message: string
}

export type RouteChangeSource = 'auto-escalate' | 'auto-fallback' | 'manual' | 'owner-mutate'

export interface RouteChangeEvent {
  sessionId: string
  source: RouteChangeSource
  snapshot: RouteSessionSnapshot
  notice: string
}

export interface RouteControllerDeps {
  endpoints: RouteEndpoints
  hybridRouter: HybridRouter
  hasCloudKey: () => boolean
  /** 读取当前会话绑定任务，用于判断任务级自动回落时机。 */
  taskForSession?: (sessionId: string) => Pick<TaskSnapshot, 'id' | 'phase'> | undefined
  /** 按 sessionId 解析 live agent（供 owner-mutate / 后台回落使用）。 */
  getAgent?: (sessionId: string) => RouteAgentLike | undefined
  /** 路由发生热切或自动升降级时的可观测通知（审计/宿主回显）。 */
  onRouteNotice?: (sessionId: string, notice: string) => void
  events?: { on(name: string, fn: (...args: unknown[]) => void): () => void }
  ctx?: { on(name: string, fn: (...args: unknown[]) => void): () => void }
  env?: NodeJS.ProcessEnv
}

export interface RouteController {
  /** 获取指定会话（或默认全局）的实时路由快照。 */
  snapshot(sessionId?: string): RouteSessionSnapshot
  /** 为子会话/探索分支登记精确路由，供 `priceForSession` 与 `isLocalForSession` 分账。 */
  registerSessionRoute(sessionId: string, provider: string, model: string): void
  /** 手动热切路由模式（`auto` / `local` / `cloud`），传入 live agent 时立即生效。 */
  setMode(
    sessionId: string,
    mode: RouteMode,
    agent?: RouteAgentLike,
    opts?: { source?: 'manual' | 'owner-mutate' },
  ): RouteSwitchResult
  /** 订阅路由变更事件（自动升云 / 自动回落 / 手动热切），返回取消函数。 */
  onChange(listener: (ev: RouteChangeEvent) => void): () => void
  /** 返回当前会话当前路由对应的精确计费单价（本地 `$0` / 云端官方价）。 */
  priceForSession(sessionId: string): PriceTable
  /** 返回当前会话当前路由是否指向本地后端（供 GPU 锁与观测使用）。 */
  isLocalForSession(sessionId: string): boolean
  /** 主动检查并执行自动回落（例如任务离开 active 时）。 */
  maybeFallback(sessionId: string, agent?: RouteAgentLike): boolean
  clearSession(sessionId: string): void
  dispose(): void
}

interface SessionRouteState {
  mode: RouteMode
  target: RouteTarget
  provider: string
  model: string
  escalated: boolean
  escalatedForTaskId: string | null
  lastReason: string
}

export function attachRouteController(deps: RouteControllerDeps): RouteController {
  const { endpoints, hybridRouter } = deps
  const defaultMode: RouteMode = endpoints.primaryIsLocal ? 'auto' : 'cloud'
  const defaultTarget: RouteTarget = endpoints.primaryIsLocal ? 'local' : 'cloud'
  const states = new Map<string, SessionRouteState>()
  const knownAgents = new Map<string, RouteAgentLike>()
  const listeners = new Set<(ev: RouteChangeEvent) => void>()

  const notifyChange = (sessionId: string, source: RouteChangeSource, notice: string): void => {
    if (listeners.size === 0) return
    const ev: RouteChangeEvent = {
      sessionId,
      source,
      snapshot: buildSnapshot(sessionId),
      notice,
    }
    for (const fn of listeners) {
      try { fn(ev) } catch { /* 订阅者异常不阻断路由切换 */ }
    }
  }

  const defaultState = (): SessionRouteState => ({
    mode: defaultMode,
    target: defaultTarget,
    provider: defaultTarget === 'local' ? endpoints.localProvider : endpoints.cloudProvider,
    model: defaultTarget === 'local' ? endpoints.localModel : endpoints.cloudModel,
    escalated: false,
    escalatedForTaskId: null,
    lastReason: defaultMode === 'auto' ? 'local-primary' : 'cloud-primary',
  })

  const stateOf = (sessionId: string): SessionRouteState => {
    if (sessionId === '') return defaultState()
    let st = states.get(sessionId)
    if (st === undefined) {
      st = defaultState()
      states.set(sessionId, st)
    }
    return st
  }

  const resolveAgent = (sessionId: string, explicit?: RouteAgentLike): RouteAgentLike | undefined => {
    if (explicit !== undefined) {
      if (sessionId !== '') knownAgents.set(sessionId, explicit)
      return explicit
    }
    if (sessionId === '') return undefined
    return deps.getAgent?.(sessionId) ?? knownAgents.get(sessionId)
  }

  const applySelection = (
    sessionId: string,
    target: RouteTarget,
    agent?: RouteAgentLike,
  ): { provider: string; model: string } => {
    const provider = target === 'local' ? endpoints.localProvider : endpoints.cloudProvider
    const model = target === 'local' ? endpoints.localModel : endpoints.cloudModel
    const resolved = resolveAgent(sessionId, agent)
    const cur = resolved?.model?.current?.()
    if (resolved?.model?.select !== undefined) {
      resolved.model.select({
        provider,
        model,
        ...(cur?.reasoningEffort === undefined ? {} : { reasoningEffort: cur.reasoningEffort }),
      })
    }
    return { provider, model }
  }

  const buildSnapshot = (sessionId = ''): RouteSessionSnapshot => {
    const st = sessionId === '' ? defaultState() : stateOf(sessionId)
    const hrStatus: HybridRouterStatus = hybridRouter.status()
    const live = sessionId === '' ? undefined : resolveAgent(sessionId)?.model?.current?.()
    const liveModel = (
      live?.model !== undefined
      && live.model !== ''
      && (live.provider === undefined || live.provider === st.provider)
    ) ? live.model : st.model
    return {
      mode: st.mode,
      activeTarget: st.target,
      provider: st.provider,
      model: liveModel,
      escalated: st.escalated,
      escalatedForTaskId: st.escalatedForTaskId,
      consecutiveErrors: sessionId === '' ? 0 : hybridRouter.consecutiveErrors(sessionId),
      cloudAvailable: deps.hasCloudKey(),
      localAvailable: endpoints.localBaseUrl.trim() !== '',
      monthlySpentUsd: hrStatus.monthlySpentUsd,
      monthlyCapUsd: hrStatus.config.monthlyCapUsd,
      remainingUsd: hrStatus.remainingUsd,
      escalations: hrStatus.escalations,
      blockedByBudget: hrStatus.blockedByBudget,
      lastReason: st.lastReason,
    }
  }

  const maybeFallback = (sessionId: string, agent?: RouteAgentLike): boolean => {
    if (sessionId === '') return false
    const st = states.get(sessionId)
    if (st === undefined || st.mode !== 'auto' || !st.escalated || st.target !== 'cloud') return false

    // 任务级保持：若升云时绑定了 active 任务且该任务仍在 active，保持云端不来回抖动。
    if (st.escalatedForTaskId !== null) {
      let stillActive = false
      try {
        const bound = deps.taskForSession?.(sessionId)
        stillActive = bound !== undefined && bound.id === st.escalatedForTaskId && bound.phase === 'active'
      } catch {
        stillActive = false
      }
      if (stillActive) return false
    }

    const sel = applySelection(sessionId, 'local', agent)
    st.target = 'local'
    st.provider = sel.provider
    st.model = sel.model
    st.escalated = false
    st.escalatedForTaskId = null
    st.lastReason = 'auto-fallback-local'
    hybridRouter.resetSession(sessionId)
    const notice = `路由已自动回落本地（${sel.model}，\$0 计费）`
    try {
      deps.onRouteNotice?.(sessionId, notice)
    } catch { /* 通知失败不阻断回落 */ }
    notifyChange(sessionId, 'auto-fallback', notice)
    return true
  }

  const offToolResult = deps.events?.on('tools/result', ((execution: unknown, result: unknown) => {
    try {
      const exec = execution as { name?: unknown; agent?: RouteAgentLike } | undefined
      const agent = exec?.agent
      const sid = agent?.session?.id
      if (typeof sid !== 'string' || sid === '') return
      if (agent !== undefined) knownAgents.set(sid, agent)

      const toolName = typeof exec?.name === 'string' ? exec.name : ''
      const ok = !isToolCallError(toolName, result)
      hybridRouter.recordToolOutcome(sid, ok)

      const st = stateOf(sid)
      if (ok || st.mode !== 'auto' || st.target !== 'local') return

      const decision = hybridRouter.decideRoute(sid)
      if (decision.target !== 'cloud' || !decision.escalated) {
        st.lastReason = decision.reason
        return
      }

      const sel = applySelection(sid, 'cloud', agent)
      let boundTaskId: string | null = null
      try {
        const bound = deps.taskForSession?.(sid)
        if (bound !== undefined && bound.phase === 'active') boundTaskId = bound.id
      } catch { boundTaskId = null }

      st.target = 'cloud'
      st.provider = sel.provider
      st.model = decision.model
      st.escalated = true
      st.escalatedForTaskId = boundTaskId
      st.lastReason = decision.reason
      const notice = `本地连续工具报错 ${decision.consecutiveErrors} 次，已自动升云（${sel.provider}/${sel.model}，本月剩余 \$${decision.remainingUsd.toFixed(2)}/\$${decision.monthlyCapUsd.toFixed(2)}）`
      try {
        deps.onRouteNotice?.(sid, notice)
      } catch { /* 通知失败不阻断升云 */ }
      notifyChange(sid, 'auto-escalate', notice)
    } catch { /* 路由观测异常不阻断工具返回 */ }
  }) as never)

  const offTurnEnd = deps.ctx?.on('session/event', ((session: unknown, event: unknown) => {
    try {
      if ((event as { type?: unknown } | undefined)?.type !== 'turn/end') return
      const sid = (session as { id?: unknown } | undefined)?.id
      if (typeof sid !== 'string' || sid === '') return
      maybeFallback(sid)
    } catch { /* ignore */ }
  }) as never)

  const offDisposed = deps.ctx?.on('session/disposed', ((session: unknown) => {
    const sid = (session as { id?: unknown } | undefined)?.id
    if (typeof sid === 'string' && sid !== '') {
      states.delete(sid)
      knownAgents.delete(sid)
      hybridRouter.resetSession(sid)
    }
  }) as never)

  return {
    snapshot: buildSnapshot,

    registerSessionRoute(sessionId, provider, model) {
      if (sessionId === '') return
      const isLocal = isLocalProviderRoute(provider, endpoints.primaryIsLocal)
      states.set(sessionId, {
        mode: isLocal ? 'local' : 'cloud',
        target: isLocal ? 'local' : 'cloud',
        provider,
        model,
        escalated: false,
        escalatedForTaskId: null,
        lastReason: isLocal ? 'worker-local' : 'worker-cloud',
      })
    },

    setMode(sessionId, mode, agent, opts) {
      const st = stateOf(sessionId)
      if (mode === 'cloud' && !deps.hasCloudKey()) {
        st.lastReason = 'cloud-key-missing'
        return {
          ok: false,
          changed: false,
          snapshot: buildSnapshot(sessionId),
          message: '无法切至云端：未检测到有效云端 DeepSeek API Key（请配置 secrets/deepseek.key 或 PRTS_CLOUD_API_KEY）',
        }
      }

      const target: RouteTarget = mode === 'cloud' ? 'cloud' : 'local'
      const changed = st.mode !== mode || st.target !== target
      const sel = applySelection(sessionId, target, agent)
      st.mode = mode
      st.target = target
      st.provider = sel.provider
      st.model = sel.model
      st.escalated = false
      st.escalatedForTaskId = null
      st.lastReason = `manual-${mode}`
      if (sessionId !== '') hybridRouter.resetSession(sessionId)

      const desc = mode === 'auto'
        ? `路由已切为自动混合（当前本地 ${sel.model}，连错 ≥${hybridRouter.status().config.escalateAfterErrors} 次且有额度时自动升云）`
        : mode === 'cloud'
          ? `路由已热切至云端（${sel.provider}/${sel.model}，下一轮生效）`
          : `路由已热切至本地（${sel.provider}/${sel.model}，\$0 计费，下一轮生效）`
      if (changed && sessionId !== '') {
        try { deps.onRouteNotice?.(sessionId, desc) } catch { /* ignore */ }
        notifyChange(sessionId, opts?.source ?? 'manual', desc)
      }
      return {
        ok: true,
        changed,
        snapshot: buildSnapshot(sessionId),
        message: desc,
      }
    },

    onChange(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },

    priceForSession(sessionId) {
      const st = sessionId === '' ? defaultState() : (states.get(sessionId) ?? defaultState())
      const liveProvider = knownAgents.get(sessionId)?.model?.current?.()?.provider ?? st.provider
      return resolvePriceForProvider(liveProvider, endpoints.primaryIsLocal, deps.env)
    },

    isLocalForSession(sessionId) {
      const st = sessionId === '' ? defaultState() : (states.get(sessionId) ?? defaultState())
      const liveProvider = knownAgents.get(sessionId)?.model?.current?.()?.provider ?? st.provider
      return isLocalProviderRoute(liveProvider, endpoints.primaryIsLocal)
    },

    maybeFallback,

    clearSession(sessionId) {
      if (sessionId === '') return
      states.delete(sessionId)
      knownAgents.delete(sessionId)
      hybridRouter.resetSession(sessionId)
    },

    dispose() {
      offToolResult?.()
      offTurnEnd?.()
      offDisposed?.()
      states.clear()
      knownAgents.clear()
      listeners.clear()
    },
  }
}
