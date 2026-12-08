/** 运行时组装：preflight → boot('prts') → 存储/守卫/注入/工具/调度接线 → 托管 7 阶段 dispose。 */
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import type { Context } from '@deepseek-ai/cordis'
import { attachErrorReporter } from './error-report.ts'
import { createEmotionSignals } from './emotion-signals.ts'
import { AppContainerSandboxProvider } from '../sandbox/provider.ts'
import { createStepAllocator, createTaskTools } from './task-tools.ts'
import {
  attachAuthorityGuard, resolveSandboxMode,
  type ApprovalBridge, type PendingApproval,
} from './authority-wiring.ts'
import { createEgressFirewall, type EgressFirewall } from './egress-firewall.ts'
import { attachLedgerHooks } from './ledger-wiring.ts'
export type { ApprovalBridge, PendingApproval } from './authority-wiring.ts'
import { createSessionTools } from './session-tools.ts'
import { registerWebSearch } from './web-search.ts'
import { attachFreeWebSearch } from './web-search-free.ts'
import { createWebTools } from './web-tools.ts'
import { createAcademicTools } from './academic-tools.ts'
import { createIntentTools } from './intent-tools.ts'
import { createSkillTools } from './skill-tools.ts'
import { createKbTools } from './kb-tools.ts'
import { createArtifactTools } from './artifact-tools.ts'
import { createDocInspectTool } from './doc-inspect-tool.ts'
import { attachIntentTrigger } from './intent-trigger.ts'
import { attachMemoryInjection } from './memory-inject.ts'
import { attachAssembly } from './assembly.ts'
import {
  attachEphemeralTail, DEFAULT_EPHEMERAL_CHAINS,
  type EphemeralTailContext, type EphemeralTailLlmLike,
} from './ephemeral-tail.ts'
import { buildTier1SnapshotFromMemory } from './tier1-snapshot.ts'
import { attachSkillInjection } from './skill-inject.ts'
import { supersededSkillIdsFromMetaAssets } from './skill-meta-bridge.ts'
import { attachEmotionInjection } from './emotion-inject.ts'
import { attachSessionRecall } from './session-recall.ts'
import { attachProactiveRecall } from './proactive-recall.ts'
import { attachTaskReminder } from './task-reminder.ts'
import { attachTaskWorkbenchInjection } from './task-workbench-inject.ts'
import { attachLoopHintInjection } from './loop-hint-inject.ts'
import { createSubtaskTool } from './subtask.ts'
import { createFanoutTools, type FanoutTools } from './fanout-tools.ts'
import { createBackgroundActorPool, type BackgroundActorPool } from './background-actors.ts'
import {
  attachExploreBoardInjection,
  createExplorationBlackboard,
  createExplorationRunner,
  createExplorationTools,
  type ExplorationBlackboard,
  type ExplorationRunner,
  type ExplorationStore,
} from '../exploration/index.ts'
import {
  createCostArbiter,
  priceOf,
  resolveActiveModelPrice,
  resolveArbiterConfigFromEnv,
  type CostArbiter,
  type CostStore,
} from '../cost/index.ts'
import type { CostCapConfig } from '../cost/gate.ts'
import {
  attachForegroundGpuLock,
  createLocalGpuMutex,
  resolveLocalGpuBackgroundSlots,
  shouldEnableLocalGpuMutex,
  type LocalGpuMutex,
} from './gpu-mutex.ts'
import {
  attachOwnerUiSync,
  createOwnerUiReceiptQueue,
  type OwnerUiReceiptQueue,
  type OwnerUiSyncContext,
} from './owner-ui-sync.ts'
import { resolveTokenBudget } from './token-budget.ts'
import {
  compactionBudgetWarning,
  headroomForWindow,
  resolveCompactionBudget,
} from './compaction-budget.ts'
import { attachCompactionPolicy } from './compaction-policy-attach.ts'
import { attachCompactionSummaryBridge } from './compaction-summary-bridge.ts'
import { resolveThresholdRatio } from './compaction-policy.ts'
import { resolveConsolidateOpenAiTarget, type MemoryScheduler } from './memory-scheduler.ts'
import type { WakeClock } from './wake-clock.ts'
import { attachFailureMention, createMemoryRecallSignal } from './emotion-memory.ts'
import type { Authority } from '../authority/index.ts'
import {
  createSilenceBudget,
  resolveSilenceBudgetConfig,
  type PriestessNoteStore,
  type SilenceBudget,
} from '../proactive/index.ts'
import {
  attachDelayedModelReprobe,
  attachModelBackendHeartbeat,
  clampContextWindow,
  type ModelBackendHeartbeatHandle,
  type ModelBackendStatus,
} from './model-probe.ts'
import { readProfileIfPresent } from './model-profile.ts'
import {
  installAnthropicSseCompat,
  isLocalLoopbackBaseUrl,
  type LocalThinkingPolicy,
} from './anthropic-sse-compat.ts'
import type { Ledger, TaskId } from '../ledger/index.ts'
import {
  distillSessionOnEnd,
  extractSlideOutConstraints,
  OpenAIGenerator,
  resolvePersonaScope,
  type MemoryStore,
  type PersonaScope,
  type SessionDistillRow,
} from '../memory/index.ts'
import type { MetaAssetGraph, PolicyBundle, SkillStore } from '../skills/index.ts'
import type { PersonaStore } from '../persona/index.ts'
import type { EmotionStore } from '../emotion/index.ts'
import type { KbStore } from '../kb/index.ts'
import { attachSpill, resolveSpillRoot } from '../spill/wiring.ts'
import { attachEpistemicContractSection, attachPersonaSection } from './persona-section.ts'
import type { DeviceTwinRegistry } from '../devices/index.ts'
import { createVoiceBridge, type VoiceBridge } from './voice-bridge.ts'
import { createClosureSentinel, type ClosureSentinel } from './closure-sentinel.ts'
import {
  attachEpisodeRecorder,
  resolveEpisodePrivacyTier,
  type EpisodeRecorder,
  type EpisodeStore,
} from './episode-recorder.ts'
import { attachEvolutionScheduler, type EvolutionScheduler } from './evolution-scheduler.ts'
import { createHybridRouter, resolveHybridRouteConfig, type HybridRouter } from './hybrid-router.ts'
import { attachCompactionGuard } from './compaction-guard.ts'
import { attachPwshErrorGuard } from './pwsh-error-guard.ts'
import { attachRouteController, type RouteController } from './route-controller.ts'
import {
  isLocalProviderRoute,
  registerComplementaryRouteProviders,
  resolveCloudApiKey,
  resolveRouteEndpoints,
} from './route-providers.ts'
import { createWorkerRouteResolver } from './worker-routing.ts'
import {
  attachMetaAssetInjection,
  enforceSentinelCanaryRollback,
  type MetaAssetInjection,
} from './meta-asset-inject.ts'
import {
  createProfiledToolRegistry,
  isToolVisibleInProfile,
  resolveToolProfileMode,
  type SessionToolProfileState,
} from './tool-profile.ts'
import { createStepCoordinator } from './step-coordination.ts'
import { DisposeRegistry } from './boot/disposables.ts'
import {
  bootWithDiagnostics,
  createAppReady,
  runBootPreflight,
  type BootAclOps,
  type BootPreflightResult,
} from './boot/sandbox-preflight.ts'
import { openRuntimeStores } from './boot/stores.ts'
import {
  attachMemoryTurnCapture,
  setupMemoryRetrieval,
  setupMemoryScheduler,
} from './boot/memory-runtime.ts'
import { setupEvolutionRuntime, type EvolutionRuntimeResult } from './boot/evolution-wiring.ts'
import { loadManagedL3Plugins } from './boot/l3-plugins.ts'
import { attachManagedMcpServers, type McpRuntimeHandle } from './boot/mcp-wiring.ts'
import { wireWakeClock } from './boot/wake-clock-wiring.ts'

