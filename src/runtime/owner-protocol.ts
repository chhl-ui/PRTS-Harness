/**
 * 所有者通道词表：prts-terminal 与 runtime 之间的命名管道协议。
 *
 * 传输层（按行 JSON、坏行不抛出、命名管道连接）完全复用 supervisor/protocol.ts，
 * 本文件只定义词表与管道名范式——不重写编解码。
 *
 * 管道名用随机 UUID 而非固定/可预测名：这是**可用性措施**，只消除「发布瞬间抢注同名管道」
 * 的窗口，不是安全边界。名称会写进数据根下的 endpoint 文件，而沙箱可读 dataRoot（H3），
 * 所以它对「读到名称后直接连」零贡献——P2 的安全只有 T1 验的 IL 隔离这一道。
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export { encode, lineParser, listenPipe, pipeConnect } from '../supervisor/protocol.ts'

/**
 * 所有者通道管道名：`\\.\pipe\prts-term-<随机 UUID 去横线>`。
 * 与 supervisor/protocol.ts 的 runtimePipeName() 同范式。
 */
export function ownerTermPipeName(): string {
  return `\\\\.\\pipe\\prts-term-${randomUUID().replace(/-/g, '')}`
}

/** 所有者通道的 endpoint 文件名（写在数据根下，客户端从这里读管道名）。 */
export const OWNER_ENDPOINT_FILE = 'terminal.endpoint'

// ---------------------------------------------------------------- 请求（客户端 → 服务端）

export type PromptAttachmentKind = 'image' | 'pdf' | 'docx' | 'xlsx' | 'file'

export interface PromptAttachment {
  path: string
  kind: PromptAttachmentKind
  name?: string
  mimeType?: string
}

/** 发一句话给模型。所有 `/` 开头的命令也走这里——它们是 prompt 文本，不是协议消息。 */
export interface PromptRequest {
  type: 'prompt'
  text: string
  /** 可选多模态/文件附件（工作区内路径，服务端强制做路径域收敛）。 */
  attachments?: PromptAttachment[]
}

/**
 * 审批应答。callId 必须与服务端 pending 的 callId 逐字相等：
 * 不匹配时服务端回 error{code:'stale-approval'} 且**不结算**该审批。
 */
export interface ApprovalAnswerRequest {
  type: 'approval.answer'
  callId: string
  allow: boolean
}

export interface StatusRequest {
  type: 'status'
}

/**
 * 中止当前正在执行的模型回合（P2b）。
 *
 * 与 `/cancel`（账本任务相位变更）严格区分：`abort` 只取消当前飞行中的模型回合
 * （及结算待决审批为 false），走服务端旁路，不进入 `runChat` 的下一轮 prompt 队列。
 */
export interface AbortRequest {
  type: 'abort'
}

/**
 * 只读查询（桌面端任务 / 会话 / 记忆 / 意图页面的数据源）。
 *
 * 只读是硬边界：查询不写账本、不写会话事件、不落记忆 turn、不进审计；所有写操作
 * （验收、驳回、取消、批准、切档、遗忘、更正、切会话）继续走 `/` 命令，owner 通道的
 * 写路径与审计链原样不动。
 *
 * `id` 由客户端生成、响应原样带回——管道上没有请求-响应配对关系，靠它区分
 * 「这一条结果对应哪一次查询」。
 */
export interface QueryRequest {
  type: 'query'
  id: string
  what: QueryWhat
  args?: QueryArgs
}

export type QueryWhat =
  | 'tasks'
  | 'sessions'
  | 'intents'
  | 'memory'
  | 'sandbox'
  | 'proactive'
  | 'assets'
  | 'devices'
  | 'health'
  | 'persona'
  | 'model'
  | 'kb'
  | 'cost'
  | 'trial'
  | 'background'
  | 'runs'
  | 'continuity'
  | 'transcript'
  | 'evolution'
  | 'mcp'

export interface QueryArgs {
  /** `what='memory'` 必填、`what='kb'` 可选：检索词。 */
  query?: string
  /** `what='intents'`：true = 含已触发 / 已取消（缺省只看 pending）。 */
  all?: boolean
  /** `what='kb'`（1..20）或 `what='transcript'`（1..200）：返回条数上限。 */
  limit?: number
  /** `what='kb'`：按 chunkId 精确读回原文全块。 */
  chunkId?: string
  /** `what='runs'`：可选过滤单个探索运行 ID。 */
  runId?: string
  /** `what='transcript'` 必填：要回看历史记录的目标会话 ID。 */
  sessionId?: string
}

