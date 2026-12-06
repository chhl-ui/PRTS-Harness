/**
 * 所有者通道服务端（P2 的 D2）：把命名管道的 push 消息流转成 runChat 需要的 pull 形态。
 *
 * ## 为什么需要这一层
 *
 * `runChat` 的输入是 `AsyncIterable<string>`（它按行 await），而管道是 push。
 * 中间必须有带缓冲的队列 + promise 在两边搭桥。这一层只搬运，不解析：`prompt`
 * 文本原样交给 runChat，`/accept`、`/tasks` 仍由 chat.ts 解析，管道模式与 REPL
 * 行为逐字一致。
 *
 * ## 会话代际：断开 ≠ 关闭（客户端寿命与运行时寿命解耦）
 *
 * 改造前：客户端断开 → `lines` 永久 EOF（`closed=true`）→ 服务端只能退出，
 * 运行时随客户端一起销毁（`chat-serve.ts` 的 finally）。
 *
 * 改造后本层提供 `accept()`：**每次客户端连接是一代会话**，断开只让本代输入流
 * EOF；服务端可以继续 `accept()` 下一个客户端，运行时与 agent 不跟着销毁。
 * `endSession()` 是服务端主动结束当前代（例如 `/exit` 之后）；`close()` 才是终局，
 * 关管道并让 `accept()` 返回 `undefined`。
 *
 * 单客户端约束不变：同一时刻只接受一个连接（runChat 是单会话长循环）。
 *
 * ## 状态机由 approvalChannel 驱动，不靠文本推断
 *
 * - `idle`：接受 prompt / status；approval.answer 一律回 stale-approval（没有 pending）。
 * - `awaiting-approval`：由 `requestApproval()` 进入并记下 pendingCallId；只接受
 *   callId 逐字相等的 approval.answer；此时到达的 prompt **回错不入队**——默默排队
 *   会让审批结束后凭空多出一轮对话。
 * - `closing`（服务端 close）：客户端断开或 `close()` 之后，入站请求全部回错，不再入队。
 *
 * ## 断开语义
 *
 * 客户端断开只做两件事：把未结算的审批按 false（拒绝）结算，然后让本代输入流
 * EOF。它**不中断飞行中的回合**——回合收敛由 chat.ts 的 `waitIdle(agent)` 控制
 * （默认上限 120s），本层拿不到 agent 句柄。所以「断开后模型调用数还在涨」是
 * 预期行为，衡量「是否停止接新活」的指标是**新回合起始数**，不是模型调用次数。
 */
import type { Socket } from 'node:net'
import type { ChatLineInput } from './prompt-attachments.ts'
import type {
  ActionCardPush,
  OwnerMutateRequest,
  OwnerMutateResultPush,
  OwnerPhase,
  OwnerPush,
  QueryRequest,
  QueryResultPush,
  RunProgressPush,
  StatePatchPush,
  ToolFeedDiff,
  ToolFeedKind,
  ToolFeedPreview,
  ToolPushExtra,
  VoiceBargeInRequest,
  VoiceState,
  VoiceStatePush,
} from './owner-protocol.ts'
import {
  extractPwshExitCode,
  extractToolResultText,
  isToolCallError,
  sanitizeConptyOutput,
  unwrapPwshCommand,
} from './pwsh-error-guard.ts'
import {
  actionCardPush,
  approvalRequestPush,
  decodeOwnerRequest,
  encode,
  errorPush,
  eventPush,
  lineParser,
  listenPipe,
  ownerMutateErrorPush,
  queryErrorPush,
  runProgressPush,
  statePatchPush,
  statusPush,
  toolPush,
  voiceStatePush,
} from './owner-protocol.ts'

export interface ApprovalAskInfo {
  callId: string
  tool: string
  capabilities: readonly string[]
  reason: string
}

/** 一代客户端连接：独立的输入队列，断开只结束自己。 */
interface Connection {
  queue: ChatLineInput[]
  waiters: ((v: ChatLineInput | null) => void)[]
  ended: boolean
}

