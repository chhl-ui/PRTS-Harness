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
  VoiceBargeInRequest,
  VoiceState,
  VoiceStatePush,
} from './owner-protocol.ts'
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
  queue: string[]
  waiters: ((v: string | null) => void)[]
  ended: boolean
}

export interface TerminalServer {
  /** 管道名（日志与测试用）。 */
  readonly pipeName: string
  /**
   * 等下一个客户端并返回该连接的输入流；`close()` 之后返回 `undefined`。
   * 已连接但尚未被 accept 消费的会话会被缓存，不会丢。
   */
  accept(): Promise<AsyncIterable<string> | undefined>
  /** 模型文本增量 → event{kind:'delta'}。 */
  pushModelDelta(text: string): void
  /** 宿主输出（/tasks 回显、批准结果、用法提示）→ event{kind:'host'}。 */
  pushHostOutput(text: string): void
  /** 回合结束 → event{kind:'turn-end'}。 */
  pushTurnEnd(text: string): void
  /** 工具活动 → tool push（call/result）。 */
  pushTool(phase: 'call' | 'result', callId: string, name: string, detail: string, isError?: boolean): void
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
  let pendingLines: AsyncIterable<string> | undefined
  let acceptWaiter: ((v: AsyncIterable<string> | undefined) => void) | undefined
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
  const deliver = (conn: Connection, line: string): void => {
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

  const offerToAcceptor = (lines: AsyncIterable<string>): void => {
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
    deliver(conn, req.text)
  }

  const onBadLine = (raw: string): void => {
    push(errorPush('bad-request', `不是合法 JSON 行（长度 ${raw.length}）`))
  }

  const makeLines = (conn: Connection): AsyncIterable<string> => ({
    [Symbol.asyncIterator](): AsyncIterator<string> {
      return {
        next(): Promise<IteratorResult<string>> {
          const queued = conn.queue.shift()
          if (queued !== undefined) return Promise.resolve({ value: queued, done: false })
          if (conn.ended || closed) return Promise.resolve({ value: undefined as never, done: true })
          return new Promise<IteratorResult<string>>((resolve) => {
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
    accept(): Promise<AsyncIterable<string> | undefined> {
      if (closed) return Promise.resolve(undefined)
      if (pendingLines !== undefined) {
        const lines = pendingLines
        pendingLines = undefined
        return Promise.resolve(lines)
      }
      return new Promise<AsyncIterable<string> | undefined>((resolve) => { acceptWaiter = resolve })
    },
    pushModelDelta(text: string): void { push(eventPush('delta', text)) },
    pushHostOutput(text: string): void {
      if (client === undefined && preamble.length < PREAMBLE_LIMIT) preamble.push(text)
      push(eventPush('host', text))
    },
    pushTurnEnd(text: string): void { push(eventPush('turn-end', text)) },
    pushTool(phase, callId, name, detail, isError): void {
      push(toolPush(phase, callId, name, detail, isError))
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

/**
 * 把工具活动翻译成 tool push 挂到 ctx 上（M3）。
 *
 * - `tools/execute`（waterfall，守卫已过、工具未跑）→ phase 'call'；
 *   **必须调 next()**，cordis waterfall 不调会 veto 整条链。
 * - `tools/result`（emit）→ phase 'result'，带 isError。
 *
 * 全程观测、绝不否决：任何一步抛错都只静默——feed 挂了不能连累工具执行。
 * chat-serve.ts 与 test/runtime/terminal-pipe.test.ts 的 rig 都要调它
 * （rig 与入口同构是那条测试文件自己的纪律）。
 * 返回 detach；ctx 缺 on/events.on 时返回 noop。
 */
export function attachToolFeed(ctx: unknown, term: TerminalServer): () => void {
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
  const offExecute = c.on?.('tools/execute', (execution: unknown, next: () => unknown) => {
    try {
      const exec = execution as { callId?: unknown; name?: unknown; arguments?: unknown }
      if (typeof exec.name === 'string') {
        term.pushTool('call', String(exec.callId ?? ''), exec.name, trunc(exec.arguments))
      }
    } catch { /* 观测失败不否决 */ }
    return next()
  })
  const offResult = c.events?.on?.('tools/result', (execution: unknown, result: unknown) => {
    try {
      const exec = execution as { callId?: unknown; name?: unknown }
      if (typeof exec.name !== 'string') return
      const isError = (result as { isError?: boolean }).isError === true
      term.pushTool('result', String(exec.callId ?? ''), exec.name, isError ? trunc(result) : '', isError)
    } catch { /* 观测失败不否决 */ }
  })
  return () => { offExecute?.(); offResult?.() }
}
