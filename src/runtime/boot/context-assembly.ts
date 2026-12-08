/**
 * Wave 4 · 上下文装配器、瞬态尾链、所有者 UI 回执与闭环哨兵装配（自 `src/runtime/start.ts` 抽出，零 Cordis/DSH）：
 * - `stepCoord`（会话清理、回合错误归零与 `tools/result` 错误标签采集）；
 * - `ephemeralTail` 与 `assembly`（必须最先注册在 `agent/pre-step` 最外层，含 Tier 0/1 估算与预算）；
 * - `ownerUiReceipts` / `ownerUiSync`、`voiceBridge` 与 `closureSentinel`（附金丝雀回滚守卫）。
 */
import type { Authority } from '../../authority/index.ts'
import type { MemoryStore, PersonaScope } from '../../memory/index.ts'
import type { PersonaStore } from '../../persona/index.ts'
import type { ProactiveStore, SilenceBudget } from '../../proactive/index.ts'
import type { MetaAssetGraph } from '../../skills/index.ts'
import { attachAssembly } from '../assembly.ts'
import { createClosureSentinel, type ClosureSentinel } from '../closure-sentinel.ts'
import {
  attachEphemeralTail,
  DEFAULT_EPHEMERAL_CHAINS,
  type EphemeralTailContext,
  type EphemeralTailLlmLike,
} from '../ephemeral-tail.ts'
import type { attachIntentTrigger } from '../intent-trigger.ts'
import { enforceSentinelCanaryRollback } from '../meta-asset-inject.ts'
import {
  attachOwnerUiSync,
  createOwnerUiReceiptQueue,
  type OwnerUiReceiptQueue,
  type OwnerUiSyncContext,
} from '../owner-ui-sync.ts'
import { createStepCoordinator, type StepCoordinator } from '../step-coordination.ts'
import { buildTier1SnapshotFromMemory } from '../tier1-snapshot.ts'
import { resolveTokenBudget } from '../token-budget.ts'
import {
  isToolVisibleInProfile,
  type SessionToolProfileState,
  type ToolProfileMode,
} from '../tool-profile.ts'
import { createVoiceBridge, type VoiceBridge } from '../voice-bridge.ts'
import type { DisposeRegistry } from './disposables.ts'
import type { RuntimeHostSeam } from './host-seam.ts'

export interface WireContextAssemblyInput {
  host: RuntimeHostSeam
  backendLine: string
  persona?: PersonaStore
  memory?: MemoryStore
  proactiveMentions?: ProactiveStore
  metaAssets?: MetaAssetGraph
  authority: Authority
  silenceBudget: SilenceBudget
  toolProfileMode: ToolProfileMode
  toolProfileStateFor: (sid: string) => SessionToolProfileState
  personaForSession: (sid: string) => string | undefined
  personaScopeForSession: (sid: string) => PersonaScope
  lastCacheReadBySession: ReadonlyMap<string, number>
  getRegisteredToolCount: () => number
  getIntentTrigger: () => ReturnType<typeof attachIntentTrigger> | undefined
  disposables: DisposeRegistry
}

export interface ContextAssemblyResult {
  stepCoord: StepCoordinator
  tier1IncludedBySession: Map<string, Set<string>>
  injectBudgetTokens: number
  ownerUiReceipts: OwnerUiReceiptQueue
  voiceBridge: VoiceBridge
  closureSentinel: ClosureSentinel
}

