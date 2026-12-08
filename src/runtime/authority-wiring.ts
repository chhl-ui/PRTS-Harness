/**
 * K2a 守卫、沙箱 read-only 档位拦截与 E3 审批桥接线（从 `start.ts` 拆出）。
 *
 * 不变量：
 * 1. `Authority.guard` 挂载在 DSH `tools.guard`（唯一同步单调拒绝强制点）；
 * 2. `/sandbox view`（`read-only`）档位下，`fs.write:` / `fs.delete:` 在守卫处直接拒，
 *    且 `tools/pre-execute` 跳过审批（避免问了之后守卫照样拒）；
 * 3. `tools/pre-execute` 只对 `decide().kind === 'ask'` 发起审批，并把 capabilities 暂存
 *    进 `ApprovalBridge`，供所有者应答时按 `callId` 取回写出 once 记录。
 */
import { isAbsolute, resolve } from 'node:path'
import { classify, isHighPrivilegeMutationTool, type Authority } from '../authority/index.ts'
import type { EgressFirewall } from './egress-firewall.ts'

/**
 * pre-execute 阶段算出、等审批时暂存的一次性能力快照。
 *
 * 存在的理由：`approval.request` 的载荷只有 agent/toolName/callId/reason/signal
 * （dsh-tools/lib/index.js:3535-3560），不含 capabilities；而
 * `Authority.recordOwnerDecision` 必须拿到 capabilities 才能写出 guard 认的
 * once 记录（authority.ts:162-172）。两侧唯一的交集是 callId，所以只能用
 * 进程内桥把 capabilities 从 pre-execute 传到 answerer。
 */
export interface PendingApproval {
  sessionId: string
  callId: string
  tool: string
  capabilities: string[]
}

/** E3 审批桥：answerer 按 callId 取走 pre-execute 暂存的 capabilities。取走即删。 */
export interface ApprovalBridge {
  take(callId: string): PendingApproval | undefined
  /**
   * 会话切换：丢弃属于该会话的待审批请求，返回丢弃条数。
   * 切走后这些请求若仍留在桥里，会被**新会话的输入流**应答（终端是同一个），
   * 等于把旧会话的越界动作记到错误的上下文里。其他会话的 pending 不受影响。
   */
  dropSession(sessionId: string): number
}

export interface AuthorityGuardTools {
  guard(guard: (execution: unknown) => string | undefined): () => void
}

export interface BackgroundUnauthorizedRequest {
  sessionId: string
  callId: string
  tool: string
  capabilities: readonly string[]
  reason: string
  decisionKind: 'ask' | 'deny'
}

export interface AuthorityGuardOptions {
  /**
   * 后台 Actor 会话在 pre-execute 遇到 `ask` / `deny` 时的非阻塞拦截回调（ADR-04 / P1-f）。
   * 返回 true 表示已接管处理（记 blocked + 推动作卡），pre-execute 跳过前景阻塞审批并放行至
   * `tools.guard` 执行同步拒绝；返回 false 按前台既有逻辑走。
   */
  onBackgroundUnauthorized?: (req: BackgroundUnauthorizedRequest) => boolean
  /** Egress 出境凭据防火墙（ADR-15 / E6 / P2-d）。 */
  egressFirewall?: EgressFirewall
  /** 无法从会话对象取到 cwd 时的兜底工作区根目录。 */
  defaultCwd?: string
  /**
   * 执行前单调循环断路检查（仅在返回非空拒绝理由时直接 `{ kind: 'deny' }` 拦截，绝不放行）。
   * 位于审批之前，防止已熔断的拒权工具继续触发无意义审批与重试死循环。
   */
  checkLoopBlock?: (sessionId: string, toolName: string, args: unknown) => string | undefined
}

export interface AuthorityWiring {
  approvalBridge: ApprovalBridge
  dispose(): void
}

/**
 * `/sandbox` 档位解析：`sandboxPolicy` 服务按会话对象取当前档；
 * 服务或会话缺失、resolve 抛错都当无档（不收紧）——档位收紧是加固不是
 * 强制点，fail-open 与下方「审批链路出错放行」的取向一致。
 * `ctx.sandboxPolicy` 直连服务字段（cordis 声明式注入），`ctx.get` 兜底。
 */
export function resolveSandboxMode(ctx: unknown, session: unknown): string | undefined {
  const c = ctx as {
    get?(name: string): unknown
    sandboxPolicy?: { resolve?(req: { session?: unknown }): { mode?: string } | undefined }
  }
  const svc = c.sandboxPolicy ?? (typeof c.get === 'function' ? c.get('sandboxPolicy') : undefined)
  try {
    return (svc as { resolve?(req: { session?: unknown }): { mode?: string } | undefined } | undefined)
      ?.resolve?.({ session })?.mode
  } catch {
    return undefined
  }
}

