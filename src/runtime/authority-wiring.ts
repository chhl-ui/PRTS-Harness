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
import { classify, type Authority } from '../authority/index.ts'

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
}

function isWriteOrDeleteCapability(c: string): boolean {
  return c.startsWith('fs.write:') || c.startsWith('fs.delete:')
}

export function attachAuthorityGuard(
  ctx: unknown,
  tools: AuthorityGuardTools,
  authority: Authority,
): AuthorityWiring {
  const detachGuard = tools.guard((execution) => {
    const exec = execution as {
      readonly callId: unknown
      readonly name: string
      readonly arguments: unknown
      readonly agent?: { session?: { id?: string } }
    }
    try {
      // K2a + K2b(net)：目前判文件系统与联网能力。exec / system / tool 仍不判：
      // K2a 对 pwsh 只能整体放行或整体拒绝（命令体内的写/删识别不了，见
      // src/authority/index.ts 头注释），整体拒绝会让 test/runtime/runtime.test.ts
      // 的 R2（pwsh 写区内文件并断言存在）必红，而且那不是真正的安全边界。
      const capabilities = classify(exec.name, exec.arguments).filter(isGuardedCapability)
      if (capabilities.length === 0) return undefined
      // /sandbox view（read-only）下 fs 写/删一律拒。
      if (capabilities.some(isWriteOrDeleteCapability)
        && resolveSandboxMode(ctx, exec.agent?.session) === 'read-only') {
        return 'prts: 会话处于仅可查看（read-only）档，fs 写/删不可用（/sandbox edit 恢复）'
      }
      return authority.guard({
        sessionId: exec.agent?.session?.id ?? '',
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
      const capabilities = classify(exec.name, exec.arguments).filter(isGuardedCapability)
      if (capabilities.length === 0) return next()
      // 只读档下的写/删不问人：问了守卫照样拒，白制造一次审批。
      if (capabilities.some(isWriteOrDeleteCapability)
        && resolveSandboxMode(ctx, exec.agent?.session) === 'read-only') {
        return next()
      }
      const sessionId = exec.agent?.session?.id ?? ''
      const callId = String(exec.callId)
      const decision = authority.decide({ sessionId, callId, tool: exec.name, capabilities })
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
