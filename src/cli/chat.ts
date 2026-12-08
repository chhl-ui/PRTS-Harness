/**
 * 所有者终端：进程内 REPL（设计 02 第 4 步的进程内版本）。
 *
 * 不做命名管道——那是「终端与运行时分离」和后续网页界面复用的基础设施，
 * 本轮先把「能人手对话」这件事兑现。
 *
 * 关于审批（E3）：本组合下审批**不会**被触发，原因已核实——
 * `dsh-tool-fs/lib/index.js:1134-1150` 的 `resolvePolicy` 在
 * `args.sandbox_permissions === void 0 || args.justification === void 0` 时
 * 直接 `return standingPolicy`（不发审批）；带参数重试则要求
 * `this.escalationModes.length > 0`，即组合里必须有 confining fs backend。
 * `config/prts.yml:27` 用的是 `@deepseek-ai/dsh-fs-local`，不是 confining 后端。
 * 所以终端不提供审批提示；等接入 confining fs backend 后再补。
 */
import { join } from 'node:path'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { buildUserMessageContent, type ChatLineInput } from '../runtime/prompt-attachments.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Ledger } from '../ledger/index.ts'
import type { MemoryStore } from '../memory/index.ts'
import type { PersonaStore } from '../persona/index.ts'
import type { SkillStore } from '../skills/index.ts'
import type { EmotionStore } from '../emotion/index.ts'
import {
  assistantAfterSeq, findArchiveRequest, resolveProgressHintMs, resolveTurnConvergeBeforeMs,
  resolveTurnTimeoutMs, turnAbandonNotice, turnConvergeSteerPrompt, waitIdle,
} from '../runtime/agent-turn.ts'
export {
  assistantAfterSeq, findArchiveRequest, resolveProgressHintMs, resolveTurnConvergeBeforeMs,
  resolveTurnTimeoutMs, turnAbandonNotice, turnConvergeSteerPrompt, waitIdle,
} from '../runtime/agent-turn.ts'
import { listSessions, renderSessionLine } from '../runtime/session-table.ts'
import {
  renderRetentionSummary, resolveRetentionDays, summarizeSessions,
} from '../runtime/session-retention.ts'
import { dispatchTasks } from '../runtime/dispatcher.ts'
import type { Authority } from '../authority/index.ts'
import type { BackgroundActorPool } from '../runtime/background-actors.ts'
import type { ApprovalBridge } from '../runtime/start.ts'
import type { WakeClock } from '../runtime/wake-clock.ts'
import { checkCostGate, type CostCapConfig } from '../cost/gate.ts'
import type { CostStore } from '../cost/types.ts'
import type { ModelBackendStatus } from '../runtime/model-probe.ts'
import type { RouteController } from '../runtime/route-controller.ts'
import { stallProbeMessage } from '../runtime/model-probe.ts'
import {
  runCorrect, runForget, runForgetSession, runIntent, runMemoryFind, runSessionsPrune,
} from './commands/memory-commands.ts'
import {
  runClock, runCost, runEffort, runMcp, runModel, runPersona, runRoute, runSandbox,
} from './commands/system-commands.ts'
import { runSkill } from './commands/skill-command.ts'
import {
  describeOpenTasks, renderTaskLine, runAccept, runBackgroundJobs, runBudget, runCancel,
  runCleanVerify, runDispatchBackground, runReject, runStepEnd, runStepRetry, runTaskApprove,
  runTaskBind, runTaskCommand, runTasks,
} from './commands/task-commands.ts'
export { describeOpenTasks, renderTaskLine } from './commands/task-commands.ts'

const NL = String.fromCharCode(10)

/**
 * `agent/assistant-stream` 的 payload 契约：`{ agent, frame: AssistantStreamFrame }`
 * （node_modules/@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts:107-140，
 *   事件声明同文件 :366-369；类型入口 index.d.ts:11 `export * from './runtime-types.ts'`）。
 * frame.type ∈ {start, chunk, end}；文本增量在 chunk 帧的 `chunk: StreamChunk`
 * （dsh-llm/lib/types/types.d.ts:434-441）里以 `{ type: 'text-delta', index, text }` 到达。
 */
function streamFrame(payload: unknown): AssistantStreamFrame | undefined {
  if (payload === null || typeof payload !== 'object') return undefined
  return (payload as { frame?: AssistantStreamFrame }).frame
}

/**
 * payload 里的 agent 属于哪个会话。
 *
 * **必须按它过滤**：`ctx.events` 是根 context 的事件总线，`agent/assistant-stream`
 * 会收到**所有** agent 的流。时钟（`wake-clock.ts`）起的是离屏会话，它说话时
 * 那些 delta 会流到同一个 handler——2026-11-10 真机实测，终端上出现的是
 * 「博士，任务…需要你介入处理。你好，博士。」两句拼在同一行，人分不清哪句
 * 是回答自己。返回 undefined 表示 payload 没有会话信息，此时不过滤（保持旧行为）。
 */
