/**
 * K1 自动记账钩子、工具循环检测、沙箱拒绝审计补写与 D5 回合边界用量计费（从 `start.ts` 拆出）。
 *
 * 三组职责共用同一个 `(sessionId → taskId)` 账本归属映射与事件总线：
 * 1. `tools/execute` → `ledger.beginStep`（T1 排除账本工具、T2 共用 stepAllocator、T3 仅 active 相位记账）；
 * 2. `tools/result` → `ToolLoopGuard.observe`（疑似循环写审计）+ `isSandboxDenial`（补写 K4 `tool.denied`）+ `ledger.endStep`；
 * 3. `agent/inbox/claimed` + `agent/assistant-stream`（usage chunk）+ `agent/turn-stopping` →
 *    同时记全局 `cost.record({ kind: 'model' })` 与绑定任务的 `ledger.chargeUsage`。
 */
import type { Authority } from '../authority/index.ts'
import { priceOf, type CostStore, type PriceTable } from '../cost/index.ts'
import { usageExceeded, type Ledger, type TaskId, type TaskSnapshot } from '../ledger/index.ts'
import { isToolCallError } from './pwsh-error-guard.ts'
import { isLedgerTool, type StepAllocator } from './task-tools.ts'
import { isPermissionOrApprovalDenial, isSandboxDenial } from './tool-denial.ts'
import { attachToolLoopAudit } from './tool-loop-audit.ts'
import { ToolLoopGuard, type LoopBlockDecision, type LoopHintEvent, type SuspectEvent } from './tool-loop-guard.ts'

export interface LedgerHooksDeps {
  ctx: {
    on(name: string, fn: (exec: unknown, next: () => unknown) => unknown): () => void
  }
  events?: {
    on(name: string, fn: (...args: unknown[]) => void): () => void
  }
  ledger: Ledger
  stepAllocator: StepAllocator
  authority: Pick<Authority, 'auditLog'>
  cost?: CostStore
  costPrice: PriceTable
  /** 可选：按会话实时路由返回单价（本地 `$0` / 云端官方价），缺省回落 `costPrice`。 */
  priceForSession?: (sessionId: string) => PriceTable
  /** 连续报错软提示阈值（L2 PolicyBundle 可调，L0 硬边界 2..6；默认 3）。 */
  loopHintErrorThreshold?: number
  /** 用量旁路观测（P1-b：同步 cacheReadTokens 给 Context Manifest），抛错自吞。 */
  onUsage?: (info: {
    sessionId: string
    inputTokens: number
    outputTokens: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
  }) => void
  /** assistant-stream start 帧旁路观测：用于探索分支按模型生成回合执行预算。 */
  onAssistantRound?: (info: { sessionId: string }) => void
  /** 将未直接绑定的子会话/后台会话映射到父任务 ID（修复 F4 子会话用量归属）。 */
  resolveParentTaskId?: (sessionId: string) => TaskId | undefined
  /** 任务累计用量超限并自动转 blocked 时触发（用于联动取消该任务下后台作业）。 */
  onBudgetExceeded?: (taskId: TaskId, snap: TaskSnapshot) => void
  /** `ToolLoopGuard` 触发疑似循环时回调（供后台 Actor 自动止损）。 */
  onLoopSuspected?: (e: SuspectEvent) => void
  /** `ToolLoopGuard` 达到超限止损阈值（默认 ≥ 7 次重复）时回调（供主会话中止当前轮）。 */
  onLoopAbort?: (e: SuspectEvent) => void
  /** 是否在 `tools/execute` 执行前对超阈值同参重复做硬拦截（默认 true）。 */
  enforceLoopHardStop?: boolean
}

export interface LedgerHooks {
  consumeLoopHint(sessionId: string): LoopHintEvent | undefined
  /** `tools/pre-execute` 阶段的只拒绝断路检查（命中返回拒绝理由串，未命中返回 undefined）。 */
  checkPreExecuteLoopBlock(sessionId: string, toolName: string, args: unknown): string | undefined
  turnStartedAtMs(sessionId: string): number | undefined
  dispose(): void
}