export function wireContextAssembly(input: WireContextAssemblyInput): ContextAssemblyResult {
  const {
    host,
    backendLine,
    persona,
    memory,
    proactiveMentions,
    metaAssets,
    authority,
    silenceBudget,
    toolProfileMode,
    toolProfileStateFor,
    personaForSession,
    personaScopeForSession,
    lastCacheReadBySession,
    getRegisteredToolCount,
    getIntentTrigger,
    disposables,
  } = input

  // Wave 1 / P1-b 装配器：必须最先注册在 agent/pre-step 最外层。
  const contextWindowRaw = Number(process.env.DSH_CONTEXT_WINDOW ?? '1000000')
  const resolvedContextWindow = Number.isFinite(contextWindowRaw) && contextWindowRaw > 0 ? contextWindowRaw : undefined
  const configuredInjectMax = process.env.PRTS_MEMORY_INJECT_BUDGET === undefined
    ? undefined
    : Number(process.env.PRTS_MEMORY_INJECT_BUDGET)
  const injectBudgetTokens = resolveTokenBudget({
    contextWindow: resolvedContextWindow,
    ...(configuredInjectMax === undefined ? {} : { configMaxTokens: configuredInjectMax }),
  })

  const stepCoord = createStepCoordinator()
  disposables.add('hooks', () => stepCoord.dispose(), 'stepCoord')
  const detachStepCoordDispose = host.hooks.on('session/disposed', (session: unknown) => {
    const sid = (session as { id?: unknown } | undefined)?.id
    if (typeof sid === 'string' && sid !== '') stepCoord.clearSession(sid)
  })
  disposables.add('hooks', detachStepCoordDispose, 'detachStepCoordDispose')
  const detachStepCoordTurnEnd = host.hooks.on('session/event', (session: unknown, event: unknown) => {
    if ((event as { type?: unknown } | undefined)?.type !== 'turn/end') return
    const sid = (session as { id?: unknown } | undefined)?.id
    if (typeof sid === 'string' && sid !== '') stepCoord.clearTurnErrors(sid)
  })
  disposables.add('hooks', detachStepCoordTurnEnd, 'detachStepCoordTurnEnd')
  const detachStepCoordToolErr = host.events?.on('tools/result', ((execution: unknown, result: unknown) => {
    try {
      const res = result as { isError?: boolean; content?: unknown } | undefined
      if (res?.isError !== true) return
      const exec = execution as { name?: unknown; agent?: { session?: { id?: string } } } | undefined
      const sid = exec?.agent?.session?.id
      if (typeof sid !== 'string' || sid === '') return
      const toolName = typeof exec?.name === 'string' ? exec.name : ''
      const text = Array.isArray(res.content)
        ? (res.content as Array<{ text?: unknown }>).map((b) => String(b?.text ?? '')).join(' ')
        : String(res.content ?? '')
      stepCoord.recordToolError(sid, toolName, text)
    } catch { /* 错误标签收集失败不阻断工具回调 */ }
  }) as never)
  disposables.add('hooks', detachStepCoordToolErr, 'detachStepCoordToolErr')

  const ephemeralTailEnabled = (process.env.PRTS_EPHEMERAL_TAIL ?? '').toLowerCase() !== 'off'
  const ephemeralCoalesceEnabled = (process.env.PRTS_EPHEMERAL_COALESCE ?? '').toLowerCase() !== 'off'
  const ephemeralTail = ephemeralTailEnabled
    ? attachEphemeralTail(host.rawCtx as EphemeralTailContext, {
        getLlm: () => host.services.get('llm') as EphemeralTailLlmLike | undefined,
        coalesce: ephemeralCoalesceEnabled,
      })
    : undefined
  if (ephemeralTail !== undefined) disposables.add('hooks', () => ephemeralTail.dispose(), 'ephemeralTail')

  const tier1IncludedBySession = new Map<string, Set<string>>()
  const assembly = attachAssembly(
    host.hooks,
    {
      budget: (stepCtx) => ({
        maxTokens: resolveTokenBudget({
          contextWindow: resolvedContextWindow,
          ...(configuredInjectMax === undefined ? {} : { configMaxTokens: configuredInjectMax }),
          usedTokens: stepCtx.usedTokens,
        }),
      }),
      advisoryMaxTokens: 800,
      estimateTier0Tokens: (payload) => {
        const sid = (payload as { agent?: { session?: { id?: string } } } | undefined)?.agent?.session?.id ?? ''
        const personaChars = (() => {
          try {
            const bound = sid !== '' ? personaForSession(sid) : undefined
            return persona?.renderPrefix(bound)?.length ?? 0
          } catch {
            return 0
          }
        })()
        const schemaTokens = (() => {
          try {
            const schemasFn = host.tools.schemas
            if (typeof schemasFn === 'function') {
              const all = schemasFn.call(host.tools)
              if (Array.isArray(all) && all.length > 0) {
                const state = toolProfileMode === 'adaptive' && sid !== '' ? toolProfileStateFor(sid) : undefined
                let chars = 0
                for (const s of all) {
                  const name = typeof s?.name === 'string' ? s.name : ''
                  if (state !== undefined && name !== '' && !isToolVisibleInProfile(name, state)) continue
                  chars += JSON.stringify(s).length
                }
                return Math.ceil(chars / 2)
              }
            }
          } catch { /* 降级按工具数估算 */ }
          try {
            const listFn = host.tools.list
            const items = typeof listFn === 'function' ? listFn.call(host.tools) : undefined
            const count = Array.isArray(items) && items.length > 0 ? items.length : getRegisteredToolCount()
            return count * 120
          } catch {
            return getRegisteredToolCount() * 120
          }
        })()
        return Math.ceil((personaChars + backendLine.length) / 2) + schemaTokens
      },
      ...(memory === undefined
        ? {}
        : {
            buildTier1: (sid: string) => {
              const snap = buildTier1SnapshotFromMemory(memory, {
                includeInferred: true,
                includeObservations: true,
                personaScope: personaScopeForSession(sid),
              })
              if (snap?.includedIds !== undefined) {
                tier1IncludedBySession.set(sid, new Set([
                  ...snap.includedIds.factIds,
                  ...snap.includedIds.worldStateIds,
                  ...snap.includedIds.policyRuleIds,
                  ...snap.includedIds.obsIds,
                ]))
              }
              return snap
            },
          }),
      lastCacheReadTokens: (sid) => lastCacheReadBySession.get(sid),
      ...(memory === undefined
        ? {}
        : { record: (entry: Parameters<MemoryStore['recordInjection']>[0]) => { memory.recordInjection(entry) } }),
      ...(ephemeralTail === undefined
        ? {}
        : {
            ephemeralChains: DEFAULT_EPHEMERAL_CHAINS,
            onEphemeralTail: (sid, msgs) => { ephemeralTail.set(sid, msgs) },
          }),
      onDelivered: (chains, sessionId) => {
        if (chains.includes('intent')) getIntentTrigger()?.markDelivered(sessionId)
      },
    },
  )
  disposables.add('hooks', () => assembly.dispose(), 'assembly')

  const ownerUiReceipts = createOwnerUiReceiptQueue()
  const ownerUiSync = attachOwnerUiSync(host.rawCtx as OwnerUiSyncContext, ownerUiReceipts)
  disposables.add('hooks', () => ownerUiSync.dispose(), 'ownerUiSync')

  const voiceBridge: VoiceBridge = createVoiceBridge({
    ...(memory === undefined ? {} : { memory }),
    onReceipt: (sid, r) => ownerUiReceipts.enqueue(sid, r),
  })
  const baseClosureSentinel: ClosureSentinel = createClosureSentinel({
    ...(memory === undefined ? {} : {
      injectionRecords: (limit) => memory.injectionRecords({ limit }),
      worldStates: () => memory.listWorldStates({ includeRetired: true, limit: 500 }),
      lastOwnerTurnAtMs: () => memory.lastOwnerTurnAtMs(),
    }),
    ...(proactiveMentions === undefined ? {} : {
      proactiveMentions: () => proactiveMentions.list({ limit: 200 }),
    }),
    silenceBudget,
  })
  const closureSentinel: ClosureSentinel = {
    evaluate(thresholds) {
      const report = baseClosureSentinel.evaluate(thresholds)
      if (metaAssets !== undefined) {
        try {
          enforceSentinelCanaryRollback(report, metaAssets, { auditLog: authority.auditLog })
        } catch { /* 观测副作用失败不影响报告 */ }
      }
      return report
    },
  }

  return {
    stepCoord,
    tier1IncludedBySession,
    injectBudgetTokens,
    ownerUiReceipts,
    voiceBridge,
    closureSentinel,
  }
}