function payloadSessionId(payload: unknown): string | undefined {
  const session = (payload as { agent?: { session?: { id?: unknown } } })?.agent?.session
  const id = session?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * 取一帧的增量文本：只认 chunk 帧里的 text-delta。
 * 特意不放宽到 block-end 的 `block: { type: 'text', text }`——那样同一次回复会被算两遍
 * （text-delta 一遍 + 组装后的 block 又一遍），终端上就是重复输出。
 */
function extractStreamText(payload: unknown): string {
  const frame = streamFrame(payload)
  if (frame === undefined || frame.type !== 'chunk') return ''
  const chunk = frame.chunk
  if (chunk.type !== 'text-delta') return ''
  return chunk.text
}


/**
 * D2：审批通道收到的询问（只带判定所需的事实，不带 UI 语义）。
 * capabilities 来自 pre-execute 的暂存（start.ts 的 PendingApproval），
 * 是「本次操作会动到哪些能力」，不是渲染好的句子——怎么显示由客户端决定。
 */
export interface ApprovalAsk {
  callId: string
  tool: string
  capabilities: string[]
  reason: string
}

/** D2：一轮结束的事实。text 与 replies 同源（最后一次 attempt 优先）。 */
export interface TurnEndInfo {
  sessionId: string
  /** 1 起的回合序号，等于本会话已产出的 replies 条数。 */
  turn: number
  text: string
  /** 回合是否在 waitIdle 的时限内收敛；false 表示等超时了。 */
  settled: boolean
}

export interface ChatDeps {
  ctx: Context
  /** 逐行输入（纯文本或带多模态附件的对象）；EOF 或 '/exit' 结束。 */
  lines: AsyncIterable<ChatLineInput>
  /** 输出一段文本（不带换行）。 */
  out: (text: string) => void
  sessionId?: string
  cwd: string
  /** 数据根：回合结束后从会话日志兜底取文本。 */
  dataRoot: string
  /** 每轮结束后的回调，CLI 用来打提示符。 */
  onIdle?: () => void
  /** RSI Stage 1：owner 验收/驳回后的任务终态回调（演进资产归因）；抛错被吞。 */
  onTaskOutcome?: (taskId: string, success: boolean, sessionId?: string) => void
  /**
   * 会话结束回调（正常退出路径，`/switch` 后的最终 sessionId）。
   * T1-a 挂自动蒸馏；失败只打一行警告，不改变退出流程。
   */
  onSessionEnd?: (sessionId: string) => Promise<void> | void
  /** 任务账本；未提供时 /task 系列命令不可用（明确报错，不静默忽略）。 */
  ledger?: Ledger
  /** 记忆库句柄；未提供时 /memory /forget /correct 报不可用。 */
  memory?: MemoryStore
  /** 人格、技能、情绪库共享单句柄（未提供时对应命令报不可用或跳过）。 */
  persona?: PersonaStore
  skills?: SkillStore
  emotion?: EmotionStore
  /** core.sqlite 路径；forget 用它在同库记 K4 删除。 */
  dbPath?: string
  /**
   * E3 授权句柄（与运行时同库）。未提供时越界操作走 fail-closed：
   * pre-execute 仍会发起 ask，但没有 answerer 应答，结果是 'unavailable' → 拒绝。
   */
  authority?: Authority
  /** E3 审批桥：按 callId 取 pre-execute 暂存的 capabilities。 */
  approvalBridge?: ApprovalBridge
  /** ADR-04 后台 Actor 池：`/dispatch --bg` 与 `/bg` 使用。 */
  backgroundActors?: BackgroundActorPool
  /** 云端/本地双端点热切与混合路由控制器（`/route` 使用）。 */
  routeController?: RouteController
  /** 受管外部 MCP Server 运行态句柄（`/mcp` 使用）。 */
  mcp?: { snapshot(): import('../runtime/boot/mcp-wiring.ts').McpRuntimeSnapshot }
  /**
   * `/dispatch` 的分派参数（Router 侧一次性分派，worker 只回摘要）。
   * 未提供时该命令明确报不可用——不静默忽略，也不猜 provider/model。
   */
  dispatch?: {
    /** 子会话派生目录的根（workspace 根）。 */
    workspace: string
    provider: string
    model: string
  }
  /**
   * 自主时钟（§G2 / DESIGN-09）。注入后 `/clock` 才有观察位：读 `stats()` 或
   * 手动 `tick()` 一次。未注入（PRTS_CLOCK=off、记忆库没打开、测试上下文）时
   * 命令明确报不可用——静默什么都不做会让人以为时钟停摆。
   */
  clock?: WakeClock
  /**
   * V1-16 费用库句柄（`startRuntime` 的 `cost`）。注入后 `/cost` 才有观察位，
   * 未注入时命令明确报不可用——静默什么都不做会让人以为「没花钱」。
   */
  cost?: CostStore
  /**
   * 费用闸门配置（`PRTS_COST_CAP_USD` / `PRTS_COST_SINCE` 的解析结果）。
   * 只有 `capUsd` 有值时才真的拦：超限时**不发**这一轮（不是发完再截断），
   * 命令（`/cost`、`/forget` 等）不受影响——它们是 owner 通道，不花模型钱。
   */
  costCap?: CostCapConfig
  /** 模型后端探活（`app.probeModelBackend`）；未提供时停滞提示只给通用文案。 */
  probeModelBackend?: () => Promise<ModelBackendStatus>
  /**
   * 首轮之前（或运行中途心跳判定掉线后）等本地模型后端就绪（PRTS 刚拉起后端的加载窗口，实测 20–120s）。
   * 未提供时行为不变；不就绪也**不拦这一轮**——调用方自己打提示，回合照发（否则模型晚起就永远发不出消息）。
   */
  awaitBackendReady?: () => Promise<{ ready: boolean; detail: string }>
  /**
   * 运行期心跳是否已判定本地模型后端断开（`state === 'down'`）。
   * 为 true 时在下一轮发消息前重新触发 `awaitBackendReady`（按需自愈重拉，空闲期不偷偷抢显存）。
   */
  isBackendDown?: () => boolean
  /**
   * 本会话最近一次模型创建的 draft 任务（来自 startRuntime）。
   * 无参 /task-approve 靠它寻址——draft 不绑定会话，指针是唯一入口。
   * 未注入时 /task-approve 只接受显式 id，不崩。
   */
  draftTaskForSession?: (sessionId: string) => unknown
  /**
   * 会话切换通知（`/switch` `/new`，两者共用 applySwitch）。
   *
   * `sessionId` 是 runChat 的局部可变量，切换会整体替换它；宿主（chat-serve 的只读查询）
   * 要跟踪「当前是哪个会话」只能靠回调——启动时传进来的值是死的。
   */
  onSessionChange?: (sessionId: string) => void
  /**
   * D2：模型文本增量分流口。只承载模型回复的 text-delta——审批提示、宿主命令
   * 回显、命令报错仍只走 out，两者不混。未提供时行为不变（out 照写）。
   */
  onAssistantDelta?: (text: string) => void
  /**
   * D2：审批应答通道（远端客户端/前端用它应答 pre-execute 的审批）。
   * 提供时**完全不碰 lines**——否则通道与主循环会抢同一行（e3-approval 的
   * inputs 顺序断言依赖它）。返回值即裁决：true → allowed-once，false → rejected。
   * 需要 approvalBridge（取 capabilities）与 authority（落记录）同时在场，
   * 否则 answerer 不注册，审批仍走下游默认的 fail-closed。
   */
  approvalChannel?: {
    ask(info: ApprovalAsk): Promise<boolean>
  }
  /** D2：每轮结束回调，在 onIdle 之前触发；缺省无副作用。 */
  onTurnEnd?: (info: TurnEndInfo) => void
  /**
   * P2b：注册/卸载「中止当前回合」触发器（远端 `type:'abort'` / `/abort` 走旁路调用）。
   * 回调返回 `true` 表示确实中止了一个正在运行的回合，`false` 表示当前空闲。
   */
  onAbortRegister?: (abortFn: (() => boolean) | undefined) => void
  /**
   * 双人格独立频道外部切换注册器：供 chat-serve 的 `persona.switch` 在空闲时直接替换
   * runChat 的活跃 `(agent, sessionId)`，复用 `applySwitch` 复位中间态。
   */
  onExternalSwitchRegister?: (
    switchFn: ((agent: { status: string; followup(m: unknown): void; cancel?(c: unknown): void }, sessionId: string) => void) | undefined,
  ) => void
  /** 双人格独立频道切换入口（存在时 CLI `/persona <preset>` 同步切换独立会话）。 */
  switchPersonaChannel?: (preset: string) => Promise<{ active: string; sessionId: string; created: boolean }>
  /**
   * T1-a 远端与桌面链路：`/new` 新开会话或 `archive/requested` 模型归档切走旧会话时，
   * 对已完结的旧会话触发蒸馏钩子（普通 `/switch` 浏览切换不触发）。
   */
  onSessionRollover?: (endedSessionId: string) => Promise<void> | void
  /**
   * Wave 2A：取出并清除该会话因 `onLoopAbort` 自动熔断而记录的一次性回执。
   * 用于防止熔断强杀本轮时上游收到静默空串。
   */
  consumeLoopAbortNotice?: (sessionId: string) => string | undefined
}

export interface ChatResult {
  turns: number
  replies: string[]
  /** 最终会话 id（`/switch` 可能换过）；会话结束钩子与调用方用它定位会话。 */
  sessionId: string
}

/**
 * 跑一次 REPL 会话。返回后调用方负责 dispose。
 * 不含审批应答：本组合下审批不可达（见文件头）。
 */
export async function runChat(deps: ChatDeps): Promise<ChatResult> {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const ctx = deps.ctx as any
  const agents = ctx.get('agents') as {
    create(o: unknown): Promise<{ agent: { status: string; followup(m: unknown): void; steer?(m: unknown): void; cancel?(c: unknown): void } }>
    /** `/switch` 用：返回 bare Agent（不可 dispose，见 dsh-agent/lib/types/index.d.ts:138）。 */
    get?(id: string): { status: string; followup(m: unknown): void; steer?(m: unknown): void; cancel?(c: unknown): void } | undefined
  }
  const events = ctx.events as { on(name: string, fn: (e: unknown) => void): () => void } | undefined
  // agent/error 已由 startRuntime 挂的 error-report 写 stderr，不重复订阅。

  let sessionId = deps.sessionId ?? `prts-chat-${Date.now()}`
  // 续接（重连或显式复用同一 sessionId）：已有 live agent 时直接接管，不重复 create——
  // 同一 sessionId 再 create 会与 registry 里的旧条目冲突，新 agent 也接不上原会话上下文。
  const existing = agents.get?.(sessionId)
  // `/switch` 会替换目标：agent 与 sessionId 都必须是可重新赋值的绑定。
  const { agent: createdAgent } = existing === undefined
    ? await agents.create({
      sessionId,
      meta: { cwd: deps.cwd },
      agentOptions: {
        provider: 'deepseek-official',
        // 模型路由可覆盖：本地 Ollama（q38-gsq-iq3s）等通过 PRTS_LLM_MODEL 指定；
        // provider 名保持 deepseek-official（DSH 的 provider id），baseURL 由 DEEPSEEK_BASE_URL 覆盖。
        model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
      },
    })
    : { agent: existing }
  let agent = createdAgent

  /*
   * 会话身份：主会话必须在跑到第一个模型回合之前就注册好。
   * 「谁是主会话」是后续权限收窄与审计归属的依据，缺登记就等于作用域空白。
   * 注册失败按 fail-closed：报错并退出，不进入主循环——静默继续会让整段会话
   * 在没有身份记录的前提下照常对话，失败被藏到最后才暴露。
   */
  try {
    // 未注册才注册：重复注册会往审计链写重复的 session.registered 事件
    //（投影是幂等 upsert，事件不是）。重连续接同一会话时走的就是这条。
    if (deps.authority !== undefined && !deps.authority.hasSessionScope(sessionId)) {
      deps.authority.registerPrimarySession(sessionId)
    }
  } catch (error) {
    deps.out(`[prts] 会话身份注册失败：${error instanceof Error ? error.message : String(error)}\n`)
    return { turns: 0, replies: [], sessionId }
  }

  const replies: string[] = []
  /** E3 审批应答的解绑器；在 try 内赋值、finally 里解绑，故声明在 try 外。 */
  let offApproval: (() => void) | undefined
  /** 本回合已写到终端的流式文本（跨 attempt 只增不减，用来判断要不要走日志兜底）。 */
  let streamed = ''
  /** 首轮是否已等过本地后端就绪：只等一次，不给每轮加一次探测。 */
  let backendWaitDone = false
  /** 当前 attempt 累积到的完整文本；换 attempt 即重置（重试会从头重发 delta）。 */
  let attemptText = ''
  /**
   * 最后一次有模型输出出口被触碰的时刻（毫秒）。进度提示的唯一时间基准：
   * `waitIdle` 只轮询、不观测输出，所以「多久没动静」必须在这里维护。
   */
  let lastOutputAt = Date.now()
  let attemptId: AssistantStreamFrame['attemptId'] | undefined
  // 续接已有会话时，日志里已有历史 assistant 消息；seenSeq 必须从当前最大 seq 起，
  // 否则重连后的第一轮会把旧回复当成新回复再打一遍。
  let seenSeq = existing === undefined ? 0 : assistantAfterSeq(deps.dataRoot, sessionId, 0).seq
  // 增量直写终端：文本按 delta 到达即 out，不等回合收敛。
  // 已知限制：重试会起新 attempt 从头重发 delta，而已写入的终端内容撤不回来，
  // 此时终端上可能看到重复片段——本轮不做终端回滚。
  const off = events?.on('agent/assistant-stream', (e: unknown) => {
    // 只显示本会话 agent 的文本：根 context 的总线会收到所有 agent（含时钟的
    // 离屏会话），不过滤就会把别人会话的回复打进当前终端。
    const from = payloadSessionId(e)
    if (from !== undefined && from !== sessionId) return
    const frame = streamFrame(e)
    if (frame === undefined) return
    if (frame.attemptId !== attemptId) {
      attemptId = frame.attemptId
      attemptText = ''
    }
    const delta = extractStreamText(e)
    if (delta === '') return
    attemptText += delta
    streamed += delta
    lastOutputAt = Date.now()
    if (deps.onAssistantDelta !== undefined) deps.onAssistantDelta(delta)
    else deps.out(delta)
    // 模型文本出口见上：回调与 out 二选一，不可双写（否则 host 通道会混入模型文本）。
  })
  /**
   * 切换/新建会话后的公共状态复位：替换 agent/sessionId，清掉属于旧会话的中间态
   * （流式文本、attempt、日志 seq），并丢弃旧会话的待审批请求。
   */
  const applySwitch = (
    next: { status: string; followup(m: unknown): void; steer?(m: unknown): void; cancel?(c: unknown): void },
    target: string,
    opts: { alignSeenSeq?: boolean } = {},
  ): void => {
    // 旧会话的待审批请求必须丢弃：终端是同一个，切走后读到的 [y/N] 会应答错会话。
    deps.approvalBridge?.dropSession(sessionId)
    agent = next
    sessionId = target
    deps.onSessionChange?.(target)
    // 上一条回复的中间态与旧日志 seq 都属于旧会话，不能带进新会话。
    // 普通 `/switch` 保持 seenSeq = 0（兼容既有 SW4 契约）；外部频道切回已有历史会话时
    // 对齐目标日志末尾，避免兜底重播旧回复。
    streamed = ''
    attemptText = ''
    attemptId = undefined
    seenSeq = opts.alignSeenSeq === true ? assistantAfterSeq(deps.dataRoot, target, 0).seq : 0
  }

  const abortCurrentTurn = (): boolean => {
    if (agent.status !== 'running') {
      deps.out('[prts] 当前没有正在执行的回合\n')
      return false
    }
    deps.approvalBridge?.dropSession(sessionId)
    agent.cancel?.({ kind: 'user' })
    deps.out('[prts] 已中止当前回合\n')
    return true
  }
  deps.onAbortRegister?.(abortCurrentTurn)
  deps.onExternalSwitchRegister?.((next, target) => applySwitch(next, target, { alignSeenSeq: true }))

  try {
    // E3：审批应答与主循环共用同一个输入迭代器。审批发生在回合内，此时主循环
    // 正阻塞等回合收敛，两者不会同时消费同一行。
    const lineIter = deps.lines[Symbol.asyncIterator]()
    const readInput = async (): Promise<ChatLineInput | undefined> => {
      const r = await lineIter.next()
      return r.done === true ? undefined : r.value
    }
    const readLine = async (): Promise<string | undefined> => {
      const v = await readInput()
      if (v === undefined) return undefined
      return typeof v === 'string' ? v : v.text
    }

    /**
     * 费用闸门（V1-16）：博士开口之前判一次。
     *
     * 放在 followup 之前而不是回合结束之后：超限时**不发送**，发送后再截断
     * 已经花了钱，那不是闸门。命令分支都在这之前 `continue`，所以额度用尽
     * 时 `/cost`、`/forget`、`/tasks` 照常可用——它们是 owner 通道，不走模型。
     *
     * 库读不出来的告警只打一次：每轮刷同一行会把真正的内容挤掉。
     */
    let gateWarned = false
    const costBlocked = (): boolean => {
      const decision = checkCostGate(deps.cost, deps.costCap ?? {})
      if (decision.warning !== undefined && !gateWarned) {
        gateWarned = true
        deps.out(`[prts] ${decision.warning}\n`)
      }
      if (decision.ok) return false
      deps.out(decision.message ?? '[prts] 费用已超冻结额度，本轮未发送\n')
      return true
    }

    // E3：审批应答。只应答本运行时经 pre-execute 发起的请求（桥里能取到
    // capabilities）；取不到就交回下游默认行为（无 answerer 时是 fail-closed 的
    // 'unavailable'），不越权代答别的来源的审批。
    offApproval = (deps.authority === undefined || deps.approvalBridge === undefined)
      ? undefined
      : (ctx as unknown as {
        on(name: string, fn: (...a: never[]) => unknown): () => void
      }).on(
        'approval/request',
        (async (req: unknown, next: () => unknown) => {
          const r = req as { callId?: unknown; reason?: unknown }
          const p = deps.approvalBridge?.take(String(r.callId))
          if (p === undefined) return next()
          const reason = typeof r.reason === 'string' ? r.reason : ''
          let ok: boolean
          if (deps.approvalChannel !== undefined) {
            // D2：有通道就不读 lines。通道抛错按「没人应答」处理 → 拒绝，
            // 不因异常而默许（审批的缺省必须是 fail-closed）。
            const ask: ApprovalAsk = { callId: p.callId, tool: p.tool, capabilities: p.capabilities, reason }
            try {
              ok = await deps.approvalChannel.ask(ask)
            } catch (error) {
              deps.out(`[prts] 审批通道失败：${error instanceof Error ? error.message : String(error)}\n`)
              ok = false
            }
          } else {
            // 无通道：保持原来的本地 [y/N] 交互。
            deps.out(`\n[审批] 工具 ${p.tool} 请求越界操作：\n`)
            for (const c of p.capabilities) deps.out(`  · ${c}\n`)
            if (reason !== '') deps.out(`  理由：${reason}\n`)
            deps.out('  批准本次？[y/N] ')
            const answer = (await readLine()) ?? ''
            ok = /^y(es)?$/i.test(answer.trim())
          }
          try {
            deps.authority?.recordOwnerDecision({
              sessionId: p.sessionId,
              callId: p.callId,
              tool: p.tool,
              capabilities: p.capabilities,
              outcome: ok ? 'allowed-once' : 'denied',
            })
          } catch (error) {
            deps.out(`[prts] 审批结果记录失败：${error instanceof Error ? error.message : String(error)}\n`)
            // 写不进记录就等于没批准——必须按拒绝走，不能假装成功。
            return 'rejected'
          }
          deps.out(ok ? '[prts] 已批准本次\n' : '[prts] 已拒绝\n')
          return ok ? 'allowed-once' : 'rejected'
        }) as never,
      )

    // 归档事件游标：独立于 seenSeq（后者在切换时清零），只用于事件去重。
    let archiveCursor = 0
    for (;;) {
      // 模型请求归档：回合结束后在这里执行切换，下一次对话就落在新会话里。
      // 放在 readLine 之前——否则用户不输入，归档永远不执行（readLine 是阻塞的）。
      // 游标独立于 seenSeq：seenSeq 在切换时会被清零，不能拿它当事件去重依据。
      const archiveSeq = findArchiveRequest(deps.dataRoot, sessionId, archiveCursor)
      if (archiveSeq !== null) {
        archiveCursor = archiveSeq
        const newId = `prts-chat-${Date.now()}`
        let registered = true
        // 先注册身份再 create：与 /new、spawnSubtask 同一顺序，消除「已创建但未注册」的窗口。
        if (deps.authority !== undefined) {
          try {
            deps.authority.registerPrimarySession(newId)
          } catch (error) {
            registered = false
            deps.out(`[prts] 归档中止：新会话身份注册失败 ${error instanceof Error ? error.message : String(error)}\n`)
          }
        }
        if (registered) {
          try {
            const archived = await agents.create({
              sessionId: newId,
              meta: { cwd: deps.cwd },
              agentOptions: {
                provider: 'deepseek-official',
                model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
              },
            })
            const prevSessionId = sessionId
            applySwitch(archived.agent, newId)
            archiveCursor = 0
            deps.out(`[prts] 已归档上一段，新会话 ${newId}\n`)
            if (deps.onSessionRollover !== undefined) {
              void Promise.resolve(deps.onSessionRollover(prevSessionId)).catch((err) => {
                deps.out(`[prts] 旧会话蒸馏失败：${err instanceof Error ? err.message : String(err)}\n`)
              })
            }
          } catch (error) {
            // create 失败要释放刚注册的身份，不留幽灵会话；原会话保持不变。
            try { deps.authority?.releaseSession(newId) } catch { /* 释放失败不掩盖主错误 */ }
            deps.out(`[prts] 归档失败，留在当前会话：${error instanceof Error ? error.message : String(error)}\n`)
          }
        }
        deps.onIdle?.()
      }

      const rawItem = await readInput()
      if (rawItem === undefined) break
      const raw = typeof rawItem === 'string' ? rawItem : rawItem.text
      const turnAttachments = typeof rawItem === 'string' ? undefined : rawItem.attachments
      const line = raw.trim()
      if (line === '') continue
      if (line === '/exit' || line === '/quit') break
      if (line === '/abort') {
        abortCurrentTurn()
        deps.onIdle?.()
        continue
      }
      // ---- 宿主命令：不触发模型回合，走 owner 通道 ----
      if (line === '/task' || line.startsWith('/task ')) {
        await runTaskCommand(deps, sessionId, line.slice('/task'.length).trim())
        continue
      }
      // 命令边界必须带空格：裸前缀会把 `/task-approvexx` 当成 `/task-approve`、
      // `/rejectxxx` 当成 `/reject`（理由取 x）去执行——错打一条命令的后果是
      // 执行了一个破坏性动作，而不是报未知命令。2026-11-14 PRTS 自己的文档审计发现
      // 这三条与其余 23 条不一致，`test/cli/command-boundary.test.ts` 钉住。
      if (line === '/task-approve' || line.startsWith('/task-approve ')) {
        await runTaskApprove(deps, line.slice('/task-approve'.length).trim(), sessionId)
        continue
      }
      // 崩溃/关机后把已有任务接回本会话——`/task-approve` 只处理 draft，接不回 active。
      if (line === '/task-bind' || line.startsWith('/task-bind ')) {
        await runTaskBind(deps, line.slice('/task-bind'.length).trim(), sessionId)
        continue
      }
      // 启动恢复把中断步骤标成 unknown；非幂等步骤只有 owner 能重试（模型无权）。
      if (line === '/step-retry' || line.startsWith('/step-retry ')) {
        await runStepRetry(deps, line.slice('/step-retry'.length).trim())
        continue
      }
      if (line === '/step-end' || line.startsWith('/step-end ')) {
        await runStepEnd(deps, line.slice('/step-end'.length).trim())
        continue
      }
      // ---- P0-2a 所有者记忆命令：不触发模型回合 ----
      if (line === '/memory' || line.startsWith('/memory ')) {
        await runMemoryFind(deps, line.slice('/memory'.length).trim())
        continue
      }
      if (line === '/forget-session' || line.startsWith('/forget-session ')) {
        await runForgetSession(deps, line.slice('/forget-session'.length).trim())
        continue
      }
      if (line === '/forget' || line.startsWith('/forget ')) {
        await runForget(deps, line.slice('/forget'.length).trim())
        continue
      }
      if (line === '/correct' || line.startsWith('/correct ')) {
        await runCorrect(deps, line.slice('/correct'.length).trim())
        continue
      }
      if (line === '/intent' || line.startsWith('/intent ')) {
        await runIntent(deps, line.slice('/intent'.length).trim())
        continue
      }
      // 所有者裁决命令：全部走 owner 通道，不经模型工具层。
      if (line === '/accept' || line.startsWith('/accept ')) {
        await runAccept(deps, line.slice('/accept'.length).trim(), sessionId)
        continue
      }
      if (line === '/reject' || line.startsWith('/reject ')) {
        await runReject(deps, '', line.slice('/reject'.length).trim(), sessionId)
        continue
      }
      if (line === '/cancel' || line.startsWith('/cancel ')) {
        await runCancel(deps, line.slice('/cancel'.length).trim(), sessionId)
        continue
      }
      if (line === '/budget' || line.startsWith('/budget ')) {
        await runBudget(deps, '', line.slice('/budget'.length).trim(), sessionId)
        continue
      }
      if (line === '/tasks' || line.startsWith('/tasks ')) {
        await runTasks(deps, line.slice('/tasks'.length).trim())
        continue
      }
      if (line === '/verify-clean' || line.startsWith('/verify-clean ')) {
        await runCleanVerify(deps, line.slice('/verify-clean'.length).trim(), sessionId, costBlocked)
        continue
      }
      if (line === '/bg' || line.startsWith('/bg ')) {
        await runBackgroundJobs(deps, line.slice('/bg'.length).trim())
        continue
      }
      // ---- Wave 3：会话表（live ∪ disk），只读 ----
      // 保留策略执行口：/sessions prune [天数] [--yes]（先列计划，带 --yes 才删）。
      if (line === '/sessions prune' || line.startsWith('/sessions prune ')) {
        await runSessionsPrune(deps, line.slice('/sessions prune'.length).trim())
        continue
      }
      if (line === '/sessions') {
        const rows = listSessions({
          sessionsRoot: join(deps.dataRoot, 'dsh-home', 'sessions'),
          agents: (ctx.get('agents') as unknown as { list?(): Array<{ session?: { id?: string } }> } | undefined),
        })
        if (rows.length === 0) {
          deps.out('[prts] 还没有会话记录\n')
        } else {
          for (const r of rows) deps.out(renderSessionLine(r) + '\n')
        }
        // 保留策略的观察位：体量与过期数都在这里说，不靠博士自己去翻目录。
        const policy = resolveRetentionDays()
        for (const problem of policy.problems) deps.out(`[prts] ${problem}\n`)
        deps.out(renderRetentionSummary(summarizeSessions(rows, Date.now(), policy.days), policy.days) + '\n')
        deps.onIdle?.()
        continue
      }
      // ---- V1-16 费用观察位（owner 通道；只读，不受自身闸门影响）----
      if (line === '/cost') {
        await runCost(deps)
        continue
      }
      // ---- 自主时钟的观察位（owner 通道；只读统计或手动 tick 一次）----
      if (line === '/clock' || line.startsWith('/clock ')) {
        await runClock(deps, line.slice('/clock'.length).trim())
        continue
      }
      // ---- 人格预设查看/切换（owner 通道；重启后生效）----
      if (line === '/persona' || line.startsWith('/persona ')) {
        await runPersona(deps, line.slice('/persona'.length).trim())
        continue
      }
      // ---- V1-09 技能库：评估 / 采用 / 拒绝 / 退役 / 恢复（owner 通道；下一轮生效）----
      if (line === '/skill' || line.startsWith('/skill ')) {
        await runSkill(deps, line.slice('/skill'.length).trim())
        continue
      }
      // ---- 模型后端预设（owner 通道；重启当前入口后生效）----
      if (line === '/model' || line.startsWith('/model ')) {
        await runModel(deps, line.slice('/model'.length).trim())
        continue
      }
      // ---- 外部 MCP Server 管理（owner 通道；配置变更重启后生效）----
      if (line === '/mcp' || line.startsWith('/mcp ')) {
        await runMcp(deps, line.slice('/mcp'.length).trim())
        continue
      }
      // ---- 思考强度热切（off/low/high/max；下一轮生效）----
      if (line === '/effort' || line.startsWith('/effort ')) {
        await runEffort(deps, agent as Parameters<typeof runEffort>[1], line.slice('/effort'.length).trim())
        continue
      }
      // ---- 云端/本地双端点路由热切（auto/local/cloud/status；免重启）----
      if (line === '/route' || line.startsWith('/route ')) {
        await runRoute(
          deps,
          agent as Parameters<typeof runRoute>[1],
          sessionId,
          line.slice('/route'.length).trim(),
        )
        continue
      }
      // ---- 沙箱三档切换（仅可查看 / 工作区内修改 / 完全权限）----
      if (line === '/sandbox' || line.startsWith('/sandbox ')) {
        await runSandbox(deps, ctx, agent as { session?: { append?(type: string, data: unknown): void } }, line.slice('/sandbox'.length).trim())
        continue
      }
      // ---- Wave 3 第二步：会话切换（设计 docs/design-switch-session.md）----
      // 只切到**已存在**的 live 会话；恢复历史会话是 resume，不走这条命令。
      if (line === '/switch' || line.startsWith('/switch ')) {
        const target = line.slice('/switch'.length).trim()
        if (target === '') {
          deps.out('[prts] 用法：/switch <sessionId>（/sessions 查看可用会话）\n')
          deps.onIdle?.()
          continue
        }
        if (target === sessionId) {
          deps.out(`[prts] 已经在这个会话（${target}）\n`)
          deps.onIdle?.()
          continue
        }
        const next = agents.get?.(target)
        if (next === undefined) {
          deps.out(`[prts] 没有活跃会话 ${target}；/sessions 查看可用会话\n`)
          deps.onIdle?.()
          continue
        }
        // 先补身份再改状态：注册失败时保持原会话，不留下「已切换但无身份」的半截状态。
        if (deps.authority !== undefined && !deps.authority.hasSessionScope(target)) {
          try {
            deps.authority.registerPrimarySession(target)
          } catch (error) {
            deps.out(`[prts] 会话身份注册失败，未切换：${error instanceof Error ? error.message : String(error)}\n`)
            deps.onIdle?.()
            continue
          }
        }
        applySwitch(next, target)
        deps.out(`[prts] 已切到 ${target}\n`)
        deps.onIdle?.()
        continue
      }
      // ---- Wave 3 第二步：新建会话（设计 Q3 最小入口的 `/new`）----
      if (line === '/new') {
        const newId = `prts-chat-${Date.now()}`
        // 先注册身份再 create：与 spawnSubtask 同一顺序，消除「已创建但未注册」的窗口。
        if (deps.authority !== undefined) {
          try {
            deps.authority.registerPrimarySession(newId)
          } catch (error) {
            deps.out(`[prts] 新会话身份注册失败：${error instanceof Error ? error.message : String(error)}\n`)
            deps.onIdle?.()
            continue
          }
        }
        let created: { agent: { status: string; followup(m: unknown): void } }
        try {
          created = await agents.create({
            sessionId: newId,
            meta: { cwd: deps.cwd },
            agentOptions: {
        provider: 'deepseek-official',
        // 模型路由可覆盖：本地 Ollama（q38-gsq-iq3s）等通过 PRTS_LLM_MODEL 指定；
        // provider 名保持 deepseek-official（DSH 的 provider id），baseURL 由 DEEPSEEK_BASE_URL 覆盖。
        model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
      },
          })
        } catch (error) {
          // create 失败要释放刚注册的身份，不留幽灵会话；原会话保持不变。
          try { deps.authority?.releaseSession(newId) } catch { /* 释放失败不掩盖主错误 */ }
          deps.out(`[prts] 新建会话失败：${error instanceof Error ? error.message : String(error)}\n`)
          deps.onIdle?.()
          continue
        }
        const prevSessionId = sessionId
        applySwitch(created.agent, newId)
        deps.out(`[prts] 已新建会话 ${newId}\n`)
        if (deps.onSessionRollover !== undefined) {
          void Promise.resolve(deps.onSessionRollover(prevSessionId)).catch((err) => {
            deps.out(`[prts] 旧会话蒸馏失败：${err instanceof Error ? err.message : String(err)}\n`)
          })
        }
        deps.onIdle?.()
        continue
      }
      // ---- Wave 3 分派器：Router 侧把任务交给 worker，只回摘要（--bg 走异步后台 Actor 池）----
      if (line === '/dispatch --bg' || line.startsWith('/dispatch --bg ')) {
        await runDispatchBackground(deps, line.slice('/dispatch --bg'.length).trim(), sessionId, costBlocked)
        continue
      }
      if (line === '/dispatch' || line.startsWith('/dispatch ')) {
        const task = line.slice('/dispatch'.length).trim()
        if (task === '') {
          deps.out('[prts] 用法：/dispatch <任务>（worker 只回摘要）\n')
          deps.onIdle?.()
          continue
        }
        if (deps.dispatch === undefined || deps.authority === undefined) {
          deps.out('[prts] 未配置分派器（需要 dispatch 配置与 authority），/dispatch 不可用\n')
          deps.onIdle?.()
          continue
        }
        // /dispatch 会起子会话、花模型钱，与普通回合走同一道闸门。
        if (costBlocked()) {
          deps.onIdle?.()
          continue
        }
        const results = await dispatchTasks({
          ctx: deps.ctx,
          authority: deps.authority,
          workspace: deps.dispatch.workspace,
          dataRoot: deps.dataRoot,
          parentSessionId: sessionId,
          provider: deps.dispatch.provider,
          model: deps.dispatch.model,
        }, [{ task }])
        const r = results[0]
        if (r === undefined) {
          deps.out('[prts] 分派失败：没有返回结果\n')
        } else if (!r.ok) {
          deps.out(`[prts] 分派失败：${r.error ?? '未知错误'}\n`)
        } else if (r.summary.trim() === '') {
          deps.out(`[prts] 分派完成（${r.sessionId}），子会话没有产出文本\n`)
        } else {
          deps.out(`[prts] 分派完成（${r.sessionId}）：\n${r.summary}\n`)
        }
        deps.onIdle?.()
        continue
      }
      // 费用闸门：超限就不发这一轮（见上面 costBlocked 的注释）。
      if (costBlocked()) {
        deps.onIdle?.()
        continue
      }
      // 本地后端冷启动窗口，或运行中途心跳判定已断开：发消息前先等/按需重拉就绪，
      // 否则这一轮会挂到回合超时。不就绪也照发——只打一行原因。
      if ((!backendWaitDone || deps.isBackendDown?.() === true) && deps.awaitBackendReady !== undefined) {
        backendWaitDone = true
        const backend = await deps.awaitBackendReady()
        if (!backend.ready) {
          deps.out(`[prts] 本地模型后端未就绪（${backend.detail}）；本轮可能等到回合超时。${NL}`)
        }
      }
      streamed = ''
      attemptText = ''
      lastOutputAt = Date.now()
      const turnTimeoutMs = resolveTurnTimeoutMs()
      const progressHintMs = resolveProgressHintMs(turnTimeoutMs)
      const convergeBeforeMs = resolveTurnConvergeBeforeMs(turnTimeoutMs)
      let stallHinted = false
      let convergeSteered = false
      /** 本回合一收敛就置真：探活结果若晚于收敛到达，不再打印（否则像事后炮）。 */
      let turnSettled = false
      const pollCallback = (): ((elapsedMs: number) => void) | undefined => {
        if (progressHintMs <= 0 && convergeBeforeMs <= 0) return undefined
        return (elapsedMs: number) => {
          // 临近硬超时前发一次 steer 收口引导，要求停止新工具调用并汇总已有证据。
          if (convergeBeforeMs > 0 && !convergeSteered && elapsedMs >= turnTimeoutMs - convergeBeforeMs) {
            convergeSteered = true
            if (agent.status === 'running' && typeof agent.steer === 'function') {
              const remainingMs = Math.max(1_000, turnTimeoutMs - elapsedMs)
              try {
                agent.steer(createUserMessage({
                  content: [{ type: 'text', text: turnConvergeSteerPrompt(remainingMs) }],
                  source: { kind: 'user' },
                }))
              } catch { /* 收口引导失败不中断当前回合 */ }
            }
          }
          if (progressHintMs <= 0 || stallHinted) return
          const silentMs = Date.now() - lastOutputAt
          if (silentMs < progressHintMs) return
          stallHinted = true
          // 只走 out，不进 replies / onAssistantDelta：这句说的是「还在等」，
          // 不是模型说的话。REPL 直跑时它与模型文本同在一个 stdout，唯一的区分手段
          // 是 `[prts]` 前缀（本文件既有惯例）；chat-serve 那边还有 host 通道分流。
          deps.out(`[prts] 已等待 ${Math.round(silentMs / 1000)}s 尚未收到模型输出，回合仍在等待`
            + '（后端可能未响应；上限见 PRTS_TURN_TIMEOUT_MS）\n')
          // 探活把「后端没起来」与「模型在生成」分开：这两种状态在终端上都
          // 表现成没有输出，但对博士的下一步完全不同（去启动服务 vs 继续等）。
          // 探测是异步的（默认 1.5s），期间回合可能已经收敛——那样就不打了。
          const probe = deps.probeModelBackend
          if (probe === undefined) return
          void probe().then((status) => {
            if (turnSettled) return
            deps.out(stallProbeMessage(status) + NL)
          }).catch(() => { /* 探活失败只是「不知道」，不能成为新的失败面 */ })
        }
      }
      let userContent: unknown[] = [{ type: 'text', text: line }]
      if (turnAttachments !== undefined && turnAttachments.length > 0) {
        const attachmentsStore = (ctx as unknown as { get(name: string): unknown }).get('attachments') as
          Pick<AttachmentStore, 'saveImage'> | undefined
        const protectedRoots = [
          ...(deps.authority?.protectedRootPaths() ?? []),
          deps.dataRoot,
        ]
        const built = await buildUserMessageContent({
          text: line,
          attachments: turnAttachments,
          workspace: deps.cwd,
          protectedRoots,
          ...(attachmentsStore === undefined ? {} : { attachmentsStore }),
        })
        userContent = built.content
        for (const rej of built.rejected) {
          deps.out(`[prts] 附件已忽略（${rej.path}）：${rej.reason}\n`)
        }
      }
      agent.followup(createUserMessage({
        content: userContent as never,
        source: { kind: 'user' },
      }))
      const settled = await waitIdle(agent, turnTimeoutMs, pollCallback())
      turnSettled = true
      if (!settled) {
        // 硬超时必须中止仍在跑的 agent 并短暂等它退出，防止僵尸回合继续占着本机 GPU 槽位。
        deps.approvalBridge?.dropSession(sessionId)
        try { agent.cancel?.({ kind: 'system' }) } catch { /* 取消失败不掩盖超时回执 */ }
        const drainDeadline = Date.now() + Math.min(3_000, Math.max(200, Math.floor(turnTimeoutMs / 10)))
        while (agent.status !== 'idle' && Date.now() < drainDeadline) {
          await new Promise((r) => setTimeout(r, 50))
        }
        deps.out(turnAbandonNotice())
      }
      // 日志兜底：某 provider 只发完整 block 不发 text-delta 时全靠它。
      // 会话日志的 assistant/message 可能晚于 status 变 idle 落盘，所以要多试几次；
      // 但已经流式写过终端就不空等（原来无条件等满 3 秒，是纯延迟）。
      let fromLog = assistantAfterSeq(deps.dataRoot, sessionId, seenSeq)
      for (let i = 0; i < 30 && streamed === '' && fromLog.text === ''; i++) {
        await new Promise((r) => setTimeout(r, 100))
        fromLog = assistantAfterSeq(deps.dataRoot, sessionId, seenSeq)
      }
      seenSeq = fromLog.seq
      // 仅当一个 delta 都没写出去时，才把日志文本打到终端；两者都空就不输出空行。
      // 仅当一个 delta 都没写出去时，才把日志文本交给同一个出口；否则日志兜底的
      // 模型文本会以 host 身份出现（chat-serve 把 out 接到 host 通道）。
      if (streamed === '' && fromLog.text.length > 0) {
        if (deps.onAssistantDelta !== undefined) deps.onAssistantDelta(fromLog.text)
        else deps.out(fromLog.text)
      }
      // replies 仍存整段（不是逐片）：最后一次 attempt 的文本优先，其次终端所见，再其次日志。
      const turnText = attemptText || streamed || fromLog.text
      const abortNotice = deps.consumeLoopAbortNotice?.(sessionId)
      let text: string
      if (turnText !== '') {
        text = turnText
      } else if (abortNotice !== undefined && abortNotice.trim() !== '') {
        text = `[${abortNotice.trim()}]`
        if (deps.onAssistantDelta !== undefined) deps.onAssistantDelta(text)
        else deps.out(text)
      } else if (!settled) {
        // 超时（settled=false）且三路都没内容时**不许 push 空串**：上游会把空串当成
        // 「模型无话可说」，而不是「回合没跑完」——V1-18 正是这样白跑掉 15 题的
        // （端点崩了，runChat 不抛错，只把每题跑成空回复）。
        text = '[回合未收敛：等待超时且无任何输出]'
      } else {
        text = ''
      }
      replies.push(text)
      deps.onTurnEnd?.({ sessionId, turn: replies.length, text, settled })
      deps.onIdle?.()
    }
  } finally {
    deps.onAbortRegister?.(undefined)
    deps.onExternalSwitchRegister?.(undefined)
    off?.()
    offApproval?.()
  }
  if (deps.onSessionEnd !== undefined) {
    try {
      await deps.onSessionEnd(sessionId)
    } catch (error) {
      // 退出路径上的增强步骤：失败只让博士看见一行，不改变「已退出」这个事实。
      deps.out(`[prts] 会话结束蒸馏失败：${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
  return { turns: replies.length, replies, sessionId }
}
