/**
 * 所有者通道的 `ChatDeps` 组装点：单一来源。
 *
 * ## 为什么要有这个文件
 *
 * `chat-main.ts`（本地 REPL）与 `chat-serve.ts`（所有者通道）各自拼一份 deps，
 * 结果是 2026-11-14 清账时实测出的缺口：serve 漏了 `memory: app.memory`，
 * 远端 `/memory` `/forget` `/correct` `/intent` 全部报「未配置记忆库」；
 * `/accept` 里的 `recordOutcomeEmotion`（DESIGN-05/08 的 skill-outcome 与经验事实）
 * 也因此在远端被跳过。`test/runtime/terminal-pipe.test.ts` 的 rig 与入口「同构」
 * 曾是口头约定，两边一起漏接就谁也不红。
 *
 * 2026-11-14 第二次收口：本地 REPL 也改走这里。此前它自己拼的 deps 比 serve 少
 * `dispatch`，于是 `/dispatch` 只在远端可用；两边字段再次分叉只是时间问题。
 *
 * ## 两种接线形态（字段集合仍只在这一处决定）
 *
 * - 远端（chat-serve / terminal-pipe rig）：传 `term`，于是模型增量、审批通道、
 *   回合结束推送都接到管道上；`out` 也由调用方接到 `term.pushHostOutput`。
 * - 本地 REPL（chat-main）：不传 `term`。`onAssistantDelta` 保持缺省，chat.ts 会把
 *   增量直接写 `out`（见 chat.ts 的 `else deps.out(delta)`）；`approvalChannel`
 *   保持缺省，审批回到本地的 `[y/N]` 交互——**不要给本地硬塞一个假通道**，
 *   那会把交互审批挤掉。
 *
 * ## 边界
 *
 * 只做组装，不启动运行时、不碰管道、不写事件。`app` 用结构类型接收，
 * 测试可以传最小替身；生产由 `startRuntime()` 的返回值满足。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ChatLineInput } from '../runtime/prompt-attachments.ts'
import type { ChatDeps, ApprovalAsk } from './chat.ts'
import type { Ledger } from '../ledger/index.ts'
import type { MemoryStore, SessionDistillRow } from '../memory/index.ts'
import type { PersonaStore } from '../persona/index.ts'
import type { SkillStore } from '../skills/index.ts'
import type { EmotionStore } from '../emotion/index.ts'
import type { Authority } from '../authority/index.ts'
import type { ApprovalBridge } from '../runtime/start.ts'
import type { BackgroundActorPool } from '../runtime/background-actors.ts'
import type { WakeClock } from '../runtime/wake-clock.ts'
import type { CostStore } from '../cost/types.ts'
import type { CostCapConfig } from '../cost/gate.ts'
import type { ModelBackendHealthSnapshot, ModelBackendStatus } from '../runtime/model-probe.ts'
import type { RouteController } from '../runtime/route-controller.ts'

/** builder 需要的运行时句柄子集；`startRuntime()` 的返回值结构上满足它。 */
export interface OwnerChatApp {
  ctx: Context
  ledger: Ledger
  memory?: MemoryStore
  persona?: PersonaStore
  skills?: SkillStore
  emotion?: EmotionStore
  clock?: WakeClock
  dbPath: string
  authority?: Authority
  approvalBridge?: ApprovalBridge
  backgroundActors?: BackgroundActorPool
  routeController?: RouteController
  mcp?: { snapshot(): import('../runtime/boot/mcp-wiring.ts').McpRuntimeSnapshot }
  draftTaskForSession?: (sessionId: string) => unknown
  /** V1-16：`/cost` 的观察位与额度闸门（运行时打不开费用库时为 undefined）。 */
  cost?: CostStore
  costCap?: CostCapConfig
  /** T1-a：会话结束自动蒸馏入口（未提供/关闭时返回 undefined）。 */
  distillSessionCards?: (sessionId: string) => Promise<SessionDistillRow | undefined>
  /** 模型后端探活（回合停滞时用）；未提供则不探，只给通用提示。 */
  probeModelBackend?: () => Promise<ModelBackendStatus>
  /** 运行期本地模型后端独立心跳快照（掉线时放行下一轮按需重拉）。 */
  modelBackendHealth?: { snapshot(): ModelBackendHealthSnapshot }
  /** RSI Stage 1：演进资产瞬态注入句柄（验收/驳回时回写归因）。 */
  metaAssetInjection?: { recordTaskOutcome(taskId: string, success: boolean, sessionId?: string): unknown }
  /** RSI Stage 1：回合黑匣子句柄（验收/驳回时把 verifying 阶段的 partial 单调收敛为 pass/fail）。 */
  episodeRecorder?: { finalizeTaskOutcome(taskId: string, verdict: 'pass' | 'fail' | 'cancelled'): unknown }
  /** Wave 2A：消费本会话因防死循环自动熔断而写入的一次性回执。 */
  consumeLoopAbortNotice?: (sessionId: string) => string | undefined
}

/** builder 需要的终端子集；`createTerminalServer()` 的返回值结构上满足它。 */
export interface OwnerChatTerm {
  pushHostOutput(text: string): void
  pushModelDelta(text: string): void
  pushTurnEnd(text: string): void
  requestApproval(info: ApprovalAsk): Promise<boolean>
  setAbortHandler?(fn: (() => boolean) | undefined): void
}

