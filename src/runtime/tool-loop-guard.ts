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
  /** 同一工具本回合累计被权限/审批拒绝达到该次数后，后续调用直接硬拦截，默认 3。 */
  consecutiveDenialThreshold?: number
  /** 拒权断路后继续无视拦截重发达到该总次数时中止本轮，默认 max(consecutiveDenialThreshold + 2, 5)。 */
  denialAbortThreshold?: number
  /** 末尾 2-cycle（A-B 交替乒乓）连续步数硬拦截阈值，默认 6。 */
  cycleBlockThreshold?: number
  /** 末尾 2-cycle（A-B 交替乒乓）连续步数超限止损阈值，默认 max(cycleBlockThreshold + 2, 8)。 */
  cycleAbortThreshold?: number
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
  /** 本次工具调用是否属于权限/审批被拒（用于跨参数/URL 同工具拒权断路）。 */
  isPermissionDenial?: boolean
}

export interface LoopHintEvent {
  kind: 'identical-repeat' | 'consecutive-errors' | 'same-tool-flood' | 'consecutive-denials' | 'cross-tool-denials'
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
  reason?: 'repeat' | 'cycle' | 'denied' | 'net-bypass' | 'error-streak'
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

const DEFAULT_FLOOD_TOOLS: readonly string[] = [
  'prts_kb_search',
  'prts_memory_recall',
  'prts_session_recall',
  'grep',
  'glob',
  'read',
]
/** 写/改工作区文件成功后，此前命令类工具（如 pwsh 跑测试）的重复计数应失效，避免误杀正常「改码→跑测试」迭代。 */
const WORKSPACE_MUTATION_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'apply_patch'])
const SHELL_COMMAND_TOOLS: ReadonlySet<string> = new Set(['pwsh', 'bash', 'sh', 'cmd'])
const NETWORK_TOOLS: ReadonlySet<string> = new Set([
  'web_search',
  'web_fetch',
  'prts_web_search',
  'prts_web_fetch',
  'prts_academic_search',
])
const SHELL_NET_BYPASS_RE = /\b(?:Invoke-WebRequest|Invoke-RestMethod|curl|wget|urllib|requests\.(?:get|post|request|head)|httpx|aiohttp|http\.client|WebClient)\b|https?:\/\/(?:doi\.org|dx\.doi\.org|www\.nature\.com|pubmed|www\.ebi\.ac\.uk|api\.crossref\.org|export\.arxiv\.org|arxiv\.org|pmc\.ncbi\.nlm\.nih\.gov|web\.archive\.org|api\.semanticscholar\.org)/i

function isShellNetBypassAttempt(toolName: string, args: unknown): boolean {
  if (!SHELL_COMMAND_TOOLS.has(toolName)) return false
  const text = typeof args === 'string' ? args : JSON.stringify(args ?? '')
  return SHELL_NET_BYPASS_RE.test(text)
}

function isShellFingerprint(fp: string): boolean {
  const idx = fp.indexOf(':')
  return idx > 0 && SHELL_COMMAND_TOOLS.has(fp.slice(0, idx))
}

/** 计算序列末尾严格 2-cycle（A,B,A,B,... 且 A !== B）的连续长度；不足 4 步返回 0。 */
function trailingTwoCycleLength(seq: readonly string[]): number {
  const n = seq.length
  if (n < 4) return 0
  const b = seq[n - 1]!
  const a = seq[n - 2]!
  if (a === b) return 0
  let len = 2
  for (let i = n - 3; i >= 0; i -= 1) {
    if (seq[i] !== seq[i + 2]) break
    len += 1
  }
  return len >= 4 ? len : 0
}