function formatLoopBlockMessage(toolName: string, block: LoopBlockDecision): string {
  if (block.reason === 'denied') {
    return (
      `LOOP_GUARD_DENIAL_BLOCKED: 工具 ${toolName} 在本轮已累计被权限/审批拒绝（第 ${block.count} 次）并已熔断，`
      + `严禁更换 URL/参数重试或换用其他联网工具，也严禁通过 shell/pwsh 绕过网络权限，更严禁凭训练记忆猜测或附免责声明硬答。`
      + `若所需一手来源不可达，必须立刻调用 prts_task_block(code="SOURCE_UNREACHABLE") 诚实停工，并在回答中选择/声明「信息不足 / Insufficient information」。`
    )
  }
  if (block.reason === 'net-bypass') {
    return (
      `LOOP_GUARD_NET_BYPASS_BLOCKED: 本回合外部网络权限已被拒绝，严禁通过 ${toolName} 发起外部 HTTP/文献抓取绕过权限。`
      + `严禁凭训练记忆猜测或附免责声明硬答；若缺少一手原文/补充材料，必须立刻调用 prts_task_block(code="SOURCE_UNREACHABLE") 诚实停工并选择「信息不足 / Insufficient information」。`
    )
  }
  if (block.reason === 'error-streak') {
    return (
      `LOOP_GUARD_BLOCKED: 工具调用已连续失败 ${block.count} 次并已熔断，严禁继续盲试。`
      + `若环境/依赖或一手来源确实缺失，请立刻调用 prts_task_block 诚实停工并说明具体卡点，不得凭记忆编造结论。`
    )
  }
  if (block.reason === 'cycle') {
    return (
      `LOOP_GUARD_BLOCKED: 工具 ${toolName} 已陷入交替乒乓循环（连续 ${block.count} 步）并已被硬拦截，`
      + `严禁继续重复。请立刻停止调用该工具，基于已有结果直接输出最终答案或向用户说明卡点。`
    )
  }
  return (
    `LOOP_GUARD_BLOCKED: 工具 ${toolName} 与前序调用参数完全相同（第 ${block.count} 次重复）并已被硬拦截，`
    + `严禁再次重复此调用。请立刻停止重复调用，核对已有输出并直接给出最终答案，或更换方法/向用户说明卡点。`
  )
}