export type OwnerMutateOp =
  | 'task.activate'
  | 'task.pause'
  | 'task.resume'
  | 'task.unblock'
  | 'task.cancel'
  | 'task.accept'
  | 'task.reject'
  | 'task.bind'
  | 'memory.pin'
  | 'memory.unpin'
  | 'silence.focus'
  | 'persona.switch'
  | 'skill.adopt'
  | 'skill.retire'
  | 'taint.clear'
  | 'note.read'
  | 'note.dismiss'
  | 'asset.approve'
  | 'asset.rollback'
  | 'asset.sweep'
  | 'evolution.capture'
  | 'evolution.reflect'
  | 'evolution.sync-skills'
  | 'l3.draft'
  | 'l3.approve'
  | 'l3.disable'
  | 'device.confirm'
  | 'device.safe-reset'
  | 'model.select'
  | 'model.effort'
  | 'model.route'
  | 'bg.cancel'
  | 'bg.resume'
  | 'run.steer'
  | 'run.prune'
  | 'run.promote'
  | 'kb.ingest'
  | 'kb.remove'
  | 'mcp.upsert'
  | 'mcp.toggle'
  | 'mcp.remove'
  | 'mcp.add-preset'

/**
 * 语音插件 Barge-in 打断请求（ADR-16 / P3-c）：
 * 走旁路实时停播、中止当前回合，并写入 `spoken_offset` 精准对齐听觉边界。
 */
export interface VoiceBargeInRequest {
  type: 'voice.barge-in'
  sessionId?: string
  spokenOffset: number
  turnId?: string
  userUtterance?: string
}

/**
 * 控制面板确定性直操内核命令（ADR-14 / P2-a）：
 * 仅在所有者命名管道上存在，固定 `{ kind: 'owner' }` actor，绝不进入模型工具面。
 */
export interface OwnerMutateRequest {
  type: 'owner/mutate'
  id: string
  op: OwnerMutateOp | string
  args?: Record<string, unknown>
}

export type OwnerRequest =
  | PromptRequest
  | ApprovalAnswerRequest
  | StatusRequest
  | AbortRequest
  | QueryRequest
  | OwnerMutateRequest
  | VoiceBargeInRequest

// ---------------------------------------------------------------- 推送（服务端 → 客户端）

/**
 * `delta` = 模型文本增量；`host` = deps.out 的宿主回显（服务端进程自身要说的文本必须走这里，
 * 不能只写 stdout——分离后没人看得到）；`turn-end` = 一轮结束。
 */
export type OwnerEventKind = 'delta' | 'host' | 'turn-end'

export interface EventPush {
  type: 'event'
  kind: OwnerEventKind
  text: string
}

export interface ApprovalRequestPush {
  type: 'approval.request'
  callId: string
  tool: string
  capabilities: readonly string[]
  reason: string
}

/** 终端侧相位：`idle` 空闲、`running` 回合进行中、`awaiting-approval` 正在等审批应答。 */
export type OwnerPhase = 'idle' | 'running' | 'awaiting-approval'

export interface StatusPush {
  type: 'status'
  phase: OwnerPhase
}

/**
 * 只读查询的回执。
 *
 * `bad-request` 包含「`what` 未知」与「`memory` 缺 `query`」；它走 `query.result`
 * 而不是 `error`，是因为客户端按 id 配对结果——收到没有 id 的 `error` 会判成
 * 「服务端不支持 query」并在本次连接内永久停用查询，那会把一个字段打错
 * 变成整条链路不可用。`unavailable` = 对应数据源未配置（没有 ledger、记忆库打不开）。
 * `internal` = 查询处理器自身抛错。
 */
export type QueryErrorCode = 'bad-request' | 'unavailable' | 'internal'

export type QueryResultPush =
  | { type: 'query.result'; id: string; what: string; ok: true; data: unknown }
  | { type: 'query.result'; id: string; what: string; ok: false; error: { code: QueryErrorCode; message: string } }

/**
 * `stale-approval` —— 应答的 callId 与 pending 不符，或当前根本没有待审批请求（不结算）；
 * `bad-request` —— 收到坏行、无法识别的请求，或该状态下不该出现的请求（如审批期内的 prompt）；
 * `busy` —— 已有客户端连着（runChat 是单会话长循环，多客户端会争抢同一个输入迭代器）；
 * `internal` —— 服务端内部错误。
 *
 * 另外 `type:'tool'` 是工具活动推送（call/result），由 attachToolFeed 从
 * tools/execute + tools/result 两个上游事件翻译而来——客户端可把它渲染成
 * 「模型正在调用 X」的活动流水。旧客户端不认识此 type 会落入 default 分支，
 * 升级词表时两端的 case 都要补。
 */