export class ToolLoopGuard {
  private readonly threshold: number
  private readonly softRepeatThreshold: number
  private readonly consecutiveErrorThreshold: number
  private readonly consecutiveDenialThreshold: number
  private readonly denialAbortThreshold: number
  private readonly cycleBlockThreshold: number
  private readonly cycleAbortThreshold: number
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
  /** sessionId → (toolName → 本回合累计权限/审批拒绝次数，该工具成功执行 1 次即清零)。 */
  private readonly toolDenials = new Map<string, Map<string, number>>()
  /** sessionId → 本回合跨工具累计权限/审批拒绝（防 web_search/web_fetch/academic_search 轮换试探）。 */
  private readonly sessionDenials = new Map<string, { count: number; tools: Set<string> }>()
  /** sessionId → 本回合联网工具族权限拒绝记录（用于跨工具断路与防 shell 绕过联网）。 */
  private readonly networkDenials = new Map<string, { count: number; tools: Set<string> }>()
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
    const cd = deps.consecutiveDenialThreshold ?? 3
    this.consecutiveDenialThreshold = Number.isFinite(cd) && cd >= 2 ? Math.floor(cd) : 3
    const defaultDenialAbort = Math.max(this.consecutiveDenialThreshold + 2, 5)
    const da = deps.denialAbortThreshold ?? defaultDenialAbort
    this.denialAbortThreshold = Number.isFinite(da) && da > this.consecutiveDenialThreshold ? Math.floor(da) : defaultDenialAbort
    const cb = deps.cycleBlockThreshold ?? 6
    this.cycleBlockThreshold = Number.isFinite(cb) && cb >= 4 ? Math.floor(cb) : 6
    const defaultCycleAbort = Math.max(this.cycleBlockThreshold + 2, 8)
    const ca = deps.cycleAbortThreshold ?? defaultCycleAbort
    this.cycleAbortThreshold = Number.isFinite(ca) && ca >= this.cycleBlockThreshold ? Math.floor(ca) : defaultCycleAbort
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
    const prevDenials = this.toolDenials.get(sessionId)?.get(toolName) ?? 0
    if (prevDenials >= this.consecutiveDenialThreshold) {
      const nextDenials = prevDenials + 1
      return {
        blocked: true,
        abort: nextDenials >= this.denialAbortThreshold,
        count: nextDenials,
        fingerprint,
        reason: 'denied',
      }
    }

    const netDeny = this.networkDenials.get(sessionId)
    if (netDeny !== undefined && netDeny.count > 0) {
      if (NETWORK_TOOLS.has(toolName) && netDeny.tools.size >= 2) {
        const nextNet = netDeny.count + 1
        return {
          blocked: true,
          abort: nextNet >= this.denialAbortThreshold,
          count: nextNet,
          fingerprint,
          reason: 'denied',
        }
      }
      if (isShellNetBypassAttempt(toolName, args)) {
        return {
          blocked: true,
          abort: false,
          count: netDeny.count + 1,
          fingerprint,
          reason: 'net-bypass',
        }
      }
    }

    const prevErrors = this.errorStreak.get(sessionId) ?? 0
    if (prevErrors >= 10) {
      const nextErr = prevErrors + 1
      return {
        blocked: true,
        abort: nextErr >= 12,
        count: nextErr,
        fingerprint,
        reason: 'error-streak',
      }
    }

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
    const nextCycleLen = trailingTwoCycleLength([...tail, fingerprint])
    const repeatBlocked = nextStreak >= this.blockThreshold || nextWindowCount >= this.windowThreshold
    const cycleBlocked = nextCycleLen >= this.cycleBlockThreshold
    const blocked = repeatBlocked || cycleBlocked
    const abort = nextStreak >= this.abortThreshold
      || nextWindowCount >= this.abortThreshold
      || nextCycleLen >= this.cycleAbortThreshold
    const count = cycleBlocked && !repeatBlocked
      ? nextCycleLen
      : Math.max(nextStreak, nextWindowCount, nextCycleLen)
    const reason = repeatBlocked ? 'repeat' : cycleBlocked ? 'cycle' : undefined
    return { blocked, abort, count, fingerprint, ...(reason === undefined ? {} : { reason }) }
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
    const cycleLen = trailingTwoCycleLength(win)

    const errors = o.isError === true ? (this.errorStreak.get(o.sessionId) ?? 0) + 1 : 0
    if (errors > 0) this.errorStreak.set(o.sessionId, errors)
    else this.errorStreak.delete(o.sessionId)