export interface OwnerChatDepsInput {
  app: OwnerChatApp
  /** 宿主回显出口：本地 REPL 写 stdout，远端接管道。必填——不做隐含推导。 */
  out: (text: string) => void
  /** 远端终端；提供时补模型增量/审批通道/回合结束推送，本地 REPL 不传。 */
  term?: OwnerChatTerm
  lines: AsyncIterable<ChatLineInput>
  /** 会话 id；本地 REPL 不传（每次启动新会话，chat.ts 自己生成 id），serve 传服务端 id。 */
  sessionId?: string
  workspace: string
  dataRoot: string
  provider: string
  model: string
  /** 每轮结束后的提示符回调（本地 REPL 用）。 */
  onIdle?: () => void
  onSessionChange?: (sessionId: string) => void
  onExternalSwitchRegister?: ChatDeps['onExternalSwitchRegister']
  switchPersonaChannel?: ChatDeps['switchPersonaChannel']
  /** T1-a 会话结束钩子（本地 REPL 用于自动蒸馏；远端可不传）。 */
  onSessionEnd?: (sessionId: string) => Promise<void> | void
  /** T1-a `/new` 或归档切走旧会话时的钩子；未传且 `app.distillSessionCards` 存在时自动绑定。 */
  onSessionRollover?: (endedSessionId: string) => Promise<void> | void
  /**
   * 首轮之前等本地模型后端就绪（入口在自动拉起后端时提供）。
   * 两侧入口同源：chat-serve 与 chat-main 都从 `waitForLocalBackend` 取。
   */
  awaitBackendReady?: () => Promise<{ ready: boolean; detail: string }>
}

export function buildOwnerChatDeps(input: OwnerChatDepsInput): ChatDeps {
  const {
    app, out, term, lines, sessionId, workspace, dataRoot, provider, model,
    onIdle, onSessionChange, onExternalSwitchRegister, switchPersonaChannel, onSessionEnd, onSessionRollover,
    awaitBackendReady,
  } = input
  const resolvedRollover = onSessionRollover ?? (
    app.distillSessionCards === undefined
      ? undefined
      : async (endedId: string) => {
        if (process.env.PRTS_DISTILL_ON_EXIT === '0') return
        const row = await app.distillSessionCards!(endedId)
        if (row === undefined || row.error !== undefined) return
        if (row.preferencesAdded + row.statesAdded > 0) {
          out(
            `[prts] 会话卡（${endedId}）：偏好 +${row.preferencesAdded}、状态 +${row.statesAdded}、跳过 ${row.skipped}\n`,
          )
        }
      }
  )
  const deps: ChatDeps = {
    ctx: app.ctx,
    lines,
    out,
    cwd: workspace,
    dataRoot,
    sessionId,
    ledger: app.ledger,
    // 2026-11-14 缺口：这一行以前只在 chat-main 有，serve 与 rig 都没有。
    memory: app.memory,
    persona: app.persona,
    skills: app.skills,
    emotion: app.emotion,
    clock: app.clock,
    // V1-16：费用句柄与闸门配置也从这一处进——`/cost` 与「超限不发」两处
    // 用的是同一份配置，不各读一次 env（两份会在重启前各说各的）。
    cost: app.cost,
    costCap: app.costCap,
    // 后端探活也走这一处：chat.ts 的停滞提示与启动自检必须是同一口径，
    // 两处各建一个探针会给出互相矛盾的结论（一边说可达、一边说没起）。
    probeModelBackend: app.probeModelBackend,
    ...(awaitBackendReady === undefined ? {} : { awaitBackendReady }),
    ...(app.modelBackendHealth === undefined ? {} : {
      isBackendDown: () => app.modelBackendHealth!.snapshot().state === 'down',
    }),
    dbPath: app.dbPath,
    authority: app.authority,
    approvalBridge: app.approvalBridge,
    backgroundActors: app.backgroundActors,
    ...(app.routeController === undefined ? {} : { routeController: app.routeController }),
    ...(app.mcp === undefined ? {} : { mcp: app.mcp }),
    draftTaskForSession: app.draftTaskForSession,
    onIdle,
    ...(app.metaAssetInjection === undefined && app.episodeRecorder === undefined && app.routeController === undefined ? {} : {
      onTaskOutcome: (taskId: string, success: boolean, sid?: string) => {
        try { app.metaAssetInjection?.recordTaskOutcome(taskId, success, sid) } catch { /* 归因失败不影响裁决 */ }
        try { app.episodeRecorder?.finalizeTaskOutcome(taskId, success ? 'pass' : 'fail') } catch { /* 黑匣子收敛失败不影响裁决 */ }
        if (sid !== undefined) {
          try { app.routeController?.maybeFallback(sid) } catch { /* 路由回落失败不影响裁决 */ }
        }
      },
    }),
    onSessionChange,
    ...(onExternalSwitchRegister === undefined ? {} : { onExternalSwitchRegister }),
    ...(switchPersonaChannel === undefined ? {} : { switchPersonaChannel }),
    onSessionEnd,
    onSessionRollover: resolvedRollover,
    ...(app.consumeLoopAbortNotice === undefined ? {} : { consumeLoopAbortNotice: app.consumeLoopAbortNotice }),
    dispatch: { workspace, provider, model },
  }
  // 远端形态才接的通道：本地缺省即「增量走 out、审批走 [y/N]」（见文件头）。
  if (term !== undefined) {
    deps.onAssistantDelta = (text) => term.pushModelDelta(text)
    deps.approvalChannel = { ask: (info) => term.requestApproval(info) }
    deps.onTurnEnd = (info) => term.pushTurnEnd(info.text ?? '')
    if (term.setAbortHandler !== undefined) {
      deps.onAbortRegister = (fn) => term.setAbortHandler?.(fn)
    }
  }
  return deps
}
