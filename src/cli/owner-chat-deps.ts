/**
 * 所有者通道的 `ChatDeps` 组装点：单一来源。
 *
 * ## 为什么要有这个文件
 *
 * `chat-main.ts`（本地 REPL）与 `chat-serve.ts`（所有者通道）各自拼一份 deps，
 * 结果是 2026-11-14 清账时实测出的缺口：serve 漏了 `memory: app.memory`，
 * 远端 `/memory` `/forget` `/correct` `/intent` 全部报「未配置记忆库」；
 * `/accept` 里的 `recordOutcomeEmotion`（DESIGN-05/08 的 skill-outcome 与经验事实）
 * 也因此在远端被跳过。`test/runtime/terminal-pipe.test.ts` 的 rig 与入口「同构」
 * 曾是口头约定，两边一起漏接就谁也不红。
 *
 * 现在入口与测试 rig 都调这个 builder：字段只在一处决定，漏一个会被
 * 「⑥b /intent list 不报未配置」抓住。
 *
 * ## 边界
 *
 * 只做组装，不启动运行时、不碰管道、不写事件。`app` 用结构类型接收，
 * 测试可以传最小替身；生产由 `startRuntime()` 的返回值满足。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ChatDeps, ApprovalAsk } from './chat.ts'
import type { Ledger } from '../ledger/index.ts'
import type { MemoryStore } from '../memory/index.ts'
import type { Authority } from '../authority/index.ts'
import type { ApprovalBridge } from '../runtime/start.ts'
import type { WakeClock } from '../runtime/wake-clock.ts'

/** builder 需要的运行时句柄子集；`startRuntime()` 的返回值结构上满足它。 */
export interface OwnerChatApp {
  ctx: Context
  ledger: Ledger
  memory?: MemoryStore
  clock?: WakeClock
  dbPath: string
  authority?: Authority
  approvalBridge?: ApprovalBridge
  draftTaskForSession?: (sessionId: string) => unknown
}

/** builder 需要的终端子集；`createTerminalServer()` 的返回值结构上满足它。 */
export interface OwnerChatTerm {
  pushHostOutput(text: string): void
  pushModelDelta(text: string): void
  pushTurnEnd(text: string): void
  requestApproval(info: ApprovalAsk): Promise<boolean>
}

export interface OwnerChatDepsInput {
  app: OwnerChatApp
  term: OwnerChatTerm
  lines: AsyncIterable<string>
  sessionId: string
  workspace: string
  dataRoot: string
  provider: string
  model: string
  onSessionChange?: (sessionId: string) => void
}

export function buildOwnerChatDeps(input: OwnerChatDepsInput): ChatDeps {
  const { app, term, lines, sessionId, workspace, dataRoot, provider, model, onSessionChange } = input
  return {
    ctx: app.ctx,
    lines,
    out: (text) => term.pushHostOutput(text),
    cwd: workspace,
    dataRoot,
    sessionId,
    ledger: app.ledger,
    // 2026-11-14 缺口：这一行以前只在 chat-main 有，serve 与 rig 都没有。
    memory: app.memory,
    clock: app.clock,
    dbPath: app.dbPath,
    authority: app.authority,
    approvalBridge: app.approvalBridge,
    draftTaskForSession: app.draftTaskForSession,
    onSessionChange,
    dispatch: { workspace, provider, model },
    onAssistantDelta: (text) => term.pushModelDelta(text),
    approvalChannel: { ask: (info) => term.requestApproval(info) },
    onTurnEnd: (info) => term.pushTurnEnd(info.text ?? ''),
  }
}