    let denialCount = 0
    let sessionDenialCount = 0
    let sessionDeniedTools = ''
    if (o.isPermissionDenial === true) {
      let byTool = this.toolDenials.get(o.sessionId)
      if (byTool === undefined) {
        byTool = new Map<string, number>()
        this.toolDenials.set(o.sessionId, byTool)
      }
      denialCount = (byTool.get(o.toolName) ?? 0) + 1
      byTool.set(o.toolName, denialCount)

      let sd = this.sessionDenials.get(o.sessionId)
      if (sd === undefined) {
        sd = { count: 0, tools: new Set<string>() }
        this.sessionDenials.set(o.sessionId, sd)
      }
      sd.count += 1
      sd.tools.add(o.toolName)
      sessionDenialCount = sd.count
      sessionDeniedTools = [...sd.tools].join('/')

      if (NETWORK_TOOLS.has(o.toolName)) {
        let nd = this.networkDenials.get(o.sessionId)
        if (nd === undefined) {
          nd = { count: 0, tools: new Set<string>() }
          this.networkDenials.set(o.sessionId, nd)
        }
        nd.count += 1
        nd.tools.add(o.toolName)
      }
    } else if (o.isError !== true) {
      this.toolDenials.get(o.sessionId)?.delete(o.toolName)
      if (NETWORK_TOOLS.has(o.toolName)) {
        this.networkDenials.delete(o.sessionId)
      }
    }

    let floodCount = 0
    if (this.floodTools.has(o.toolName)) {
      const prevRun = this.toolRun.get(o.sessionId)
      floodCount = prevRun !== undefined && prevRun.tool === o.toolName ? prevRun.count + 1 : 1
      this.toolRun.set(o.sessionId, { tool: o.toolName, count: floodCount })
    } else {
      this.toolRun.delete(o.sessionId)
    }

    const repeatCount = Math.max(count, windowCount >= this.windowThreshold ? windowCount : 0)
    if (o.isPermissionDenial === true && denialCount >= this.consecutiveDenialThreshold) {
      this.pendingHints.set(o.sessionId, {
        kind: 'consecutive-denials',
        sessionId: o.sessionId,
        tool: o.toolName,
        count: denialCount,
      })
    } else if (o.isPermissionDenial === true && sessionDenialCount >= 2) {
      this.pendingHints.set(o.sessionId, {
        kind: 'cross-tool-denials',
        sessionId: o.sessionId,
        tool: sessionDeniedTools,
        count: sessionDenialCount,
      })
    } else if (repeatCount >= this.softRepeatThreshold) {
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

    const netDenyAfter = this.networkDenials.get(o.sessionId)
    const hitCrossNetDenial = o.isPermissionDenial === true
      && NETWORK_TOOLS.has(o.toolName)
      && netDenyAfter !== undefined
      && netDenyAfter.tools.size >= 2
      && netDenyAfter.count > 2
    const hitErrorStreakSuspect = o.isError === true && errors > 10
    const hitDenialSuspect = (o.isPermissionDenial === true && denialCount > this.consecutiveDenialThreshold)
      || hitCrossNetDenial
    const hitCycleSuspect = cycleLen >= this.cycleBlockThreshold
    const hitRepeatSuspect = count >= this.threshold || windowCount >= this.windowThreshold
    if (!hitRepeatSuspect && !hitCycleSuspect && !hitDenialSuspect && !hitErrorStreakSuspect) return { kind: 'ok', count }
    const suspectCount = Math.max(
      hitRepeatSuspect ? Math.max(count, windowCount) : 0,
      hitCycleSuspect ? cycleLen : 0,
      hitDenialSuspect ? Math.max(denialCount, netDenyAfter?.count ?? 0) : 0,
      hitErrorStreakSuspect ? errors : 0,
    )
    const abort = Math.max(count, windowCount) >= this.abortThreshold
      || cycleLen >= this.cycleAbortThreshold
      || (o.isPermissionDenial === true && denialCount >= this.denialAbortThreshold)
      || (hitCrossNetDenial && (netDenyAfter?.count ?? 0) >= this.denialAbortThreshold)
      || (o.isError === true && errors >= 12)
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
      this.toolDenials.clear()
      this.sessionDenials.clear()
      this.networkDenials.clear()
      this.toolRun.clear()
      this.pendingHints.clear()
    } else {
      this.state.delete(sessionId)
      this.recentWindow.delete(sessionId)
      this.abortTriggered.delete(sessionId)
      this.errorStreak.delete(sessionId)
      this.toolDenials.delete(sessionId)
      this.sessionDenials.delete(sessionId)
      this.networkDenials.delete(sessionId)
      this.toolRun.delete(sessionId)
      this.pendingHints.delete(sessionId)
    }
  }
}