export interface StartRuntimeOptions {
  configPath: string
  dataRoot: string
  workspace: string
  mode: 'normal' | 'read-only'
  /** cordis-plugin-include 的 PatchOptions（overlay 禁用/追加条目）。 */
  patches?: unknown[]
  /** 内存中的密钥（不落 env）；resolve(ref) 按需返回。 */
  credentials?: { DEEPSEEK_API_KEY?: string }
  /** 账本/审计/授权共用的 SQLite 路径；缺省取 PRTS_DB 或 <dataRoot>/core.sqlite。 */
  dbPath?: string
  /**
   * 记忆库路径。显式参数优先于 `PRTS_MEMORY_DB` 环境变量——测试里改环境变量
   * 会污染同进程并行跑的其它用例。
   */
  memoryDbPath?: string
  /** 测试注入点：替换 workspace-acl 的实现。 */
  aclOps?: BootAclOps
}

export async function startRuntime(o: StartRuntimeOptions): Promise<{
  memory?: MemoryStore
  distillSessionCards(sessionId: string): Promise<SessionDistillRow | undefined>
  kb?: KbStore
  persona?: PersonaStore
  bindSessionPersona(sessionId: string, preset: string): void
  personaForSession(sessionId: string): string | undefined
  skills?: SkillStore
  emotion?: EmotionStore
  dbPath: string
  ctx: Context
  ledger: Ledger
  authority: Authority
  approvalBridge: ApprovalBridge
  egressFirewall: EgressFirewall
  toolNames: readonly string[]
  pluginToolNames: readonly string[]
  mcp: McpRuntimeHandle
  mcpToolNames: readonly string[]
  draftTaskForSession(sessionId: string): TaskId | undefined
  memoryScheduler?: MemoryScheduler
  hybridRouter: HybridRouter
  routeController: RouteController
  evolutionScheduler?: EvolutionScheduler
  runEvolutionReflect?: EvolutionRuntimeResult['runEvolutionReflect']
  runL3Draft?: EvolutionRuntimeResult['runL3Draft']
  clock?: WakeClock
  cost?: CostStore
  costCap: CostCapConfig
  arbiter: CostArbiter
  gpuMutex: LocalGpuMutex
  silenceBudget: SilenceBudget
  priestessNotes?: PriestessNoteStore
  metaAssets?: MetaAssetGraph
  policyBundle: PolicyBundle
  episodes?: EpisodeStore
  metaAssetInjection?: MetaAssetInjection
  episodeRecorder?: EpisodeRecorder
  devices: DeviceTwinRegistry
  voiceBridge: VoiceBridge
  closureSentinel: ClosureSentinel
  backgroundActors: BackgroundActorPool
  explorationStore?: ExplorationStore
  explorationBlackboard?: ExplorationBlackboard
  explorationRunner?: ExplorationRunner
  ownerUiReceipts: OwnerUiReceiptQueue
  /** Wave 2A：取出并清除该会话最近一次防死循环自动熔断回执。 */
  consumeLoopAbortNotice(sessionId: string): string | undefined
  probeModelBackend(): Promise<ModelBackendStatus>
  modelBackendHealth: ModelBackendHeartbeatHandle
  sandboxBackend: 'local' | 'appcontainer'
  sandboxModeFor(session: unknown): string | undefined
  dispose(): Promise<void>
}> {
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
}) {
  const { o, preflight, disposeSseCompat } = params
  const { backend, aclContainerSids, appContainerProfile, persona, backendLine, bootPatches, modelProbe, startupProbe } = preflight
  const disposables = new DisposeRegistry()
  disposables.add('ctx', disposeSseCompat, 'sseCompat')
  if (persona !== undefined) disposables.add('aux-stores', () => persona.close(), 'persona')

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
    try {
      mkdirSync(resolveSpillRoot(o.dataRoot), { recursive: true })
    } catch { /* 交给 spill 写入时报错 */ }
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

  const stores = openRuntimeStores({
    dataRoot: o.dataRoot,
    workspace: o.workspace,
    ...(o.dbPath === undefined ? {} : { dbPath: o.dbPath }),
    ...(o.memoryDbPath === undefined ? {} : { memoryDbPath: o.memoryDbPath }),
    disposables,
    ...(params.setThinkingPolicy === undefined ? {} : { setThinkingPolicy: params.setThinkingPolicy }),
  })
  const {
    dbPath, ledger, authority, memory, kb, skills, emotion,
    proactiveMentions, priestessNotes, reminders, cost, costGateConfig,
    meterGeneration, spillRoot, metaAssets, loadedPolicy, policyBundle,
    explorationPolicy, devices, explorationStore, episodes,
  } = stores

  const tools = ctx.get('tools') as
    | {
      guard(guard: (execution: unknown) => string | undefined): () => void
      register(definition: unknown): () => void
    }
    | undefined
  if (tools === undefined || typeof tools.guard !== 'function') {
    throw new Error('prts: tools 服务缺失或不可用，无法挂载 K2a 守卫，拒绝以无守卫状态启动')
  }

  const arbiter = createCostArbiter({
    ...(cost === undefined ? {} : { cost }),
    globalCap: costGateConfig,
    ...resolveArbiterConfigFromEnv(),
  })
  const gpuMutex = createLocalGpuMutex({
    enabled: shouldEnableLocalGpuMutex(o.dataRoot),
    backgroundSlots: resolveLocalGpuBackgroundSlots(),
  })
  const activeProfile = readProfileIfPresent(o.dataRoot)
  const costPrice = resolveActiveModelPrice(Boolean(activeProfile && activeProfile.placeholderKey !== ''))
  const isLocalModel = isLocalLoopbackBaseUrl(process.env.DEEPSEEK_BASE_URL)
  const routeEndpoints = resolveRouteEndpoints({ primaryIsLocal: isLocalModel })
  const getCloudApiKey = (): string | undefined => resolveCloudApiKey({
    dataRoot: o.dataRoot,
    ...(o.credentials === undefined ? {} : { credentials: o.credentials }),
  })
  registerComplementaryRouteProviders(ctx, {
    endpoints: routeEndpoints,
    getCloudApiKey,
  })
  let routeControllerRef: RouteController | undefined
  let ownerUiReceiptsRef: OwnerUiReceiptQueue | undefined
  let episodeRecorder: EpisodeRecorder | undefined
  let fanoutToolsRef: FanoutTools | undefined
  const workerRouteResolver = createWorkerRouteResolver({
    endpoints: routeEndpoints,
    hasCloudKey: () => getCloudApiKey() !== undefined,
    ...(cost === undefined ? {} : { cost }),
    ...(explorationPolicy.workerRouting === undefined ? {} : { policy: explorationPolicy.workerRouting }),
  })
  const onWorkerSessionRoute = (sid: string, provider: string, model: string): void => {
    routeControllerRef?.registerSessionRoute(sid, provider, model)
  }

  const explorationBlackboard = explorationStore === undefined
    ? undefined
    : createExplorationBlackboard({ store: explorationStore, authority })
  const explorationRunner = explorationStore === undefined || explorationBlackboard === undefined
    ? undefined
    : createExplorationRunner({
        ctx: ctx as unknown as { get(name: string): unknown },
        store: explorationStore,
        blackboard: explorationBlackboard,
        authority,
        ledger,
        workspace: o.workspace,
        dataRoot: o.dataRoot,
        provider: 'deepseek-official',
        model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
        resolveWorkerRoute: workerRouteResolver,
        onSessionRoute: onWorkerSessionRoute,
        arbiter,
        gpuMutex,
        allowedTools: policyBundle.subtaskAllowedTools,
        isLocalBackend: isLocalModel,
        policy: explorationPolicy,
        sandboxBackend: backend,
        ...(aclContainerSids[0] === undefined ? {} : { appContainerSid: aclContainerSids[0] }),
        lastEpisodeIdForSession: (sid) => episodeRecorder?.lastEpisodeId(sid),
      })
  if (explorationRunner !== undefined) {
    disposables.add('schedulers', () => explorationRunner.dispose(), 'explorationRunner')
  }

  const backgroundActors = createBackgroundActorPool({
    ctx: ctx as unknown as { get(name: string): unknown },
    authority,
    ledger,
    workspace: o.workspace,
    dataRoot: o.dataRoot,
    provider: 'deepseek-official',
    model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
    resolveWorkerRoute: workerRouteResolver,
    onSessionRoute: onWorkerSessionRoute,
    arbiter,
    gpuMutex,
    ...(explorationStore === undefined ? {} : { store: explorationStore }),
    allowedTools: policyBundle.subtaskAllowedTools,
  })
  disposables.add('schedulers', () => backgroundActors.dispose(), 'backgroundActors')

  const events = (ctx as unknown as {
    events?: { on(name: string, fn: (...args: unknown[]) => void): () => void }
  }).events

  const foregroundGpuLock = attachForegroundGpuLock(
    ctx as unknown as { on(name: string, fn: (...args: any[]) => any, options?: { global?: boolean; prepend?: boolean }): () => void },
    gpuMutex,
    {
      ...(events === undefined ? {} : { events: events as { on(name: string, fn: (payload: unknown) => void): () => void } }),
      isBackgroundSession: (sid) =>
        backgroundActors.isBackgroundSession(sid)
        || (explorationRunner?.isExplorationSession(sid) ?? false)
        || (fanoutToolsRef?.isFanoutSession(sid) ?? false),
    },
  )
  disposables.add('hooks', () => foregroundGpuLock.dispose(), 'foregroundGpuLock')

  const compactionGuard = attachCompactionGuard(
    ctx as unknown as {
      on(name: string, fn: (options: unknown, next: () => unknown) => unknown, options?: { global?: boolean; prepend?: boolean }): () => void
      get?(name: string): unknown
    },
    {
      isLocalRequest: (req) => {
        const provider = typeof req.provider === 'string' ? req.provider : undefined
        if (provider !== undefined) return isLocalProviderRoute(provider, routeEndpoints.primaryIsLocal)
        const sid = typeof req.sessionId === 'string' ? req.sessionId : ''
        return routeControllerRef?.isLocalForSession(sid) ?? routeEndpoints.primaryIsLocal
      },
      onRejected: (info) => {
        console.error(
          `[prts] compaction guard rejected degenerate summary (session=${info.sessionId ?? '?'}, len=${info.textLength}, toolCall=${info.hasToolCall}): ${info.reason}`,
        )
      },
    },
  )
  disposables.add('hooks', () => compactionGuard.dispose(), 'compactionGuard')

  const egressFirewall = createEgressFirewall({ dataRoot: o.dataRoot })
  let checkLoopBlockRef: ((sessionId: string, toolName: string, args: unknown) => string | undefined) | undefined
  const authorityWiring = attachAuthorityGuard(ctx, tools, authority, {
    onBackgroundUnauthorized: (req) =>
      (explorationRunner?.handleUnauthorized(req) ?? false) || backgroundActors.handleUnauthorized(req),
    egressFirewall,
    defaultCwd: o.workspace,
    checkLoopBlock: (sid, toolName, args) => checkLoopBlockRef?.(sid, toolName, args),
  })
  disposables.add('hooks', () => authorityWiring.dispose(), 'authorityWiring')
  const { approvalBridge } = authorityWiring

  const stepAllocator = createStepAllocator(ledger)
  const lastCacheReadBySession = new Map<string, number>()
  const lastLoopAbortNoticeBySession = new Map<string, string>()
  disposables.add('hooks', () => lastCacheReadBySession.clear(), 'lastCacheReadBySession')
  disposables.add('hooks', () => lastLoopAbortNoticeBySession.clear(), 'lastLoopAbortNoticeBySession')

  const ledgerHooks = attachLedgerHooks({
    ctx: ctx as unknown as { on(name: string, fn: (exec: unknown, next: () => unknown) => unknown): () => void },
    events,
    ledger,
    stepAllocator,
    authority,
    cost,
    costPrice,
    priceForSession: (sid) => routeControllerRef?.priceForSession(sid) ?? costPrice,
    loopHintErrorThreshold: policyBundle.loopHintErrorThreshold,
    onUsage: (u) => {
      if (u.cacheReadTokens !== undefined) lastCacheReadBySession.set(u.sessionId, u.cacheReadTokens)
      if (explorationRunner !== undefined && explorationRunner.isExplorationSession(u.sessionId)) {
        const usd = priceOf(u, routeControllerRef?.priceForSession(u.sessionId) ?? costPrice)
        if (usd > 0) explorationRunner.recordBranchUsage(u.sessionId, usd)
      }
    },
    onAssistantRound: ({ sessionId }) => {
      explorationRunner?.recordBranchRound(sessionId)
    },
    resolveParentTaskId: (sid) => {
      const expTask = explorationRunner?.taskIdForSession(sid)
      if (expTask !== undefined) return expTask
      const fanTask = fanoutToolsRef?.taskIdForSession(sid)
      if (fanTask !== undefined) return fanTask
      const bgTask = backgroundActors.taskIdForSession(sid)
      if (bgTask !== undefined) return bgTask
      if (!sid.startsWith('subtask-')) return undefined
      const row = authority.auditLog.listSessions().find((s) => s.sessionId === sid)
      return row?.parentSession ? ledger.taskForSession(row.parentSession)?.id : undefined
    },
    onBudgetExceeded: (taskId, snap) => {
      const reason = `task budget exceeded (${snap.blockedReason?.message ?? 'budget-exceeded'})`
      const expCancelled = explorationRunner?.abortTaskRuns(taskId, reason) ?? 0
      const fanCancelled = fanoutToolsRef?.abortTaskSessions(taskId) ?? 0
      const n = backgroundActors.cancelByTask(taskId, reason)
      if (n + expCancelled + fanCancelled > 0) {
        console.error(`[prts] budget exceeded for ${taskId}: cancelled ${n} background job(s), ${expCancelled} branch(es), ${fanCancelled} fanout(s)`)
      }
    },
    onLoopSuspected: (ev) => {
      if (explorationRunner?.handleLoopSuspected(ev) === true) return
      backgroundActors.handleLoopSuspected(ev)
    },
    onLoopAbort: (ev) => {
      if (explorationRunner?.handleLoopSuspected(ev) === true) return
      if (backgroundActors.handleLoopSuspected(ev) === true) return
      try {
        const agents = ctx.get('agents') as {
          get?(id: string): { cancel?(cause: { kind: 'user' }): void } | undefined
          list?(): Array<{ session?: { id?: string }; cancel?(cause: { kind: 'user' }): void }>
        } | undefined
        const target = agents?.get?.(ev.sessionId)
          ?? agents?.list?.().find((a) => a.session?.id === ev.sessionId)
        target?.cancel?.({ kind: 'user' })
      } catch { /* 取消失败不阻断工具结果 */ }
      const notice = `已触发防死循环熔断：工具 ${ev.tool} 触发循环/拒权上限（第 ${ev.count} 次），已自动中止本轮执行`
      console.error(`[prts] ${notice} (session ${ev.sessionId})`)
      lastLoopAbortNoticeBySession.set(ev.sessionId, notice)
      try { ownerUiReceiptsRef?.enqueue(ev.sessionId, notice) } catch { /* ignore */ }
    },
    enforceLoopHardStop: process.env.PRTS_LOOP_HARD_STOP !== 'off',
  })
  checkLoopBlockRef = (sid, toolName, args) => ledgerHooks.checkPreExecuteLoopBlock(sid, toolName, args)
  disposables.add('hooks', () => {
    checkLoopBlockRef = undefined
    ledgerHooks.dispose()
  }, 'ledgerHooks')

  const pwshErrorGuard = process.platform === 'win32'
    ? attachPwshErrorGuard(
        ctx as unknown as {
          on(name: string, fn: (exec: unknown, next: () => unknown) => unknown): () => void
          get?(name: string): unknown
          sandbox?: unknown
        },
        { workspace: o.workspace },
      )
    : undefined
  if (pwshErrorGuard !== undefined) {
    disposables.add('hooks', () => pwshErrorGuard.dispose(), 'pwshErrorGuard')
  }

  const silenceBudget = createSilenceBudget({
    ...resolveSilenceBudgetConfig(),
    ...(memory === undefined ? {} : { lastOwnerTurnAtMs: () => memory.lastOwnerTurnAtMs() }),
  })

  const isSyntheticMemorySession = (sid: string): boolean =>
    sid.startsWith('prts-clock-')
    || sid.startsWith('subtask-')
    || backgroundActors.isBackgroundSession(sid)
    || (explorationRunner?.isExplorationSession(sid) ?? false)
    || authority.isSubagentSession(sid)

  attachMemoryTurnCapture({
    memory,
    events,
    silenceBudget,
    isSyntheticMemorySession,
    disposables,
  })

  const toolProfileMode = resolveToolProfileMode(process.env.PRTS_TOOL_PROFILE)
  const toolProfileStateFor = (sid: string): SessionToolProfileState => {
    const bound = ledger.taskForSession(sid)
    const hasBoundTask = bound !== undefined && bound.phase !== 'done' && bound.phase !== 'cancelled'
    const taskPhase = hasBoundTask ? bound.phase as SessionToolProfileState['taskPhase'] : undefined
    const hasRetryableSteps = hasBoundTask
      && ledger.steps(bound.id).some((s) => s.status === 'failed' || s.status === 'unknown')
    const isExplorationSession = explorationRunner?.isExplorationSession(sid) ?? false
    const hasExplorationRun = hasBoundTask
      && explorationStore !== undefined
      && explorationStore.listRuns({ taskId: bound.id }).length > 0
    const hasKbDocuments = kb !== undefined && kb.listDocuments().length > 0
    const hasCandidateSkills = skills !== undefined && skills.list({ phase: 'candidate' }).length > 0
    const hasActiveSkills = skills !== undefined && skills.list({ phase: 'active' }).length > 0
    const hasRetiredSkills = skills !== undefined && skills.list({ phase: 'retired' }).length > 0
    return {
      hasBoundTask,
      ...(taskPhase === undefined ? {} : { taskPhase }),
      hasRetryableSteps,
      hasExplorationRun,
      isExplorationSession,
      isSubagent: authority.isSubagentSession(sid),
      hasKbDocuments,
      hasCandidateSkills,
      hasActiveSkills,
      hasRetiredSkills,
    }
  }
  const profiledTools = createProfiledToolRegistry(tools as never, {
    mode: toolProfileMode,
    stateForSession: toolProfileStateFor,
  }) as typeof tools

  const taskTools = createTaskTools(profiledTools, {
    ledger,
    allocator: stepAllocator,
    workspace: o.workspace,
    authority,
  })
  disposables.add('hooks', () => taskTools.dispose(), 'taskTools')

  const sessionPersonaBindings = new Map<string, string>()
  const bindSessionPersona = (sessionId: string, preset: string): void => {
    if (sessionId !== '' && preset !== '') sessionPersonaBindings.set(sessionId, preset)
  }
  const personaForSession = (sessionId: string): string | undefined => sessionPersonaBindings.get(sessionId)
  const personaScopeForSession = (sessionId: string): PersonaScope =>
    resolvePersonaScope((sessionId !== '' ? personaForSession(sessionId) : undefined) ?? persona?.activePreset())

  const retrieval = setupMemoryRetrieval({
    tools,
    memory,
    meterGeneration,
    disposables,
    personaScopeForSession,
  })
  const { memoryTools, embedderResolver, reranker, cognitiveRecall, cognitiveRecallOpts } = retrieval

  const firecrawlKey = (() => {
    try {
      return readFileSync(join(o.dataRoot, 'secrets', 'firecrawl.key'), 'utf8').trim()
    } catch {
      return ''
    }
  })()
  const webTools = firecrawlKey === '' ? undefined : createWebTools(tools, { apiKey: firecrawlKey })
  if (webTools !== undefined) disposables.add('hooks', () => webTools.dispose(), 'webTools')

  const academicTools = createAcademicTools(tools, { authority })
  disposables.add('hooks', () => academicTools.dispose(), 'academicTools')

  const webSearchRegistry = ctx.get('deepseekLlmApiExtensions') as { register(field: string, provider: unknown): unknown } | undefined
  const webSearchOff = registerWebSearch(webSearchRegistry)
  if (webSearchOff !== undefined) disposables.add('hooks', () => webSearchOff(), 'webSearchOff')

  const freeWebSearchOff = attachFreeWebSearch(ctx.get('web') as { registerSearchProvider?(p: never): () => void } | undefined)
  if (freeWebSearchOff !== undefined) disposables.add('hooks', () => freeWebSearchOff(), 'freeWebSearchOff')

  const sessionTools = createSessionTools(tools, memory === undefined ? {} : { store: memory })
  disposables.add('hooks', () => sessionTools.dispose(), 'sessionTools')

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
  let registeredToolCount = 0
  let intentTrigger: ReturnType<typeof attachIntentTrigger> | undefined
  const stepCoord = createStepCoordinator()
  disposables.add('hooks', () => stepCoord.dispose(), 'stepCoord')
  const detachStepCoordDispose = (ctx as unknown as {
    on?: (name: string, fn: (session: unknown) => void) => () => void
  }).on?.('session/disposed', (session: unknown) => {
    const sid = (session as { id?: unknown } | undefined)?.id
    if (typeof sid === 'string' && sid !== '') stepCoord.clearSession(sid)
  })
  disposables.add('hooks', detachStepCoordDispose, 'detachStepCoordDispose')
  const detachStepCoordTurnEnd = (ctx as unknown as {
    on?: (name: string, fn: (session: unknown, event: unknown) => void) => () => void
  }).on?.('session/event', (session: unknown, event: unknown) => {
    if ((event as { type?: unknown } | undefined)?.type !== 'turn/end') return
    const sid = (session as { id?: unknown } | undefined)?.id
    if (typeof sid === 'string' && sid !== '') stepCoord.clearTurnErrors(sid)
  })
  disposables.add('hooks', detachStepCoordTurnEnd, 'detachStepCoordTurnEnd')
  const detachStepCoordToolErr = events?.on('tools/result', ((execution: unknown, result: unknown) => {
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
    ? attachEphemeralTail(ctx as unknown as EphemeralTailContext, {
        getLlm: () => (ctx as unknown as { get(n: string): unknown }).get('llm') as EphemeralTailLlmLike | undefined,
        coalesce: ephemeralCoalesceEnabled,
      })
    : undefined
  if (ephemeralTail !== undefined) disposables.add('hooks', () => ephemeralTail.dispose(), 'ephemeralTail')

  const tier1IncludedBySession = new Map<string, Set<string>>()
  const assembly = attachAssembly(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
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
            const schemasFn = (tools as { schemas?: () => Array<{ name?: unknown }> }).schemas
            if (typeof schemasFn === 'function') {
              const all = schemasFn.call(tools)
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
            const listFn = (tools as { list?: () => unknown[] }).list
            const items = typeof listFn === 'function' ? listFn.call(tools) : undefined
            const count = Array.isArray(items) && items.length > 0 ? items.length : registeredToolCount
            return count * 120
          } catch {
            return registeredToolCount * 120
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
        : { record: (input: Parameters<MemoryStore['recordInjection']>[0]) => { memory.recordInjection(input) } }),
      ...(ephemeralTail === undefined
        ? {}
        : {
            ephemeralChains: DEFAULT_EPHEMERAL_CHAINS,
            onEphemeralTail: (sid, msgs) => { ephemeralTail.set(sid, msgs) },
          }),
      onDelivered: (chains, sessionId) => {
        if (chains.includes('intent')) intentTrigger?.markDelivered(sessionId)
      },
    },
  )
  disposables.add('hooks', () => assembly.dispose(), 'assembly')

  const ownerUiReceipts = createOwnerUiReceiptQueue()
  ownerUiReceiptsRef = ownerUiReceipts
  const ownerUiSync = attachOwnerUiSync(ctx as unknown as OwnerUiSyncContext, ownerUiReceipts)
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

  const skillTools = skills === undefined ? undefined : createSkillTools(profiledTools, { store: skills })
  if (skillTools !== undefined) disposables.add('hooks', () => skillTools.dispose(), 'skillTools')

  const kbTools = kb === undefined ? undefined : createKbTools(profiledTools, { store: kb, authority })
  if (kbTools !== undefined) disposables.add('hooks', () => kbTools.dispose(), 'kbTools')

  const artifactTools = createArtifactTools(tools, { workspace: o.workspace, authority })
  disposables.add('hooks', () => artifactTools.dispose(), 'artifactTools')

  const docInspectTool = createDocInspectTool(tools, { workspace: o.workspace, authority })
  disposables.add('hooks', () => docInspectTool.dispose(), 'docInspectTool')

  const subtaskTool = createSubtaskTool(tools, {
    ctx: ctx as unknown as { get(name: string): unknown },
    authority,
    workspace: o.workspace,
    dataRoot: o.dataRoot,
    provider: 'deepseek-official',
    model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
    resolveWorkerRoute: workerRouteResolver,
    onSessionRoute: onWorkerSessionRoute,
    gpuMutex,
    parentTurnStartedAtMs: (sid) => ledgerHooks.turnStartedAtMs(sid),
    allowedTools: policyBundle.subtaskAllowedTools,
  })
  disposables.add('hooks', () => subtaskTool.dispose(), 'subtaskTool')

  const fanoutTools = createFanoutTools(profiledTools, {
    ctx: ctx as unknown as { get(name: string): unknown },
    authority,
    ledger,
    workspace: o.workspace,
    dataRoot: o.dataRoot,
    provider: 'deepseek-official',
    model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
    resolveWorkerRoute: workerRouteResolver,
    onSessionRoute: onWorkerSessionRoute,
    arbiter,
    gpuMutex,
    allowedTools: policyBundle.subtaskAllowedTools,
    parentTurnStartedAtMs: (sid) => ledgerHooks.turnStartedAtMs(sid),
    isLocalBackend: isLocalModel,
  })
  fanoutToolsRef = fanoutTools
  disposables.add('hooks', () => fanoutTools.dispose(), 'fanoutTools')

  const l3Plugins = await loadManagedL3Plugins(tools, {
    dataRoot: o.dataRoot,
    workspace: o.workspace,
    authority,
    ...(metaAssets === undefined ? {} : { metaAssets }),
    onWarning: (msg) => console.error(`[prts] ${msg}`),
  })
  disposables.add('hooks', () => l3Plugins.dispose(), 'l3Plugins')

  const mcp = await attachManagedMcpServers({
    ctx,
    dataRoot: o.dataRoot,
    workspace: o.workspace,
    authority,
    onWarning: (msg) => console.error(`[prts] ${msg}`),
  })
  disposables.add('hooks', () => mcp.dispose(), 'mcpServers')

  const skillInjection = skills === undefined ? undefined : attachSkillInjection(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    {
      store: skills,
      taskForSession: (sid) => ledger.taskForSession(sid),
      ...(metaAssets === undefined ? {} : { excludeSkillIds: () => supersededSkillIdsFromMetaAssets(metaAssets) }),
    },
  )
  if (skillInjection !== undefined) disposables.add('hooks', () => skillInjection.dispose(), 'skillInjection')

  const metaAssetInjection = metaAssets === undefined || process.env.PRTS_META_ASSET_INJECT === 'off'
    ? undefined
    : attachMetaAssetInjection(
      ctx as unknown as {
        on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
      },
      {
        graph: metaAssets,
        ...(loadedPolicy.sourceAssetId === undefined ? {} : { activePolicyAssetId: loadedPolicy.sourceAssetId }),
        recentErrorTags: (sid) => stepCoord.recentErrorTagsFor(sid),
        taskForSession: (sid) => {
          const direct = ledger.taskForSession(sid)
          if (direct !== undefined) return direct
          const tid = explorationRunner?.taskIdForSession(sid)
          if (tid === undefined) return undefined
          try { return ledger.get(tid) } catch { return undefined }
        },
        ...(explorationRunner === undefined
          ? {}
          : {
              resolveBranchContext: (sid) => {
                const b = explorationRunner.branchForSession(sid)
                const tid = explorationRunner.taskIdForSession(sid)
                return b === undefined || tid === undefined ? undefined : { taskId: tid, branchId: b.branchId }
              },
            }),
      },
    )
  if (metaAssetInjection !== undefined) {
    disposables.add('hooks', () => metaAssetInjection.dispose(), 'metaAssetInjection')
  }

  const explorationTools = (
    explorationStore === undefined
    || explorationBlackboard === undefined
    || explorationRunner === undefined
  )
    ? undefined
    : createExplorationTools(profiledTools, {
        runner: explorationRunner,
        blackboard: explorationBlackboard,
        store: explorationStore,
        ledger,
        authority,
        workspace: o.workspace,
        ...(kb === undefined ? {} : { kb }),
        ctx: ctx as unknown as { get(name: string): unknown },
        dataRoot: o.dataRoot,
        provider: 'deepseek-official',
        model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
        resolveWorkerRoute: workerRouteResolver,
        onSessionRoute: onWorkerSessionRoute,
        ...(metaAssetInjection === undefined ? {} : { metaAssetInjection }),
      })
  if (explorationTools !== undefined) {
    disposables.add('hooks', () => explorationTools.dispose(), 'explorationTools')
  }

  const exploreBoardInjection = (
    explorationBlackboard === undefined
    || explorationRunner === undefined
  )
    ? undefined
    : attachExploreBoardInjection(
      ctx as unknown as {
        on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
      },
      {
        blackboard: explorationBlackboard,
        maxTokens: explorationPolicy.boardInjectMaxTokens,
        resolveRunForSession: (sid) => {
          const runId = explorationRunner.runIdForSession(sid)
          if (runId !== undefined) {
            const branch = explorationRunner.branchForSession(sid)
            return { runId, ...(branch === undefined ? {} : { branchId: branch.branchId }) }
          }
          const bound = ledger.taskForSession(sid)
          if (bound === undefined) return undefined
          const runs = explorationRunner.listRuns({ taskId: bound.id })
          const active = [...runs].reverse().find((r) => r.phase === 'scout' || r.phase === 'deep' || r.phase === 'converge')
          return active === undefined ? undefined : { runId: active.runId }
        },
      },
    )
  if (exploreBoardInjection !== undefined) {
    disposables.add('hooks', () => exploreBoardInjection.dispose(), 'exploreBoardInjection')
  }

  episodeRecorder = episodes === undefined || process.env.PRTS_EPISODES === 'off'
    ? undefined
    : attachEpisodeRecorder({
      ctx: ctx as unknown as { on(name: string, fn: (exec: unknown, next: () => unknown) => unknown): () => void },
      ...(events === undefined ? {} : { events }),
      store: episodes,
      modelProfileId: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
      privacyTier: resolveEpisodePrivacyTier(process.env.PRTS_EPISODE_PRIVACY_TIER),
      taskForSession: (sid) => {
        const direct = ledger.taskForSession(sid)
        if (direct !== undefined) return direct
        const tid = explorationRunner?.taskIdForSession(sid)
        if (tid === undefined) return undefined
        try { return ledger.get(tid) } catch { return undefined }
      },
      recordUnboundSignificantTurns: true,
      significantMinToolCalls: 3,
      priceForSession: (sid, u) => priceOf(u, routeControllerRef?.priceForSession(sid) ?? costPrice),
      getInjectedAssetIds: (sid) => metaAssetInjection?.injectedAssetIdsForSession(sid) ?? [],
    })
  if (episodeRecorder !== undefined) {
    disposables.add('hooks', () => episodeRecorder!.dispose(), 'episodeRecorder')
  }

  const detachSentinelGuard = metaAssets === undefined ? undefined : events?.on('agent/turn-stopping', () => {
    try {
      if (metaAssets.list({ phase: 'canary' }).length > 0) closureSentinel.evaluate()
    } catch { /* 守护失败不影响对话 */ }
  })
  disposables.add('hooks', detachSentinelGuard, 'detachSentinelGuard')

  const emotionInjection = emotion === undefined ? undefined : attachEmotionInjection(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    { store: emotion },
  )
  if (emotionInjection !== undefined) disposables.add('hooks', () => emotionInjection.dispose(), 'emotionInjection')

  intentTrigger = memory === undefined ? undefined : attachIntentTrigger(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    { store: memory },
  )
  if (intentTrigger !== undefined) disposables.add('hooks', () => intentTrigger!.dispose(), 'intentTrigger')

  const injectLimitRaw = Number(process.env.PRTS_MEMORY_INJECT_LIMIT ?? '5')
  const injectLimit = Number.isFinite(injectLimitRaw) && injectLimitRaw > 0 ? Math.floor(injectLimitRaw) : 5
  const factQuotaRaw = Number(
    process.env.PRTS_FACT_QUOTA ?? (process.env.PRTS_DISTILL_ON_EXIT === '0' ? '0' : '2'),
  )
  const factQuota = Number.isFinite(factQuotaRaw) && factQuotaRaw > 0 ? Math.floor(factQuotaRaw) : 0
  const intentTools = memory === undefined ? undefined : createIntentTools(tools, { store: memory })
  if (intentTools !== undefined) disposables.add('hooks', () => intentTools.dispose(), 'intentTools')

  registeredToolCount = [
    ...taskTools.names,
    ...(memoryTools?.names ?? []),
    ...(intentTools?.names ?? []),
    ...sessionTools.names,
    ...(webTools?.names ?? []),
    ...academicTools.names,
    ...(skillTools?.names ?? []),
    ...(kbTools?.names ?? []),
    ...artifactTools.names,
    ...docInspectTool.names,
    ...subtaskTool.names,
    ...fanoutTools.names,
    ...(explorationTools?.names ?? []),
  ].length

  const failureMention = emotion === undefined ? undefined : attachFailureMention(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    { emotion, ledger },
  )
  if (failureMention !== undefined) disposables.add('hooks', () => failureMention.dispose(), 'failureMention')

  const compactedSessions = new Set<string>()
  const memoryInjection = memory === undefined ? undefined : attachMemoryInjection(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    {
      store: memory,
      limit: injectLimit,
      factQuota,
      budget: { maxTokens: injectBudgetTokens },
      includeOwnSession: (sessionId: string) => compactedSessions.has(sessionId),
      ...cognitiveRecallOpts,
      obsQuota: 3,
      personaScopeForSession,
      ...(cognitiveRecall ? { includeCognitiveContext: true } : {}),
      ...(embedderResolver === undefined ? {} : { embedder: embedderResolver }),
      ...(reranker === undefined ? {} : { reranker }),
      ...(emotion === undefined ? {} : { onHits: createMemoryRecallSignal({ emotion }) }),
      excludeHitIds: (sid) => {
        const pro = stepCoord.proactiveIdsFor(sid)
        const t1 = tier1IncludedBySession.get(sid)
        if (pro === undefined || pro.size === 0) return t1
        if (t1 === undefined || t1.size === 0) return pro
        return new Set([...pro, ...t1])
      },
      onInjectedIds: (sid, ids) => { stepCoord.markMemoryIds(sid, ids) },
    },
  )
  if (memoryInjection !== undefined) disposables.add('hooks', () => memoryInjection.dispose(), 'memoryInjection')

  const sessionRecall = memory === undefined ? undefined : attachSessionRecall(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    {
      store: memory,
      ledger,
      excludeTaskId: (sid) => {
        const bound = ledger.taskForSession(sid)
        return bound !== undefined && bound.phase !== 'done' && bound.phase !== 'cancelled' ? bound.id : undefined
      },
    },
  )
  if (sessionRecall !== undefined) disposables.add('hooks', () => sessionRecall.dispose(), 'sessionRecall')

  const compactionRatio = resolveThresholdRatio(process.env.PRTS_COMPACT_RATIO)
  console.error(
    `[prts] 压缩阈值 ${compactionRatio.ratio === undefined ? '（配置不成立）' : String(compactionRatio.ratio)}`
    + ` 来源 ${
      compactionRatio.source === 'config' ? 'PRTS_COMPACT_RATIO'
        : compactionRatio.source === 'dsh-default' ? 'DSH 默认（未做 PRTS 决定）' : '非法配置'
    }`,
  )
  const compactionBudget = resolveCompactionBudget()
  for (const problem of compactionBudget.problems) console.error(`[prts] ${problem}`)
  console.error(`[prts] 压缩预算 maxTokens=${compactionBudget.maxTokens}`
    + ` headroom=窗口×${compactionBudget.headroomRatio.toFixed(4)}`
    + `${compactionBudget.headroomTokens === undefined ? '' : `（显式固定 ${compactionBudget.headroomTokens}）`}`
    + '（与 dsh-compaction-basic 同源：压力预算 = 窗口 − 输出预留 − 余量）')

  const lastCompactionDecision = new Map<string, string>()
  const extractedConstraintTurnCounts = new Map<string, number>()
  let budgetWarned = false
  const compactionPolicy = attachCompactionPolicy(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    {
      config: {
        thresholdRatio: compactionRatio.ratio ?? Number.NaN,
        outputReserve: compactionBudget.maxTokens,
        headroomForWindow: (window: number) => headroomForWindow(window, compactionBudget),
        ...(compactionBudget.headroomTokens === undefined ? {} : { safetyMargin: compactionBudget.headroomTokens }),
        enabled: process.env.PRTS_COMPACT_POLICY !== 'off',
      },
      measure: (agent) => {
        try {
          const meter = (ctx as unknown as { get(n: string): unknown }).get('tokenMeter') as
            { measure?: (s: unknown) => { totalTokens?: number } } | undefined
          const m = meter?.measure?.((agent as { session?: unknown } | undefined)?.session)
          return typeof m?.totalTokens === 'number' ? m.totalTokens : undefined
        } catch { return undefined }
      },
      resolveWindow: async (agent) => {
        try {
          const header = (agent as { session?: { requestHeader?: () => unknown } } | undefined)
            ?.session?.requestHeader?.() as { config?: { provider?: unknown; model?: unknown } } | undefined
          const provider = header?.config?.provider
          const model = header?.config?.model
          if (typeof provider !== 'string' || typeof model !== 'string') return undefined
          const llm = (ctx as unknown as { get(n: string): unknown }).get('llm') as
            { resolveModelInfo?: (p: string, m: string) => Promise<{ context?: { contextWindow?: number } }> } | undefined
          const info = await llm?.resolveModelInfo?.(provider, model)
          const w = info?.context?.contextWindow
          return typeof w === 'number' && w > 0 ? w : undefined
        } catch { return undefined }
      },
      record: (row) => {
        if (row.action === 'compact') {
          compactedSessions.add(row.sessionId)
          if (memory !== undefined && row.sessionId !== '') {
            try {
              const turns = memory.turnsForSession(row.sessionId, { limit: 200 })
              const prevCount = extractedConstraintTurnCounts.get(row.sessionId) ?? 0
              if (turns.length > prevCount) {
                extractSlideOutConstraints(memory, turns, { sessionId: row.sessionId })
                extractedConstraintTurnCounts.set(row.sessionId, turns.length)
              }
            } catch (error) {
              console.error(
                `[prts] pre-compaction constraint extraction failed: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              )
            }
          }
        }
        if (!budgetWarned && row.contextWindow !== undefined) {
          budgetWarned = true
          const warning = compactionBudgetWarning(row.contextWindow, compactionBudget)
          if (warning !== null) console.error(warning)
        }
        const key = `${row.action}${row.reason === undefined ? '' : `/${row.reason}`}`
        const previous = lastCompactionDecision.get(row.sessionId)
        if (previous === key) return
        lastCompactionDecision.set(row.sessionId, key)
        console.error(
          `[prts] 压缩决策 ${row.action}${row.reason === undefined ? '' : `/${row.reason}`}`
          + `${row.usedTokens === undefined ? '' : ` 已用 ${row.usedTokens}`}`
          + `${row.contextWindow === undefined ? '' : ` 窗口 ${row.contextWindow}`}`
          + `${row.sessionId === '' ? '' : ` 会话 ${row.sessionId}`}`,
        )
      },
    },
  )
  disposables.add('hooks', () => compactionPolicy.dispose(), 'compactionPolicy')

  const compactionSummaryBridge = memory === undefined ? undefined : attachCompactionSummaryBridge(
    ctx as unknown as { on(name: string, fn: (session: unknown, event: unknown) => void): () => void },
    {
      store: memory,
      onCompacted: (sid) => { if (sid !== '') compactedSessions.add(sid) },
    },
  )
  if (compactionSummaryBridge !== undefined) {
    disposables.add('hooks', () => compactionSummaryBridge.dispose(), 'compactionSummaryBridge')
  }

  const proactiveRecall = memory === undefined || proactiveMentions === undefined ? undefined : attachProactiveRecall(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    {
      store: memory,
      mentions: proactiveMentions,
      enabled: process.env.PRTS_PROACTIVE !== 'off',
      silenceBudget,
      ...(persona === undefined ? {} : { activePersona: (sid?: string) => (sid !== undefined ? sessionPersonaBindings.get(sid) : undefined) ?? persona.activePreset() }),
      usePersonaPace: (process.env.PRTS_PROACTIVE_PERSONA_PACE ?? '').toLowerCase() !== 'off',
      shouldYield: ({ sessionId, step }) => step > 0 && ledger.taskForSession(sessionId)?.phase === 'active',
      excludeMemoryIds: (sid) => stepCoord.memoryIdsFor(sid),
      onPickedMemoryId: (sid, id) => { stepCoord.markProactiveId(sid, id) },
    },
  )
  if (proactiveRecall !== undefined) disposables.add('hooks', () => proactiveRecall.dispose(), 'proactiveRecall')

  const reminderHoursRaw = Number(process.env.PRTS_TASK_REMINDER_HOURS ?? '2')
  const taskReminder = reminders === undefined || process.env.PRTS_TASK_REMINDER === 'off'
    ? undefined
    : attachTaskReminder(
      ctx as unknown as {
        on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
      },
      {
        ledger: { list: () => ledger.list() },
        store: reminders,
        excludeTaskId: (sid) => {
          const bound = ledger.taskForSession(sid)
          return bound !== undefined && bound.phase !== 'done' && bound.phase !== 'cancelled' ? bound.id : undefined
        },
        ...(Number.isFinite(reminderHoursRaw) && reminderHoursRaw >= 0
          ? { staleAfterMs: reminderHoursRaw * 3_600_000 }
          : {}),
      },
    )
  if (taskReminder !== undefined) disposables.add('hooks', () => taskReminder.dispose(), 'taskReminder')

  const taskWorkbench = process.env.PRTS_TASK_WORKBENCH === 'off'
    ? undefined
    : attachTaskWorkbenchInjection(
      ctx as unknown as {
        on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
      },
      {
        ledger,
        workspace: o.workspace,
        maxEntries: policyBundle.workbenchMaxEntries,
        ...(policyBundle.verifyOutputKeysBeforeEvidence === true ? { verifyOutputKeysBeforeEvidence: true } : {}),
        explorationTriggerMode: explorationPolicy.triggerMode,
        hasExplorationTools: explorationTools !== undefined,
        isSubagentSession: (sid) => authority.isSubagentSession(sid),
        ...(explorationRunner === undefined
          ? {}
          : {
              hasActiveExplorationRun: (tid) => explorationRunner
                .listRuns({ taskId: tid })
                .some((r) => r.phase === 'scout' || r.phase === 'deep' || r.phase === 'converge'),
            }),
        isStuckSession: (sid) => authority.auditLog
          .query({ kinds: ['tool.loop.suspected'], limit: 50 })
          .some((e) => e.event.kind === 'tool.loop.suspected' && e.event.sessionId === sid),
      },
    )
  if (taskWorkbench !== undefined) disposables.add('hooks', () => taskWorkbench.dispose(), 'taskWorkbench')

  const loopHint = process.env.PRTS_LOOP_HINT === 'off'
    ? undefined
    : attachLoopHintInjection(
      ctx as unknown as {
        on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
      },
      { consumeHint: (sid) => ledgerHooks.consumeLoopHint(sid) },
    )
  if (loopHint !== undefined) disposables.add('hooks', () => loopHint.dispose(), 'loopHint')

  const hybridRouter = createHybridRouter({
    config: {
      ...resolveHybridRouteConfig({
        ...(policyBundle.hybridEscalation === undefined ? {} : { policy: policyBundle.hybridEscalation }),
        defaultEnabled: isLocalModel,
      }),
      localModel: routeEndpoints.localModel,
      cloudModel: routeEndpoints.cloudModel,
    },
    ...(cost === undefined ? {} : { cost }),
    arbiter,
    hasCloudKey: () => getCloudApiKey() !== undefined,
  })
  const routeController = attachRouteController({
    endpoints: routeEndpoints,
    hybridRouter,
    hasCloudKey: () => getCloudApiKey() !== undefined,
    taskForSession: (sid) => ledger.taskForSession(sid),
    getAgent: (sid) => {
      try {
        const agents = ctx.get('agents') as { get?(id: string): unknown } | undefined
        return agents?.get?.(sid) as Parameters<RouteController['setMode']>[2]
      } catch {
        return undefined
      }
    },
    onRouteNotice: (sid, notice) => {
      console.error(`[prts] ${notice}`)
      ownerUiReceipts.enqueue(sid, notice)
    },
    ...(events === undefined ? {} : { events }),
    ctx: ctx as unknown as { on(name: string, fn: (...args: unknown[]) => void): () => void },
  })
  routeControllerRef = routeController
  disposables.add('hooks', () => routeController.dispose(), 'routeController')

  const { evolutionScheduler, runEvolutionReflect, runL3Draft } = setupEvolutionRuntime({
    dataRoot: o.dataRoot,
    metaAssets,
    episodes,
    explorationStore,
    ...(events === undefined ? {} : { events }),
    gpuMutex,
    arbiter,
    ...(cost === undefined ? {} : { cost }),
    endpoints: routeEndpoints,
    getCloudApiKey,
    hasActiveBackgroundWork: () =>
      backgroundActors.hasActiveWork() || (explorationRunner?.hasActiveRun() ?? false),
    disposables,
  })

  const deferLocalColdStartProbe = isLocalModel && !startupProbe.skipped && !startupProbe.ok
  const memorySchedulerSetup = setupMemoryScheduler({
    memory,
    emotion,
    gpuMutex,
    arbiter,
    events,
    retrieval,
    meterGeneration,
    disposables,
    deferStartupProbe: deferLocalColdStartProbe,
    resolveSessionPersonaScope: personaScopeForSession,
  })
  const memoryScheduler = memorySchedulerSetup.scheduler

  if (deferLocalColdStartProbe) {
    const delayedReprobe = attachDelayedModelReprobe({
      initialStatus: startupProbe,
      probe: modelProbe,
      maxDurationMs: process.env.PRTS_LOCAL_BACKEND_STARTING === '1' ? 180_000 : 60_000,
      onReady: (st) => {
        const ctxNote = st.maxContext !== undefined ? `, n_ctx=${st.maxContext}` : ''
        console.error(`[prts] 本地模型后端延迟重探活已就绪（${st.baseUrl ?? 'local'}${ctxNote}）`)
        const windowClamp = clampContextWindow(Number(process.env.DSH_CONTEXT_WINDOW ?? '1000000'), st)
        if (windowClamp.note !== null) {
          console.error(windowClamp.note)
          process.env.DSH_CONTEXT_WINDOW = String(windowClamp.window)
        }
        memorySchedulerSetup.invalidateProbe()
        memorySchedulerSetup.runStartupProbe()
        void memoryScheduler?.runOnce()
      },
    })
    disposables.add('schedulers', () => delayedReprobe.dispose(), 'delayedModelReprobe')
  }

  // 运行期模型后端独立心跳：仅监控本地/自定义 DEEPSEEK_BASE_URL（官方端点纯 no-op）；
  // 连续失败达到阈值时发 up→down 跃迁事件，绝不在空闲期自动 spawn 抢显存。
  const modelBackendHeartbeat = attachModelBackendHeartbeat({
    initialStatus: startupProbe,
    probe: modelProbe,
  })
  const offHeartbeatSync = modelBackendHeartbeat.onTransition((ev) => {
    if (ev.from === 'down' && ev.to === 'up') {
      const windowClamp = clampContextWindow(Number(process.env.DSH_CONTEXT_WINDOW ?? '1000000'), ev.status)
      if (windowClamp.note !== null) {
        console.error(windowClamp.note)
        process.env.DSH_CONTEXT_WINDOW = String(windowClamp.window)
      }
      memorySchedulerSetup.invalidateProbe()
    }
  })
  disposables.add('schedulers', () => {
    offHeartbeatSync()
    modelBackendHeartbeat.dispose()
  }, 'modelBackendHeartbeat')

  const clockRegisteredTools = new Set<string>([
    ...taskTools.names,
    ...(memoryTools?.names ?? []),
    ...sessionTools.names,
    ...(intentTools?.names ?? []),
    ...(skillTools?.names ?? []),
    ...(webTools?.names ?? []),
    ...academicTools.names,
  ])
  const clock = wireWakeClock({
    ctx,
    workspace: o.workspace,
    memory,
    ledger,
    authority,
    emotion,
    proactiveMentions,
    cost,
    costGateConfig,
    arbiter,
    gpuMutex,
    silenceBudget,
    clockRegisteredTools,
    disposables,
  })

  const spillWiring = attachSpill(
    ctx as unknown as {
      on(name: string, fn: (exec: unknown, result: unknown, next: () => unknown) => unknown): () => void
    },
    {
      dataRoot: o.dataRoot,
      root: spillRoot,
      protectedRoots: authority.protectedRootPaths(),
      workspaceRoots: authority.workspaceRootPaths(),
      warn: (message: string) => console.warn(message),
    },
  )
  disposables.add('hooks', () => spillWiring.dispose(), 'spillWiring')

  const emotionSignals = emotion === undefined ? undefined : createEmotionSignals({ store: emotion })
  const detachErrorReporter = attachErrorReporter(ctx, emotionSignals === undefined
    ? {}
    : { onReport: (entry) => emotionSignals.onError(entry) })
  disposables.add('hooks', detachErrorReporter, 'detachErrorReporter')

  const turnStopBus = events as unknown as
    { on(name: string, fn: (payload: unknown) => void): () => void } | undefined
  const detachTurnStop = emotionSignals === undefined || turnStopBus === undefined
    ? undefined
    : turnStopBus.on('agent/turn-stopping', (payload) => {
      const p = payload as { turn?: unknown }
      emotionSignals.onTurnStopping({ turn: typeof p.turn === 'number' ? p.turn : -1 })
    })
  disposables.add('hooks', detachTurnStop, 'detachTurnStop')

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

  async function distillSessionCards(sessionId: string): Promise<SessionDistillRow | undefined> {
    if (process.env.PRTS_DISTILL_ON_EXIT === '0' || memory === undefined) return undefined
    const timeoutMs = Number(process.env.PRTS_DISTILL_TIMEOUT_MS ?? '30000')
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000
    let gpuRelease: (() => void) | undefined
    if (gpuMutex.enabled) {
      const waitCtrl = new AbortController()
      const waitTimer = setTimeout(() => waitCtrl.abort(new Error('distillSessionCards: gpu wait timeout')), effectiveTimeoutMs)
      try {
        gpuRelease = await gpuMutex.acquireBackground('session-distill', waitCtrl.signal)
      } finally {
        clearTimeout(waitTimer)
      }
    }
    try {
      const target = resolveConsolidateOpenAiTarget(process.env)
      const generator = new OpenAIGenerator({
        baseUrl: target.baseUrl,
        model: target.model ?? 'qwen4-35b-a3b',
        timeoutMs: effectiveTimeoutMs,
        maxTokens: 640,
      })
      return await distillSessionOnEnd(memory, sessionId, { generator })
    } finally {
      gpuRelease?.()
    }
  }

  return {
    ctx,
    ledger,
    authority,
    approvalBridge,
    egressFirewall,
    memory,
    distillSessionCards,
    persona,
    bindSessionPersona,
    personaForSession,
    skills,
    emotion,
    kb,
    dbPath,
    toolNames: [
      ...taskTools.names,
      ...(memoryTools?.names ?? []),
      ...(intentTools?.names ?? []),
      ...sessionTools.names,
      ...(webTools?.names ?? []),
      ...academicTools.names,
      ...(skillTools?.names ?? []),
      ...(kbTools?.names ?? []),
      ...artifactTools.names,
      ...docInspectTool.names,
      ...subtaskTool.names,
      ...fanoutTools.names,
      ...(explorationTools?.names ?? []),
    ],
    pluginToolNames: l3Plugins.names,
    mcp,
    mcpToolNames: mcp.toolNames(),
    draftTaskForSession: (sessionId: string) => taskTools.draftTaskForSession(sessionId),
    memoryScheduler,
    hybridRouter,
    routeController,
    evolutionScheduler,
    runEvolutionReflect,
    runL3Draft,
    clock,
    cost,
    costCap: costGateConfig,
    arbiter,
    gpuMutex,
    silenceBudget,
    priestessNotes,
    metaAssets,
    policyBundle,
    episodes,
    metaAssetInjection,
    episodeRecorder,
    devices,
    voiceBridge,
    closureSentinel,
    backgroundActors,
    explorationStore,
    explorationBlackboard,
    explorationRunner,
    ownerUiReceipts,
    consumeLoopAbortNotice: (sessionId: string): string | undefined => {
      const msg = lastLoopAbortNoticeBySession.get(sessionId)
      if (msg !== undefined) lastLoopAbortNoticeBySession.delete(sessionId)
      return msg
    },
    probeModelBackend: modelProbe,
    modelBackendHealth: modelBackendHeartbeat,
    sandboxBackend: backend,
    sandboxModeFor: (session: unknown) => resolveSandboxMode(ctx, session),
    dispose: () => disposables.dispose(),
  }
}