function sessionOf(payload: unknown): string | undefined {
  const id = (payload as { agent?: { session?: { id?: unknown } } })?.agent?.session?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

export function attachLedgerHooks(deps: LedgerHooksDeps): LedgerHooks {
  const { ctx, events, ledger, stepAllocator, authority, cost, costPrice } = deps
  /** 非 active 相位跳过自动记账的告警去重键（taskId:phase）：只提示一次，不刷屏。 */
  const warnedPhaseSkips = new Set<string>()
  /** callId → 本进程已 begin 的 step；被守卫拒绝的调用不会进这张表。 */
  const startedSteps = new Map<string, { taskId: TaskId; stepNo: number }>()

  const toolLoopGuard = new ToolLoopGuard(
    deps.loopHintErrorThreshold === undefined
      ? {}
      : { consecutiveErrorThreshold: deps.loopHintErrorThreshold },
  )
  const enforceLoopHardStop = deps.enforceLoopHardStop !== false
  const detachToolLoopAudit = attachToolLoopAudit(toolLoopGuard, authority.auditLog)

  const offToolExecute = ctx.on('tools/execute', async (execution: unknown, next: () => unknown) => {
    const exec = execution as {
      readonly callId: unknown
      readonly name: string
      readonly arguments?: unknown
      readonly agent?: { session?: { id?: string } }
    }
    if (typeof exec.name === 'string' && isLedgerTool(exec.name)) return next()
    const sessionId = exec.agent?.session?.id
    if (enforceLoopHardStop && typeof exec.name === 'string' && sessionId !== undefined && sessionId !== '') {
      const block = toolLoopGuard.shouldBlock(sessionId, exec.name, exec.arguments)
      if (block.blocked) {
        const message = formatLoopBlockMessage(exec.name, block)
        return {
          isError: true,
          error: {
            name: 'LoopGuardBlockedError',
            code: block.reason === 'denied' ? 'LOOP_GUARD_DENIAL_BLOCKED' : 'LOOP_GUARD_BLOCKED',
            message,
          },
          content: [{ type: 'text', text: message }],
        }
      }
    }
    try {
      if (sessionId !== undefined && sessionId !== '') {
        const task = ledger.taskForSession(sessionId)
        if (task !== undefined && task.phase === 'active') {
          const stepNo = stepAllocator.next(task.id)
          ledger.beginStep({ kind: 'model' as const, sessionId }, task.id, {
            stepNo,
            name: exec.name,
            idempotent: false,
            toolCallRef: String(exec.callId),
          })
          startedSteps.set(String(exec.callId), { taskId: task.id, stepNo })
        } else if (task !== undefined) {
          const key = `${task.id}:${task.phase}`
          if (!warnedPhaseSkips.has(key)) {
            warnedPhaseSkips.add(key)
            console.warn(
              `[prts] 自动记账跳过：任务 ${task.id} 处于 '${task.phase}'，只有 active 相位的工具调用进账本`,
            )
          }
        }
      }
    } catch (error) {
      console.error(`[prts] ledger beginStep failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return next()
  })

  const offToolResult = events?.on('tools/result', ((execution: unknown, result: unknown) => {
    try {
      const exec = execution as {
        readonly callId: unknown
        readonly name: unknown
        readonly arguments: unknown
        readonly agent?: { session?: { id?: string } }
      }
      try {
        const loopSessionId = exec.agent?.session?.id ?? ''
        if (typeof exec.name === 'string' && loopSessionId !== '') {
          const verdict = toolLoopGuard.observe({
            sessionId: loopSessionId,
            toolName: exec.name,
            args: exec.arguments,
            isError: isToolCallError(exec.name, result),
            isPermissionDenial: isPermissionOrApprovalDenial(result),
          })
          if (verdict.kind === 'suspect') {
            console.error(
              `[prts] tool loop suspected: ${exec.name} 重复 ${verdict.count} 次相同参数`
              + `（session ${loopSessionId}，指纹 ${verdict.fingerprint}）`,
            )
            const ev: SuspectEvent = {
              kind: 'tool.loop.suspected',
              sessionId: loopSessionId,
              tool: exec.name,
              count: verdict.count,
              fingerprint: verdict.fingerprint,
              ...(verdict.abort === true ? { abort: true } : {}),
            }
            try {
              deps.onLoopSuspected?.(ev)
            } catch { /* 循环止损回调失败不阻断工具结果 */ }
            if (verdict.abort === true) {
              try {
                deps.onLoopAbort?.(ev)
              } catch { /* 超限中止回调失败不阻断工具结果 */ }
            }
          }
        }
      } catch { /* 循环检测是观测，失败静默 */ }
      try {
        if (isSandboxDenial(result)) {
          const deniedSessionId = exec.agent?.session?.id ?? ''
          authority.auditLog.append(
            { kind: 'model', sessionId: deniedSessionId },
            {
              kind: 'tool.denied',
              sessionId: deniedSessionId,
              tool: String(exec.name ?? ''),
              reason: 'sandbox-mode:read-only',
            },
          )
        }
      } catch { /* 审计失败不阻断工具结果 */ }
      const key = String(exec.callId)
      const started = startedSteps.get(key)
      if (started === undefined) return
      startedSteps.delete(key)
      const sessionId = exec.agent?.session?.id ?? ''
      ledger.endStep({ kind: 'model' as const, sessionId }, started.taskId, started.stepNo, {
        status: (result as { isError?: boolean }).isError === true ? 'failed' : 'succeeded',
      })
    } catch (error) {
      console.error(`[prts] ledger endStep failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }) as never)

  /** 会话 → 本回合累计（usd 由 usage chunk 累加；起点取 inbox/claimed）。 */
  const turnUsage = new Map<string, { usd: number; startedAtMs: number }>()

  const offCostUsage = events?.on('agent/assistant-stream', ((payload: unknown) => {
    try {
      const p = payload as {
        frame?: {
          type?: string
          chunk?: {
            type?: string
            usage?: {
              inputTokens?: number
              outputTokens?: number
              cacheReadTokens?: number
              cacheWriteTokens?: number
            }
          }
        }
      }
      if (p.frame?.type === 'start') {
        const sessionId = sessionOf(payload)
        if (sessionId !== undefined) {
          try { deps.onAssistantRound?.({ sessionId }) } catch { /* 回合预算观测失败不阻断流 */ }
        }
      }
      const chunk = p.frame?.chunk
      if (p.frame?.type !== 'chunk' || chunk?.type !== 'usage' || chunk.usage === undefined) return
      const u = chunk.usage
      const usage = {
        inputTokens: u.inputTokens ?? 0,
        outputTokens: u.outputTokens ?? 0,
        ...(u.cacheReadTokens === undefined ? {} : { cacheReadTokens: u.cacheReadTokens }),
        ...(u.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: u.cacheWriteTokens }),
      }
      const sessionId = sessionOf(payload)
      const activePrice = sessionId !== undefined && deps.priceForSession !== undefined
        ? (() => {
            try { return deps.priceForSession!(sessionId) } catch { return costPrice }
          })()
        : costPrice
      const usd = priceOf(usage, activePrice)
      cost?.record({ kind: 'model', ...usage, usd })
      if (sessionId !== undefined) {
        try {
          deps.onUsage?.({ sessionId, ...usage })
        } catch { /* 用量旁路观测失败不阻断流 */ }
        const acc = turnUsage.get(sessionId) ?? { usd: 0, startedAtMs: Date.now() }
        acc.usd += usd
        turnUsage.set(sessionId, acc)
      }
    } catch (error) {
      console.error(`[prts] cost usage record failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }) as never)

  const offTurnClaim = events?.on('agent/inbox/claimed', ((payload: unknown) => {
    const sessionId = sessionOf(payload)
    if (sessionId === undefined) return
    turnUsage.set(sessionId, { usd: 0, startedAtMs: Date.now() })
  }) as never)

  const offUsageCharge = events?.on('agent/turn-stopping', ((payload: unknown) => {
    try {
      const sessionId = sessionOf(payload)
      if (sessionId === undefined) return
      toolLoopGuard.reset(sessionId)
      const acc = turnUsage.get(sessionId)
      turnUsage.delete(sessionId)
      let task = ledger.taskForSession(sessionId)
      if (task === undefined && deps.resolveParentTaskId !== undefined) {
        const parentTaskId = deps.resolveParentTaskId(sessionId)
        if (parentTaskId !== undefined) {
          try { task = ledger.get(parentTaskId) } catch { task = undefined }
        }
      }
      if (task === undefined) return
      if (task.phase === 'done' || task.phase === 'cancelled') return
      const updated = ledger.chargeUsage(task.id, {
        rounds: 1,
        ms: acc === undefined ? 0 : Math.max(0, Date.now() - acc.startedAtMs),
        costUsd: acc?.usd ?? 0,
      })
      if (usageExceeded(updated.usage, updated.budget).length > 0) {
        try {
          deps.onBudgetExceeded?.(updated.id, updated)
        } catch { /* 预算超限联动回调失败不阻断主流程 */ }
      }
    } catch (error) {
      console.error(`[prts] task usage charge failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }) as never)

  return {
    consumeLoopHint: (sessionId: string): LoopHintEvent | undefined => toolLoopGuard.consumeHint(sessionId),
    checkPreExecuteLoopBlock: (sessionId: string, toolName: string, args: unknown): string | undefined => {
      if (!enforceLoopHardStop || sessionId === '' || toolName === '' || isLedgerTool(toolName)) {
        return undefined
      }
      const block = toolLoopGuard.shouldBlock(sessionId, toolName, args)
      return block.blocked ? formatLoopBlockMessage(toolName, block) : undefined
    },
    turnStartedAtMs: (sessionId: string): number | undefined => turnUsage.get(sessionId)?.startedAtMs,
    dispose() {
      offToolExecute()
      offToolResult?.()
      detachToolLoopAudit()
      offCostUsage?.()
      offTurnClaim?.()
      offUsageCharge?.()
    },
  }
}
