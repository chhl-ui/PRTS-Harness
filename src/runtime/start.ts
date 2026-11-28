/** 运行时组装：boot('prts', configPath, patches, prepare) + 最小 credentials 服务 + K2a 守卫接线。 */
import { mkdirSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import type { Context } from '@deepseek-ai/cordis'
import { attachErrorReporter } from './error-report.ts'
import { createEmotionSignals } from './emotion-signals.ts'
import { AppContainerSandboxProvider, appContainerProfileName } from '../sandbox/provider.ts'
import { ensureWorkspaceWriteOwner, prematerializeLocalWriteGrant, protectSubpathLocal, protectSubpathAppContainer } from '../sandbox/workspace-acl.ts'
import { readIsolationWarning } from '../sandbox/backend-warning.ts'
import { deriveAppContainerSid } from '../sandbox/appcontainer.ts'
import { DEFAULT_READ_ONLY_SUBPATHS } from '../authority/index.ts'
import { createStepAllocator, createTaskTools } from './task-tools.ts'
import {
  attachAuthorityGuard, resolveSandboxMode,
  type ApprovalBridge, type PendingApproval,
} from './authority-wiring.ts'
import { createEgressFirewall, type EgressFirewall } from './egress-firewall.ts'
import { attachLedgerHooks } from './ledger-wiring.ts'
export type { ApprovalBridge, PendingApproval } from './authority-wiring.ts'
import { createMemoryTools } from './memory-tools.ts'
import { createSessionTools } from './session-tools.ts'
import { registerWebSearch } from './web-search.ts'
import { createWebTools } from './web-tools.ts'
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
import { attachEmotionInjection } from './emotion-inject.ts'
import { attachSessionRecall } from './session-recall.ts'
import { attachProactiveRecall } from './proactive-recall.ts'
import { attachTaskReminder } from './task-reminder.ts'
import { attachTaskWorkbenchInjection } from './task-workbench-inject.ts'
import { attachLoopHintInjection } from './loop-hint-inject.ts'
import { createSubtaskTool } from './subtask.ts'
import { createBackgroundActorPool, type BackgroundActorPool } from './background-actors.ts'
import {
  attachExploreBoardInjection,
  createExplorationBlackboard,
  createExplorationRunner,
  createExplorationTools,
  ExplorationStore,
  type ExplorationBlackboard,
  type ExplorationRunner,
} from '../exploration/index.ts'
import { priceOf } from '../cost/index.ts'
import {
  attachForegroundGpuLock, createLocalGpuMutex, resolveLocalGpuBackgroundSlots, shouldEnableLocalGpuMutex,
  type LocalGpuMutex,
} from './gpu-mutex.ts'
import {
  attachOwnerUiSync, createOwnerUiReceiptQueue,
  type OwnerUiReceiptQueue, type OwnerUiSyncContext,
} from './owner-ui-sync.ts'
import { resolveTokenBudget } from './token-budget.ts'
import {
  resolveCompactionBudget, compactionBudgetWarning, headroomForWindow,
} from './compaction-budget.ts'
import { attachCompactionPolicy } from './compaction-policy-attach.ts'
import { attachCompactionSummaryBridge } from './compaction-summary-bridge.ts'
import { resolveThresholdRatio } from './compaction-policy.ts'
import {
  attachMemoryScheduler, createOllamaProbe, parseFactsLimit, parseRulesMaxTurns,
  probeConsolidateBackend, resolveConsolidateOpenAiTarget, resolveSummaryOpenAiTarget,
  type MemoryScheduler,
} from './memory-scheduler.ts'
import {
  attachWakeClock, createDueCollector, parseDailyCap, parseMinGapMs, parseSilentLimit, resolveClockStaleMs,
  type WakeClock, type WakeReason,
} from './wake-clock.ts'
import { applyClockToolPolicy, clockPromptGuidance, clockToolPolicy, createClockToolState } from './clock-tools.ts'
import { createAbsenceSignal } from './emotion-absence.ts'
import { createMemoryRecallSignal, attachFailureMention } from './emotion-memory.ts'
import { Authority } from '../authority/index.ts'
import { AuditLog } from '../audit/index.ts'
import {
  openProactiveStore, createSilenceBudget, resolveSilenceBudgetConfig,
  openPriestessNoteStore,
  type PriestessNoteStore, type ProactiveStore, type SilenceBudget,
} from '../proactive/index.ts'
import { openReminderStore, type ReminderStore } from '../reminders/index.ts'
import {
  openCostStore, consolidationPriceFromEnv, priceFromEnv, resolveActiveModelPrice, withGenerationCost,
  createCostArbiter, resolveArbiterConfigFromEnv,
  type CostArbiter, type CostStore,
} from '../cost/index.ts'
import { checkCostGate, resolveCostCap, type CostCapConfig } from '../cost/gate.ts'
import { clampContextWindow, probeModelBackend, startupProbeWarning, type ModelBackendStatus } from './model-probe.ts'
import { readProfileIfPresent } from './model-profile.ts'
import { installAnthropicSseCompat, isLocalLoopbackBaseUrl, type LocalThinkingPolicy } from './anthropic-sse-compat.ts'
import { Ledger } from '../ledger/index.ts'
import type { TaskId } from '../ledger/index.ts'
import { openCoreDb } from '../core/init.ts'
import { assertStartupSafe } from '../core/startup-check.ts'
import { extractSlideOutConstraints, MemoryStore, OllamaEmbedder, OpenAiCompatibleEmbedder, OllamaGenerator, OpenAIGenerator, distillSessionOnEnd, resolveEmbedGpuLayers, resolveFactMinImportance } from '../memory/index.ts'
import type { SessionDistillRow, TextGenerator } from '../memory/index.ts'
import { loadActivePolicyBundle, MetaAssetGraph, resolveExplorationPolicy, SkillStore, type PolicyBundle } from '../skills/index.ts'
import { PersonaStore } from '../persona/index.ts'
import { EmotionStore } from '../emotion/index.ts'
import { KbStore } from '../kb/index.ts'
import { PythonReranker } from '../memory/rerank.ts'
import { attachSpill, resolveSpillRoot } from '../spill/wiring.ts'
import { attachPersonaSection } from './persona-section.ts'
import { createDeviceTwinRegistry, type DeviceTwinRegistry } from '../devices/index.ts'
import { createVoiceBridge, type VoiceBridge } from './voice-bridge.ts'
import { createClosureSentinel, type ClosureSentinel } from './closure-sentinel.ts'
import { priceOf as episodePriceOf } from '../cost/index.ts'
import { attachEpisodeRecorder, EpisodeStore, resolveEpisodePrivacyTier, type EpisodeRecorder } from './episode-recorder.ts'
import { attachEvolutionScheduler, type EvolutionScheduler } from './evolution-scheduler.ts'
import { createHybridRouter, resolveHybridRouteConfig, type HybridRouter } from './hybrid-router.ts'
import { attachMetaAssetInjection, enforceSentinelCanaryRollback, type MetaAssetInjection } from './meta-asset-inject.ts'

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
   * 会污染同进程并行跑的其它用例（`node --test` 共享 process.env），
   * 曾导致一次不可重现的失败。
   */
  memoryDbPath?: string
  /**
   * 测试注入点：替换 workspace-acl 的三步实现（默认真执行 icacls/PowerShell）。
   * 失败注入用于验证「protect 抛错 → 启动拒绝」的 fail-closed 接线。
   */
  aclOps?: {
    ensureWO?: typeof ensureWorkspaceWriteOwner
    prematerializeLocal?: typeof prematerializeLocalWriteGrant
    protectLocal?: typeof protectSubpathLocal
    protectAC?: typeof protectSubpathAppContainer
  }
}

const createAppReady = () => {
  let ready = false
  const listeners = new Set<() => void>()
  return {
    service: {
      onReady(listener: () => void) {
        if (ready) { listener(); return () => {} }
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    commit() {
      if (ready) return
      ready = true
      for (const l of listeners) l()
      listeners.clear()
    },
  }
}

/**
 * boot 失败时把 `cause.errors` 里的插件明细挪到顶层 message。
 *
 * 为什么需要：DSH 抛的顶层错误只有一句 `1 required plugin did not activate`——用户
 * 看到这句只知道「有插件没起来」，不知道改 config 的哪一行。而真正的明细就在
 * `cause.errors`（`AggregateError`）里，逐条带包名与失败原因：
 *
 * ```
 * Failed plugins (1):
 *   include (required)
 *     Package: cordis:i
 * ```
 *
 * 只在 `cause.errors` 非空时包装；其他错误原样抛出，不改变既有错误类型与调用方判断。
 */
async function bootWithDiagnostics<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    const items = (err as { cause?: { errors?: unknown[] } }).cause?.errors
    if (!Array.isArray(items) || items.length === 0) throw err
    const lines = items.slice(0, 5).map((x) => {
      const msg = String((x as { message?: unknown })?.message ?? x)
      return `  - ${msg.split('\n')[0]}`
    })
    const more = items.length > 5 ? `\n  …另有 ${items.length - 5} 条` : ''
    const wrapped = new Error(`${err.message}\n失败插件（${items.length}）：\n${lines.join('\n')}${more}`)
    ;(wrapped as { cause?: unknown }).cause = err
    throw wrapped
  }
}

/**
 * config 里声明了、但模块解析不到的插件。
 *
 * 为什么需要：DSH 对「插件 resolve 失败」是**静默的**——写错一个包名，系统照常启动，
 * 只有依赖它的下游插件打一行 `pending`。功能安静地缺失，而配置里看不出来。
 * （2026-11-05 实测：`dsh-token-meter` 写成不存在的包名，启动零报错。）
 *
 * 默认只警告不阻断：`require.resolve` 对某些只导出 ESM 的包可能误报，
 * 「误报导致起不来」比「少一个功能」更糟。`PRTS_STRICT_PLUGINS=1` 才升级为失败。
 */
function unrunnablePlugins(configPath: string): string[] {
  let text: string
  try {
    text = readFileSync(resolve(configPath), 'utf8')
  } catch {
    return [] // 读不到就交给 boot 报错，不在这里抢先
  }
  const names = [...text.matchAll(/^\s*name:\s*'([^']+)'/gm)].map((m) => m[1])
  const req = createRequire(pathToFileURL(resolve(configPath)))
  const missing: string[] = []
  for (const name of names) {
    try {
      req.resolve(name)
    } catch {
      missing.push(name)
    }
  }
  return missing
}