export type OwnerErrorCode = 'stale-approval' | 'bad-request' | 'busy' | 'internal'

export interface ErrorPush {
  type: 'error'
  code: OwnerErrorCode
  message: string
}

/** 工具活动语义分类（供桌面端工具遥测盒做分类图标、光谱条与检视器路由）。 */
export type ToolFeedKind = 'shell' | 'read' | 'edit' | 'search' | 'memory' | 'task' | 'web' | 'other'

export interface ToolFeedDiff {
  path?: string
  oldText: string
  newText: string
}

export interface ToolFeedPreview {
  lang?: string
  command?: string
  output?: string
  path?: string
  offset?: number
  totalLines?: number
  diffs?: readonly ToolFeedDiff[]
  matches?: readonly string[]
  total?: number
  truncated?: boolean
  argsJson?: string
}

export interface ToolPushExtra {
  kind?: ToolFeedKind
  title?: string
  summary?: string
  durationMs?: number
  exitCode?: number
  preview?: ToolFeedPreview
}

/**
 * 工具活动推送（M3：把「模型调了哪个工具」放上所有者通道）。
 * `phase:'call'` 在 tools/execute 发出（守卫已过、工具未跑）；
 * `phase:'result'` 在 tools/result 发出。
 * `detail`：call 阶段是参数 JSON 截断串（pwsh 已反解真实命令）；result 阶段仅在 isError 时给错误摘要。
 * 新增可选富字段（`kind`/`title`/`summary`/`durationMs`/`exitCode`/`preview`）保持旧客户端与 CLI 100% 兼容。
 */
export interface ToolPush extends ToolPushExtra {
  type: 'tool'
  phase: 'call' | 'result'
  callId: string
  name: string
  detail: string
  isError?: boolean
}

/**
 * 后台 Actor 非阻塞动作卡推送（ADR-04 / P1-f）：
 * 当后台长任务遇未授权动作并自动挂起转 `blocked` 时，向桌面端/远程端推送
 * 动作卡供博士事后/非阻塞裁定（不阻塞前台终端与审批流）。
 */
export interface ActionCardPush {
  type: 'action.card'
  cardId: string
  taskId: string
  sessionId: string
  tool: string
  capabilities: readonly string[]
  reason: string
  phase: 'blocked'
  createdAtMs: number
}

export type MutateErrorCode = 'bad-request' | 'unavailable' | 'conflict' | 'forbidden' | 'internal'

export type OwnerMutateResultPush =
  | { type: 'owner/mutate.result'; id: string; op: string; ok: true; data: unknown; receipt: string }
  | {
    type: 'owner/mutate.result'
    id: string
    op: string
    ok: false
    error: { code: MutateErrorCode; message: string }
  }

export type StatePatchDomain = 'tasks' | 'memory' | 'kb' | 'silence' | 'persona' | 'skills' | 'security' | 'devices' | 'proactive' | 'model' | 'background' | 'runs' | 'mcp'

export interface RunProgressPush {
  type: 'run.progress'
  runId: string
  taskId: string
  phase: string
  branchCount: number
  completedCount: number
  blockedCount: number
  boardCount: number
  spentUsd: number
  updatedAtMs: number
}

export type VoiceState = 'idle' | 'speaking' | 'interrupted'

export interface VoiceStatePush {
  type: 'voice.state'
  sessionId: string
  state: VoiceState
  spokenOffset: number
  turnId?: string
}

export interface StatePatchPush {
  type: 'state/patch'
  seq: number
  domain: StatePatchDomain
  op: string
  patch: unknown
  receipt: string
  ts: number
}

export type OwnerPush =
  | EventPush
  | ApprovalRequestPush
  | StatusPush
  | ErrorPush
  | ToolPush
  | QueryResultPush
  | ActionCardPush
  | OwnerMutateResultPush
  | StatePatchPush
  | VoiceStatePush
  | RunProgressPush

// ---------------------------------------------------------------- 推送构造器

export function eventPush(kind: OwnerEventKind, text: string): EventPush {
  return { type: 'event', kind, text }
}

export function approvalRequestPush(
  callId: string,
  tool: string,
  capabilities: readonly string[],
  reason: string,
): ApprovalRequestPush {
  return { type: 'approval.request', callId, tool, capabilities, reason }
}

