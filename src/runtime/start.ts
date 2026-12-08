/** 运行时组装：preflight → boot('prts') → 存储/守卫/注入/工具/调度接线 → 托管 7 阶段 dispose。 */
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import type { Context } from '@deepseek-ai/cordis'
import { resolvePersonaScope, type PersonaScope } from '../memory/index.ts'
import { createSilenceBudget, resolveSilenceBudgetConfig } from '../proactive/index.ts'
import { AppContainerSandboxProvider } from '../sandbox/provider.ts'
import { resolveSpillRoot } from '../spill/wiring.ts'
import {
  installAnthropicSseCompat,
  isLocalLoopbackBaseUrl,
  type LocalThinkingPolicy,
} from './anthropic-sse-compat.ts'
import { resolveSandboxMode } from './authority-wiring.ts'
export type { ApprovalBridge, PendingApproval } from './authority-wiring.ts'
import type { EpisodeRecorder } from './episode-recorder.ts'
import type { FanoutTools } from './fanout-tools.ts'
import type { attachIntentTrigger } from './intent-trigger.ts'
import type { OwnerUiReceiptQueue } from './owner-ui-sync.ts'
import { attachEpistemicContractSection, attachPersonaSection } from './persona-section.ts'
import type { RouteController } from './route-controller.ts'
import { wireCompactionAndInjectors } from './boot/compaction-and-injectors.ts'
import { wireContextAssembly } from './boot/context-assembly.ts'
import { DisposeRegistry } from './boot/disposables.ts'
import { setupEvolutionRuntime } from './boot/evolution-wiring.ts'
import { wireGuardsAndLedger } from './boot/guards-and-ledger.ts'
import { adaptRuntimeHost } from './boot/host-seam.ts'
import {
  createSessionDistiller,
  wireBackendHealthMonitors,
  wireSpillAndSignals,
} from './boot/lifecycle-services.ts'
import {
  attachMemoryTurnCapture,
  setupMemoryRetrieval,
  setupMemoryScheduler,
} from './boot/memory-runtime.ts'
import type { StartedRuntime, StartRuntimeOptions } from './boot/runtime-types.ts'
export type { StartedRuntime, StartRuntimeOptions } from './boot/runtime-types.ts'
import {
  bootWithDiagnostics,
  createAppReady,
  runBootPreflight,
  type BootPreflightResult,
} from './boot/sandbox-preflight.ts'
import { openRuntimeStores } from './boot/stores.ts'
import {
  collectToolSurfaceManifest,
  wireBaseToolSurface,
  wireExplorationToolSet,
  wireExtendedToolSurface,
  wireIntentToolSet,
} from './boot/tool-surface.ts'
import { wireWakeClock } from './boot/wake-clock-wiring.ts'
import { wireHybridRouteController, wireWorkersAndRouting } from './boot/workers-and-routing.ts'

export async function startRuntime(o: StartRuntimeOptions): Promise<StartedRuntime<Context>> {
  const preflight = await runBootPreflight(o)
  let activeThinkingPolicy: LocalThinkingPolicy | undefined
  const localSseBaseUrl = isLocalLoopbackBaseUrl(process.env.DEEPSEEK_BASE_URL)
    ? process.env.DEEPSEEK_BASE_URL
    : (process.env.PRTS_LOCAL_BASE_URL ?? 'http://127.0.0.1:18080')
  const disposeSseCompat = installAnthropicSseCompat(localSseBaseUrl, {
    getThinkingPolicy: () => activeThinkingPolicy,
  })
  try {
    return await wireBootedRuntime({
      o,
      preflight,
      setThinkingPolicy: (p) => { activeThinkingPolicy = p },
      disposeSseCompat,
    })
  } catch (error) {
    try { preflight.persona?.close() } catch { /* ignore */ }
    disposeSseCompat()
    throw error
  }
}

