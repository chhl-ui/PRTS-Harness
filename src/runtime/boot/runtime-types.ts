/**
 * Wave 4 · `startRuntime` 入参与返回契约（自 `src/runtime/start.ts` 抽出，零 Cordis/DSH）：
 *
 * 通过泛型 `StartedRuntime<TCtx = unknown>` 隔离 Cordis `Context`，
 * 让类型定义层不依赖 `@deepseek-ai/cordis`，同时保持 `startRuntime()` 外部返回形状 100% 兼容。
 */
import type { Authority } from '../../authority/index.ts'
import type { CostArbiter, CostStore } from '../../cost/index.ts'
import type { CostCapConfig } from '../../cost/gate.ts'
import type { DeviceTwinRegistry } from '../../devices/index.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import type {
  ExplorationBlackboard,
  ExplorationRunner,
  ExplorationStore,
} from '../../exploration/index.ts'
import type { KbStore } from '../../kb/index.ts'
import type { Ledger, TaskId } from '../../ledger/index.ts'
import type { MemoryStore, SessionDistillRow } from '../../memory/index.ts'
import type { PersonaStore } from '../../persona/index.ts'
import type { PriestessNoteStore, SilenceBudget } from '../../proactive/index.ts'
import type { MetaAssetGraph, PolicyBundle, SkillStore } from '../../skills/index.ts'
import type { ApprovalBridge } from '../authority-wiring.ts'
import type { BackgroundActorPool } from '../background-actors.ts'
import type { ClosureSentinel } from '../closure-sentinel.ts'
import type { EgressFirewall } from '../egress-firewall.ts'
import type { EpisodeRecorder, EpisodeStore } from '../episode-recorder.ts'
import type { EvolutionScheduler } from '../evolution-scheduler.ts'
import type { LocalGpuMutex } from '../gpu-mutex.ts'
import type { HybridRouter } from '../hybrid-router.ts'
import type { MemoryScheduler } from '../memory-scheduler.ts'
import type { MetaAssetInjection } from '../meta-asset-inject.ts'
import type { ModelBackendHeartbeatHandle, ModelBackendStatus } from '../model-probe.ts'
import type { OwnerUiReceiptQueue } from '../owner-ui-sync.ts'
import type { RouteController } from '../route-controller.ts'
import type { VoiceBridge } from '../voice-bridge.ts'
import type { WakeClock } from '../wake-clock.ts'
import type { EvolutionRuntimeResult } from './evolution-wiring.ts'
import type { McpRuntimeHandle } from './mcp-wiring.ts'
import type { BootAclOps } from './sandbox-preflight.ts'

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

export interface StartedRuntime<TCtx = unknown> {
  memory?: MemoryStore
  distillSessionCards(sessionId: string): Promise<SessionDistillRow | undefined>
  kb?: KbStore
  persona?: PersonaStore
  bindSessionPersona(sessionId: string, preset: string): void
  personaForSession(sessionId: string): string | undefined
  skills?: SkillStore
  emotion?: EmotionStore
  dbPath: string
  ctx: TCtx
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
}