export interface TerminalServer {
  /** 管道名（日志与测试用）。 */
  readonly pipeName: string
  /**
   * 等下一个客户端并返回该连接的输入流；`close()` 之后返回 `undefined`。
   * 已连接但尚未被 accept 消费的会话会被缓存，不会丢。
   */
  accept(): Promise<AsyncIterable<ChatLineInput> | undefined>
  /** 模型文本增量 → event{kind:'delta'}。 */
  pushModelDelta(text: string): void
  /** 宿主输出（/tasks 回显、批准结果、用法提示）→ event{kind:'host'}。 */
  pushHostOutput(text: string): void
  /** 回合结束 → event{kind:'turn-end'}。 */
  pushTurnEnd(text: string): void
  /** 工具活动 → tool push（call/result），支持可选富语义扩展字段。 */
  pushTool(
    phase: 'call' | 'result',
    callId: string,
    name: string,
    detail: string,
    isError?: boolean,
    extra?: ToolPushExtra,
  ): void
  /** 后台 Actor 遇未授权动作并自动阻塞时推送非阻塞动作卡（ADR-04 / P1-f）。 */
  pushActionCard(card: Omit<ActionCardPush, 'type'>): void
  /** 多分支探索运行进度节流推送（Stage E1 / §4.5）。 */
  pushRunProgress(ev: Omit<RunProgressPush, 'type'>): void
  /** 工作台直操后推送单调增量状态补丁（ADR-14 / P2-a）。 */
  pushStatePatch(patch: Omit<StatePatchPush, 'type' | 'seq'>): StatePatchPush
  /** 语音播报与打断状态推送（ADR-16 / P3-c）。 */
  pushVoiceState(sessionId: string, state: VoiceState, spokenOffset: number, turnId?: string): void
  /** 作为 ChatDeps.approvalChannel.ask 的实现。 */
  requestApproval(info: ApprovalAskInfo): Promise<boolean>
  /**
   * 注册/卸载「中止当前回合」处理器（P2b）。
   * 收到 `{type:'abort'}` 或 `/abort` 时走旁路触发，不排入下一轮 prompt 队列。
   */
  setAbortHandler(fn: (() => boolean) | undefined): void
  /** 当前是否已有客户端连着（便于测试与日志）。 */
  hasClient(): boolean
  /** 主动结束当前代会话（EOF + 断开该客户端）；不关管道，可重复调用。 */
  endSession(): void
  /** 关管道并让 accept 返回 undefined；幂等。 */
  close(): void
}

export interface TerminalServerOptions {
  /**
   * 只读查询处理器。
   *
   * 未注入时一切 `query` 回 `unavailable`——**而不是回 `error`**：客户端把无 id 的
   * `error{bad-request}` 判成「服务端不支持 query」并永久停用，回 `error` 会把
   * 「这一版没开查询」误报成协议不支持。处理器抛错由本层兜成 `internal`，
   * 一个查询不能把管道带崩。
   */
  onQuery?: (req: QueryRequest) => Promise<QueryResultPush>
  /**
   * 确定性直操处理器（`owner/mutate`，ADR-14 / P2-a）。
   * 未注入时一律回 `owner/mutate.result(ok: false, 'unavailable')`。
   */
  onMutate?: (req: OwnerMutateRequest) => Promise<OwnerMutateResultPush>
  /**
   * 语音插件 Barge-in 打断处理器（ADR-16 / P3-c）。
   */
  onVoiceBargeIn?: (req: VoiceBargeInRequest) => void | Promise<void>
}

/**
 * `chat:serve` 启动横幅里的管道行。
 *
 * 文案必须与本层的行为同源（见文件头「会话代际：断开 ≠ 关闭」）：**同一时刻**只接受
 * 一个客户端，但断开只让本代输入流 EOF，服务端继续 `accept()` 下一个。旧文案写成
 * 「断开后服务退出」，实测与之相反（2026-11-14：同一 endpoint 连两次都拿到 /tasks
 * 响应），且把排查引向「重连必然 ENOENT」的错误结论。
 *
 * 放在本模块而不是 chat-serve.ts：入口是顶层执行脚本（顶层 `process.exit(2)` +
 * `await startRuntime`），import 就会起服务，断言只能落在可安全 import 的模块上。
 * 本函数是纯函数，无副作用。
 */
export function serveBanner(pipeName: string): string {
  return `prts chat:serve — 管道：${pipeName}（同一时刻只接受一个客户端；断开只结束本代，服务端继续等下一个客户端）`
}

