/**
 * 工具循环检测（Super-agent 模块 5 缺的那一半）。
 *
 * `supervisor` 只答「进程活着吗」，不答「这活是不是在原地打转」。
 * 这里补的是后者：同一会话里连续 N 次「同一个工具 + 完全相同的参数」→ 判为疑似循环。
 *
 * ## 为什么第一版只标记、不自动停
 *
 * `docs/design-superagent-fusion.md` 第七节自己写了预测的失败模式：合理重试会被误报
 * （模型重试同一命令是因为第一次超时）。自动 `stop('S1')` 会 `cancelAllTurns`，
 * 一次误判就把一整轮对话杀掉。所以第一版只产出 verdict 与日志，停机权留在上层——
 * 等有真实误报率数据再谈自动动作。
 *
 * ## 分桶纪律
 *
 * 计数器必须按 `sessionId` 分桶。并发子会话各自的重试若并进同一个计数，
 * 两个会话各调 3 次就会凑出 6 次误报（议事会提过这个风险，成立）。
 * `tools/result` 的 execution 带 `agent.session.id`，归属拿得到。
 */
import { createHash } from 'node:crypto'

export interface LoopGuardDeps {
  /** 连续多少次完全相同才算可疑，默认 5。低于 2 没有意义（2 次相同是常态）。 */
  threshold?: number
  /** 触发软干预提示的连续同参阈值，默认 3。 */
  softRepeatThreshold?: number
  /** 触发软干预提示的连续报错阈值，默认 3。 */
  consecutiveErrorThreshold?: number
  /** 触发软干预提示的同一只读/检索工具连续调用阈值，默认 8。 */
  sameToolFloodThreshold?: number
  /** 受 `sameToolFloodThreshold` 约束的只读/检索工具名列表。 */
  floodTools?: readonly string[]
  /** 滑动窗口大小（最近 N 步防回跳），默认 12。 */
  windowSize?: number
  /** 滑动窗口内同指纹累计触发阈值，默认 max(threshold, 5)。 */
  windowThreshold?: number
  /** 执行前硬拦截阈值（返回 isError:true 拒绝执行），默认同 threshold（5）。 */
  blockThreshold?: number
  /** 超限止损阈值（连吃硬拦仍重发则中止当前轮），默认 max(blockThreshold + 2, 7)。 */
  abortThreshold?: number
  /** 判定成立时的回调。想接审计用 `attachToolLoopAudit`，不必直接传这个。 */
  onSuspect?: (e: SuspectEvent) => void
}

export interface LoopObservation {
  sessionId: string
  toolName: string
  /** 工具的已解析参数（`ToolExecution.arguments`）。 */
  args: unknown
  /** 本次工具调用是否返回错误。 */
  isError?: boolean
}

export interface LoopHintEvent {
  kind: 'identical-repeat' | 'consecutive-errors' | 'same-tool-flood'
  sessionId: string
  tool: string
  count: number
}

/**
 * 判定为疑似循环时往外抛的事件。
 *
 * 字段名与 `AuditEvent` 的 `tool.loop.suspected` 一致（用 `tool` 而不是 `toolName`），
 * 这样它可以直接交给审计 sink，不需要在两层之间做一次映射——映射层是最容易漏字段的地方。
 */
export interface SuspectEvent {
  kind: 'tool.loop.suspected'
  sessionId: string
  tool: string
  /** 阈值那一次的连续或窗口累计次数。事后能看出是「第 3 次就报了」还是「跑到第 9 次才报」。 */
  count: number
  fingerprint: string
  /** 是否达到超限止损阈值（默认 ≥ 7 次重复，要求中止主会话当前轮）。 */
  abort?: boolean
}

export type LoopVerdict =
  | { kind: 'ok'; count: number }
  | { kind: 'suspect'; count: number; fingerprint: string; abort?: boolean }

export interface LoopBlockDecision {
  blocked: boolean
  abort: boolean
  count: number
  fingerprint: string
}

/**
 * 参数指纹：递归排序对象键后再序列化。
 *
 * 直接 `JSON.stringify` 不够——模型两次生成的对象键序可以不同（`{a,b}` vs `{b,a}`），
 * 语义相同却算两个指纹，检测就失效了。数组顺序**保留**：`[1,2]` 与 `[2,1]` 是不同参数。
 */
export function fingerprintArgs(args: unknown): string {
  const seen = new WeakSet<object>()
  const canon = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') {
      // undefined / function / symbol 不是合法 JSON，统一成 null，避免它们让指纹漂移。
      return typeof value === 'function' || typeof value === 'undefined' || typeof value === 'symbol'
        ? null
        : value
    }
    if (seen.has(value as object)) return '[circular]'
    seen.add(value as object)
    if (Array.isArray(value)) return value.map(canon)
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, canon(v)] as const)
    return Object.fromEntries(entries)
  }
  return createHash('sha256').update(JSON.stringify(canon(args)) ?? 'null').digest('hex').slice(0, 16)
}