function isGuardedCapability(c: string): boolean {
  return c.startsWith('fs.read:') || c.startsWith('fs.write:')
    || c.startsWith('fs.delete:') || c.startsWith('net:')
    || c.startsWith('tool:mcp__')
}

function isEgressScannedCapability(c: string): boolean {
  return c.startsWith('net:') || c.startsWith('tool:mcp__')
}

function isWriteOrDeleteCapability(c: string): boolean {
  return c.startsWith('fs.write:') || c.startsWith('fs.delete:')
}

const RELATIVE_FS_TOOLS: ReadonlySet<string> = new Set([
  'read', 'read_image', 'write', 'edit',
])

/** 同步读取会话当前有效工作目录（不触发文件系统 I/O）。 */
function resolveSessionCwd(ctx: unknown, session: unknown, fallbackCwd?: string): string | undefined {
  const c = ctx as {
    get?(name: string): unknown
    workingDirectory?: { get?(s: unknown): unknown }
  }
  const wd = c.workingDirectory ?? (typeof c.get === 'function' ? c.get('workingDirectory') : undefined)
  try {
    const got = (wd as { get?(s: unknown): unknown } | undefined)?.get?.(session)
    if (typeof got === 'string' && got.trim() !== '' && isAbsolute(got)) return got
  } catch { /* 会话未登记 cwd 时回退到 session 字段 */ }
  const s = session as { cwd?: unknown; header?: { cwd?: unknown } } | undefined
  for (const cand of [s?.cwd, s?.header?.cwd, fallbackCwd]) {
    if (typeof cand === 'string' && cand.trim() !== '' && isAbsolute(cand)) return cand
  }
  return undefined
}

/** 对 fs 工具传入的相对 `file_path` 按会话 `cwd` 归一化；无 `cwd` 时原样交由 classify fail-closed。 */
function resolveRelativeFsArgs(toolName: string, args: unknown, sessionCwd: string | undefined): unknown {
  if (!RELATIVE_FS_TOOLS.has(toolName) || sessionCwd === undefined) return args
  if (args === null || typeof args !== 'object') return args
  const a = args as Record<string, unknown>
  if (typeof a.file_path !== 'string' || a.file_path.trim() === '' || isAbsolute(a.file_path)) {
    return args
  }
  return { ...a, file_path: resolve(sessionCwd, a.file_path) }
}

function guardedCapabilitiesFor(
  authority: Authority,
  sessionId: string,
  toolName: string,
  args: unknown,
  sessionCwd?: string,
): string[] {
  const tainted = sessionId !== '' && authority.isSessionTainted(sessionId)
  const classifyOpts = {
    ...(sessionCwd === undefined ? {} : { cwd: sessionCwd }),
    isReadOnlyMcpTool: (name: string) => authority.isReadOnlyMcpTool(name),
  }
  return classify(toolName, args, classifyOpts).filter((c) => {
    if (isGuardedCapability(c)) return true
    return tainted && c.startsWith('tool:') && isHighPrivilegeMutationTool(c.slice('tool:'.length))
  })
}

function guardVerifierDiscoveryTool(
  authority: Authority,
  sessionId: string,
  toolName: string,
  args: unknown,
): string | undefined {
  if (toolName !== 'glob' && toolName !== 'grep' && toolName !== 'working_directory') {
    return undefined
  }
  if (args === null || typeof args !== 'object') return undefined
  const a = args as Record<string, unknown>
  const rawTarget = toolName === 'working_directory' ? (a.cd ?? a.path) : a.path
  if (typeof rawTarget !== 'string' || rawTarget.trim() === '') return undefined
  const workDir = authority.verifierWorkDir(sessionId)
  if (workDir === undefined) {
    return 'fs.read denied: clean-room verifier workDir missing'
  }
  const resolved = isAbsolute(rawTarget) ? rawTarget : resolve(workDir, rawTarget)
  return authority.checkVerifierRead(sessionId, resolved)
}

