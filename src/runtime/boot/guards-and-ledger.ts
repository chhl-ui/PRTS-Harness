/**
 * Wave 4 · 守卫、出口防火墙、账本钩子与 Windows pwsh 报错护栏装配（自 `src/runtime/start.ts` 抽出，零 Cordis/DSH）：
 * - K2a `Authority.guard` + `EgressFirewall` + 未授权后台回调 + 预执行防死循环硬拦；
 * - `stepAllocator`、`attachLedgerHooks`（父任务用量归集、预算全组熔断、循环疑似/硬熔断回执）；
 * - Windows 平台 `attachPwshErrorGuard`。
 */
import type { Authority } from '../../authority/index.ts'
import { priceOf, type CostStore, type PriceTable } from '../../cost/index.ts'
import type { ExplorationRunner } from '../../exploration/index.ts'
import type { Ledger } from '../../ledger/index.ts'
import type { PolicyBundle } from '../../skills/index.ts'
import { attachAuthorityGuard, type ApprovalBridge } from '../authority-wiring.ts'
import type { BackgroundActorPool } from '../background-actors.ts'
import { createEgressFirewall, type EgressFirewall } from '../egress-firewall.ts'
import type { FanoutTools } from '../fanout-tools.ts'
import { attachLedgerHooks, type LedgerHooks } from '../ledger-wiring.ts'
import type { OwnerUiReceiptQueue } from '../owner-ui-sync.ts'
import { attachPwshErrorGuard } from '../pwsh-error-guard.ts'
import type { RouteController } from '../route-controller.ts'
import { createStepAllocator } from '../task-tools.ts'
import type { DisposeRegistry } from './disposables.ts'
import type { RuntimeHostSeam } from './host-seam.ts'

export interface WireGuardsAndLedgerInput {
  host: RuntimeHostSeam
  dataRoot: string
  workspace: string
  ledger: Ledger
  authority: Authority
  cost?: CostStore
  costPrice: PriceTable
  policyBundle: PolicyBundle
  explorationRunner?: ExplorationRunner
  backgroundActors: BackgroundActorPool
  disposables: DisposeRegistry
  getRouteController: () => RouteController | undefined
  getFanoutTools: () => FanoutTools | undefined
  getOwnerUiReceipts: () => OwnerUiReceiptQueue | undefined
}

export interface GuardsAndLedgerResult {
  egressFirewall: EgressFirewall
  approvalBridge: ApprovalBridge
  stepAllocator: ReturnType<typeof createStepAllocator>
  ledgerHooks: LedgerHooks
  lastCacheReadBySession: Map<string, number>
  consumeLoopAbortNotice: (sessionId: string) => string | undefined
}