export function createTerminalServer(
  pipeName: string,
  options: TerminalServerOptions = {},
): TerminalServer {
  let closed = false
  let client: Socket | undefined
  let current: Connection | undefined
  /** 已连接但还没被 accept 取走的会话（客户端可能先于 accept 连上）。 */
  let pendingLines: AsyncIterable<ChatLineInput> | undefined
  let acceptWaiter: ((v: AsyncIterable<ChatLineInput> | undefined) => void) | undefined
  let phase: OwnerPhase = 'idle'
  let pending: { callId: string; resolve: (allow: boolean) => void; settled: boolean } | undefined
  let abortHandler: (() => boolean) | undefined
  /**
   * 客户端连上之前产生的宿主输出。
   *
   * 实测痛点：chat-serve 在 runChat 之前就 push 开场白与未结任务提示，
   * 那一刻还没有客户端，按「没有 client 就丢弃」处理会让开场消息永久消失——
   * 而人连上后看到的是一片空白，没有任何线索说明为什么。
   * 只缓存 host 类（delta / turn-end 是回合内产生的，没有客户端时本就不该发）。
   */
  const preamble: string[] = []
  const pendingActionCards: Array<Omit<ActionCardPush, 'type'>> = []
  const pendingPatches: StatePatchPush[] = []
  let patchSeq = 0
  const PREAMBLE_LIMIT = 50

  const pipe = listenPipe(pipeName)

  const push = (msg: OwnerPush): void => {
    if (client === undefined) return
    try { client.write(encode(msg)) } catch { /* 写失败等同断开，由 close 事件收尾 */ }
  }

  /** 把一行交给本代会话：有人等着就直接给，否则入队。 */
  const deliver = (conn: Connection, line: ChatLineInput): void => {
    const w = conn.waiters.shift()
    if (w !== undefined) w(line)
    else conn.queue.push(line)
  }

  /** 让一代输入流结束：唤醒所有等待者并给 null。 */
  const endConn = (conn: Connection): void => {
    conn.ended = true
    for (const w of conn.waiters.splice(0)) w(null)
  }

  /** 结算 pending 审批；settled 标志保证不二次 resolve。 */
  const settle = (allow: boolean): void => {
    const p = pending
    if (p === undefined || p.settled) return
    p.settled = true
    pending = undefined
    phase = 'idle'
    push(statusPush('idle'))
    p.resolve(allow)
  }

  const offerToAcceptor = (lines: AsyncIterable<ChatLineInput>): void => {
    if (acceptWaiter !== undefined) {
      const resolve = acceptWaiter
      acceptWaiter = undefined
      resolve(lines)
      return
    }
    pendingLines = lines
  }

  const onClientClose = (conn: Connection): void => {
    if (current !== conn) return
    client = undefined
    current = undefined
    // 未被 accept 消费就断了：丢弃，等下一个连接。
    pendingLines = undefined
    // 审批等待中客户端断线：按拒绝结算（fail-closed），否则 answerer 会永久挂起。
    settle(false)
    endConn(conn)
  }

  const onLine = (conn: Connection, msg: unknown): void => {
    if (conn.ended) return
    const req = decodeOwnerRequest(msg)
    if (req === null) {
      push(errorPush('bad-request', '无法识别的请求，已忽略'))
      return
    }
    if (req.type === 'status') {
      push(statusPush(phase))
      return
    }
    if (req.type === 'abort' || (req.type === 'prompt' && req.text.trim() === '/abort')) {
      // 中止当前回合走旁路：即使正处于 awaiting-approval 或 runChat 阻塞在 waitIdle，
      // 也能立即按拒绝（false）结算待决审批并调 abortHandler，且绝不排入下一轮 prompt 队列。
      settle(false)
      if (abortHandler !== undefined) {
        try { abortHandler() } catch { /* 处理器自身已打日志 */ }
      }
      return
    }
    if (req.type === 'voice.barge-in') {
      settle(false)
      if (options.onVoiceBargeIn !== undefined) {
        void Promise.resolve(options.onVoiceBargeIn(req)).catch((error) => {
          push(errorPush('internal', error instanceof Error ? error.message : String(error)))
        })
      } else {
        if (abortHandler !== undefined) {
          try { abortHandler() } catch { /* 处理器自身已打日志 */ }
        }
        push(voiceStatePush(req.sessionId ?? '', 'interrupted', req.spokenOffset, req.turnId))
      }
      return
    }
    if (req.type === 'query') {
      // 查询走旁路：不进 runChat 的输入迭代器，所以**任何相位都可查**（含
      // awaiting-approval），也不改 phase、不推 status——它是观测，不是对话。
      const handle = options.onQuery
      if (handle === undefined) {
        push(queryErrorPush(req.id, req.what, 'unavailable', '本服务端未启用只读查询'))
        return
      }
      void handle(req).then(
        (res) => push(res),
        (error) => push(queryErrorPush(req.id, req.what, 'internal',
          error instanceof Error ? error.message : String(error))),
      )
      return
    }
    if (req.type === 'owner/mutate') {
      // 控制面板直操同样走旁路：任意相位（含 awaiting-approval）皆可执行，不改审批状态机。
      const handle = options.onMutate
      if (handle === undefined) {
        push(ownerMutateErrorPush(req.id, req.op, 'unavailable', '本服务端未启用确定性直操（owner/mutate）'))
        return
      }
      void handle(req).then(
        (res) => push(res),
        (error) => push(ownerMutateErrorPush(req.id, req.op, 'internal',
          error instanceof Error ? error.message : String(error))),
      )
      return
    }
    if (req.type === 'approval.answer') {
      if (pending === undefined) {
        push(errorPush('stale-approval', '当前没有待审批请求'))
        return
      }
      if (pending.callId !== req.callId) {
        push(errorPush('stale-approval', `应答的 callId 与待审批请求不符（期望 ${pending.callId}）`))
        return
      }
      settle(req.allow)
      return
    }
    // prompt
    if (closed) {
      push(errorPush('internal', '通道已关闭'))
      return
    }
    if (pending !== undefined) {
      // 不排队：排队会让审批结束后凭空多出一轮对话。
      push(errorPush('bad-request', '正在等待审批应答，本轮 prompt 未入队'))
      return
    }
    deliver(
      conn,
      req.attachments !== undefined && req.attachments.length > 0
        ? { text: req.text, attachments: req.attachments }
        : req.text,
    )
  }

  const onBadLine = (raw: string): void => {
    push(errorPush('bad-request', `不是合法 JSON 行（长度 ${raw.length}）`))
  }

  const makeLines = (conn: Connection): AsyncIterable<ChatLineInput> => ({
    [Symbol.asyncIterator](): AsyncIterator<ChatLineInput> {
      return {
        next(): Promise<IteratorResult<ChatLineInput>> {
          const queued = conn.queue.shift()
          if (queued !== undefined) return Promise.resolve({ value: queued, done: false })
          if (conn.ended || closed) return Promise.resolve({ value: undefined as never, done: true })
          return new Promise<IteratorResult<ChatLineInput>>((resolve) => {
            conn.waiters.push((v) => {
              if (v === null) resolve({ value: undefined as never, done: true })
              else resolve({ value: v, done: false })
            })
          })
        },
      }
    },
  })

  pipe.server.on('connection', (socket: Socket) => {
    if (client !== undefined) {
      // 单客户端：runChat 是单会话长循环，多客户端会争抢同一个输入迭代器。
      try {
        socket.write(encode(errorPush('busy', '已有客户端连接，同一时刻只接受一个')))
        socket.end()
      } catch { /* 对端已断 */ }
      return
    }
    client = socket
    phase = 'idle'
    const conn: Connection = { queue: [], waiters: [], ended: false }
    current = conn
    socket.on('data', lineParser((msg) => onLine(conn, msg), onBadLine))
    socket.on('close', () => onClientClose(conn))
    socket.on('error', () => onClientClose(conn))
    // 补发客户端连上之前产生的宿主输出（开场白、未结任务提示）、待处理动作卡与增量状态补丁。
    for (const text of preamble.splice(0)) push(eventPush('host', text))
    for (const card of pendingActionCards.splice(0)) push(actionCardPush(card))
    for (const p of pendingPatches.splice(0)) push(p)
    push(statusPush(phase))
    offerToAcceptor(makeLines(conn))
  })

  return {
    pipeName,
    accept(): Promise<AsyncIterable<ChatLineInput> | undefined> {
      if (closed) return Promise.resolve(undefined)
      if (pendingLines !== undefined) {
        const lines = pendingLines
        pendingLines = undefined
        return Promise.resolve(lines)
      }
      return new Promise<AsyncIterable<ChatLineInput> | undefined>((resolve) => { acceptWaiter = resolve })
    },
    pushModelDelta(text: string): void { push(eventPush('delta', text)) },
    pushHostOutput(text: string): void {
      if (client === undefined && preamble.length < PREAMBLE_LIMIT) preamble.push(text)
      push(eventPush('host', text))
    },
    pushTurnEnd(text: string): void { push(eventPush('turn-end', text)) },
    pushTool(phase, callId, name, detail, isError, extra): void {
      push(toolPush(phase, callId, name, detail, isError, extra))
    },
    pushActionCard(card: Omit<ActionCardPush, 'type'>): void {
      if (client === undefined) {
        if (pendingActionCards.length < PREAMBLE_LIMIT) pendingActionCards.push(card)
        return
      }
      push(actionCardPush(card))
    },
    pushRunProgress(ev: Omit<RunProgressPush, 'type'>): void {
      if (client === undefined) return
      push(runProgressPush(ev))
    },
    pushStatePatch(patch: Omit<StatePatchPush, 'type' | 'seq'>): StatePatchPush {
      patchSeq += 1
      const full = statePatchPush(patchSeq, patch.domain, patch.op, patch.patch, patch.receipt, patch.ts)
      if (client === undefined) {
        if (pendingPatches.length < PREAMBLE_LIMIT) pendingPatches.push(full)
        return full
      }
      push(full)
      return full
    },
    pushVoiceState(sessionId: string, state: VoiceState, spokenOffset: number, turnId?: string): void {
      push(voiceStatePush(sessionId, state, spokenOffset, turnId))
    },
    requestApproval(info: ApprovalAskInfo): Promise<boolean> {
      return new Promise<boolean>((resolve) => {
        if (closed || client === undefined) {
          // 没有人能回答：按拒绝结算，不挂着。与 DSH 无 answerer 时的 fail-closed 同向。
          resolve(false)
          return
        }
        pending = { callId: info.callId, resolve, settled: false }
        phase = 'awaiting-approval'
        push(approvalRequestPush(info.callId, info.tool, info.capabilities, info.reason))
        push(statusPush(phase))
      })
    },
    setAbortHandler(fn): void {
      abortHandler = fn
    },
    hasClient(): boolean { return client !== undefined },
    endSession(): void {
      const conn = current
      const socket = client
      settle(false)
      current = undefined
      client = undefined
      pendingLines = undefined
      if (conn !== undefined) endConn(conn)
      try { socket?.destroy() } catch { /* 已断 */ }
    },
    close(): void {
      if (closed) return
      closed = true
      settle(false)
      const conn = current
      const socket = client
      current = undefined
      client = undefined
      pendingLines = undefined
      pipe.close()
      if (conn !== undefined) endConn(conn)
      // 主动断开客户端：只把引用置空的话，对端要等服务端进程真正退出才能感知，
      // 而进程退出前还可能有一段 dispose 时间——实测客户端会一直挂着。
      try { socket?.destroy() } catch { /* 已断 */ }
      if (acceptWaiter !== undefined) {
        const resolve = acceptWaiter
        acceptWaiter = undefined
        resolve(undefined)
      }
    },
  }
}