export function attachAuthorityGuard(
  ctx: unknown,
  tools: AuthorityGuardTools,
  authority: Authority,
  options: AuthorityGuardOptions = {},
): AuthorityWiring {
  const detachGuard = tools.guard((execution) => {
    const exec = execution as {
      readonly callId: unknown
      readonly name: string
      readonly arguments: unknown
      readonly agent?: { session?: { id?: string } }
    }
    try {
      const sessionId = exec.agent?.session?.id ?? ''
      if (sessionId !== '' && authority.isVerifierSession(sessionId)) {
        const discoveryDenial = guardVerifierDiscoveryTool(authority, sessionId, exec.name, exec.arguments)
        if (discoveryDenial !== undefined) return discoveryDenial
      }
      // K2a + K2b(net) + P2-d(taint 高权工具 + Egress 防火墙)
      const sessionCwd = resolveSessionCwd(ctx, exec.agent?.session, options.defaultCwd)
      const effectiveArgs = resolveRelativeFsArgs(
        exec.name,
        exec.arguments,
        sessionCwd,
      )
      const capabilities = guardedCapabilitiesFor(authority, sessionId, exec.name, effectiveArgs, sessionCwd)
      if (capabilities.length === 0) return undefined
      if (capabilities.some(isEgressScannedCapability) && options.egressFirewall !== undefined) {
        const eg = options.egressFirewall.inspect({
          target: 'tool-egress',
          tool: exec.name,
          payload: exec.arguments,
          sessionId,
        })
        if (eg.action !== 'allow') return eg.reason
      }
      // /sandbox view（read-only）下 fs 写/删一律拒。
      if (capabilities.some(isWriteOrDeleteCapability)
        && resolveSandboxMode(ctx, exec.agent?.session) === 'read-only') {
        return 'prts: 会话处于仅可查看（read-only）档，fs 写/删不可用（/sandbox edit 恢复）'
      }
      return authority.guard({
        sessionId,
        callId: String(exec.callId),
        tool: exec.name,
        capabilities,
      })
    } catch (error) {
      // classify 对非法输入抛 INVALID_INPUT；DSH 对「抛异常的 guard」行为未核实，
      // 所以在这里转成拒绝理由，与 authority.ts:126 的 fail-closed 保持一致。
      return `prts authority: ${error instanceof Error ? error.message : String(error)}`
    }
  })

  const pendingApprovals = new Map<string, PendingApproval>()
  const approvalBridge: ApprovalBridge = {
    take(callId) {
      const p = pendingApprovals.get(callId)
      if (p !== undefined) pendingApprovals.delete(callId)
      return p
    },
    dropSession(sessionId) {
      let dropped = 0
      for (const [callId, p] of pendingApprovals) {
        if (p.sessionId === sessionId) {
          pendingApprovals.delete(callId)
          dropped += 1
        }
      }
      return dropped
    },
  }

  const offPreExecute = (ctx as {
    on(name: string, fn: (exec: unknown, next: () => unknown) => unknown): () => void
  }).on('tools/pre-execute', async (execution: unknown, next: () => unknown) => {
    try {
      const exec = execution as {
        readonly callId: unknown
        readonly name: string
        readonly arguments: unknown
        readonly agent?: { session?: { id?: string } }
      }
      const sessionId = exec.agent?.session?.id ?? ''
      if (sessionId !== '' && options.checkLoopBlock !== undefined) {
        const loopDenyReason = options.checkLoopBlock(sessionId, exec.name, exec.arguments)
        if (loopDenyReason !== undefined && loopDenyReason !== '') {
          return { kind: 'deny', reason: loopDenyReason }
        }
      }
      const sessionCwd = resolveSessionCwd(ctx, exec.agent?.session, options.defaultCwd)
      const effectiveArgs = resolveRelativeFsArgs(
        exec.name,
        exec.arguments,
        sessionCwd,
      )
      const capabilities = guardedCapabilitiesFor(authority, sessionId, exec.name, effectiveArgs, sessionCwd)
      if (capabilities.length === 0) return next()
      // Egress 命中凭据的调用守卫必阻断，不弹无意义审批
      if (capabilities.some(isEgressScannedCapability) && options.egressFirewall !== undefined) {
        const eg = options.egressFirewall.inspect({
          target: 'tool-egress',
          tool: exec.name,
          payload: exec.arguments,
          sessionId,
        })
        if (eg.action !== 'allow') return next()
      }
      // 只读档下的写/删不问人：问了守卫照样拒，白制造一次审批。
      if (capabilities.some(isWriteOrDeleteCapability)
        && resolveSandboxMode(ctx, exec.agent?.session) === 'read-only') {
        return next()
      }
      const callId = String(exec.callId)
      const decision = authority.decide({ sessionId, callId, tool: exec.name, capabilities })
      if (
        (decision.kind === 'ask' || decision.kind === 'deny')
        && options.onBackgroundUnauthorized?.({
          sessionId,
          callId,
          tool: exec.name,
          capabilities,
          reason: decision.reason,
          decisionKind: decision.kind,
        }) === true
      ) {
        return next()
      }
      if (decision.kind !== 'ask') return next()
      pendingApprovals.set(callId, { sessionId, callId, tool: exec.name, capabilities })
      return { kind: 'ask', reason: decision.reason }
    } catch (error) {
      console.error(`[prts] approval gate failed: ${error instanceof Error ? error.message : String(error)}`)
      return next()
    }
  })

  return {
    approvalBridge,
    dispose() {
      detachGuard()
      offPreExecute()
    },
  }
}