export function wireGuardsAndLedger(input: WireGuardsAndLedgerInput): GuardsAndLedgerResult {
  const {
    host,
    dataRoot,
    workspace,
    ledger,
    authority,
    cost,
    costPrice,
    policyBundle,
    explorationRunner,
    backgroundActors,
    disposables,
    getRouteController,
    getFanoutTools,
    getOwnerUiReceipts,
  } = input

  const egressFirewall = createEgressFirewall({ dataRoot })
  let checkLoopBlockRef: ((sessionId: string, toolName: string, args: unknown) => string | undefined) | undefined
  const authorityWiring = attachAuthorityGuard(host.rawCtx as never, host.tools, authority, {
    onBackgroundUnauthorized: (req) =>
      (explorationRunner?.handleUnauthorized(req) ?? false) || backgroundActors.handleUnauthorized(req),
    egressFirewall,
    defaultCwd: workspace,
    checkLoopBlock: (sid, toolName, args) => checkLoopBlockRef?.(sid, toolName, args),
  })
  disposables.add('hooks', () => authorityWiring.dispose(), 'authorityWiring')
  const { approvalBridge } = authorityWiring

  const stepAllocator = createStepAllocator(ledger)
  const lastCacheReadBySession = new Map<string, number>()
  const lastLoopAbortNoticeBySession = new Map<string, string>()
  disposables.add('hooks', () => lastCacheReadBySession.clear(), 'lastCacheReadBySession')
  disposables.add('hooks', () => lastLoopAbortNoticeBySession.clear(), 'lastLoopAbortNoticeBySession')

  const ledgerHooks = attachLedgerHooks({
    ctx: host.hooks,
    events: host.events,
    ledger,
    stepAllocator,
    authority,
    cost,
    costPrice,
    priceForSession: (sid) => getRouteController()?.priceForSession(sid) ?? costPrice,
    loopHintErrorThreshold: policyBundle.loopHintErrorThreshold,
    onUsage: (u) => {
      if (u.cacheReadTokens !== undefined) lastCacheReadBySession.set(u.sessionId, u.cacheReadTokens)
      if (explorationRunner !== undefined && explorationRunner.isExplorationSession(u.sessionId)) {
        const usd = priceOf(u, getRouteController()?.priceForSession(u.sessionId) ?? costPrice)
        if (usd > 0) explorationRunner.recordBranchUsage(u.sessionId, usd)
      }
    },
    onAssistantRound: ({ sessionId }) => {
      explorationRunner?.recordBranchRound(sessionId)
    },
    resolveParentTaskId: (sid) => {
      const expTask = explorationRunner?.taskIdForSession(sid)
      if (expTask !== undefined) return expTask
      const fanTask = getFanoutTools()?.taskIdForSession(sid)
      if (fanTask !== undefined) return fanTask
      const bgTask = backgroundActors.taskIdForSession(sid)
      if (bgTask !== undefined) return bgTask
      if (!sid.startsWith('subtask-')) return undefined
      const row = authority.auditLog.listSessions().find((s) => s.sessionId === sid)
      return row?.parentSession ? ledger.taskForSession(row.parentSession)?.id : undefined
    },
    onBudgetExceeded: (taskId, snap) => {
      const reason = `task budget exceeded (${snap.blockedReason?.message ?? 'budget-exceeded'})`
      const expCancelled = explorationRunner?.abortTaskRuns(taskId, reason) ?? 0
      const fanCancelled = getFanoutTools()?.abortTaskSessions(taskId) ?? 0
      const n = backgroundActors.cancelByTask(taskId, reason)
      if (n + expCancelled + fanCancelled > 0) {
        console.error(`[prts] budget exceeded for ${taskId}: cancelled ${n} background job(s), ${expCancelled} branch(es), ${fanCancelled} fanout(s)`)
      }
    },
    onLoopSuspected: (ev) => {
      if (explorationRunner?.handleLoopSuspected(ev) === true) return
      backgroundActors.handleLoopSuspected(ev)
    },
    onLoopAbort: (ev) => {
      if (explorationRunner?.handleLoopSuspected(ev) === true) return
      if (backgroundActors.handleLoopSuspected(ev) === true) return
      try {
        const agents = host.services.get('agents') as {
          get?(id: string): { cancel?(cause: { kind: 'user' }): void } | undefined
          list?(): Array<{ session?: { id?: string }; cancel?(cause: { kind: 'user' }): void }>
        } | undefined
        const target = agents?.get?.(ev.sessionId)
          ?? agents?.list?.().find((a) => a.session?.id === ev.sessionId)
        target?.cancel?.({ kind: 'user' })
      } catch { /* 取消失败不阻断工具结果 */ }
      const notice = `已触发防死循环熔断：工具 ${ev.tool} 触发循环/拒权上限（第 ${ev.count} 次），已自动中止本轮执行`
      console.error(`[prts] ${notice} (session ${ev.sessionId})`)
      lastLoopAbortNoticeBySession.set(ev.sessionId, notice)
      try { getOwnerUiReceipts()?.enqueue(ev.sessionId, notice) } catch { /* ignore */ }
    },
    enforceLoopHardStop: process.env.PRTS_LOOP_HARD_STOP !== 'off',
  })
  checkLoopBlockRef = (sid, toolName, args) => ledgerHooks.checkPreExecuteLoopBlock(sid, toolName, args)
  disposables.add('hooks', () => {
    checkLoopBlockRef = undefined
    ledgerHooks.dispose()
  }, 'ledgerHooks')

  const pwshErrorGuard = process.platform === 'win32'
    ? attachPwshErrorGuard(host.hooks, { workspace })
    : undefined
  if (pwshErrorGuard !== undefined) {
    disposables.add('hooks', () => pwshErrorGuard.dispose(), 'pwshErrorGuard')
  }

  return {
    egressFirewall,
    approvalBridge,
    stepAllocator,
    ledgerHooks,
    lastCacheReadBySession,
    consumeLoopAbortNotice: (sessionId: string): string | undefined => {
      const msg = lastLoopAbortNoticeBySession.get(sessionId)
      if (msg !== undefined) lastLoopAbortNoticeBySession.delete(sessionId)
      return msg
    },
  }
}