export interface AttachToolFeedOptions {
  /**
   * 仅转发当前前台主会话的工具事件，避免后台作业/唤醒时钟/探索子分支的工具调用
   * 流入前台并把桌面端误锁在 `running` 相位。不传时保持全量转发（向后兼容旧单测）。
   */
  sessionIdFilter?: () => string
}

function classifyToolKind(name: string): ToolFeedKind {
  if (name === 'pwsh' || name === 'bash') return 'shell'
  if (name === 'read' || name === 'prts_doc_inspect') return 'read'
  if (name === 'write' || name === 'edit') return 'edit'
  if (name === 'glob' || name === 'grep' || name === 'prts_kb_search') return 'search'
  if (name.startsWith('prts_memory_') || name.startsWith('prts_intent_')) return 'memory'
  if (
    name.startsWith('prts_task_')
    || name.startsWith('prts_step_')
    || name.startsWith('prts_explore_')
    || name === 'prts_subtask'
  ) return 'task'
  if (name.startsWith('prts_web_') || name.startsWith('prts_academic_')) return 'web'
  return 'other'
}

function baseNameOf(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.length === 0 ? p : parts[parts.length - 1]
}

function clipText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false }
  return { text: `${text.slice(0, maxChars)}\n…(已截断，共 ${text.length} 字符)`, truncated: true }
}