async function wireBootedRuntime(params: {
  o: StartRuntimeOptions
  preflight: BootPreflightResult
  setThinkingPolicy?: (p: LocalThinkingPolicy) => void
  disposeSseCompat: () => void
}): Promise<StartedRuntime<Context>> {
  const { o, preflight, disposeSseCompat } = params
  const { backend, aclContainerSids, appContainerProfile, persona, backendLine, bootPatches, modelProbe, startupProbe } = preflight
  const disposables = new DisposeRegistry()
  disposables.add('ctx', disposeSseCompat, 'sseCompat')
  if (persona !== undefined) disposables.add('aux-stores', () => persona.close(), 'persona')

  // 1. 启动 DSH 宿主，并一次性适配为最小结构化薄切口（host-seam）。
  const appReady = createAppReady()
  const ctx = await bootWithDiagnostics(() => boot('prts', o.configPath, bootPatches as never, async (hostCtx: Context) => {
    provideCmdline(hostCtx as never, {
      args: [],
      exit: (code: number) => {
        void (async () => {
          try { await (hostCtx as { fiber?: { dispose(): Promise<void> } }).fiber?.dispose() } finally { process.exit(code) }
        })()
      },
      ready: appReady.service,
    })
    try { mkdirSync(resolveSpillRoot(o.dataRoot), { recursive: true }) } catch { /* 交给 spill 写入时报错 */ }
    if (backend === 'appcontainer') {
      void new AppContainerSandboxProvider(hostCtx, {
        profile: appContainerProfile,
        runnerPath: fileURLToPath(new URL('../sandbox/runner.ts', import.meta.url)),
        readPaths: [resolveSpillRoot(o.dataRoot)],
      })
    }
    hostCtx.provide('credentials', {
      resolve: (ref: string) =>
        ref === 'DEEPSEEK_API_KEY' && o.credentials?.DEEPSEEK_API_KEY
          ? { value: o.credentials.DEEPSEEK_API_KEY }
          : undefined,
    })
  }))
  disposables.add('ctx', () => ctx.fiber.dispose(), 'ctx.fiber')
  const host = adaptRuntimeHost(ctx)

  // 2. 打开全量 SQLite 存储、校验哈希链并加载活动策略。
  const stores = openRuntimeStores({
    dataRoot: o.dataRoot,
    workspace: o.workspace,
    dbPath: o.dbPath,
    memoryDbPath: o.memoryDbPath,
    disposables,
    setThinkingPolicy: params.setThinkingPolicy,
  })
  const {
    dbPath, ledger, authority, memory, kb, skills, emotion,
    proactiveMentions, priestessNotes, reminders, cost, costGateConfig,
    meterGeneration, spillRoot, metaAssets, loadedPolicy, policyBundle,
    explorationPolicy, devices, explorationStore, episodes,
  } = stores

  // 3. 资源仲裁、GPU 互斥、路由端点与后台/探索 Worker 池。
  let routeControllerRef: RouteController | undefined
  let ownerUiReceiptsRef: OwnerUiReceiptQueue | undefined
  let episodeRecorderRef: EpisodeRecorder | undefined
  let fanoutToolsRef: FanoutTools | undefined
  let registeredToolCount = 0
  let intentTriggerRef: ReturnType<typeof attachIntentTrigger> | undefined

  const workers = wireWorkersAndRouting({
    host, dataRoot: o.dataRoot, workspace: o.workspace, credentials: o.credentials,
    sandboxBackend: backend, appContainerSid: aclContainerSids[0],
    ledger, authority, cost, costGateConfig, policyBundle, explorationPolicy, explorationStore,
    disposables,
    getRouteController: () => routeControllerRef,
    getFanoutTools: () => fanoutToolsRef,
    getEpisodeRecorder: () => episodeRecorderRef,
  })
  const {
    arbiter, gpuMutex, costPrice, isLocalModel, routeEndpoints, getCloudApiKey,
    workerRouteResolver, onWorkerSessionRoute, explorationBlackboard, explorationRunner, backgroundActors,
  } = workers

  // 4. K2a 守卫、出口防火墙、账本/预算/防死循环钩子与对话 turn 采集。
  const guards = wireGuardsAndLedger({
    host, dataRoot: o.dataRoot, workspace: o.workspace,
    ledger, authority, cost, costPrice, policyBundle, explorationRunner, backgroundActors,
    disposables,
    getRouteController: () => routeControllerRef,
    getFanoutTools: () => fanoutToolsRef,
    getOwnerUiReceipts: () => ownerUiReceiptsRef,
  })
  const { egressFirewall, approvalBridge, stepAllocator, ledgerHooks, lastCacheReadBySession, consumeLoopAbortNotice } = guards

  const silenceBudget = createSilenceBudget({
    ...resolveSilenceBudgetConfig(),
    ...(memory === undefined ? {} : { lastOwnerTurnAtMs: () => memory.lastOwnerTurnAtMs() }),
  })
  attachMemoryTurnCapture({
    memory,
    events: host.events,
    silenceBudget,
    isSyntheticMemorySession: (sid) =>
      sid.startsWith('prts-clock-') || sid.startsWith('subtask-')
      || backgroundActors.isBackgroundSession(sid)
      || (explorationRunner?.isExplorationSession(sid) ?? false)
      || authority.isSubagentSession(sid),
    disposables,
  })

  // 5. 基础工具面、记忆检索与最外层上下文装配器（assembly 必须先于一切下游 agent/pre-step）。
  const baseTools = wireBaseToolSurface({
    host, dataRoot: o.dataRoot, workspace: o.workspace,
    ledger, authority, memory, kb, skills, explorationStore, explorationRunner,
    stepAllocator, disposables,
  })
  const sessionPersonaBindings = new Map<string, string>()
  const bindSessionPersona = (sessionId: string, preset: string): void => {
    if (sessionId !== '' && preset !== '') sessionPersonaBindings.set(sessionId, preset)
  }
  const personaForSession = (sessionId: string): string | undefined => sessionPersonaBindings.get(sessionId)
  const personaScopeForSession = (sessionId: string): PersonaScope =>
    resolvePersonaScope((sessionId !== '' ? personaForSession(sessionId) : undefined) ?? persona?.activePreset())

  const retrieval = setupMemoryRetrieval({
    tools: host.tools, memory, meterGeneration, disposables, personaScopeForSession,
  })
  const assemblyCtx = wireContextAssembly({
    host, backendLine, persona, memory, proactiveMentions, metaAssets,
    authority, silenceBudget,
    toolProfileMode: baseTools.toolProfileMode,
    toolProfileStateFor: baseTools.toolProfileStateFor,
    personaForSession, personaScopeForSession, lastCacheReadBySession,
    getRegisteredToolCount: () => registeredToolCount,
    getIntentTrigger: () => intentTriggerRef,
    disposables,
  })
  const { stepCoord, tier1IncludedBySession, injectBudgetTokens, ownerUiReceipts, voiceBridge, closureSentinel } = assemblyCtx
  ownerUiReceiptsRef = ownerUiReceipts

  const extendedTools = await wireExtendedToolSurface({
    host, profiledTools: baseTools.profiledTools, dataRoot: o.dataRoot, workspace: o.workspace,
    ledger, authority, skills, kb, metaAssets, policyBundle, arbiter, gpuMutex, isLocalModel,
    workerRouteResolver, onWorkerSessionRoute, ledgerHooks, disposables,
  })
  fanoutToolsRef = extendedTools.fanoutTools

  // 6. 下游上下文注入器、压缩策略、混合路由控制与后台调度器/时钟/心跳/卸载。
  const injectors = wireCompactionAndInjectors({
    host, workspace: o.workspace,
    ledger, authority, memory, skills, emotion, persona, proactiveMentions, reminders,
    metaAssets, loadedPolicy, policyBundle, explorationPolicy,
    explorationBlackboard, explorationRunner, episodes,
    silenceBudget, closureSentinel, stepCoord, tier1IncludedBySession, injectBudgetTokens,
    retrieval, costPrice, ledgerHooks, personaForSession, personaScopeForSession,
    getRouteController: () => routeControllerRef,
    onMetaAssetReady: (metaAssetInjection) => wireExplorationToolSet({
      host, profiledTools: baseTools.profiledTools, dataRoot: o.dataRoot, workspace: o.workspace,
      ledger, authority, kb, explorationStore, explorationBlackboard, explorationRunner,
      workerRouteResolver, onWorkerSessionRoute, metaAssetInjection, disposables,
    }),
    onIntentReady: () => wireIntentToolSet({ host, memory, disposables }),
    disposables,
  })
  episodeRecorderRef = injectors.episodeRecorder
  intentTriggerRef = injectors.intentTrigger

  const { toolNames, clockRegisteredTools } = collectToolSurfaceManifest({
    base: baseTools,
    memoryToolNames: retrieval.memoryTools?.names ?? [],
    intentToolNames: injectors.intentToolNames,
    extended: extendedTools,
    explorationToolNames: injectors.explorationToolNames,
  })
  registeredToolCount = toolNames.length

  const { hybridRouter, routeController } = wireHybridRouteController({
    host, policyBundle, isLocalModel, routeEndpoints, cost, arbiter,
    getCloudApiKey, ledger, ownerUiReceipts, disposables,
  })
  routeControllerRef = routeController

  const { evolutionScheduler, runEvolutionReflect, runL3Draft } = setupEvolutionRuntime({
    dataRoot: o.dataRoot, metaAssets, episodes, explorationStore,
    events: host.events, gpuMutex, arbiter, cost, endpoints: routeEndpoints, getCloudApiKey,
    hasActiveBackgroundWork: () =>
      backgroundActors.hasActiveWork() || (explorationRunner?.hasActiveRun() ?? false),
    disposables,
  })
  const deferLocalColdStartProbe = isLocalModel && !startupProbe.skipped && !startupProbe.ok
  const memorySchedulerSetup = setupMemoryScheduler({
    memory, emotion, gpuMutex, arbiter, events: host.events, retrieval, meterGeneration,
    disposables, deferStartupProbe: deferLocalColdStartProbe,
    resolveSessionPersonaScope: personaScopeForSession,
  })
  const modelBackendHeartbeat = wireBackendHealthMonitors({
    deferLocalColdStartProbe, startupProbe, modelProbe, memorySchedulerSetup, disposables,
  })
  const clock = wireWakeClock({
    ctx, workspace: o.workspace, memory, ledger, authority, emotion, proactiveMentions,
    cost, costGateConfig, arbiter, gpuMutex, silenceBudget, clockRegisteredTools, disposables,
  })
  wireSpillAndSignals({ host, dataRoot: o.dataRoot, spillRoot, authority, emotion, disposables })

  // 7. 提交启动就绪并挂载静态认知契约与人格热切换段。
  if (ctx.get('loader') !== undefined) appReady.commit()
  attachEpistemicContractSection(ctx as never)
  if (persona !== undefined) {
    const attached = attachPersonaSection(
      ctx as never,
      (preset) => persona.renderPrefix(preset),
      backendLine,
      { resolvePresetForSession: personaForSession },
    )
    if (!attached) {
      console.error('[prts] systemPrompt service 不可用——人格 section 未注册，/persona 切换不会影响系统提示')
    }
  }

  return {
    ctx, ledger, authority, approvalBridge, egressFirewall,
    memory, distillSessionCards: createSessionDistiller({ memory, gpuMutex }),
    persona, bindSessionPersona, personaForSession,
    skills, emotion, kb, dbPath,
    toolNames, pluginToolNames: extendedTools.pluginToolNames,
    mcp: extendedTools.mcp, mcpToolNames: extendedTools.mcp.toolNames(),
    draftTaskForSession: baseTools.draftTaskForSession,
    memoryScheduler: memorySchedulerSetup.scheduler,
    hybridRouter, routeController,
    evolutionScheduler, runEvolutionReflect, runL3Draft,
    clock, cost, costCap: costGateConfig, arbiter, gpuMutex,
    silenceBudget, priestessNotes, metaAssets, policyBundle,
    episodes, metaAssetInjection: injectors.metaAssetInjection, episodeRecorder: injectors.episodeRecorder,
    devices, voiceBridge, closureSentinel,
    backgroundActors, explorationStore, explorationBlackboard, explorationRunner,
    ownerUiReceipts, consumeLoopAbortNotice,
    probeModelBackend: modelProbe, modelBackendHealth: modelBackendHeartbeat,
    sandboxBackend: backend,
    sandboxModeFor: (session: unknown) => resolveSandboxMode(ctx, session),
    dispose: () => disposables.dispose(),
  }
}