export function statusPush(phase: OwnerPhase): StatusPush {
  return { type: 'status', phase }
}

export function toolPush(
  phase: 'call' | 'result',
  callId: string,
  name: string,
  detail: string,
  isError?: boolean,
  extra?: ToolPushExtra,
): ToolPush {
  const out: ToolPush = { type: 'tool', phase, callId, name, detail }
  if (isError !== undefined) out.isError = isError
  if (extra !== undefined) {
    if (extra.kind !== undefined) out.kind = extra.kind
    if (extra.title !== undefined && extra.title !== '') out.title = extra.title
    if (extra.summary !== undefined && extra.summary !== '') out.summary = extra.summary
    if (extra.durationMs !== undefined && Number.isFinite(extra.durationMs)) out.durationMs = extra.durationMs
    if (extra.exitCode !== undefined && Number.isInteger(extra.exitCode)) out.exitCode = extra.exitCode
    if (extra.preview !== undefined) out.preview = extra.preview
  }
  return out
}

export function actionCardPush(card: Omit<ActionCardPush, 'type'>): ActionCardPush {
  return { type: 'action.card', ...card }
}

export function ownerMutateResultPush(
  id: string,
  op: string,
  data: unknown,
  receipt: string,
): OwnerMutateResultPush {
  return { type: 'owner/mutate.result', id, op, ok: true, data, receipt }
}

export function ownerMutateErrorPush(
  id: string,
  op: string,
  code: MutateErrorCode,
  message: string,
): OwnerMutateResultPush {
  return { type: 'owner/mutate.result', id, op, ok: false, error: { code, message } }
}

export function statePatchPush(
  seq: number,
  domain: StatePatchDomain,
  op: string,
  patch: unknown,
  receipt: string,
  ts: number,
): StatePatchPush {
  return { type: 'state/patch', seq, domain, op, patch, receipt, ts }
}

export function errorPush(code: OwnerErrorCode, message: string): ErrorPush {
  return { type: 'error', code, message }
}

export function queryResultPush(id: string, what: string, data: unknown): QueryResultPush {
  return { type: 'query.result', id, what, ok: true, data }
}

export function queryErrorPush(
  id: string,
  what: string,
  code: QueryErrorCode,
  message: string,
): QueryResultPush {
  return { type: 'query.result', id, what, ok: false, error: { code, message } }
}

export function voiceStatePush(
  sessionId: string,
  state: VoiceState,
  spokenOffset: number,
  turnId?: string,
): VoiceStatePush {
  return {
    type: 'voice.state',
    sessionId,
    state,
    spokenOffset,
    ...(turnId === undefined ? {} : { turnId }),
  }
}

export function runProgressPush(ev: Omit<RunProgressPush, 'type'>): RunProgressPush {
  return { type: 'run.progress', ...ev }
}

// ---------------------------------------------------------------- 入站校验

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * 把 lineParser 交出来的 unknown 收窄成 OwnerRequest；不认识的结构返回 null。
 * 调用方拿到 null 时按「坏行不崩」处理：回 errorPush('bad-request', ...)，继续读下一行。
 */