function firstNonEmptyLine(text: string, maxLen = 88): string {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line !== '') return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line
  }
  return ''
}

function normalizeToolArgs(name: string, args: unknown): unknown {
  if ((name === 'pwsh' || name === 'bash') && args !== null && typeof args === 'object' && !Array.isArray(args)) {
    const rec = args as Record<string, unknown>
    if (typeof rec.command === 'string') {
      const unwrapped = unwrapPwshCommand(rec.command)
      if (unwrapped !== rec.command) return { ...rec, command: unwrapped }
    }
  }
  return args
}

function extractCallPresentation(
  name: string,
  kind: ToolFeedKind,
  normArgs: unknown,
): { title: string; preview?: ToolFeedPreview; path?: string; command?: string } {
  const rec = normArgs !== null && typeof normArgs === 'object' && !Array.isArray(normArgs)
    ? normArgs as Record<string, unknown>
    : undefined
  const pathVal = typeof rec?.path === 'string'
    ? rec.path
    : typeof rec?.file_path === 'string'
      ? rec.file_path
      : undefined
  const cmdVal = typeof rec?.command === 'string' ? rec.command : undefined

  if (kind === 'shell' && cmdVal !== undefined) {
    const first = firstNonEmptyLine(cmdVal, 72)
    const clipped = clipText(cmdVal, 2400)
    return {
      title: first || name,
      command: cmdVal,
      preview: { lang: 'pwsh', command: clipped.text, ...(clipped.truncated ? { truncated: true } : {}) },
    }
  }
  if ((kind === 'read' || kind === 'edit') && pathVal !== undefined) {
    const label = baseNameOf(pathVal)
    const range = typeof rec?.offset === 'number' && typeof rec?.limit === 'number'
      ? ` L${rec.offset}–${rec.offset + rec.limit}`
      : ''
    return {
      title: `${label}${range}`,
      path: pathVal,
      preview: { path: pathVal },
    }
  }
  if (kind === 'search') {
    const pat = typeof rec?.pattern === 'string'
      ? rec.pattern
      : typeof rec?.query === 'string'
        ? rec.query
        : ''
    const title = pat !== '' ? `${name} · ${pat.slice(0, 64)}` : name
    return {
      title,
      ...(pathVal !== undefined ? { path: pathVal } : {}),
      preview: {
        ...(pathVal !== undefined ? { path: pathVal } : {}),
        ...(rec !== undefined ? { argsJson: clipText(JSON.stringify(rec, null, 2), 1600).text } : {}),
      },
    }
  }
  if (rec !== undefined) {
    const hint = typeof rec.query === 'string'
      ? rec.query
      : typeof rec.url === 'string'
        ? rec.url
        : typeof rec.title === 'string'
          ? rec.title
          : typeof rec.taskId === 'string'
            ? rec.taskId
            : ''
    const title = hint !== '' ? `${name} · ${hint.slice(0, 60)}` : name
    const clipped = clipText(JSON.stringify(rec, null, 2), 1800)
    return {
      title,
      preview: { argsJson: clipped.text, ...(clipped.truncated ? { truncated: true } : {}) },
    }
  }
  return { title: name }
}