export async function startRuntime(o: StartRuntimeOptions): Promise<{
  /** 记忆库句柄（打不开时为 undefined）。 */
  memory?: MemoryStore
  /** T1-a 会话结束自动蒸馏（`PRTS_DISTILL_ON_EXIT=0` 或记忆库不可用时返回 undefined）。 */
  distillSessionCards(sessionId: string): Promise<SessionDistillRow | undefined>
  /** 外部文献库句柄（T2-a；打不开时为 undefined，模型侧 KB 工具随之缺席）。 */
  kb?: KbStore
  /** 人格、技能、情绪库共享单句柄（打不开或链断时为 undefined）。 */
  persona?: PersonaStore
  skills?: SkillStore
  emotion?: EmotionStore
  /** Authority/Ledger 共用的 core.sqlite 路径。 */
  dbPath: string
  ctx: Context
  ledger: Ledger
  authority: Authority
  approvalBridge: ApprovalBridge
  /** 出境凭据防火墙（E6 / ADR-15 / P2-d）。 */
  egressFirewall: EgressFirewall
  /** 本次实际注册的 prts_task_* 工具名（注册回执，不是手写常量）。 */
  toolNames: readonly string[]
  /** 本会话最近一次模型创建的 draft；进程内易失提示，不是账本事实。 */
  draftTaskForSession(sessionId: string): TaskId | undefined
  /** 后台巩固调度器（`PRTS_CONSOLIDATE=off` 或记忆库不可用时为 undefined）。 */
  memoryScheduler?: MemoryScheduler
  /** Stage 3：受控混合本地/云端路由（月度硬上限 $5.00）。 */
  hybridRouter: HybridRouter
  /** Stage 3：空闲后台进化调度器（`PRTS_EVOLVE_SCHEDULER=on` 时启用）。 */
  evolutionScheduler?: EvolutionScheduler
  /** §G2 ① 时钟（`PRTS_CLOCK=off` 或记忆库不可用时为 undefined）。 */
  clock?: WakeClock
  /** V1-16 费用库句柄（打不开时为 undefined；`/cost` 与费用闸门据此工作）。 */
  cost?: CostStore
  /** V1-16 费用闸门配置（`PRTS_COST_CAP_USD` / `PRTS_COST_SINCE` 的解析结果）。 */
  costCap: CostCapConfig
  /** 五路预算分桶仲裁器（ADR-22 / P1-f）。 */
  arbiter: CostArbiter
  /** 本机单卡 GPU 硬互斥锁（ADR-22 / P1-f）。 */
  gpuMutex: LocalGpuMutex
  /** 统一沉默预算（ADR-09 / P1-f）。 */
  silenceBudget: SilenceBudget
  /** P3-a 普瑞赛斯留言引擎（方案 A）。 */
  priestessNotes?: PriestessNoteStore
  /** P3-b 跨领域方法论与演进资产图谱。 */
  metaAssets?: MetaAssetGraph
  /** L2 软配置编排载体（经 L0 边界校验裁剪生效）。 */
  policyBundle: PolicyBundle
  /** RSI Stage 1：黑匣子库（打不开时为 undefined）。 */
  episodes?: EpisodeStore
  /** RSI Stage 1：演进资产瞬态注入与任务终态归因（无资产库时为 undefined）。 */
  metaAssetInjection?: MetaAssetInjection
  episodeRecorder?: EpisodeRecorder
  /** P3-d 物理设备 Digital Twin 注册表。 */
  devices: DeviceTwinRegistry
  /** P3-c 语音 Barge-in 协议桥接。 */
  voiceBridge: VoiceBridge
  /** P3-d 可露希尔自观测哨兵。 */
  closureSentinel: ClosureSentinel
  /** 后台 Actor 池与非阻塞挂起调度器（ADR-04 / P1-f）。 */
  backgroundActors: BackgroundActorPool
  /** Stage E1：独立探索存储、共享黑板与多分支编排器。 */
  explorationStore?: ExplorationStore
  explorationBlackboard?: ExplorationBlackboard
  explorationRunner?: ExplorationRunner
  /** 所有者直操控制面板的 Tier 2 同步回执队列（ADR-14 / P2-a）。 */
  ownerUiReceipts: OwnerUiReceiptQueue
  /**
   * 模型后端探活（同一口径的复用点）：`chat.ts` 在回合停滞时用它把
   * 「后端没起来」与「模型在生成」分开。返回值含 baseUrl 与失败原因。
   */
  probeModelBackend(): Promise<ModelBackendStatus>
  /** 本次实际生效的 shell 沙箱后端（`PRTS_SANDBOX_BACKEND` 的解析结果）。 */
  sandboxBackend: 'local' | 'appcontainer'
  /**
   * 会话对象的沙箱档位（owner 只读查询用）。
   *
   * 复用内部的 `resolveSandboxMode`：解析失败、服务缺失、会话缺失一律返回
   * undefined，由调用方决定怎么表达「没有档位」——不在这里编一个默认值。
   */
  sandboxModeFor(session: unknown): string | undefined
  dispose(): Promise<void>
}> {
  // 沙箱后端开关：默认仍是 dsh-sandbox-local（既有行为不变）。切到 appcontainer
  // 时必须先禁用配置里的 `sandbox` 条目——两者都注册成 ctx.sandbox，会同名冲突。
  // 用开关而不是直接替换，是为了出问题能一行改回去。
  const backend = process.env.PRTS_SANDBOX_BACKEND === 'appcontainer' ? 'appcontainer' : 'local'
  // local 只限写、不限读：实测模型 shell 能读数据根与密钥（2026-11-14 审计）。
  // 默认值维持 local（docs/TODO.md §E 的决定，部署入口都已设 appcontainer），
  // 但绕过部署入口（直接 npm run chat / npm run chat:serve）时必须把风险说出来。
  const readIsolationNotice = readIsolationWarning(backend, o.dataRoot)
  if (readIsolationNotice !== undefined) console.warn(readIsolationNotice)
  // AppContainer profile 名只解析一次：ACL 授权的容器 SID 与 provider 实际用的
  // profile 必须是同一个名字。两处不同步会出现「ACL 授给 A 容器、进程却跑在 B
  // 容器里」——权限判定静默错位，比并发冲突更严重的形态。
  // 生产（没有覆盖、没有 NODE_TEST_CONTEXT）解析结果仍是 `PRTS.Sandbox`。
  const appContainerProfile = appContainerProfileName()
  // local 是默认后端；C:\ 下 workspace 的 shell 故障根因是 WRITE_OWNER（实测：
  // grantWrite 设 Low 标签需要 WO，UAC 未提权下 C:\ 自建目录只有继承 ACL）。
  // 启动时自动授 WO——失败不 throw（shell 不可用是功能降级，不是安全问题），
  // 但 warn 出管理员要执行的确切命令。
  const aclOps = {
    ensureWO: o.aclOps?.ensureWO ?? ensureWorkspaceWriteOwner,
    prematerializeLocal: o.aclOps?.prematerializeLocal ?? prematerializeLocalWriteGrant,
    protectLocal: o.aclOps?.protectLocal ?? protectSubpathLocal,
    protectAC: o.aclOps?.protectAC ?? protectSubpathAppContainer,
  }
  if (backend === 'local') {
    try {
      await aclOps.ensureWO(o.workspace)
    } catch (error) {
      console.warn(
        `[prts] workspace WRITE_OWNER 授权失败：${error instanceof Error ? error.message : String(error)}`
        + `——shell 在该 workspace 上可能起不来。管理员可执行：`
        + `icacls "${o.workspace}" /grant "%USERNAME%:(OI)(CI)(WO)"`
        + `（或换用 PRTS_SANDBOX_BACKEND=appcontainer）。`,
      )
    }
    try {
      aclOps.prematerializeLocal(o.workspace)
    } catch (error) {
      console.warn(
        `[prts] workspace local AclWriteGrant 预物化失败：${error instanceof Error ? error.message : String(error)}`
        + '（将回落至首次 shell 懒物化）。',
      )
    }
  }
  // .git 对 shell 只读（K2a readOnlySubpaths 只管 fs 工具，pwsh 不受管）——
  // local 用显式 DENY，appcontainer 用断继承+去写+授 RX（容器 SID 的 DENY
  // 被内核忽略，allow-only 模型）。protect 失败必须 throw：保护不上意味着
  // 模型可以改写 git 历史，fail-closed 拒绝启动。
  // 规范名（`PRTS.Sandbox`）的容器 SID 一并授只读：profile 名可以跨启动漂移
  // （显式覆盖、测试上下文按 pid 隔离），旧 ACE 会留在 `.git` 上，而「保护落在
  // 一个再也不会用到的 SID 上」正是这条修复最容易留下的形态。两个 SID 都**只授
  // RX、不加任何写允许**，属于收紧而不是放宽；生产下两个名字相同，去重后只调用
  // 一次，与今天完全一致。派生是 Win32 调用，只在 appcontainer 后端做。
  // 只授「本次真正会用的那个 profile」的 SID。曾经为迁就按规范名断言的旧测试，
  // 这里把规范名也一并授了 RX——那会让测试失去「ACL 与 provider 不同源」的检测能力，
  // 还会在 `.git` 上留下一条没有进程使用的 ACE。正确做法是让测试跟着同源。
  const aclContainerSids = backend === 'appcontainer'
    ? [deriveAppContainerSid(appContainerProfile)]
    : []
  for (const sub of DEFAULT_READ_ONLY_SUBPATHS) {
    if (backend === 'local') await aclOps.protectLocal(o.workspace, sub)
    else for (const sid of aclContainerSids) await aclOps.protectAC(o.workspace, sub, sid)
  }
  // 人格（V1-03/04/05/09 的底座）：启动时从 persona 库读当前预设，覆盖 DSH 的
  // personaPrefix。库不存在或没有任何预设时**不动 config**——沿用 config/prts.yml
  // 里那一段，不凭空捏一个人格出来。
  //
  // ⚠️ patches 是**顶层键整体覆盖**，不是深合并（`dsh-app-boot/lib/index.js:96`
  // 的 `target[key] = value`）。只给 `config.personaPrefix` 会把
  // `includeHarnessIdentity` / `includeRuntimeContext` 一起抹掉——所以三个字段写全。
  let persona: PersonaStore | undefined
  let personaPrefix = ''
  try {
    mkdirSync(o.dataRoot, { recursive: true })
    persona = PersonaStore.open(process.env.PRTS_PERSONA_DB ?? join(o.dataRoot, 'persona.sqlite'))
    const chain = persona.verifyChain()
    if (!chain.ok) {
      // 链断 = 人格历史被改过。此时渲染「当前人格」等于把可能被篡改的底线装进
      // system prompt，所以回落配置值并留痕。
      console.error(`[prts] persona chain broken at seq ${chain.brokenAtSeq} — 回落到 config 的 personaPrefix`)
      persona.close()
      persona = undefined
    } else {
      personaPrefix = persona.renderPrefix()
    }
  } catch (error) {
    console.error(`[prts] persona store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  const bootPatches = [...(o.patches ?? [])]
  // 人格前缀**不再经 config 下发**（2026-11-14，G）：config 只收字符串，而 DSH 在
  // `dsh-system-prompt/lib/index.js:236` 的构造函数里把它固化成 section，于是
  // `/persona` 切换必须重启才生效。改法见 `persona-section.ts`：运行时注册一个
  // `text` 为函数的 section，DSH 每次装配 system prompt 都会重算
  // （`lib/index.js:386`），而 `PersonaStore.renderPrefix()` 进程内不缓存
  // （`persona/store.ts:203`）——两条合起来，切换在下一回合就生效。
  // 这里只保留「有人格时抑制 DSH 的 harness identity」这个语义。
  let backendLine = ''
  if (personaPrefix !== '') {
    // 后端标识（2026-11-12）：模型从内部看不到自己的 provider——实测它只能
    // 枚举机器上跑着的服务去猜。把 profileEnv 注入的两个 env 拼成一行事实，
    // 「你跑在哪个模型上」才有可答的锚点。
    const llmModel = process.env.PRTS_LLM_MODEL ?? 'deepseek-chat'
    const llmBase = process.env.DEEPSEEK_BASE_URL ?? ''
    backendLine = llmBase === ''
      ? `\n运行时事实：你的推理后端是 DeepSeek 官方 API（模型 ${llmModel}）。`
      : `\n运行时事实：你的推理后端是本地模型服务 ${llmBase}（模型 ${llmModel}），不是 DeepSeek 官方 API。`
    bootPatches.push({
      id: 'system-prompt',
      config: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
  }
  if (backend === 'appcontainer') bootPatches.push({ id: 'sandbox', disabled: true })
  // 本地文本推理端点默认不声明视觉能力：关闭 read_image 避免模型误调报错（PRTS_LOCAL_VISION=1 可显式开启）。
  if (isLocalLoopbackBaseUrl(process.env.DEEPSEEK_BASE_URL) && process.env.PRTS_LOCAL_VISION !== '1') {
    const hasToolFsPatch = bootPatches.some(
      (p) => p !== null && typeof p === 'object' && (p as { id?: unknown }).id === 'tool-fs',
    )
    if (!hasToolFsPatch) {
      bootPatches.push({
        id: 'tool-fs',
        config: { read: true, readImage: false, write: true, edit: true },
      })
    }
  }
  // 插件名写错时 DSH 是静默的（照常启动，只让下游 pending），这里提前说出来。
  const missingPlugins = unrunnablePlugins(o.configPath)
  if (missingPlugins.length > 0) {
    const detail = `prts: config 声明了 ${missingPlugins.length} 个无法解析的插件：\n  ${missingPlugins.join('\n  ')}`
    if (process.env.PRTS_STRICT_PLUGINS === '1') {
      throw new Error(`${detail}\n（PRTS_STRICT_PLUGINS=1，按配置错误处理）`)
    }
    console.warn(`${detail}\n（这些插件不会激活，对应功能将缺失；设 PRTS_STRICT_PLUGINS=1 可让启动直接失败）`)
  }
  process.env.DSH_HOME = join(o.dataRoot, 'dsh-home')
  process.env.PRTS_WORKSPACE = o.workspace
  /**
   * 模型后端自检（2026-11-14 挂账：「不可达」在终端上等于 120 秒静默）。
   *
   * 只探显式配置的 `DEEPSEEK_BASE_URL`（本地/自定义端点）：官方端点探测要过一次
   * 外部请求，启动路径上不值得，且它不可达本来会以 LLM 错误暴露。
   * **只警告不阻断**——本地端点可能正在起，起不来时博士需要的是一行指引，
   * 不是「PRTS 拒绝启动」。
   *
   * 探针本身留给 `chat.ts` 的停滞提示复用（`probeModelBackend` 返回值里的
   * baseUrl 与超时口径必须同源，否则两处会给出互相矛盾的结论）。
   */
  const modelProbe = (): Promise<ModelBackendStatus> => probeModelBackend()
  const startupProbe = await modelProbe()
  const probeWarning = startupProbeWarning(startupProbe)
  if (probeWarning !== null) console.error(probeWarning)
  // 装配窗口不得超过后端真实上限（架构需求 §5.3：min(配置上限, 模型窗口 − …)）。
  // 必须在 boot 之前落回环境变量：`config/prts.yml` 的 defaultContextWindow / headroomTokens
  // 与下面的注入预算都从 DSH_CONTEXT_WINDOW 求值，只改一处就又是两套预算。
  const windowClamp = clampContextWindow(Number(process.env.DSH_CONTEXT_WINDOW ?? '1000000'), startupProbe)
  if (windowClamp.note !== null) {
    console.error(windowClamp.note)
    process.env.DSH_CONTEXT_WINDOW = String(windowClamp.window)
  }
  let activeThinkingPolicy: LocalThinkingPolicy | undefined
  const disposeSseCompat = installAnthropicSseCompat(process.env.DEEPSEEK_BASE_URL, {
    getThinkingPolicy: () => activeThinkingPolicy,
  })
  try {
    return await wireBootedRuntime({
      o,
      backend,
      aclContainerSids,
      setThinkingPolicy: (p) => { activeThinkingPolicy = p },
      appContainerProfile,
      persona,
      backendLine,
      bootPatches,
      modelProbe,
      disposeSseCompat,
    })
  } catch (error) {
    disposeSseCompat()
    throw error
  }
}

async function wireBootedRuntime(params: {
  o: StartRuntimeOptions
  backend: 'local' | 'appcontainer'
  aclContainerSids: readonly string[]
  setThinkingPolicy?: (p: LocalThinkingPolicy) => void
  appContainerProfile: string
  persona: PersonaStore | undefined
  backendLine: string
  bootPatches: unknown[]
  modelProbe: () => Promise<ModelBackendStatus>
  disposeSseCompat: () => void
}) {
  const {
    o, backend, aclContainerSids, appContainerProfile, persona, backendLine, bootPatches, modelProbe, disposeSseCompat,
  } = params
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
    // AppContainer 后端：在这里注册，因为 prepare 早于 config-tree 挂载，此时
    // `sandbox` 条目已被上面的 patch 禁用，不会与 dsh-sandbox-local 抢同一个
    // 服务名。Service 构造会自动注册为 ctx.sandbox。
    // spill 根必须在容器授权之前就存在：icacls 对不存在的目录会 exit 2，而
    // AppContainer 的读权限授权就发生在下面几行里。建不出来不阻断——降级为
    // 「沙箱里没有该读权限」，spill 自己写入时会再报一次。
    try {
      mkdirSync(resolveSpillRoot(o.dataRoot), { recursive: true })
    } catch { /* 交给 spill 写入时报错 */ }
    if (backend === 'appcontainer') {
      void new AppContainerSandboxProvider(hostCtx, {
        profile: appContainerProfile,
        runnerPath: fileURLToPath(new URL('../sandbox/runner.ts', import.meta.url)),
        // spill 根要给沙箱读权限：不给的话卸载的文件在 shell 里 `Test-Path`
        // 返回 Access is denied（真机实测），卸载了却读不回来。
        // 这里重算一次是因为 provider 早于 spillRoot 的定义；resolveSpillRoot
        // 是只读 env 的纯函数，两处结果必然一致。
        readPaths: [resolveSpillRoot(o.dataRoot)],
      })
    }
    // 最小 credentials：只实现 resolve(ref)。credentialRef() 返回品牌字符串
    // （dsh-credentials lib:21），ref 即 'DEEPSEEK_API_KEY' 本身。
    hostCtx.provide('credentials', {
      resolve: (ref: string) =>
        ref === 'DEEPSEEK_API_KEY' && o.credentials?.DEEPSEEK_API_KEY
          ? { value: o.credentials.DEEPSEEK_API_KEY }
          : undefined,
    })
  }))

  // K2a 接线：DSH `tools.guard` 是唯一的单调拒绝点——返回理由串即拒绝，且没有
  // guard 能强制放行被另一个 guard 拒绝的调用（dsh-tools/lib/types/index.d.ts:515-517、:656）。
  //
  // 必须挂在 boot() 返回之后：`prepare` 在 config-tree 挂载前执行
  // （dsh-app-boot/lib/types/index.d.ts:335），那时 tools 服务尚不存在。
  // 实测确认 boot 返回后 ctx.get('tools').guard 是可调用函数。
  const dbPath = o.dbPath ?? process.env.PRTS_DB ?? join(o.dataRoot, 'core.sqlite')
  // 与守护进程用同一个库（supervisor.ts:62 `join(dataRoot,'core.sqlite')`，:158 以 PRTS_DB 传入），
  // 否则授权事实会落进 K1/K4/K5 都看不见的库。initCoreDb 的建表语句全是
  // CREATE TABLE IF NOT EXISTS（ledger.ts:28、audit.ts:15），重复调用幂等。
  // K5 前半必须先于建表：断链的库会被基于断尾继续 append；缺表的库会被
  // CREATE TABLE IF NOT EXISTS 补成空表，verifyChain 随后得 events=0 的假阳性。
  assertStartupSafe(dbPath)
  // 同进程单写句柄（P0.5-c / C3）：core.sqlite 只维护一条写连接，由 Ledger 与 Authority/AuditLog 共用。
  const coreDb = openCoreDb(dbPath)
  // W0：账本句柄。与守护进程用同一个 core.sqlite（supervisor.ts:62 `join(dataRoot,'core.sqlite')`，
  // :158 以 PRTS_DB 传下来），否则任务事实会落进 K1/K4/K5 都看不见的库。
  const ledger = Ledger.fromDb(coreDb)
  // 进程被杀时留下的 `started` step 在这里收口。不调用的话它们永远悬着——
  // 「正在执行的步骤」与「进程已死的步骤」在账本里无法区分。
  // 2026-11-09 真实中断实测：杀掉在 `Start-Sleep 45` 里的进程，重启后 step 仍是 started。
  // 只做 started → unknown，**不改任务相位**：任务仍 active，等 owner 用 /task-bind 接回。
  try {
    const recovered = ledger.recoverOnStartup()
    if (recovered.length > 0) {
      console.error(
        `[prts] 启动恢复：${recovered.length} 个中断的步骤已标记 unknown`
        + '（任务仍 active，用 /task-bind <taskId> 接回本会话）',
      )
    }
  } catch (error) {
    // 恢复失败不能阻断启动：账本还能用，只是孤儿 step 留到下个进程。
    console.error(`[prts] 启动恢复失败：${error instanceof Error ? error.message : String(error)}`)
  }

  // 记忆库：独立文件，不与 core.sqlite 混（K1/K4/K5 的库是护栏事实，
  // 记忆是对话内容，两者的保留与删除策略不同——设计稿 §6.6 的删除流程
  // 只作用于记忆库，不该波及账本链）。
  // 打开失败不阻止运行时启动：记忆不可用是功能降级，不是安全问题；
  // 但必须留下明确痕迹，否则会变成「记不住也查不出原因」的静默失效。
  let memory: MemoryStore | undefined
  try {
    mkdirSync(o.dataRoot, { recursive: true })
    memory = MemoryStore.open(o.memoryDbPath ?? process.env.PRTS_MEMORY_DB ?? join(o.dataRoot, 'memory.sqlite'))
    // P2-1：启动即校验记忆事件链。链断说明事件被改/被截——投影可能来自
    // 被篡改的历史，注入它比没有记忆更糟，所以整条记忆面停用（fail-closed：
    // 对话仍能进行，只是没有记忆，且 stderr 留下明确痕迹）。
    const chain = memory.verifyChain()
    if (!chain.ok) {
      console.error(`[prts] memory chain broken at seq ${chain.brokenAtSeq} — memory disabled for this run`)
      memory.close()
      memory = undefined
    }
  } catch (error) {
    console.error(`[prts] memory store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  // T2-a 外部文献库：独立 `kb.sqlite`，与记忆/技能同构的「打不开就缺席」。
  // 它不是安全面——没有库只是少了文献检索，对话照常。与记忆库物理隔离，
  // 静态文献无时间衰减（ADR-23）；导入是所有者 CLI 动作，模型面只有只读工具。
  let kb: KbStore | undefined
  try {
    kb = KbStore.open(process.env.PRTS_KB_DB ?? join(o.dataRoot, 'kb.sqlite'))
  } catch (error) {
    console.error(`[prts] kb store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  // V1-09 技能库：独立 DB、独立链。与记忆面互不牵连——记忆挂了不该连带让
  // 「上次学到的做法」也消失，反之亦然。链断与记忆同一取舍：fail-closed 停用
  // 技能面（对话仍可进行），并在 stderr 留下痕迹，不静默。
  let skills: SkillStore | undefined
  try {
    skills = SkillStore.open(process.env.PRTS_SKILLS_DB ?? join(o.dataRoot, 'skills.sqlite'))
    const chain = skills.verifyChain()
    if (!chain.ok) {
      console.error(`[prts] skills chain broken at seq ${chain.brokenAtSeq} — skills disabled for this run`)
      skills.close()
      skills = undefined
    }
  } catch (error) {
    console.error(`[prts] skills store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  // V1-05 情感状态：与 persona / skills 同构的独立库 + 独立链。链断同样 fail-closed
  // —— 情绪历史被改过时，按被篡改的值决定「该用什么语气说话」比不注入更糟。
  let emotion: EmotionStore | undefined
  try {
    emotion = EmotionStore.open(process.env.PRTS_EMOTION_DB ?? join(o.dataRoot, 'emotion.sqlite'))
    const chain = emotion.verifyChain()
    if (!chain.ok) {
      console.error(`[prts] emotion chain broken at seq ${chain.brokenAtSeq} — 情感面停用`)
      emotion.close()
      emotion = undefined
    }
  } catch (error) {
    console.error(`[prts] emotion store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  // V1-07 主动回忆的留痕库：与 memory 分库——记忆模块明确不做主动回忆
  //（`docs/design-memory-v1.md:1077`），留痕是评价「恰当率」的抽样源，
  // 不属于记忆事实。打不开时整条线缺席：没有留痕就没有冷却与上限，宁可不提。
  let proactiveMentions: ProactiveStore | undefined
  try {
    proactiveMentions = openProactiveStore(process.env.PRTS_PROACTIVE_DB ?? join(o.dataRoot, 'proactive.sqlite'))
  } catch (error) {
    console.error(`[prts] proactive store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  let priestessNotes: PriestessNoteStore | undefined
  try {
    priestessNotes = openPriestessNoteStore(process.env.PRTS_PROACTIVE_DB ?? join(o.dataRoot, 'proactive.sqlite'))
  } catch (error) {
    console.error(`[prts] priestess notes unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  // W3 任务提醒的留痕库：独立库，与 proactive 同构（都是「主动行为留痕」）。
  // 打不开时整条线缺席——没有留痕就无法保证「只提醒一次」，宁可不提。
  let reminders: ReminderStore | undefined
  try {
    reminders = openReminderStore(process.env.PRTS_REMINDER_DB ?? join(o.dataRoot, 'reminders.sqlite'))
  } catch (error) {
    console.error(`[prts] reminder store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  // V1-16 费用计量：独立库、两本账（模型 vs 巩固）。记账本身不阻断任何回合。
  // 单价从 `PRTS_PRICE_*_PER_M` 读，未配置时只记 token、金额记 0（不编造）。
  // **闸门是另一件事**：只有显式配 `PRTS_COST_CAP_USD` 才启用，判定在
  // `src/cost/gate.ts`，两个消费点是 chat 的每个回合与时钟的每次开口。
  let cost: CostStore | undefined
  try {
    cost = openCostStore(process.env.PRTS_COST_DB ?? join(o.dataRoot, 'cost.sqlite'))
  } catch (error) {
    console.error(`[prts] cost store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  const costCap = resolveCostCap()
  for (const problem of costCap.problems) console.error(`[prts] ${problem}`)
  const costGateConfig: CostCapConfig = {
    ...(costCap.capUsd === undefined ? {} : { capUsd: costCap.capUsd }),
    ...(costCap.sinceMs === undefined ? {} : { sinceMs: costCap.sinceMs }),
  }
  if (costCap.capUsd !== undefined) {
    console.error(`[prts] 费用闸门已启用：上限 $${costCap.capUsd.toFixed(4)}`
      + `（${costCap.sinceMs === undefined ? '全部历史' : `自 ${new Date(costCap.sinceMs).toISOString()} 起算`}）`)
  }
  // 巩固侧计量（V1-16 的另一半）：事实抽取 / 会话摘要走 TextGenerator，
  // 与对话模型的 usage chunk 是两条路。价格用独立的
  // `PRTS_PRICE_CONSOLIDATION_*`（未配为 0）——本地巩固与 API 对话不同账本，
  // 套模型单价会把算力成本算成 API 账单。cost 打不开时原样返回：
  // **计量**缺席不影响生成（费用是观测）；**闸门**是另一层，见上面的 costCap。
  const consolidationPrice = consolidationPriceFromEnv()
  const meterGeneration = (g: TextGenerator): TextGenerator =>
    cost === undefined ? g : withGenerationCost(g, { cost, price: consolidationPrice })
  // 工具结果卸载的存储根：默认与 dataRoot 平级，**不嵌在受保护根里**——
  // 嵌进去会被 `fs.read` 的 protectedRoots 判定拒掉，卸载的内容模型就永远读不回来
  // （见 docs/design-tool-output-spill.md §5.1 与议事会指出的 v1 硬伤）。
  const spillRoot = resolveSpillRoot(o.dataRoot)
  // 联网白名单：`PRTS_NET_ALLOW=api.deepseek.com,*.githubusercontent.com`。
  // 不配 = 所有联网动作都要人点头（与改动前一致）。支持 *.host 通配子域。
  const netAllowHosts = (process.env.PRTS_NET_ALLOW ?? '')
    .split(',').map((h) => h.trim()).filter((h) => h !== '')

  const authority = Authority.fromAudit(AuditLog.fromDb(coreDb), {
    workspaceRoots: [o.workspace],
    protectedRoots: [o.dataRoot],
    spillRoots: [spillRoot],
    ...(netAllowHosts.length === 0 ? {} : { netAllowHosts }),
  })
  let metaAssets: MetaAssetGraph | undefined
  try {
    metaAssets = MetaAssetGraph.open(
      process.env.PRTS_META_ASSETS_DB ?? join(o.dataRoot, 'meta-assets.sqlite'),
      { auditLog: authority.auditLog },
    )
    const chain = metaAssets.verifyChain()
    if (!chain.ok) {
      console.error(`[prts] meta-assets chain broken at seq ${chain.brokenAtSeq} — meta-assets disabled for this run`)
      metaAssets.close()
      metaAssets = undefined
    }
  } catch (error) {
    console.error(`[prts] meta-assets store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  const loadedPolicy = loadActivePolicyBundle(metaAssets)
  const policyBundle = loadedPolicy.bundle
  const explorationPolicy = resolveExplorationPolicy(policyBundle)
  params.setThinkingPolicy?.(policyBundle.localThinkingBudget)
  const devices: DeviceTwinRegistry = createDeviceTwinRegistry({ auditLog: authority.auditLog })
  if (netAllowHosts.length > 0) {
    console.error(`[prts] net 白名单已启用（${netAllowHosts.length} 项）：这些域名下的联网动作不再逐次审批`)
  }

  const tools = ctx.get('tools') as
    | {
      guard(guard: (execution: unknown) => string | undefined): () => void
      register(definition: unknown): () => void
    }
    | undefined
  if (tools === undefined || typeof tools.guard !== 'function') {
    // fail closed：拿不到强制点就以无守卫状态启动，等于假装有授权层。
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
  let explorationStore: ExplorationStore | undefined
  try {
    explorationStore = ExplorationStore.open(join(o.dataRoot, 'exploration.sqlite'))
  } catch (error) {
    console.error(`[prts] exploration store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  const activeProfile = readProfileIfPresent(o.dataRoot)
  const costPrice = resolveActiveModelPrice(Boolean(activeProfile && activeProfile.placeholderKey !== ''))
  const isLocalModel = isLocalLoopbackBaseUrl(process.env.DEEPSEEK_BASE_URL)
  let episodeRecorder: ReturnType<typeof attachEpisodeRecorder> | undefined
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
        arbiter,
        gpuMutex,
        allowedTools: policyBundle.subtaskAllowedTools,
        isLocalBackend: isLocalModel,
        policy: explorationPolicy,
        sandboxBackend: backend,
        ...(aclContainerSids[0] === undefined ? {} : { appContainerSid: aclContainerSids[0] }),
        lastEpisodeIdForSession: (sid) => episodeRecorder?.lastEpisodeId(sid),
      })
  const backgroundActors = createBackgroundActorPool({
    ctx: ctx as unknown as { get(name: string): unknown },
    authority,
    ledger,
    workspace: o.workspace,
    dataRoot: o.dataRoot,
    provider: 'deepseek-official',
    model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
    arbiter,
    gpuMutex,
    ...(explorationStore === undefined ? {} : { store: explorationStore }),
    allowedTools: policyBundle.subtaskAllowedTools,
  })
  const foregroundGpuLock = attachForegroundGpuLock(
    ctx as unknown as { on(name: string, fn: (...args: any[]) => any, options?: { global?: boolean; prepend?: boolean }): () => void },
    gpuMutex,
    {
      isBackgroundSession: (sid) =>
        backgroundActors.isBackgroundSession(sid) || (explorationRunner?.isExplorationSession(sid) ?? false),
    },
  )

  const egressFirewall = createEgressFirewall({ dataRoot: o.dataRoot })
  // K2a 守卫 + read-only 档位拦截 + E3 审批桥 + 后台 Actor 非阻塞挂起 + P2-d 污点/Egress（实现见 src/runtime/authority-wiring.ts）。
  const authorityWiring = attachAuthorityGuard(ctx, tools, authority, {
    onBackgroundUnauthorized: (req) =>
      (explorationRunner?.handleUnauthorized(req) ?? false) || backgroundActors.handleUnauthorized(req),
    egressFirewall,
    defaultCwd: o.workspace,
  })
  const { approvalBridge } = authorityWiring

  /** T2：stepNo 单点分配器——自动记账与模型侧 prts_task_begin_step 共用，避免撞号。 */
  const stepAllocator = createStepAllocator(ledger)
  const events = (ctx as unknown as {
    events?: { on(name: string, fn: (...args: unknown[]) => void): () => void }
  }).events
  const lastCacheReadBySession = new Map<string, number>()
  // K1 自动记账 + 工具循环检测 + 沙箱拒绝审计补写 + D5 回合边界计费（实现见 src/runtime/ledger-wiring.ts）。
  const ledgerHooks = attachLedgerHooks({
    ctx: ctx as unknown as { on(name: string, fn: (exec: unknown, next: () => unknown) => unknown): () => void },
    events,
    ledger,
    stepAllocator,
    authority,
    cost,
    costPrice,
    loopHintErrorThreshold: policyBundle.loopHintErrorThreshold,
    onUsage: (u) => {
      if (u.cacheReadTokens !== undefined) lastCacheReadBySession.set(u.sessionId, u.cacheReadTokens)
      if (explorationRunner !== undefined && explorationRunner.isExplorationSession(u.sessionId)) {
        const usd = priceOf(u, costPrice)
        if (usd > 0) explorationRunner.recordBranchUsage(u.sessionId, usd)
      }
    },
    onAssistantRound: ({ sessionId }) => {
      explorationRunner?.recordBranchRound(sessionId)
    },
    resolveParentTaskId: (sid) => {
      const expTask = explorationRunner?.taskIdForSession(sid)
      if (expTask !== undefined) return expTask
      const bgTask = backgroundActors.taskIdForSession(sid)
      if (bgTask !== undefined) return bgTask
      if (!sid.startsWith('subtask-')) return undefined
      const row = authority.auditLog.listSessions().find((s) => s.sessionId === sid)
      return row?.parentSession ? ledger.taskForSession(row.parentSession)?.id : undefined
    },
    onBudgetExceeded: (taskId, snap) => {
      const reason = `task budget exceeded (${snap.blockedReason?.message ?? 'budget-exceeded'})`
      const expCancelled = explorationRunner?.abortTaskRuns(taskId, reason) ?? 0
      const n = backgroundActors.cancelByTask(taskId, reason)
      if (n + expCancelled > 0) {
        console.error(`[prts] budget exceeded for ${taskId}: cancelled ${n} background job(s), ${expCancelled} branch(es)`)
      }
    },
    onLoopSuspected: (ev) => {
      if (explorationRunner?.handleLoopSuspected(ev) === true) return
      backgroundActors.handleLoopSuspected(ev)
    },
  })

  // V1-06 的前置接线：把用户消息落成情景记忆。
  //
  // 挂 `agent/inbox/claimed`（emit 型）而不是 `agent/turn-stopping`——后者载荷只有
  // {agent, turn, signal}，拿不到文本；前者载荷带 `message: UserMessage`。
  // （类型见 node_modules/@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts 中
  //  'agent/inbox/claimed' 与 'agent/turn-stopping' 两处声明，不凭记忆猜。）
  //
  // 纪律：写记忆失败绝不能影响对话。整段包在 try/catch 里，只打日志。
  const extractText = (content: unknown): string => {
    if (typeof content === 'string') return content.trim()
    if (!Array.isArray(content)) return ''
    return content
      .map((block) => (
        block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
          ? String((block as { text?: unknown }).text ?? '')
          : ''
      ))
      .join('')
      .trim()
  }

  const silenceBudget = createSilenceBudget({
    ...resolveSilenceBudgetConfig(),
    ...(memory === undefined ? {} : { lastOwnerTurnAtMs: () => memory.lastOwnerTurnAtMs() }),
  })

  // 跳过合成会话（时钟/子任务/后台作业/探索分支/已登记子会话）：既不刷新沉默预算，
  // 也不污染情景记忆 `mem_turns`（防止跨分支上下文串流与无意义巩固）。
  const isSyntheticMemorySession = (sid: string): boolean =>
    sid.startsWith('prts-clock-')
    || sid.startsWith('subtask-')
    || backgroundActors.isBackgroundSession(sid)
    || (explorationRunner?.isExplorationSession(sid) ?? false)
    || authority.isSubagentSession(sid)

  const offMemoryTurn = memory === undefined ? undefined : events?.on('agent/inbox/claimed', ((payload: unknown) => {
    try {
      const p = payload as {
        agent?: { session?: { id?: string } }
        message?: { content?: unknown }
        turn?: number
      }
      const sessionId = p.agent?.session?.id
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (isSyntheticMemorySession(sessionId)) return
      const text = extractText(p.message?.content)
      if (text === '') return
      const nowMs = Date.now()
      silenceBudget.recordOwnerActivity(nowMs)
      memory?.recordTurn({
        actor: 'system',
        sessionId,
        turnIndex: typeof p.turn === 'number' ? p.turn : 0,
        speaker: 'user',
        text,
        occurredAtMs: nowMs,
      })
    } catch (error) {
      console.error(`[prts] memory recordTurn failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }) as never)

  // 助手回复同样要落盘：只记 user 的记忆，问「上次聊了什么」时缺一半。
  //
  // 事件形状（`src/cli/chat.ts:27-45` 按同一契约处理）：
  //   `agent/assistant-stream` → { agent, frame }；只有 frame.type='chunk' 且
  //     frame.chunk.type='text-delta' 才承载可见文本增量；
  //   `agent/turn-stopping` → { agent, turn }，回合边界，在这里落盘。
  // **不用 `assistant/message`**：它在 runtime-types.d.ts:132 是 `eventType` 字段，
  // 不是可订阅的事件名，拿不到正文。
  //
  // 写失败同样只打日志，绝不影响对话。
  const assistantBuffers = new Map<string, string>()

  const offMemoryAssistantStream = memory === undefined ? undefined : events?.on('agent/assistant-stream', ((payload: unknown) => {
    try {
      const p = payload as {
        agent?: { session?: { id?: string } }
        frame?: { type?: string; chunk?: { type?: string; text?: string } }
      }
      const sid = p.agent?.session?.id
      if (typeof sid !== 'string' || sid === '') return
      if (isSyntheticMemorySession(sid)) return
      const frame = p.frame
      if (frame?.type !== 'chunk' || frame.chunk?.type !== 'text-delta') return
      const text = frame.chunk.text
      if (typeof text !== 'string' || text === '') return
      assistantBuffers.set(sid, (assistantBuffers.get(sid) ?? '') + text)
    } catch (error) {
      console.error(`[prts] memory stream buffer failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }) as never)

  const offMemoryTurnStop = memory === undefined ? undefined : events?.on('agent/turn-stopping', ((payload: unknown) => {
    try {
      const p = payload as { agent?: { session?: { id?: string } }; turn?: number }
      const sid = p.agent?.session?.id
      if (typeof sid !== 'string' || sid === '') return
      const text = (assistantBuffers.get(sid) ?? '').trim()
      assistantBuffers.delete(sid)
      if (isSyntheticMemorySession(sid)) return
      if (text === '') return
      memory?.recordTurn({
        actor: 'system',
        sessionId: sid,
        turnIndex: typeof p.turn === 'number' ? p.turn : 0,
        speaker: 'assistant',
        text,
        occurredAtMs: Date.now(),
      })
    } catch (error) {
      console.error(`[prts] memory recordTurn(assistant) failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }) as never)

  // W4b/D2：模型侧账本工具集。清单严格来自 MODEL_OPS（ledger.ts:122-125），
  // 固定 actor 通道（activate/cancel/setBudget/resumeFromStop/verify/ownerAccept/
  // ownerReject）不注册为工具。实现与路径域收敛见 src/runtime/task-tools.ts 头部。
  //
  // 这里传进去的 allocator 与上面自动记账用的是同一个实例——两条写入路径各自
  // 推导 stepNo 必然撞号（ledger.beginStep 对同号不同 name 抛 UNEXPECTED_STEP）。
  const taskTools = createTaskTools(tools, {
    ledger,
    allocator: stepAllocator,
    workspace: o.workspace,
    authority,
  })

  // 记忆消费出口（2026-11-02）：此前 `search()` 在 src 内零调用方，记忆只写不读。
  // 库打不开时 `memory` 为 undefined，工具面一起缺席——不注册一个永远报错的工具，
  // 那只会让模型学会绕开它。
  // Wave 2 向量语义路：`PRTS_EMBED=1` 显式开启（与 PRTS_CONSOLIDATE_MODEL
  // 同一纪律——本地模型是加分项，主人没表态前不擅自拉起 GPU）。开启后：
  // 注入与 prts_memory_recall 的查询会被嵌入并走 search({queryVector})，
  // 调度器空闲时给 fact/profile/turn 补向量；Ollama 探活不过或嵌入失败时
  // 各环节各自降级为纯字面检索。模型用 PRTS_EMBED_MODEL 覆盖（默认 bge-m3）。
  const envNum = (name: string, fallback: number): number => {
    const raw = Number(process.env[name] ?? '')
    return Number.isFinite(raw) && raw > 0 ? raw : fallback
  }
  const ollamaUrl = process.env.PRTS_OLLAMA_URL ?? 'http://127.0.0.1:11434'
  const ollamaProbe = createOllamaProbe({ baseUrl: ollamaUrl })
  // 后端选择（2026-11-05）：`PRTS_EMBED_BACKEND=openai` 走 OpenAI 兼容端点
  // （llama.cpp `llama-server --embedding`），默认仍是 ollama 保持既有行为。
  // 换后端不需要重算向量表：实测 bge-m3 在 llama.cpp 下同为 1024 维。
  // openai 模式不做探活——llama-server 没有 `/api/tags`；失败时由 embed 抛错，
  // 各调用点各自降级为纯字面检索（与 ollama 侧同一降级路径）。
  const embedBackend = process.env.PRTS_EMBED_BACKEND ?? 'ollama'
  const embedModel = process.env.PRTS_EMBED_MODEL ?? 'bge-m3'
  const embedUrl = process.env.PRTS_EMBED_URL
    ?? (embedBackend === 'openai' ? 'http://127.0.0.1:11435' : ollamaUrl)
  const embedderResolver = (process.env.PRTS_EMBED !== '1')
    ? undefined
    : async () => {
      if (embedBackend === 'openai') {
        return new OpenAiCompatibleEmbedder({ baseUrl: embedUrl, model: embedModel })
      }
      // 嵌入默认只用 CPU（`gpuLayers` 默认 0）：Windows/WDDM 下 CUDA 的显存可见性按进程
      // 统计，日志实测 Ollama 在报 `free="14.4 GiB"` 后照样把 bge-m3 25/25 层放上卡
      // （`C:\local-llm\ollama-serve*.log`）。同机再跑 Strata 会叠加超额——这条是**推算**
      // （日志里还混着第二个生成模型，未隔离验证），但 bge-m3 在 CPU 上约 20ms/条，
      // 默认不抢卡是零代价的降风险。`PRTS_EMBED_GPU_LAYERS=<n|auto>` 可显式放开。
      return (await ollamaProbe())
        ? new OllamaEmbedder({
          baseUrl: ollamaUrl,
          model: embedModel,
          gpuLayers: resolveEmbedGpuLayers(process.env.PRTS_EMBED_GPU_LAYERS),
        })
        : undefined
    }

  // 交叉编码器精排（可选）：`PRTS_RERANK=1` 开启。
  //
  // 依据：产品口径（注入 5 条、候选池 15 条）@5 从 28.8% → 38.1%
  // （+22 题，McNemar p=0.0000），见 `docs/memory-recall-criteria-retest-2026-11-03.md` 第九节。
  // 只重排候选、不新增命中——候选池内召回的 41.9% 是硬上限。
  //
  // 为什么默认关闭：它依赖 Python + sentence-transformers（Ollama 不提供 rerank 接口），
  // 是额外运行时依赖；不开时检索行为与之前逐字一致。
  // 失败降级：进程起不来 / 超时 / 崩溃一律回落原顺序，注入照常发生（见 memory-inject.ts）。
  const reranker = process.env.PRTS_RERANK === '1'
    ? new PythonReranker({
      script: process.env.PRTS_RERANK_SCRIPT
        ?? fileURLToPath(new URL('../../scripts/rerank-server.py', import.meta.url)),
      ...(process.env.PRTS_RERANK_PYTHON === undefined ? {} : { python: process.env.PRTS_RERANK_PYTHON }),
      ...(process.env.PRTS_RERANK_MODEL === undefined ? {} : { model: process.env.PRTS_RERANK_MODEL }),
      timeoutMs: envNum('PRTS_RERANK_TIMEOUT_MS', 10_000),
    })
    : undefined

  // 语义路启用时预热内存向量索引。
  //
  // 为什么必须做：`search` 的语义路在未预热时走 SQL 降级路径，
  // `ORDER BY owner_kind, owner_id LIMIT 50000` 里 `turn` 排在最后，本库 24.6 万条 turn
  // 只有 19.9% 进入扫描窗口。实测该上限下九组融合权重无一超过纯 bm25（30.9% vs 31.8%，
  // p=0.83），全量扫描下才是 36.9%（p=0.0357）。见
  // `docs/memory-recall-criteria-retest-2026-11-03.md`。
  //
  // 失败不阻断启动：没有索引只是回到降级路径（行为与 v2.17 一致），不是安全问题。
  // 但必须留下痕迹，否则又会变成「语义检索生效了却查不出它只扫了 20%」的静默失效。
  // 一次性成本：本库约 1.0 GB / 5 秒，只在这一处付。
  if (memory !== undefined && embedderResolver !== undefined) {
    try {
      const startedAt = Date.now()
      const warmed = memory.warmVectorIndex()
      const status = memory.vectorIndexStatus()
      const skipped = status.skipped > 0 ? `，跳过 ${status.skipped} 条（损坏或维度不符）` : ''
      console.error(`[prts] memory vector index warmed: ${warmed} rows / dim ${status.dimension} / ${Date.now() - startedAt} ms${skipped}`)
    } catch (error) {
      console.error(`[prts] memory vector index warm failed — 语义检索降级为 cap 50k 路径: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 认知编译器生产开关（默认开启，可由环境变量显式关闭）：
  // - `PRTS_COGNITIVE_COMPILE=off` 跳过后台 PolicyMem/Timeline/WorldModel 投影与向量化；
  // - `PRTS_COGNITIVE_RECALL=off` 回退关闭 Tier 3 认知检索配额与 `[认知记忆摘要]` 注入。
  const cognitiveCompile = process.env.PRTS_COGNITIVE_COMPILE !== 'off'
  const cognitiveRecall = process.env.PRTS_COGNITIVE_RECALL !== 'off'
  const cognitiveRecallOpts = cognitiveRecall
    ? {
        policyQuota: 4,
        timelineQuota: 4,
        worldStateQuota: 4,
        policyMinSim: 0.50,
        worldStateMinSim: 0.52,
      }
    : {}

  const memoryTools = memory === undefined ? undefined : createMemoryTools(tools, {
    store: memory,
    ...(embedderResolver === undefined ? {} : { embedder: embedderResolver }),
    ...(reranker === undefined ? {} : { reranker }),
    ...cognitiveRecallOpts,
    // 摘要工具用的生成器：惰性构造，默认跟随本地 OpenAI 兼容预设（18080 / sage-a1.5-q4）。
    // 不在这里探活——启动时连不上本地模型不该阻断 boot；工具调用时失败会明确报错，
    // 模型看得到「摘要不可用」而不是拿到一个空成功。
    generator: async () => {
      const summaryTarget = resolveSummaryOpenAiTarget(process.env)
      return meterGeneration(new OpenAIGenerator({
        baseUrl: summaryTarget.baseUrl,
        model: summaryTarget.model,
      }))
    },
  })

  // Firecrawl 联网工具：key 存在才挂。工具跑在**本进程**（有网络），不走 pwsh 沙箱
  // ——那边 restricted-token 把 Authenticated Users 移掉了，DNS Client 管道进不去。
  // key 缺失时两个工具都不注册，模型看不到它们，而不是看到一个必然失败的壳。
  const firecrawlKey = (() => {
    try {
      return readFileSync(join(o.dataRoot, 'secrets', 'firecrawl.key'), 'utf8').trim()
    } catch {
      return ''
    }
  })()
  const webTools = firecrawlKey === '' ? undefined : createWebTools(tools, { apiKey: firecrawlKey })

  // server-side web_search：默认关闭，PRTS_WEB_SEARCH=1 才往请求里加 tools 字段。
  // 开了以后查询内容会发到 DeepSeek 后端，本地守卫看不到——这条只写在注释里，不弹横幅。
  const webSearchRegistry = ctx.get('deepseekLlmApiExtensions') as { register(field: string, provider: unknown): unknown } | undefined
  const webSearchOff = registerWebSearch(webSearchRegistry)

  // 会话自主管理工具（prts_session_archive）：模型只写 archive/requested 事件，
  // 真正的切换由 runChat 主循环在下一轮开头执行（它够得着 applySwitch）。
  const sessionTools = createSessionTools(tools, memory === undefined ? {} : { store: memory })

  // Wave 1 / P1-b 装配器：必须**最先注册**——Cordis 的 waterfall 是「先注册 = 最外层」，
  // 只有最外层的 next() 才在其余七条注入链全部追加完之后返回（见 assembly.ts 头注释）。
  // 全局预算：计入 Tier 0–2 实际占用后再裁剪 Tier 3；Tier 1 会话开场冻结。
  //
  // `intentTrigger` 与全部工具名数量在此刻还没完全收集完（`skillTools`/`subtaskTool`/
  // `intentTools` 注册在下游）：用局部绑定延迟到 pre-step 运行期读取——顺序是安全的。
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
  // P1-a：Tier 3 真瞬态尾巴默认开启（PRTS_EPHEMERAL_TAIL=off 时退回持久化追加路径）。
  const ephemeralTailEnabled = (process.env.PRTS_EPHEMERAL_TAIL ?? '').toLowerCase() !== 'off'
  const ephemeralTail = ephemeralTailEnabled
    ? attachEphemeralTail(ctx as unknown as EphemeralTailContext, {
        getLlm: () => (ctx as unknown as { get(n: string): unknown }).get('llm') as EphemeralTailLlmLike | undefined,
      })
    : undefined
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
      estimateTier0Tokens: () => {
        const personaChars = (() => {
          try { return persona?.renderPrefix()?.length ?? 0 } catch { return 0 }
        })()
        const listedTools = (() => {
          try {
            const listFn = (tools as { list?: () => unknown[] }).list
            const items = typeof listFn === 'function' ? listFn.call(tools) : undefined
            return Array.isArray(items) && items.length > 0 ? items.length : registeredToolCount
          } catch {
            return registeredToolCount
          }
        })()
        return Math.ceil((personaChars + backendLine.length) / 2) + listedTools * 120
      },
      ...(memory === undefined
        ? {}
        : { buildTier1: () => buildTier1SnapshotFromMemory(memory, { trustedOnly: true }) }),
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
      // 「投递成功才留痕」的跨链接线：装配器报出**裁剪后仍保留**的链，
      // 只有 intent 链还在，到期提醒才算真的送到了模型眼前。
      onDelivered: (chains, sessionId) => {
        if (chains.includes('intent')) intentTrigger?.markDelivered(sessionId)
      },
    },
  )

  // P2-a / ADR-14：控制面板直操同步回执（[owner-ui] 进 Tier 2，不参与 Tier 3 裁剪或瞬态剥离）。
  const ownerUiReceipts = createOwnerUiReceiptQueue()
  const ownerUiSync = attachOwnerUiSync(
    ctx as unknown as OwnerUiSyncContext,
    ownerUiReceipts,
  )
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
  // RSI Stage 1：哨兵 critical（cache-hit-drop / tier1-drift / assembly-drop-rate）时
  // 自动回滚 canary 软资产；硬资产与 active 资产不受影响。回滚失败不影响健康报告本身。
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

  // V1-09：模型侧全套七个动作（2026-11-09 放开，见 skills/store.ts 头注释）。
  // 放开的前提是技能不授予权限——注入的只是建议文本，真正拦得住模型的是 K2a 守卫；
  // 人工闸门退到 /skill（博士随时可撤）与哈希链（逐条可 verify）。
  const skillTools = skills === undefined ? undefined : createSkillTools(tools, { store: skills })

  // T2-a：知识库只读工具。外部文献命中会经 Authority 打会话污点，
  // 之后出境网络/工作区外写/高权变更升级为逐次审批（capability × taint）。
  const kbTools = kb === undefined ? undefined : createKbTools(tools, { store: kb, authority })

  // 交付物确定性结构自检工具（.xlsx / .docx / .md / .json / .csv / .png / .pdf）与只读探针。
  const artifactTools = createArtifactTools(tools, { workspace: o.workspace, authority })
  const docInspectTool = createDocInspectTool(tools, { workspace: o.workspace, authority })

  // ⑥ 子任务上下文：模型侧 prts_subtask。派生闸与深度上限在工具内；
  // 子会话的 roots 注册、dispose、释放都由 spawnSubtask 负责。
  const subtaskTool = createSubtaskTool(tools, {
    ctx: ctx as unknown as { get(name: string): unknown },
    authority,
    workspace: o.workspace,
    dataRoot: o.dataRoot,
    provider: 'deepseek-official',
    // 模型名跟随 profile：PRTS_LLM_MODEL 由 profileEnv 注入（strata 时指向本地模型），
    // 未设时回落官方默认——与 chat.ts 的取法一致。
    model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
    parentTurnStartedAtMs: (sid) => ledgerHooks.turnStartedAtMs(sid),
    allowedTools: policyBundle.subtaskAllowedTools,
  })

  // V1-09 第二半：已采用的技能按当前问题推进上下文。只注入 `active`——
  // `candidate` 是还没被任何人采用的提案，注入它等于让模型执行未生效的经验。
  // 与记忆/提醒/开场重建各自独立注册，一条链挂了不牵连其余三条。
  // taskForSession（DESIGN-04）：提供时把绑定任务落进 offer 载荷，效果归因的连接键。
  const skillInjection = skills === undefined ? undefined : attachSkillInjection(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    { store: skills, taskForSession: (sid) => ledger.taskForSession(sid) },
  )

  // RSI Stage 1：演进资产（active / canary 软资产）按问题结构瞬态注入（meta-asset-* → Tier 3 尾块）。
  const metaAssetInjection = metaAssets === undefined || process.env.PRTS_META_ASSET_INJECT === 'off'
    ? undefined
    : attachMetaAssetInjection(
      ctx as unknown as {
        on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
      },
      {
        graph: metaAssets,
        ...(loadedPolicy.sourceAssetId === undefined ? {} : { activePolicyAssetId: loadedPolicy.sourceAssetId }),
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
  // Stage E1：多分支探索模型侧工具（7 个）与探索共享黑板瞬态注入（explore-board-*）。
  const explorationTools = (
    explorationStore === undefined
    || explorationBlackboard === undefined
    || explorationRunner === undefined
  )
    ? undefined
    : createExplorationTools(tools, {
        runner: explorationRunner,
        blackboard: explorationBlackboard,
        store: explorationStore,
        ledger,
        authority,
        workspace: o.workspace,
        ctx: ctx as unknown as { get(name: string): unknown },
        dataRoot: o.dataRoot,
        provider: 'deepseek-official',
        model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
        ...(metaAssetInjection === undefined ? {} : { metaAssetInjection }),
      })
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
  // RSI Stage 1：黑匣子。默认 privacyTier='private'（真实博士对话不得流出到诊断）。
  let episodes: EpisodeStore | undefined
  try {
    episodes = EpisodeStore.open(process.env.PRTS_EPISODES_DB ?? join(o.dataRoot, 'episodes.sqlite'))
  } catch (error) {
    console.error(`[prts] episodes store unavailable: ${error instanceof Error ? error.message : String(error)}`)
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
      priceUsd: (u) => episodePriceOf(u, costPrice),
      getInjectedAssetIds: (sid) => metaAssetInjection?.injectedAssetIdsForSession(sid) ?? [],
    })
  // 回合结束时若存在 canary 软资产，顺手跑一次哨兵守护（自动回滚在 evaluate 内完成）。
  const detachSentinelGuard = metaAssets === undefined ? undefined : events?.on('agent/turn-stopping', () => {
    try {
      if (metaAssets!.list({ phase: 'canary' }).length > 0) closureSentinel.evaluate()
    } catch { /* 守护失败不影响对话 */ }
  })

  // V1-05 表达层：当前情绪作为一句提示推进上下文。注入正文里写死了
  // 「不得改变任何事实性回答」——机制层已保证一半（情感库不参与检索），
  // 另一半只能靠模型侧这条显式约束。
  const emotionInjection = emotion === undefined ? undefined : attachEmotionInjection(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    { store: emotion },
  )

  // V1-14 触发（方案 B）：到期时进程在则准点，不在则下次交互补发并如实告知延迟。
  // 挂在 pre-step 而不是定时器上——提醒必须有会话可投递，定时器到点时没有对话，
  // 注入无处可去；而 pre-step 天然覆盖「重启后补发」。
  // 留痕不在这里写：本 handler 只渲染候选，真正的 `markFired` 由装配器的
  // `onDelivered`（上方）确认「intent 链真的被保留」后经 `markDelivered` 落地。
  intentTrigger = memory === undefined ? undefined : attachIntentTrigger(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    { store: memory },
  )

  // 每轮自动注入：挂在 `agent/pre-step` waterfall 上，在模型看到本轮消息之前
  // 追加一条记忆摘要。库打不开时整体缺席——没有库就没有可注入的内容。
  //
  // 注入条数可用 `PRTS_MEMORY_INJECT_LIMIT` 调（默认 5）。它是运维旋钮而不是代码常量：
  // 条数直接决定注入占多少上下文，也决定「答案分散在多条 turn」时能否凑齐证据。
  // 非法值（NaN / ≤0 / 非数字）回落到 5，不静默变成 0——0 等于关掉注入。
  const injectLimitRaw = Number(process.env.PRTS_MEMORY_INJECT_LIMIT ?? '5')
  const injectLimit = Number.isFinite(injectLimitRaw) && injectLimitRaw > 0 ? Math.floor(injectLimitRaw) : 5
  // 事实卡独立名额（T1-a）：显式 PRTS_FACT_QUOTA 优先；未设时与自动蒸馏联动——
  // 退出自动写卡（默认开）就给卡留 2 个名额，否则新卡会转去挤 turn（qa-60 实测退化 5）。
  // 自动蒸馏关掉且未设 env 时保持旧行为 0。
  const factQuotaRaw = Number(
    process.env.PRTS_FACT_QUOTA ?? (process.env.PRTS_DISTILL_ON_EXIT === '0' ? '0' : '2'),
  )
  const factQuota = Number.isFinite(factQuotaRaw) && factQuotaRaw > 0 ? Math.floor(factQuotaRaw) : 0
  // V1-14 前瞻记忆的模型侧工具：只注册 create / list。取消是所有者动作，
  // 与记忆的 forget/correct 同一纪律（模型面零破坏性工具）。
  const intentTools = memory === undefined ? undefined : createIntentTools(tools, { store: memory })
  registeredToolCount = [
    ...taskTools.names,
    ...(memoryTools?.names ?? []),
    ...(intentTools?.names ?? []),
    ...sessionTools.names,
    ...(webTools?.names ?? []),
    ...(skillTools?.names ?? []),
    ...(kbTools?.names ?? []),
    ...artifactTools.names,
    ...docInspectTool.names,
    ...subtaskTool.names,
    ...(explorationTools?.names ?? []),
  ].length

  // M→E「顾虑」（DESIGN-07）：提到收尾连败 ≥2 的项目 → 前瞻性沉重。
  // 注册在 memory-inject **之前**（外层）：waterfall 的 next() 后副作用逆注册序
  // 执行，外层后写——同轮想起 + 顾虑两写时顾虑覆盖想起（更具体者胜）。
  const failureMention = emotion === undefined || ledger === undefined ? undefined : attachFailureMention(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    { emotion, ledger },
  )

  // 压缩后回填（§5.3 ④ 的落地端）：上下文到压缩线时，允许记忆注入带回**该会话**
  // 自己的 turn。默认关闭——正常情况下它们已在上下文里，重复注入口径会变。
  // 由下面的 `compactionPolicy` 在决策为 `compact` 时登记会话 id（只增不减：压缩过的
  // 会话不会因为后续测量变小就又能看见早期内容）。
  //
  // 为什么按会话而不是全局布尔（2026-11-14 修）：全局开关会让「任一会话压过」之后
  // 所有会话——含时钟离屏会话与子任务会话——都开始注入自己的 turn，改变了它们的口径。
  const compactedSessions = new Set<string>()
  const memoryInjection = memory === undefined ? undefined : attachMemoryInjection(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    {
      store: memory, limit: injectLimit, factQuota,
      budget: { maxTokens: injectBudgetTokens },
      includeOwnSession: (sessionId: string) => compactedSessions.has(sessionId),
      ...cognitiveRecallOpts,
      ...(cognitiveRecall ? { includeCognitiveContext: true } : {}),
      ...(embedderResolver === undefined ? {} : { embedder: embedderResolver }),
      ...(reranker === undefined ? {} : { reranker }),
      // M→E「想起」（DESIGN-07）：注入成功 → 旧事实进上下文 → 轻微暖意。
      ...(emotion === undefined ? {} : { onHits: createMemoryRecallSignal({ emotion }) }),
    },
  )

  // ⑦ 跨会话连续（S4）：新会话开场，从任务账本 + 意图库 + 近期情景重建
  // 「上次聊到哪里」，不整体塞上一段聊天（架构需求 §5.3 ⑦）。
  //
  // 与 memory-inject / intent-trigger 各自独立注册 handler：三者都往 pre-step 追加
  // user 消息，但失败面各不相同（检索库 / 提醒状态 / 账本），合并会让一条挂掉
  // 连带吞掉另外两条。注册顺序决定消息顺序，这里是最后一条。
  const sessionRecall = memory === undefined ? undefined : attachSessionRecall(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    { store: memory, ledger },
  )

  // 压缩决策观测（架构需求 §5.3 ④）：把 DSH 的静默跳过变成看得见的判断。
  //
  // **只观测，不动作**：`compaction-basic` 照旧跑，本层记下同一时刻 PRTS 的判断。
  // DSH 的 `compactIfNeeded` 在 `requestHeader` / `routedTarget` 为空时静默
  // `return null`（`dsh-compaction-basic/lib/index.js:932-935`）——两者一对，就能看出
  // 「该压却没压」。
  //
  // 窗口来自 `ctx.llm.resolveModelInfo`，但 deepseek adapter 的返回值取自
  // `config/prts.yml:20` 的 `defaultContextWindow`（`DSH_CONTEXT_WINDOW ?? 1000000`，
  // 见 `dsh-llm-deepseek/lib/index.js:527-535`）——**它和上面的注入预算用的是同一个
  // 配置值**，不是对模型能力的独立查询。默认 1000000 时阈值约 800K，实际会话永远触发
  // 不到：这既解释了「生产 57 个会话零压缩记录」，也说明 §5.3 第③条「未知窗口不按无限
  // 处理」在这一项上还没兑现。本层如实记录这个值，不替配置方假设真实窗口。
  //
  // 落点说明：这里只写 stderr，不写装配清单也不写审计链。两处语义都是为别的用途定的
  // （前者「材料装入」、后者「核心变更与拒绝」），硬塞会让读的人误解谁在说什么。
  // 可查询的压缩账本应与 §5.3 ⑧ 的上下文清单一起设计，不在这里临时造一张。
  // 阈值比例：0.8 是 **DSH 的默认**（`dsh-compaction-basic/lib/index.js:15`），
  // 不是 PRTS 决定的。架构需求 §5.3 第④条只说「超限时压缩」，没定义超限是多少——
  // 所以这里如实区分「配的」与「沿用的」，并在启动时打印一次：默认值冒充策略
  // 却没人察觉，正是 `docs/context-assembly-status.md` 记的那种缺失。
  // 非法配置传 NaN 下去，由 `decideCompaction` 判成 `config-invalid`（它才是判定方）。
  const compactionRatio = resolveThresholdRatio(process.env.PRTS_COMPACT_RATIO)
  console.error(
    `[prts] 压缩阈值 ${compactionRatio.ratio === undefined ? '（配置不成立）' : String(compactionRatio.ratio)}`
    + ` 来源 ${
      compactionRatio.source === 'config' ? 'PRTS_COMPACT_RATIO'
        : compactionRatio.source === 'dsh-default' ? 'DSH 默认（未做 PRTS 决定）' : '非法配置'
    }`,
  )
  /**
   * 压缩预算必须与 dsh-compaction-basic 同源（2026-11-14 只读核验后修）。
   *
   * 此前这里传的是装配层的 8192/2048，而 DSH 用 maxTokens 16384 + headroom 65536：
   * 1M 窗口下两者恰好一致（都 800k），窗口一小就分叉到 2 倍以上（131072 档：
   * 104,857 vs 49,152）。分叉的后果不只是日志报错——策略永远判 skip，
   * 而 `compactPressure`（压缩后记忆回填开关）只在策略判 compact 时置位，
   * 于是回填通道永不启用。预算统一后，策略与 DSH 在同一时刻给出同一结论。
   */
  const compactionBudget = resolveCompactionBudget()
  for (const problem of compactionBudget.problems) console.error(`[prts] ${problem}`)
  console.error(`[prts] 压缩预算 maxTokens=${compactionBudget.maxTokens}`
    + ` headroom=窗口×${compactionBudget.headroomRatio.toFixed(4)}`
    + `${compactionBudget.headroomTokens === undefined ? '' : `（显式固定 ${compactionBudget.headroomTokens}）`}`
    + '（与 dsh-compaction-basic 同源：压力预算 = 窗口 − 输出预留 − 余量）')
  /** 每会话最近一次决策（`action/reason`）：skip 只在变化时打，避免每轮刷屏又不静默。 */
  const lastCompactionDecision = new Map<string, string>()
  /** 滑出前关键约束预抽取去重键：sessionId → 上次抽取时已覆盖的 turns.length。 */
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
        // 余量按窗口比例算（1/16）：固定 65536 是按 1M 窗口订的，原样带到 131072
        // 会把压力预算压到 37.5%，压缩每 1–2 轮就触发一次。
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
        // 决策为 `compact` = 该会话上下文已过阈值 → 打开它的记忆回填通道（按会话），
        // 并即时抽取将被滑出/折叠的用户关键约束（幂等，后续 compaction/summary 再触发也不重复写）。
        // 只增不减：压缩过的会话不会因为后续测量变小就又能看见早期内容。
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
        // 预算告警：第一次拿到窗口时打一次（窗口按会话取，可能各会话不同模型）。
        if (!budgetWarned && row.contextWindow !== undefined) {
          budgetWarned = true
          const warning = compactionBudgetWarning(row.contextWindow, compactionBudget)
          if (warning !== null) console.error(warning)
        }
        // 正常态不刷屏，但**不能静默**：每会话只在决策变化时打一次，于是
        // 「一直 skip」会留下一条定位线，「skip → compact」也不漏。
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
  // P2 压缩摘要回表宿主桥：DSH 写出 compaction/summary 时同步落入 mem_summaries 并打开本会话回填。
  const compactionSummaryBridge = memory === undefined ? undefined : attachCompactionSummaryBridge(
    ctx as unknown as { on(name: string, fn: (session: unknown, event: unknown) => void): () => void },
    {
      store: memory,
      onCompacted: (sid) => { if (sid !== '') compactedSessions.add(sid) },
    },
  )

  // V1-07 主动回忆：默认开启，`PRTS_PROACTIVE=off` 关闭（验收原文「可以关闭」）。
  // 与 memory-inject 是相反方向的克制：那条每轮都答，这条多数轮次不开口。
  const proactiveRecall = memory === undefined || proactiveMentions === undefined ? undefined : attachProactiveRecall(
    ctx as unknown as {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
    },
    {
      store: memory,
      mentions: proactiveMentions,
      enabled: process.env.PRTS_PROACTIVE !== 'off',
      silenceBudget,
      ...(persona === undefined ? {} : { activePersona: () => persona.activePreset() }),
      ...(process.env.PRTS_PROACTIVE_PERSONA_PACE === 'on' ? { usePersonaPace: true } : {}),
    },
  )

  // W3 任务提醒：blocked / verifying 停太久时主动提一次。
  // 阈值用 `PRTS_TASK_REMINDER_HOURS`（默认 2 小时）；`PRTS_TASK_REMINDER=off` 关闭。
  // 排在所有注入 handler 最后：先回答、再交代旧事、最后才是「你还有东西卡着」。
  const reminderHoursRaw = Number(process.env.PRTS_TASK_REMINDER_HOURS ?? '2')
  const taskReminder = ledger === undefined || reminders === undefined || process.env.PRTS_TASK_REMINDER === 'off'
    ? undefined
    : attachTaskReminder(
      ctx as unknown as {
        on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
      },
      {
        ledger: { list: () => ledger.list() },
        store: reminders,
        ...(Number.isFinite(reminderHoursRaw) && reminderHoursRaw >= 0
          ? { staleAfterMs: reminderHoursRaw * 3_600_000 }
          : {}),
      },
    )

  // 当前任务工作台（瞬态注入）与防空转软干预（瞬态注入）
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
  const loopHint = process.env.PRTS_LOOP_HINT === 'off'
    ? undefined
    : attachLoopHintInjection(
      ctx as unknown as {
        on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
      },
      { consumeHint: (sid) => ledgerHooks.consumeLoopHint(sid) },
    )

  // P1-3 后台巩固调度：空闲时把 live turn 巩固成实体图与事实。
  // `PRTS_CONSOLIDATE=off` 整体关闭。
  //
  // 模型阶段（事实抽取）是**显式 opt-in**：只有设了 `PRTS_CONSOLIDATE_MODEL`
  // 才会去探活 Ollama 并跑推理。不设则只跑零成本的规则巩固——在主人没表态
  // 之前，空闲时擅自把 GPU 拉起来跑本地模型不是该系统默认做的事。
  // 探活不过时当轮只跑规则巩固（降级不是失败）。
  // 其余旋钮：PRTS_OLLAMA_URL（默认 http://127.0.0.1:11434，与向量路共用探活）、
  // PRTS_CONSOLIDATE_IDLE_MS、PRTS_CONSOLIDATE_RULES_MAX、PRTS_CONSOLIDATE_FACTS_MAX。
  const consolidateModel = process.env.PRTS_CONSOLIDATE_MODEL
  const consolidateBackend = process.env.PRTS_CONSOLIDATE_BACKEND ?? 'ollama'
  const consolidateOpenAi = resolveConsolidateOpenAiTarget(process.env)
  if (consolidateBackend === 'openai' && consolidateOpenAi.migratedFromStrata) {
    console.error(
      `[prts] 巩固模型已从已退役的 qwen3.8-flash-next-iq3_xxs 自动迁移至 ${consolidateOpenAi.model}（${consolidateOpenAi.baseUrl}）`,
    )
  }
  const consolidateProbe = consolidateBackend === 'openai'
    ? createOllamaProbe({ baseUrl: consolidateOpenAi.baseUrl, path: '/models' })
    : ollamaProbe
  // Stage 3：受控混合本地/云端路由（月度硬上限默认 $5.00）
  const hybridRouter = createHybridRouter({
    config: resolveHybridRouteConfig({ ...(policyBundle.hybridEscalation === undefined ? {} : { policy: policyBundle.hybridEscalation }) }),
    ...(cost === undefined ? {} : { cost }),
    arbiter,
    hasCloudKey: () => typeof o.credentials?.DEEPSEEK_API_KEY === 'string'
      && o.credentials.DEEPSEEK_API_KEY.trim() !== ''
      && !isLocalLoopbackBaseUrl(process.env.DEEPSEEK_BASE_URL),
  })
  const detachHybridToolListener = events?.on('tools/result', ((execution: unknown, result: unknown) => {
    const sid = (execution as { agent?: { session?: { id?: string } } } | undefined)?.agent?.session?.id ?? ''
    if (sid !== '') hybridRouter.recordToolOutcome(sid, (result as { isError?: boolean } | undefined)?.isError !== true)
  }) as never)

  // Stage 3：空闲后台进化调度器（显式 PRTS_EVOLVE_SCHEDULER=on/1 启用；默认关闭以免干扰单测/交互）
  const evolutionScheduler = (
    metaAssets !== undefined
    && episodes !== undefined
    && (process.env.PRTS_EVOLVE_SCHEDULER === 'on' || process.env.PRTS_EVOLVE_SCHEDULER === '1')
  )
    ? attachEvolutionScheduler({
        metaAssets,
        episodes,
        ...(events === undefined ? {} : { events }),
        gpuMutex,
        hasActiveBackgroundWork: () =>
          backgroundActors.hasActiveWork() || (explorationRunner?.hasActiveRun() ?? false),
        arbiter,
        ...(cost === undefined ? {} : { cost }),
      })
    : undefined

  const memoryScheduler = (memory === undefined || process.env.PRTS_CONSOLIDATE === 'off') ? undefined : attachMemoryScheduler({
    store: memory,
    gpuMutex,
    arbiter,
    events: events as { on(name: string, fn: (payload: unknown) => void): () => void } | undefined,
    ...(consolidateModel === undefined ? {} : {
      generator: async () => (await consolidateProbe())
        ? meterGeneration(consolidateBackend === 'openai'
          ? new OpenAIGenerator({
            baseUrl: consolidateOpenAi.baseUrl,
            model: consolidateOpenAi.model ?? 'sage-a1.5-q4',
            timeoutMs: envNum('PRTS_CONSOLIDATE_TIMEOUT_MS', 60_000),
          })
          : new OllamaGenerator({
            baseUrl: ollamaUrl,
            model: consolidateModel === '' ? 'q38-gsq-iq3s' : consolidateModel,
            // 60 s 封顶：巩固是后台事，一批卡住不该无限挂住调度器。
            timeoutMs: envNum('PRTS_CONSOLIDATE_TIMEOUT_MS', 60_000),
          }))
        : undefined,
    }),
    ...(embedderResolver === undefined ? {} : { embedder: embedderResolver, embedLimit: envNum('PRTS_EMBED_MAX', 200) }),
    idleMs: envNum('PRTS_CONSOLIDATE_IDLE_MS', 3000),
    // 0 在这两条都是合法取值（关掉这一路巩固）：`envNum` 要求 >0，会把 0 静默回落成
    // 默认（`docs/TODO.md` §L L3/L4 实测缺陷），故改走专用解析函数。
    rulesMaxTurns: parseRulesMaxTurns(process.env.PRTS_CONSOLIDATE_RULES_MAX),
    factsLimit: parseFactsLimit(process.env.PRTS_CONSOLIDATE_FACTS_MAX),
    compileCognitive: cognitiveCompile,
    // §G2 ② 第一处接线：写入时的情绪决定事实有多重。
    // 记忆库不 import 情感库（`emotion/store.ts:24` 的隔离约束），所以取值函数在这里接。
    // 取**窗口峰值**而不是瞬时余温（E，2026-11-14 实测）：`get()` 返回的是已按 3 小时
    // 半衰期衰减的当前值，而事实巩固由空闲调度触发——等它跑起来，+0.5 的「欣慰」早已
    // 衰减。生产 59 条事实最高 importance 0.542（反推采样时 valence ≈ 0.12），够不到
    // `lonelyFacts` 的 0.6 门槛，于是「惦记」路径在生产上从未触发；降阈值也救不了
    // （0.55 仍 eligible=0）。峰值代表「那件事发生时的情绪强度」，与「编码时打标签」
    // 的语义一致；窗口内没有事件才回落到衰减值（旧行为）。
    ...(emotion === undefined ? {} : {
      currentValence: (atMs?: number) => {
        // 6 小时 = 情绪半衰期（3h）的两倍：覆盖「情绪事件 → 对话/空闲巩固」的典型间隔。
        // 若来源 turn 有明确发生时刻 atMs，则将查询窗口锚定在 [atMs - 6h, atMs + 60s]：
        // - +60s 宽限覆盖同一回合内 turn-stopping 紧随 recordTurn 落下的情绪事件；
        // - 上界截止在 atMs + 60s，防止数小时后的无关正向情绪逆向污染更早的中性事实，
        //   同时让跨天重启补巩固的历史 turn 也能对准其发生时的情绪窗口。
        const windowMs = envNum('PRTS_EMOTION_PEAK_WINDOW_MS', 6 * 3_600_000)
        const hasTurnTime = typeof atMs === 'number' && Number.isFinite(atMs)
        const anchorMs = hasTurnTime ? atMs : Date.now()
        const untilMs = hasTurnTime ? atMs + 60_000 : undefined
        const peak = emotion?.peakValenceSince(anchorMs - windowMs, untilMs)
        return peak ?? (hasTurnTime ? undefined : emotion?.get()?.valence)
      },
    }),
  })

  // 巩固后端启动自检（2026-11-14 联调实测）：`PRTS_CONSOLIDATE_BACKEND` 留空时走默认
  // Ollama（:11434），Ollama 没起时事实抽取被 `modelSkips++` **静默跳过**——mem_turns
  // 照常涨、规则巩固照常跑，只有 `fact_cursor_turn_rowid` 停在旧位置能看出来。上一轮
  // 就是这样漏掉的（事实库一条不增，靠手查水位线才发现）。
  // 探一次、不可达打一行可操作警告；自检绝不阻塞或拖垮启动（函数本身不 reject）。
  void probeConsolidateBackend()
    .then((probe) => { if (probe.warning !== null) console.error(probe.warning) })
    .catch(() => { /* 自检失败不改变启动结论 */ })

  // §G2 ① 时钟（方案 B：离屏自主）。`PRTS_CLOCK=off` 整体关闭。
  //
  // 为什么自己起会话而不是复用活跃会话：批准的是 B——「无人也能动」。复用活跃会话
  // 意味着客户端一断时钟就哑了，那正是要解决的问题（`chat-serve.ts:121-153` 的
  // accept 循环里，两次客户端之间有很长一段没有 agent 的窗口）。
  //
  // 会话身份：每次触发一个新 id。`agents.create` 对磁盘上已存在的 session 抛
  // `SessionAlreadyExistsError`（`chat-serve.ts:96-102` 记过这个坑），复用 id 会在
  // 第二次 tick 直接失败。代价是一天最多 `PRTS_CLOCK_DAILY_CAP` 个会话文件。
  //
  // 账本与费用：v1 不绑任务、不动 ledger——自主回合只说一句话，不产生工作项；
  // 费用走 dsh 自己的 usage 记录，不记进任何任务预算。改这个口径要先改计划。
  // 解析规则见 `resolveClockStaleMs`：`0` 有意义（关掉「停滞任务」这路数据源），
  // 不能用 `envNum`——它要求 `raw > 0`，会把「关掉」静默回落成默认 2 小时。
  const clockStaleMs = resolveClockStaleMs(process.env.PRTS_CLOCK_STALE_HOURS)
  // PRTS_CLOCK_MODEL 显式覆盖优先；其次跟随 profile 的 PRTS_LLM_MODEL，
  // 最后才是官方默认——否则切到本地后端后时钟还在请求不存在的 deepseek-chat。
  const clockModel = process.env.PRTS_CLOCK_MODEL ?? process.env.PRTS_LLM_MODEL ?? 'deepseek-chat'
  /**
   * 自主会话的工具面（allow-list，见 `clock-tools.ts`）。
   *
   * `setup` 在 agent 发布前执行（`dsh-agent/lib/types/index.d.ts:105`），拿到的是
   * 这次会话的 scoped context，`get('tools')` 即 scoped tools 服务，可以
   * `restrict({ allow })`。fail-closed：拿不到限制入口就抛错——`deliver` 抛错
   * 会被调度器记成一次投递失败，宁可这次不说，也不能静默退回全量工具。
   *
   * **名单要与真实注册集合取交集**：`prts_skill_list` / recall / intent 这几组都是
   * 条件注册的（技能链断裂、记忆库打不开时那些工具根本不存在），而 `restrict`
   * 对未注册的工具名抛错。静态名单直接交给它，等于让一个模块的 fail-closed 降级
   * 把时钟打死：每次 tick 记一次投递失败，连续失败后时钟自停。这里把各工具工厂
   * 回报的 `names` 汇总成 `registered`，只有真注册了的名字才写进 allow。
   *
   * 与 K2a 的分工：`restrict` 管「这次会话看不见哪些工具」，`Authority.guard`
   * 管「看见了也未必能动得了手」。两层互补，别把任何一层当成另一层。
   */
  const clockRegisteredTools = new Set<string>([
    ...taskTools.names,
    ...(memoryTools?.names ?? []),
    ...sessionTools.names,
    ...(intentTools?.names ?? []),
    ...(skillTools?.names ?? []),
    // 联网工具也纳进汇总：白名单将来若加 `prts_web_*`，交集不会把它静默删掉
    // （`webTools` 只在 Firecrawl key 存在时创建；缺省时这些名字本来就不该进 allow）。
    ...(webTools?.names ?? []),
  ])
  const clockTools = clockToolPolicy(process.env, clockRegisteredTools)
  /** 降级状态：restrict 失败降成空集时，同一轮的提示词不再宣称工具可用。 */
  const clockToolState = createClockToolState()
  const clockSetup = clockTools === undefined
    ? undefined
    : (agentCtx: { get(name: string): unknown }): void => {
      applyClockToolPolicy(agentCtx.get('tools'), clockTools, clockToolState)
    }
  /**
   * 自主动机消息的正文。
   *
   * 工具面已经由上面的 `clockSetup` 在机制上收窄：名单外的工具对这次会话不可见，
   * 模型连调都调不到。正文由 `clockPromptGuidance` 用**同一份策略**生成——
   * 名单里没有的工具（技能链断了、记忆库没开）不写进提示词；回退模式
   * （`PRTS_CLOCK_TOOLS=off`）下工具面根本没收紧，也就不谎称「其他工具不可用」。
   * 提示词不能替代机制，也不该在机制缺席时假装在场。
   */
  const clockPrompt = (reason: WakeReason): string =>
    `[自主动机] 这不是博士在说话，是时钟到点了。\n${reason.text}\n`
    + clockPromptGuidance(clockTools, clockToolState)
    + '然后用一到两句话把这件事告诉博士，不要展开分析。'
  // 测试上下文默认关：`node --test` 会为每个测试文件起一个 `startRuntime`，而时钟的
  // 启动 kick 是 `setTimeout(0)`——立刻就会去 create 一个离屏 agent。那会让几十个
  // 既有测试凭空多出一条后台会话，且结果取决于临时库里有没有到期项，不可预测。
  // live 测试用 `PRTS_CLOCK=on` 显式打开（`NODE_TEST_CONTEXT` 的判据与
  // `sandbox/provider.ts:59` 同一套，不另造环境变量）。
  const clockDisabled = process.env.PRTS_CLOCK === 'off'
    || (process.env.PRTS_CLOCK !== 'on' && process.env.NODE_TEST_CONTEXT !== undefined)
  /**
   * 应答闸门阈值（DESIGN-09）：连续几次开口无人回应后，只保留到期的意图。
   * 解析规则见 `parseSilentLimit`——`0` 有意义（关掉闸门），不能用 `envNum`。
   */
  const clockSilentLimit = parseSilentLimit(process.env.PRTS_CLOCK_SILENT_LIMIT)
  const clock: WakeClock | undefined =
    (memory === undefined || clockDisabled) ? undefined : attachWakeClock({
      // 三路数据源的合成见 `createDueCollector`（拆分理由：这层逻辑要能被单测直接
      // 断言「staleMs=0 时哪一路被关掉」，内联闭包只能靠读源码文本自证）。
      collectDue: createDueCollector({
        dueIntents: (nowMs: number) => memory.dueIntents(nowMs),
        tasks: () => ledger.list(),
        clockStaleMs,
        lonelyFacts: (opts) => memory.lonelyFacts(opts),
        isCoolingDown: (factId, nowMs) => proactiveMentions?.isCoolingDown(factId, nowMs) === true,
        factIdleDays: envNum('PRTS_CLOCK_FACT_IDLE_DAYS', 14),
        factMinImportance: resolveFactMinImportance(),
      }),
      // V1-16 费用闸门 + 五路仲裁 + 本机 GPU 互斥检查：前台推流或额度用尽时不打断或抢占。
      canSpend: () => checkCostGate(cost, costGateConfig).ok
        && arbiter.check('proactive-wake').ok
        && !gpuMutex.isForegroundBusy(),
      silenceBudget,
      deliver: async (reason) => {
        const lease = arbiter.acquire('proactive-wake')
        if (!lease.ok) throw new Error(lease.message)
        let gpuRelease: (() => void) | undefined
        try {
          gpuRelease = await gpuMutex.acquireBackground('wake-clock')
          const agents = ctx.get('agents') as {
            create(o: unknown): Promise<{
              agent: { followup(m: unknown): void | Promise<void>; whenIdle?(): Promise<void> }
              dispose(): Promise<void>
            }>
          } | undefined
          if (agents === undefined) throw new Error('wake-clock: agents service unavailable')
          const sessionId = `prts-clock-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
          const handle = await agents.create({
            sessionId,
            meta: { cwd: o.workspace },
            // 与 `/dispatch` 同一取法（chat-serve 的 dispatch 也是硬编码 provider）。
            // provider id 硬编码是既有事实（TODO.md §I），profile 化了要一起改。
            agentOptions: { provider: 'deepseek-official', model: clockModel },
            // 机制边界：这次会话只看见白名单里的工具（`clock-tools.ts`）。
            // `PRTS_CLOCK_TOOLS=off` 时 clockSetup 为 undefined，退回旧的全量工具面。
            ...(clockSetup === undefined ? {} : { setup: clockSetup }),
          } as never)
          try {
            await handle.agent.followup(createUserMessage({
              content: [{ type: 'text', text: clockPrompt(reason) }],
              source: { kind: 'user' },
            }))
            if (handle.agent.whenIdle !== undefined) await handle.agent.whenIdle()
          } finally {
            await handle.dispose()
          }
          return sessionId
        } finally {
          gpuRelease?.()
          lease.release()
        }
      },
      onFired: (reason, nowMs, sessionId) => {
        if (reason.kind === 'intent') {
          try {
            memory.markFired({ actor: 'system', intentId: reason.refId, firedAtMs: nowMs, sessionId: sessionId ?? '' })
          } catch (error) {
            console.error(`[prts] clock: markFired 失败（${reason.refId}）：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        if (reason.kind === 'fact') {
          // 记一条「提过」的留痕，冷却期从这一刻算。记失败不撤投递——
          // 话说出去了，不能因为记账失败再让它重复一遍（与 intent 侧同一纪律）。
          try {
            proactiveMentions?.record({
              sessionId: sessionId ?? '',
              turn: 0,
              memoryId: reason.refId,
              kind: 'fact',
              score: 1,
              mentionedAtMs: nowMs,
            })
          } catch (error) {
            console.error(`[prts] clock: 记忆提起留痕失败（${reason.refId}）：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        try {
          authority.auditLog.append({ kind: 'system', component: 'clock' }, {
            kind: 'clock.fired',
            sessionId,
            reasonKind: reason.kind,
            refId: reason.refId,
            text: reason.text.slice(0, 200),
          })
        } catch (error) {
          console.error(`[prts] clock: 审计写入失败：${error instanceof Error ? error.message : String(error)}`)
        }
      },
      onStopped: (why, consecutive) => {
        try {
          authority.auditLog.append({ kind: 'system', component: 'clock' }, { kind: 'clock.stopped', consecutive, why })
        } catch (error) {
          console.error(`[prts] clock: 停止留痕失败：${error instanceof Error ? error.message : String(error)}`)
        }
      },
      // §G2 ④ 长时间未见 → 情感（DESIGN-06）：每次 tick 检查，不受说话闸门
      // 限制；只写情绪不说话。时钟 off / 记忆库缺 → 本边随宿主一起不工作。
      ...(emotion === undefined ? {} : {
        onTick: createAbsenceSignal({
          emotion,
          lastOwnerTurnAtMs: () => memory.lastOwnerTurnAtMs(),
          afterMs: envNum('PRTS_MISS_AFTER_HOURS', 24) * 3_600_000,
        }),
      }),
      intervalMs: envNum('PRTS_CLOCK_INTERVAL_MS', 60_000),
      // 0 在这两条也是合法取值：minGap=0 不节流、dailyCap=0 今天不开口。走 `envNum`
      // 会被静默回落成 30 分钟 / 8 次（`docs/TODO.md` §L L1/L2），故用专用解析函数。
      minGapMs: parseMinGapMs(process.env.PRTS_CLOCK_MIN_GAP_MS),
      dailyCap: parseDailyCap(process.env.PRTS_CLOCK_DAILY_CAP),
      // 应答闸门（DESIGN-09）：她会看自己说的话有没有被接住。取法与 absence
      // signal 同一口径——`lastOwnerTurnAtMs()` 已排除 prts-clock-* / subtask-*
      // 合成会话，否则系统自己说话就会把 streak 清零。
      lastOwnerTurnAtMs: () => memory.lastOwnerTurnAtMs(),
      silentLimit: clockSilentLimit,
    })
  clock?.start()

  // turn 内失败只经 agent/error 上报：dsh-agent-loop 的 throwError() emit 后 throw，
  // kick() 的 catch 吞掉异常传播。不订阅则失败完全静默。
  // 工具结果卸载（spill）接线。它是优化、不是启动前置：根与受保护根/工作区根
  // 相交或上限为 0 时内部自行停用并告警，不阻断启动；钩子内失败只写 stderr，
  // 绝不改变工具调用的结果。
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
  // V1-05 情感事件源：轮次失败 → 受挫（10 分钟节流）；turn 正常收尾 → 顺利；
  // 博士验收/否定在 `chat.ts` 的 runAccept/runReject 里写（那是 owner 命令面）。
  // `emotion` 是可选的（打不开时只是没有情绪层），所以没有它就不接线。
  const emotionSignals = emotion === undefined ? undefined : createEmotionSignals({ store: emotion })
  const detachErrorReporter = attachErrorReporter(ctx, emotionSignals === undefined
    ? {}
    : { onReport: (entry) => emotionSignals.onError(entry) })
  // turn 正常收尾 → 轻微正向。DSH 语义：`agent/turn-stopping` 是 turn 即将关闭、
  // 模型不再欠回复；失败走 `agent/error`（emit，先到）。失败轮由 signals 内部记账后跳过，
  // 不让后到的「顺利」覆盖「受挫」。
  const turnStopBus = events as unknown as
    { on(name: string, fn: (payload: unknown) => void): () => void } | undefined
  const detachTurnStop = emotionSignals === undefined || turnStopBus === undefined
    ? undefined
    : turnStopBus.on('agent/turn-stopping', (payload) => {
      const p = payload as { turn?: unknown }
      emotionSignals.onTurnStopping({ turn: typeof p.turn === 'number' ? p.turn : -1 })
    })
  if (ctx.get('loader') !== undefined) appReady.commit()
  // 人格 section 必须在 config-tree 挂载**之后**注册：prepare 回调早于挂载（见上面
  // AppContainer 那段注释），那时 `systemPrompt` 还不存在；走到这里 loader 已就绪。
  // 放在 `commit()` 之后、`return` 之前，保证第一回合之前装好。
  if (persona !== undefined) {
    const attached = attachPersonaSection(ctx as never, () => persona!.renderPrefix(), backendLine)
    if (!attached) {
      // 大声失败：静默的后果是「人格从系统提示里消失，但看起来像今天没配」。
      console.error('[prts] systemPrompt service 不可用——人格 section 未注册，/persona 切换不会影响系统提示')
    }
  }
  /**
   * 会话结束自动蒸馏（T1-a）：`prts chat` 退出时把本会话提成卡。
   *
   * 默认开（`PRTS_DISTILL_ON_EXIT=0` 关）。生成器复用巩固后端配置
   * （`PRTS_CONSOLIDATE_*` → 本机 llama）；后端不可达时调用方只打印一行警告，
   * 不阻断退出。返回 undefined = 未开/无记忆库；返回 error 行 = turn 太少或模型失败。
   */
  async function distillSessionCards(sessionId: string): Promise<SessionDistillRow | undefined> {
    if (process.env.PRTS_DISTILL_ON_EXIT === '0' || memory === undefined) return undefined
    const target = resolveConsolidateOpenAiTarget(process.env)
    const generator = new OpenAIGenerator({
      baseUrl: target.baseUrl,
      model: target.model ?? 'sage-a1.5-q4',
      timeoutMs: Number(process.env.PRTS_DISTILL_TIMEOUT_MS ?? '30000'),
      maxTokens: 640,
    })
    return distillSessionOnEnd(memory, sessionId, { generator })
  }

  return {
    ctx,
    ledger,
    authority,
    approvalBridge,
    egressFirewall,
    /** 记忆库句柄（打不开时为 undefined；chat 的所有者记忆命令据此报不可用）。 */
    memory,
    /** T1-a 会话结束自动蒸馏入口（默认开；`PRTS_DISTILL_ON_EXIT=0` 关闭）。 */
    distillSessionCards,
    /** 人格、技能、情绪库共享单句柄（P0.5-c：owner 命令复用，不再自开短连接）。 */
    persona,
    skills,
    emotion,
    /** 外部文献库句柄（T2-a；打不开时为 undefined）。 */
    kb,
    /** Authority/Ledger 共用的 core.sqlite 路径——chat 的 forgetFlow 用它在同库记 K4 删除。 */
    dbPath,
    /**
     * 本次实际注册的工具名汇总（来自注册回执，不是手写常量）。
     *
     * 顺序无关，完整性有关：memory-commands.test.ts 用它对整个工具面做
     * 「不得出现删除/纠正语义」的断言——漏掉任何一个工具集，那条断言就会
     * 在漏掉的部分上静默变绿。新增工具集务必一起加进来。
     */
    toolNames: [
      ...taskTools.names,
      ...(memoryTools?.names ?? []),
      ...(intentTools?.names ?? []),
      ...sessionTools.names,
      ...(webTools?.names ?? []),
      ...(skillTools?.names ?? []),
      ...(kbTools?.names ?? []),
      ...artifactTools.names,
      ...docInspectTool.names,
      ...subtaskTool.names,
      ...(explorationTools?.names ?? []),
    ],
    /** 本会话最近一次模型创建的 draft；进程内易失提示，不是账本事实。 */
    draftTaskForSession: (sessionId: string) => taskTools.draftTaskForSession(sessionId),
    /** 后台巩固调度器（未启用时为 undefined）：诊断可读 stats()，测试可 runOnce()。 */
    memoryScheduler,
    hybridRouter,
    evolutionScheduler,
    /** §G2 ① 时钟（未启用时为 undefined）：诊断读 stats()，测试可 tick()。 */
    clock,
    /** V1-16 费用句柄与闸门配置：所有者通道的 `/cost` 与「超限不发」都用它们。 */
    cost,
    costCap: costGateConfig,
    /** 五路预算仲裁、本机 GPU 互斥锁、统一沉默预算与后台 Actor 池（P1-f）。 */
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
    /** 模型后端探活：启动时已探过一次，chat 的停滞提示复用它。 */
    probeModelBackend: modelProbe,
    sandboxBackend: backend,
    sandboxModeFor: (session: unknown) => resolveSandboxMode(ctx, session),
    dispose: async () => {
      foregroundGpuLock.dispose()
      authorityWiring.dispose()
      ledgerHooks.dispose()
      lastCacheReadBySession.clear()
      offMemoryTurn?.()
      offMemoryAssistantStream?.()
      offMemoryTurnStop?.()
      assembly?.dispose()
      ownerUiSync.dispose()
      ephemeralTail?.dispose()
      memoryInjection?.dispose()
      failureMention?.dispose()
      sessionRecall?.dispose()
      compactionPolicy?.dispose()
      compactionSummaryBridge?.dispose()
      proactiveRecall?.dispose()
      priestessNotes?.close()
      proactiveMentions?.close()
      taskReminder?.dispose()
      taskWorkbench?.dispose()
      loopHint?.dispose()
      reminders?.close()
      exploreBoardInjection?.dispose()
      explorationTools?.dispose()
      // 先收口后台 Actor 池与巩固调度，避免其仍在写 ledger / memory / cost 时关闭连接。
      await backgroundActors.dispose()
      await explorationRunner?.dispose()
      explorationStore?.close()
      await memoryScheduler?.dispose()
      await evolutionScheduler?.dispose()
      detachHybridToolListener?.()
      // 先停时钟再关库：tick 里要读 dueIntents / ledger.list，库关了还在跑会抛错。
      clock?.stop()
      memoryTools?.dispose()
      sessionTools.dispose()
      webTools?.dispose()
      await webSearchOff?.()
      skillTools?.dispose()
      kbTools?.dispose()
      artifactTools.dispose()
      docInspectTool.dispose()
      subtaskTool.dispose()
      skillInjection?.dispose()
      detachSentinelGuard?.()
      episodeRecorder?.dispose()
      metaAssetInjection?.dispose()
      episodes?.close()
      metaAssets?.close()
      skills?.close()
      kb?.close()
      emotionInjection?.dispose()
      emotion?.close()
      persona?.close()
      intentTools?.dispose()
      intentTrigger?.dispose()
      // 精排器是常驻 Python 子进程，必须显式收掉，否则退出后残留。
      reranker?.close()
      memory?.close()
      // 费用库最后关：巩固/事实抽取的计量包装在整轮结束时才写 cost，
      // 早关会得到 `statement has been finalized`（真机 `/exit` 的另一行噪声）。
      cost?.close()
      spillWiring.dispose()
      taskTools.dispose()
      // Ledger 与 Authority 各自持有 sqlite 包装，实际共用同一 coreDb（fromDb 不拥有连接）。
      // 不关会在 Windows 上锁住文件，临时目录清理报 EPERM。
      ledger.close()
      // Authority 自带 AuditLog 连接（authority.ts:44 close → audit.close）。
      authority.close()
      coreDb.close()
      detachErrorReporter()
      detachTurnStop?.()
      await ctx.fiber.dispose()
      disposeSseCompat()
    },
  }
}