export function decodeOwnerRequest(msg: unknown): OwnerRequest | null {
  if (!isObject(msg)) return null
  switch (msg.type) {
    case 'prompt': {
      if (typeof msg.text !== 'string') return null
      if (!Array.isArray(msg.attachments) || msg.attachments.length === 0) {
        return { type: 'prompt', text: msg.text }
      }
      const validKinds = new Set<PromptAttachmentKind>(['image', 'pdf', 'docx', 'xlsx', 'file'])
      const attachments: PromptAttachment[] = []
      for (const raw of msg.attachments.slice(0, 16)) {
        if (!isObject(raw)) continue
        const p = typeof raw.path === 'string' ? raw.path.trim() : ''
        const k = typeof raw.kind === 'string' && validKinds.has(raw.kind as PromptAttachmentKind)
          ? (raw.kind as PromptAttachmentKind)
          : 'file'
        if (p === '') continue
        attachments.push({
          path: p,
          kind: k,
          ...(typeof raw.name === 'string' && raw.name.trim() !== '' ? { name: raw.name.trim().slice(0, 180) } : {}),
          ...(typeof raw.mimeType === 'string' && raw.mimeType.trim() !== '' ? { mimeType: raw.mimeType.trim().slice(0, 80) } : {}),
        })
      }
      return attachments.length > 0
        ? { type: 'prompt', text: msg.text, attachments }
        : { type: 'prompt', text: msg.text }
    }
    case 'approval.answer':
      return typeof msg.callId === 'string' && typeof msg.allow === 'boolean'
        ? { type: 'approval.answer', callId: msg.callId, allow: msg.allow }
        : null
    case 'status':
      return { type: 'status' }
    case 'abort':
      return { type: 'abort' }
    case 'query': {
      if (typeof msg.id !== 'string' || msg.id === '') return null
      if (typeof msg.what !== 'string' || msg.what === '') return null
      const rawArgs = isObject(msg.args) ? msg.args : undefined
      const args: QueryArgs = {}
      if (typeof rawArgs?.query === 'string') args.query = rawArgs.query
      if (typeof rawArgs?.all === 'boolean') args.all = rawArgs.all
      if (typeof rawArgs?.limit === 'number' && Number.isFinite(rawArgs.limit)) {
        args.limit = Math.floor(rawArgs.limit)
      }
      if (typeof rawArgs?.chunkId === 'string' && rawArgs.chunkId.trim() !== '') {
        args.chunkId = rawArgs.chunkId.trim()
      }
      if (typeof rawArgs?.runId === 'string' && rawArgs.runId.trim() !== '') {
        args.runId = rawArgs.runId.trim()
      }
      if (typeof rawArgs?.sessionId === 'string' && rawArgs.sessionId.trim() !== '') {
        args.sessionId = rawArgs.sessionId.trim()
      }
      // `what` 只校验「是非空字符串」，合法性交给服务端处理器回 `bad-request`——
      // 解码层返回 null 会让调用方回无 id 的 `error`，客户端据此判成
      // 「服务端不支持 query」并永久停用（见 QueryResultPush 注释）。
      return {
        type: 'query',
        id: msg.id,
        what: msg.what as QueryWhat,
        ...(Object.keys(args).length === 0 ? {} : { args }),
      }
    }
    case 'owner/mutate': {
      if (typeof msg.id !== 'string' || msg.id === '') return null
      if (typeof msg.op !== 'string' || msg.op === '') return null
      const args = isObject(msg.args) ? { ...msg.args } : undefined
      // 同 query 纪律：未知 op 交由服务端按 id 回 owner/mutate.result(ok:false, 'bad-request')。
      return {
        type: 'owner/mutate',
        id: msg.id,
        op: msg.op,
        ...(args === undefined ? {} : { args }),
      }
    }
    case 'voice.barge-in': {
      if (typeof msg.spokenOffset !== 'number' || !Number.isFinite(msg.spokenOffset) || msg.spokenOffset < 0) {
        return null
      }
      if (msg.sessionId !== undefined && typeof msg.sessionId !== 'string') return null
      if (msg.turnId !== undefined && typeof msg.turnId !== 'string') return null
      if (msg.userUtterance !== undefined && typeof msg.userUtterance !== 'string') return null
      return {
        type: 'voice.barge-in',
        spokenOffset: Math.floor(msg.spokenOffset),
        ...(msg.sessionId !== undefined && msg.sessionId !== '' ? { sessionId: msg.sessionId } : {}),
        ...(msg.turnId !== undefined && msg.turnId !== '' ? { turnId: msg.turnId } : {}),
        ...(msg.userUtterance !== undefined && msg.userUtterance !== '' ? { userUtterance: msg.userUtterance } : {}),
      }
    }
    default:
      return null
  }
}

/**
 * 读端点文件并探活它记录的 pid。
 *
 * 只用于**诊断提示**，不改变连接语义：`chat-serve.ts` 正常退出会删端点，但进程被
 * 强杀或崩溃时 finally 不执行，端点残留指向一个死 pid——客户端只会得到
 * `connect ENOENT`，看不出「该重启的是 serve」（2026-11-06 实测踩过）。
 *
 * 读不到文件、坏 JSON、缺 pid 一律返回 undefined，从不抛；pid ≤ 0 也不探活
 * （`process.kill(0, 0)` 会发给整个进程组）。
 */
export function probeEndpointOwner(dataRoot: string): { pid: number; alive: boolean } | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dataRoot, OWNER_ENDPOINT_FILE), 'utf8')) as { pid?: unknown }
    const pid = typeof raw.pid === 'number' && Number.isInteger(raw.pid) ? raw.pid : undefined
    if (pid === undefined || pid <= 0) return undefined
    try {
      process.kill(pid, 0)
      return { pid, alive: true }
    } catch {
      return { pid, alive: false }
    }
  } catch {
    return undefined
  }
}