function countDiffDelta(diffs: readonly ToolFeedDiff[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const d of diffs) {
    const oldLines = d.oldText === '' ? [] : d.oldText.split(/\r?\n/)
    const newLines = d.newText === '' ? [] : d.newText.split(/\r?\n/)
    // 简明行级统计：去除相同首尾后计数，足以给卡片标题展示直观的 +N / -M。
    let s = 0
    while (s < oldLines.length && s < newLines.length && oldLines[s] === newLines[s]) s += 1
    let oe = oldLines.length - 1
    let ne = newLines.length - 1
    while (oe >= s && ne >= s && oldLines[oe] === newLines[ne]) { oe -= 1; ne -= 1 }
    removed += Math.max(0, oe - s + 1)
    added += Math.max(0, ne - s + 1)
  }
  return { added, removed }
}

function buildResultExtra(
  name: string,
  kind: ToolFeedKind,
  result: unknown,
  isError: boolean,
  durationMs: number | undefined,
  pending: { command?: string; path?: string } | undefined,
): { extra: ToolPushExtra; errDetail: string } {
  const rec = result !== null && typeof result === 'object' ? result as Record<string, unknown> : undefined
  const meta = rec?.meta !== null && typeof rec?.meta === 'object' ? rec.meta as Record<string, unknown> : undefined
  const rawText = sanitizeConptyOutput(extractToolResultText(result))
  const exitCode = extractPwshExitCode(name, result)

  const extra: ToolPushExtra = {
    kind,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  }

  // 1) shell（pwsh / bash）
  if (kind === 'shell') {
    const cleaned = rawText.trimEnd()
    const lineCount = cleaned === '' ? 0 : cleaned.split(/\r?\n/).length
    const clippedOut = clipText(cleaned, 4000)
    const clippedCmd = pending?.command !== undefined ? clipText(pending.command, 2000).text : undefined
    extra.summary = exitCode !== undefined
      ? (exitCode === 0 ? `exit 0 · ${lineCount} 行` : `exit ${exitCode} · ${firstNonEmptyLine(cleaned, 56) || '执行失败'}`)
      : (isError ? firstNonEmptyLine(cleaned, 64) || '执行失败' : `${lineCount} 行输出`)
    extra.preview = {
      lang: 'pwsh',
      ...(clippedCmd !== undefined ? { command: clippedCmd } : {}),
      output: clippedOut.text,
      ...(clippedOut.truncated ? { truncated: true } : {}),
    }
    return { extra, errDetail: firstNonEmptyLine(cleaned, 160) }
  }

  // 2) edit / write（利用 DSH result.meta.diffs）
  if (kind === 'edit' && meta !== undefined && Array.isArray(meta.diffs)) {
    const diffs: ToolFeedDiff[] = []
    for (const rawD of meta.diffs.slice(0, 4)) {
      if (rawD === null || typeof rawD !== 'object') continue
      const d = rawD as Record<string, unknown>
      const oldText = typeof d.oldText === 'string' ? clipText(d.oldText, 3000).text : ''
      const newText = typeof d.newText === 'string' ? clipText(d.newText, 3000).text : ''
      diffs.push({
        ...(typeof d.path === 'string' ? { path: d.path } : {}),
        oldText,
        newText,
      })
    }
    const pathStr = typeof meta.path === 'string' ? meta.path : pending?.path
    if (diffs.length > 0) {
      const { added, removed } = countDiffDelta(diffs)
      const op = meta.operation === 'create' ? '新建' : meta.operation === 'overwrite' ? '覆写' : '修改'
      extra.summary = `${op} +${added} -${removed} 行`
      extra.preview = {
        ...(pathStr !== undefined ? { path: pathStr } : {}),
        diffs,
        ...(meta.diffs.length > 4 ? { truncated: true } : {}),
      }
      return { extra, errDetail: firstNonEmptyLine(rawText, 160) }
    }
  }

  // 3) read（利用 DSH result.meta.lines）
  if (kind === 'read' && meta !== undefined && Array.isArray(meta.lines)) {
    const lines = meta.lines
      .slice(0, 80)
      .map((item) => (item !== null && typeof item === 'object' ? String((item as { text?: unknown }).text ?? '') : ''))
    const offset = typeof meta.offset === 'number' ? meta.offset : 1
    const totalLines = typeof meta.totalLines === 'number' ? meta.totalLines : lines.length
    const pathStr = typeof meta.path === 'string' ? meta.path : pending?.path
    const lang = typeof meta.lang === 'string' ? meta.lang : undefined
    const joined = clipText(lines.join('\n'), 4000)
    extra.summary = `读取 ${meta.lines.length} / ${totalLines} 行`
    extra.preview = {
      ...(pathStr !== undefined ? { path: pathStr } : {}),
      ...(lang !== undefined ? { lang } : {}),
      offset,
      totalLines,
      output: joined.text,
      ...(joined.truncated || meta.lines.length > 80 ? { truncated: true } : {}),
    }
    return { extra, errDetail: firstNonEmptyLine(rawText, 160) }
  }

  // 4) search（glob / grep 的 meta.paths / meta.files）
  if (kind === 'search' && meta !== undefined) {
    const rawList = Array.isArray(meta.paths)
      ? meta.paths
      : Array.isArray(meta.files)
        ? meta.files
        : undefined
    if (rawList !== undefined) {
      const matches = rawList.slice(0, 30).map((x) => String(x))
      const total = typeof meta.total === 'number' ? meta.total : rawList.length
      const truncated = meta.truncated === true || rawList.length > 30
      extra.summary = `命中 ${total} 项${truncated ? '（已截断）' : ''}`
      extra.preview = { matches, total, ...(truncated ? { truncated: true } : {}) }
      return { extra, errDetail: firstNonEmptyLine(rawText, 160) }
    }
  }

  // 5) 通用兜底（prts_* 与无 meta 结果）
  const trimmed = rawText.trim()
  if (trimmed !== '') {
    const clipped = clipText(trimmed, 2500)
    extra.summary = firstNonEmptyLine(trimmed, 72)
    extra.preview = {
      output: clipped.text,
      ...(pending?.path !== undefined ? { path: pending.path } : {}),
      ...(clipped.truncated ? { truncated: true } : {}),
    }
  } else {
    extra.summary = isError ? '执行失败' : '完成'
  }
  return { extra, errDetail: firstNonEmptyLine(trimmed, 160) }
}

