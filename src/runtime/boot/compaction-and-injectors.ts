/**
 * Wave 4 · 下游上下文注入器、回合记录器与压缩策略装配（自 `src/runtime/start.ts` 抽出，零 Cordis/DSH）：
 *
 * 严格保持 `agent/pre-step` 下游注入器挂载顺序：
 * `skillInjection` → `metaAssetInjection` →（回调挂载 `explorationTools`）→ `exploreBoardInjection`
 * → `episodeRecorder` / `sentinelGuard` → `emotionInjection` → `intentTrigger` →（回调挂载 `intentTools`）
 * → `failureMention` → `memoryInjection` → `sessionRecall` → `compactionPolicy` / `compactionSummaryBridge`
 * → `proactiveRecall` → `taskReminder` → `taskWorkbench` → `loopHint`。
 */
import type { Authority } from '../../authority/index.ts'
import { priceOf, type PriceTable } from '../../cost/index.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import {
  attachExploreBoardInjection,
  type ExplorationBlackboard,
  type ExplorationRunner,
} from '../../exploration/index.ts'
import type { Ledger } from '../../ledger/index.ts'
import {
  extractSlideOutConstraints,
  type MemoryStore,
  type PersonaScope,
} from '../../memory/index.ts'
import type { PersonaStore } from '../../persona/index.ts'
import type { ProactiveStore, SilenceBudget } from '../../proactive/index.ts'
import type { ReminderStore } from '../../reminders/index.ts'
import type {
  loadActivePolicyBundle,
  MetaAssetGraph,
  PolicyBundle,
  resolveExplorationPolicy,
  SkillStore,
} from '../../skills/index.ts'
import type { ClosureSentinel } from '../closure-sentinel.ts'
import {
  compactionBudgetWarning,
  headroomForWindow,
  resolveCompactionBudget,
} from '../compaction-budget.ts'
import { attachCompactionPolicy } from '../compaction-policy-attach.ts'
import { resolveThresholdRatio } from '../compaction-policy.ts'
import { attachCompactionSummaryBridge } from '../compaction-summary-bridge.ts'
import { attachEmotionInjection } from '../emotion-inject.ts'
import { attachFailureMention, createMemoryRecallSignal } from '../emotion-memory.ts'
import {
  attachEpisodeRecorder,
  resolveEpisodePrivacyTier,
  type EpisodeRecorder,
  type EpisodeStore,
} from '../episode-recorder.ts'
import { attachIntentTrigger } from '../intent-trigger.ts'
import type { LedgerHooks } from '../ledger-wiring.ts'
import { attachLoopHintInjection } from '../loop-hint-inject.ts'
import { attachMemoryInjection } from '../memory-inject.ts'
import { attachMetaAssetInjection, type MetaAssetInjection } from '../meta-asset-inject.ts'
import { attachProactiveRecall } from '../proactive-recall.ts'
import type { RouteController } from '../route-controller.ts'
import { attachSessionRecall } from '../session-recall.ts'
import { attachSkillInjection } from '../skill-inject.ts'
import { supersededSkillIdsFromMetaAssets } from '../skill-meta-bridge.ts'
import type { StepCoordinator } from '../step-coordination.ts'
import { attachTaskReminder } from '../task-reminder.ts'
import { attachTaskWorkbenchInjection } from '../task-workbench-inject.ts'
import type { DisposeRegistry } from './disposables.ts'
import type { RuntimeHostSeam } from './host-seam.ts'
import type { MemoryRetrievalSetup } from './memory-runtime.ts'

export interface WireCompactionAndInjectorsInput {
  host: RuntimeHostSeam
  workspace: string
  ledger: Ledger
  authority: Authority
  memory?: MemoryStore
  skills?: SkillStore
  emotion?: EmotionStore
  persona?: PersonaStore
  proactiveMentions?: ProactiveStore
  reminders?: ReminderStore
  metaAssets?: MetaAssetGraph
  loadedPolicy: ReturnType<typeof loadActivePolicyBundle>
  policyBundle: PolicyBundle
  explorationPolicy: ReturnType<typeof resolveExplorationPolicy>
  explorationBlackboard?: ExplorationBlackboard
  explorationRunner?: ExplorationRunner
  episodes?: EpisodeStore
  silenceBudget: SilenceBudget
  closureSentinel: ClosureSentinel
  stepCoord: StepCoordinator
  tier1IncludedBySession: ReadonlyMap<string, Set<string>>
  injectBudgetTokens: number
  retrieval: MemoryRetrievalSetup
  costPrice: PriceTable
  ledgerHooks: LedgerHooks
  personaForSession: (sid: string) => string | undefined
  personaScopeForSession: (sid: string) => PersonaScope
  getRouteController: () => RouteController | undefined
  onMetaAssetReady: (metaAssetInjection: MetaAssetInjection | undefined) => readonly string[]
  onIntentReady: () => readonly string[]
  disposables: DisposeRegistry
}

export interface CompactionAndInjectorsResult {
  metaAssetInjection?: MetaAssetInjection
  episodeRecorder?: EpisodeRecorder
  intentTrigger?: ReturnType<typeof attachIntentTrigger>
  explorationToolNames: readonly string[]
  intentToolNames: readonly string[]
}