const DEFAULT_FLOOD_TOOLS: readonly string[] = ['prts_kb_search', 'grep', 'glob', 'read']
/** 写/改工作区文件成功后，此前命令类工具（如 pwsh 跑测试）的重复计数应失效，避免误杀正常「改码→跑测试」迭代。 */
const WORKSPACE_MUTATION_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'apply_patch'])
const SHELL_COMMAND_TOOLS: ReadonlySet<string> = new Set(['pwsh', 'bash', 'sh', 'cmd'])

function isShellFingerprint(fp: string): boolean {
  const idx = fp.indexOf(':')
  return idx > 0 && SHELL_COMMAND_TOOLS.has(fp.slice(0, idx))
}

export class ToolLoopGuard {
  private readonly threshold: number
  private readonly softRepeatThreshold: number
  private readonly consecutiveErrorThreshold: number
  private readonly sameToolFloodThreshold: number
  private readonly floodTools: ReadonlySet<string>
  private readonly windowSize: number
  private readonly windowThreshold: number
  private readonly blockThreshold: number
  private readonly abortThreshold: number
  /** sessionId → 上一个指纹与已连续次数。 */
  private readonly state = new Map<string, { fingerprint: string; count: number }>()
  /** sessionId → 最近 windowSize 次调用的指纹滑窗（防止中间插 1 步别的调用就重置复发）。 */
  private readonly recentWindow = new Map<string, string[]>()
  /** sessionId → 已触发超限止损标记。 */
  private readonly abortTriggered = new Set<string>()
  /** sessionId → 连续 isError 次数。 */
  private readonly errorStreak = new Map<string, number>()
  /** sessionId → 同一 flood 工具连续调用次数。 */
  private readonly toolRun = new Map<string, { tool: string; count: number }>()
  /** sessionId → 待消费的软干预提示。 */
  private readonly pendingHints = new Map<string, LoopHintEvent>()
  /** 疑似循环的订阅者。判定与消费分离：guard 不知道审计、日志或停止权存在。 */
  private readonly listeners = new Set<(e: SuspectEvent) => void>()

  constructor(deps: LoopGuardDeps = {}) {
    const t = deps.threshold ?? 5
    this.threshold = Number.isFinite(t) && t >= 2 ? Math.floor(t) : 5
    const sr = deps.softRepeatThreshold ?? 3
    this.softRepeatThreshold = Number.isFinite(sr) && sr >= 2 ? Math.floor(sr) : 3
    const ce = deps.consecutiveErrorThreshold ?? 3
    this.consecutiveErrorThreshold = Number.isFinite(ce) && ce >= 2 ? Math.floor(ce) : 3
    const sf = deps.sameToolFloodThreshold ?? 8
    this.sameToolFloodThreshold = Number.isFinite(sf) && sf >= 2 ? Math.floor(sf) : 8
    this.floodTools = new Set(deps.floodTools ?? DEFAULT_FLOOD_TOOLS)
    const ws = deps.windowSize ?? 12
    this.windowSize = Number.isFinite(ws) && ws >= 4 ? Math.floor(ws) : 12
    const defaultWindowThreshold = Math.max(this.threshold, 5)
    const wt = deps.windowThreshold ?? defaultWindowThreshold
    this.windowThreshold = Number.isFinite(wt) && wt >= 2 ? Math.floor(wt) : defaultWindowThreshold
    const bt = deps.blockThreshold ?? this.threshold
    this.blockThreshold = Number.isFinite(bt) && bt >= 2 ? Math.floor(bt) : this.threshold
    const defaultAbort = Math.max(this.blockThreshold + 2, 7)
    const at = deps.abortThreshold ?? defaultAbort
    this.abortThreshold = Number.isFinite(at) && at >= this.blockThreshold ? Math.floor(at) : defaultAbort
    if (deps.onSuspect !== undefined) this.listeners.add(deps.onSuspect)
  }

  /** 订阅疑似循环事件，返回解除函数（幂等）。 */
  subscribe(fn: (e: SuspectEvent) => void): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  /** 取出并消费该会话的待发防空转提示（一次性）。 */
  consumeHint(sessionId: string): LoopHintEvent | undefined {
    const hint = this.pendingHints.get(sessionId)
    if (hint !== undefined) this.pendingHints.delete(sessionId)
    return hint
  }

  /**
   * 执行前硬拦截查询（供 `tools/execute` 在执行工具体前调用）。
   * 仅只读推算“如果放行本次调用将达到的连续次数与滑窗次数”，不修改内部状态。
   */
  shouldBlock(sessionId: string, toolName: string, args: unknown): LoopBlockDecision {
    const fingerprint = `${toolName}:${fingerprintArgs(args)}`
    const prev = this.state.get(sessionId)
    const nextStreak = prev !== undefined && prev.fingerprint === fingerprint ? prev.count + 1 : 1
    const win = this.recentWindow.get(sessionId)
    const tail = win === undefined
      ? []
      : win.length >= this.windowSize
        ? win.slice(win.length - (this.windowSize - 1))
        : win
    let nextWindowCount = 1
    for (const fp of tail) {
      if (fp === fingerprint) nextWindowCount += 1
    }
    const count = Math.max(nextStreak, nextWindowCount)
    const blocked = nextStreak >= this.blockThreshold || nextWindowCount >= this.windowThreshold
    const abort = nextStreak >= this.abortThreshold || nextWindowCount >= this.abortThreshold
    return { blocked, abort, count, fingerprint }
  }