/**
 * 把工具活动翻译成 tool push 挂到 ctx 上（M3 + 富遥测升级）。
 *
 * - `tools/execute`（waterfall，守卫已过、工具未跑）→ phase 'call'；
 *   **必须调 next()**，cordis waterfall 不调会 veto 整条链。
 * - `tools/result`（emit）→ phase 'result'，带真实 `isError`（含 pwsh 非零退出码）、`durationMs`、`summary`、`preview`。
 * - 传入 `sessionIdFilter` 时仅转发当前主会话，避免后台/时钟工具误触发前台运行态。
 *
 * 全程观测、绝不否决：任何一步抛错都只静默——feed 挂了不能连累工具执行。
 * chat-serve.ts 与 test/runtime/terminal-pipe.test.ts 的 rig 都要调它
 * （rig 与入口同构是那条测试文件自己的纪律）。
 * 返回 detach；ctx 缺 on/events.on 时返回 noop。
 */
export function attachToolFeed(
  ctx: unknown,
  term: TerminalServer,
  opts: AttachToolFeedOptions = {},
): () => void {
  const c = ctx as {
    on?(name: string, fn: (exec: unknown, next: () => unknown) => unknown): () => void
    events?: { on?(name: string, fn: (exec: unknown, result: unknown) => void): () => void }
  }
  const trunc = (v: unknown, n = 160): string => {
    try {
      const s = typeof v === 'string' ? v : JSON.stringify(v)
      return s === undefined ? '' : s.length > n ? s.slice(0, n) + '…' : s
    } catch { return '' }
  }
  const pendingCalls = new Map<string, { startedAtMs: number; kind: ToolFeedKind; command?: string; path?: string }>()
  const matchesSession = (exec: { agent?: { session?: { id?: unknown } } }): boolean => {
    if (opts.sessionIdFilter === undefined) return true
    const sid = exec.agent?.session?.id
    if (typeof sid !== 'string' || sid === '') return true
    const cur = opts.sessionIdFilter()
    return cur === '' || sid === cur
  }

  const offExecute = c.on?.('tools/execute', (execution: unknown, next: () => unknown) => {
    try {
      const exec = execution as {
        callId?: unknown
        name?: unknown
        arguments?: unknown
        agent?: { session?: { id?: unknown } }
      }
      if (typeof exec.name === 'string' && matchesSession(exec)) {
        const callId = String(exec.callId ?? '')
        const kind = classifyToolKind(exec.name)
        const normArgs = normalizeToolArgs(exec.name, exec.arguments)
        const pres = extractCallPresentation(exec.name, kind, normArgs)
        if (callId !== '') {
          if (pendingCalls.size > 200) {
            const firstKey = pendingCalls.keys().next().value
            if (firstKey !== undefined) pendingCalls.delete(firstKey)
          }
          pendingCalls.set(callId, {
            startedAtMs: Date.now(),
            kind,
            ...(pres.command !== undefined ? { command: pres.command } : {}),
            ...(pres.path !== undefined ? { path: pres.path } : {}),
          })
        }
        term.pushTool('call', callId, exec.name, trunc(normArgs), undefined, {
          kind,
          title: pres.title,
          ...(pres.preview !== undefined ? { preview: pres.preview } : {}),
        })
      }
    } catch { /* 观测失败不否决 */ }
    return next()
  })
  const offResult = c.events?.on?.('tools/result', (execution: unknown, result: unknown) => {
    try {
      const exec = execution as {
        callId?: unknown
        name?: unknown
        agent?: { session?: { id?: unknown } }
      }
      if (typeof exec.name !== 'string' || !matchesSession(exec)) return
      const callId = String(exec.callId ?? '')
      const pending = callId !== '' ? pendingCalls.get(callId) : undefined
      if (callId !== '') pendingCalls.delete(callId)
      const kind = pending?.kind ?? classifyToolKind(exec.name)
      const durationMs = pending !== undefined ? Math.max(0, Date.now() - pending.startedAtMs) : undefined
      const isError = isToolCallError(exec.name, result)
      const { extra, errDetail } = buildResultExtra(exec.name, kind, result, isError, durationMs, pending)
      term.pushTool(
        'result',
        callId,
        exec.name,
        isError ? (errDetail || trunc(result)) : '',
        isError,
        extra,
      )
    } catch { /* 观测失败不否决 */ }
  })
  return () => {
    pendingCalls.clear()
    offExecute?.()
    offResult?.()
  }
}