export function wireCompactionAndInjectors(
  input: WireCompactionAndInjectorsInput,
): CompactionAndInjectorsResult {
  const {
    host,
    workspace,
    ledger,
    authority,
    memory,
    skills,
    emotion,
    persona,
    proactiveMentions,
    reminders,
    metaAssets,
    loadedPolicy,
    policyBundle,
    explorationPolicy,
    explorationBlackboard,
    explorationRunner,
    episodes,
    silenceBudget,
    closureSentinel,
    stepCoord,
    tier1IncludedBySession,
    injectBudgetTokens,
    retrieval,
    costPrice,
    ledgerHooks,
    personaForSession,
    personaScopeForSession,
    getRouteController,
    onMetaAssetReady,
    onIntentReady,
    disposables,
  } = input

  const skillInjection = skills === undefined ? undefined : attachSkillInjection(
    host.hooks,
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
      host.hooks,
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

  const explorationToolNames = onMetaAssetReady(metaAssetInjection)

  const exploreBoardInjection = (
    explorationBlackboard === undefined
    || explorationRunner === undefined
  )
    ? undefined
    : attachExploreBoardInjection(
      host.hooks,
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

  const episodeRecorder = episodes === undefined || process.env.PRTS_EPISODES === 'off'
    ? undefined
    : attachEpisodeRecorder({
      ctx: host.hooks,
      ...(host.events === undefined ? {} : { events: host.events }),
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
      priceForSession: (sid, u) => priceOf(u, getRouteController()?.priceForSession(sid) ?? costPrice),
      getInjectedAssetIds: (sid) => metaAssetInjection?.injectedAssetIdsForSession(sid) ?? [],
    })
  if (episodeRecorder !== undefined) {
    disposables.add('hooks', () => episodeRecorder.dispose(), 'episodeRecorder')
  }

  const detachSentinelGuard = metaAssets === undefined ? undefined : host.events?.on('agent/turn-stopping', () => {
    try {
      if (metaAssets.list({ phase: 'canary' }).length > 0) closureSentinel.evaluate()
    } catch { /* 守护失败不影响对话 */ }
  })
  disposables.add('hooks', detachSentinelGuard, 'detachSentinelGuard')

  const emotionInjection = emotion === undefined ? undefined : attachEmotionInjection(host.hooks, { store: emotion })
  if (emotionInjection !== undefined) disposables.add('hooks', () => emotionInjection.dispose(), 'emotionInjection')

  const intentTrigger = memory === undefined ? undefined : attachIntentTrigger(host.hooks, { store: memory })
  if (intentTrigger !== undefined) disposables.add('hooks', () => intentTrigger.dispose(), 'intentTrigger')

  const injectLimitRaw = Number(process.env.PRTS_MEMORY_INJECT_LIMIT ?? '5')
  const injectLimit = Number.isFinite(injectLimitRaw) && injectLimitRaw > 0 ? Math.floor(injectLimitRaw) : 5
  const factQuotaRaw = Number(
    process.env.PRTS_FACT_QUOTA ?? (process.env.PRTS_DISTILL_ON_EXIT === '0' ? '0' : '2'),
  )
  const factQuota = Number.isFinite(factQuotaRaw) && factQuotaRaw > 0 ? Math.floor(factQuotaRaw) : 0
  const intentToolNames = onIntentReady()

  const failureMention = emotion === undefined ? undefined : attachFailureMention(host.hooks, { emotion, ledger })
  if (failureMention !== undefined) disposables.add('hooks', () => failureMention.dispose(), 'failureMention')

  const compactedSessions = new Set<string>()
  const { embedderResolver, reranker, cognitiveRecall, cognitiveRecallOpts } = retrieval
  const memoryInjection = memory === undefined ? undefined : attachMemoryInjection(
    host.hooks,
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
    host.hooks,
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
    host.hooks,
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
          const meter = host.services.get('tokenMeter') as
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
          const llm = host.services.get('llm') as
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
    host.hooks,
    {
      store: memory,
      onCompacted: (sid) => { if (sid !== '') compactedSessions.add(sid) },
    },
  )
  if (compactionSummaryBridge !== undefined) {
    disposables.add('hooks', () => compactionSummaryBridge.dispose(), 'compactionSummaryBridge')
  }

  const proactiveRecall = memory === undefined || proactiveMentions === undefined ? undefined : attachProactiveRecall(
    host.hooks,
    {
      store: memory,
      mentions: proactiveMentions,
      enabled: process.env.PRTS_PROACTIVE !== 'off',
      silenceBudget,
      ...(persona === undefined ? {} : { activePersona: (sid?: string) => (sid !== undefined ? personaForSession(sid) : undefined) ?? persona.activePreset() }),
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
      host.hooks,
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
      host.hooks,
      {
        ledger,
        workspace,
        maxEntries: policyBundle.workbenchMaxEntries,
        ...(policyBundle.verifyOutputKeysBeforeEvidence === true ? { verifyOutputKeysBeforeEvidence: true } : {}),
        explorationTriggerMode: explorationPolicy.triggerMode,
        hasExplorationTools: explorationToolNames.length > 0,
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
      host.hooks,
      { consumeHint: (sid) => ledgerHooks.consumeLoopHint(sid) },
    )
  if (loopHint !== undefined) disposables.add('hooks', () => loopHint.dispose(), 'loopHint')

  return {
    ...(metaAssetInjection === undefined ? {} : { metaAssetInjection }),
    ...(episodeRecorder === undefined ? {} : { episodeRecorder }),
    ...(intentTrigger === undefined ? {} : { intentTrigger }),
    explorationToolNames,
    intentToolNames,
  }
}