  /** 返回该会话是否已触达超限止损阈值。 */
  shouldAbort(sessionId: string): boolean {
    return this.abortTriggered.has(sessionId)
  }

  observe(o: LoopObservation): LoopVerdict {
    const fingerprint = `${o.toolName}:${fingerprintArgs(o.args)}`
    const prev = this.state.get(o.sessionId)
    const count = prev !== undefined && prev.fingerprint === fingerprint ? prev.count + 1 : 1
    this.state.set(o.sessionId, { fingerprint, count })

    let win = this.recentWindow.get(o.sessionId)
    if (win === undefined) {
      win = []
      this.recentWindow.set(o.sessionId, win)
    }
    if (o.isError !== true && WORKSPACE_MUTATION_TOOLS.has(o.toolName)) {
      const kept = win.filter((fp) => !isShellFingerprint(fp))
      win.splice(0, win.length, ...kept)
    }
    win.push(fingerprint)
    if (win.length > this.windowSize) win.splice(0, win.length - this.windowSize)
    let windowCount = 0
    for (const fp of win) {
      if (fp === fingerprint) windowCount += 1
    }

    const errors = o.isError === true ? (this.errorStreak.get(o.sessionId) ?? 0) + 1 : 0
    if (errors > 0) this.errorStreak.set(o.sessionId, errors)
    else this.errorStreak.delete(o.sessionId)

    let floodCount = 0
    if (this.floodTools.has(o.toolName)) {
      const prevRun = this.toolRun.get(o.sessionId)
      floodCount = prevRun !== undefined && prevRun.tool === o.toolName ? prevRun.count + 1 : 1
      this.toolRun.set(o.sessionId, { tool: o.toolName, count: floodCount })
    } else {
      this.toolRun.delete(o.sessionId)
    }

    const repeatCount = Math.max(count, windowCount >= this.windowThreshold ? windowCount : 0)
    if (repeatCount >= this.softRepeatThreshold) {
      this.pendingHints.set(o.sessionId, {
        kind: 'identical-repeat',
        sessionId: o.sessionId,
        tool: o.toolName,
        count: repeatCount,
      })
    } else if (o.isError === true && errors >= this.consecutiveErrorThreshold) {
      this.pendingHints.set(o.sessionId, {
        kind: 'consecutive-errors',
        sessionId: o.sessionId,
        tool: o.toolName,
        count: errors,
      })
    } else if (
      floodCount >= this.sameToolFloodThreshold
      && (floodCount === this.sameToolFloodThreshold || (floodCount - this.sameToolFloodThreshold) % 4 === 0)
    ) {
      this.pendingHints.set(o.sessionId, {
        kind: 'same-tool-flood',
        sessionId: o.sessionId,
        tool: o.toolName,
        count: floodCount,
      })
    }

    const hitSuspect = count >= this.threshold || windowCount >= this.windowThreshold
    if (!hitSuspect) return { kind: 'ok', count }
    const suspectCount = Math.max(count, windowCount)
    const abort = suspectCount >= this.abortThreshold
    if (abort) this.abortTriggered.add(o.sessionId)
    const event: SuspectEvent = {
      kind: 'tool.loop.suspected',
      sessionId: o.sessionId,
      tool: o.toolName,
      count: suspectCount,
      fingerprint,
      ...(abort ? { abort: true } : {}),
    }
    for (const fn of this.listeners) {
      // 订阅者（审计 / 日志）失败不得改变判定结果，也不得让 observe 抛错——
      // 观测是增强，不是闸门。
      try { fn(event) } catch { /* 忽略：判定照常返回 */ }
    }
    return { kind: 'suspect', count: suspectCount, fingerprint, ...(abort ? { abort: true } : {}) }
  }

  /** 清掉某会话（或全部）的计数。会话结束、工具集变化后不该沿用旧计数。 */
  reset(sessionId?: string): void {
    if (sessionId === undefined) {
      this.state.clear()
      this.recentWindow.clear()
      this.abortTriggered.clear()
      this.errorStreak.clear()
      this.toolRun.clear()
      this.pendingHints.clear()
    } else {
      this.state.delete(sessionId)
      this.recentWindow.delete(sessionId)
      this.abortTriggered.delete(sessionId)
      this.errorStreak.delete(sessionId)
      this.toolRun.delete(sessionId)
      this.pendingHints.delete(sessionId)
    }
  }
}
