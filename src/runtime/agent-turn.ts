/**
 * 回合等待与会话日志回读辅助（自 `src/cli/chat.ts` 抽出，断开 cli <-> runtime / exploration 环依赖）。
 * 仅依赖 node:fs / node:path。`src/cli/chat.ts` 保留 re-export，既有导入不变。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const NL = String.fromCharCode(10)

function sessionFiles(dataRoot: string, sessionId: string): string[] {
  const root = join(dataRoot, 'dsh-home', 'sessions')
  if (!existsSync(root)) return []
  const out: string[] = []
  const walk = (d: string): void => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name)
      if (ent.isDirectory()) walk(p)
      else if (ent.name.endsWith('.jsonl') && p.includes(sessionId)) out.push(p)
    }
  }
  walk(root)
  return out
}

/** 读 seq 之后的 assistant 文本；事件不带文本时用它兜底。 */
export function assistantAfterSeq(dataRoot: string, sessionId: string, afterSeq: number): { text: string; seq: number } {
  let text = ''
  let seq = afterSeq
  for (const f of sessionFiles(dataRoot, sessionId)) {
    for (const line of readFileSync(f, 'utf8').split(NL)) {
      if (!line.trim()) continue
      let rec: { type?: string; seq?: number; data?: { message?: { content?: { type?: string; text?: string }[] } } }
      try { rec = JSON.parse(line) } catch { continue }
      const recSeq = typeof rec.seq === 'number' ? rec.seq : 0
      if (recSeq > seq) seq = recSeq
      if (rec.type !== 'assistant/message' || recSeq <= afterSeq) continue
      const t = (rec.data?.message?.content ?? [])
        .filter((b) => b?.type === 'text')
        .map((b) => b.text ?? '')
        .join('')
      if (t.length > 0) text += t
    }
  }
  return { text, seq }
}

/**
 * 查会话日志里有没有模型发出的归档请求。
 *
 * 与 `assistantAfterSeq` 同源：都逐行读 `session.v4.jsonl`，只是过滤的事件类型不同。
 * 走日志而不是进程内变量，是因为事件会落盘——进程崩了重启还能看到「上一轮请求过归档」；
 * 内存标记丢了就没了，模型会以为切过了。
 *
 * 返回命中的最大 seq（调用方据此推进游标，避免同一事件反复触发），没有则 null。
 */
export function findArchiveRequest(dataRoot: string, sessionId: string, afterSeq: number): number | null {
  let hit: number | null = null
  for (const f of sessionFiles(dataRoot, sessionId)) {
    let content: string
    try { content = readFileSync(f, 'utf8') } catch { continue }
    for (const line of content.split(NL)) {
      if (!line.trim()) continue
      let rec: { type?: string; seq?: number }
      try { rec = JSON.parse(line) } catch { continue }
      if (rec.type !== 'archive/requested') continue
      const seq = typeof rec.seq === 'number' ? rec.seq : 0
      if (seq > afterSeq && (hit === null || seq > hit)) hit = seq
    }
  }
  return hit
}

/**
 * 回合收敛的墙钟预算。
 *
 * 为什么可配：120s 对云端模型够用，对本地模型（实测 59–71 t/s）在多工具调用时不宽裕——
 * S10 那次 123.47s 正好撞线，回了个空。`PRTS_TURN_TIMEOUT_MS` 让本地场景调到 300s，
 * 而不必改代码；默认值保持 120s 不变，不动既有行为。
 *
 * 非法值（非数字、0、负数）一律回落默认：超时配成 0 会让每个回合都「没收敛」，
 * 那是比不配更危险的静默失败。
 */
export function resolveTurnTimeoutMs(): number {
  const raw = process.env.PRTS_TURN_TIMEOUT_MS
  if (raw === undefined || raw.trim() === '') return 120_000
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 120_000
  return Math.floor(n)
}

/**
 * 回合内「还在等」的提示阈值（毫秒）。
 *
 * 为什么需要：`agent.followup` 之后只有 `agent/assistant-stream` 能把内容流出去。
 * 后端不可达时一个 delta 都没有，人要盯着空屏等满 `resolveTurnTimeoutMs()`（默认 120s）
 * 才知道没跑起来——这段时间里「在等」和「卡死」在终端上完全同形。
 *
 * 0 或负数表示**显式关闭**（与超时不同：超时配 0 会让每回合都判失败，提示关掉只是少一行字）。
 * 未配置或非法值（非数字、NaN、Infinity）回落默认 `min(20s, 回合超时 / 2)`：
 * - 默认 120s 超时下仍为 20s；
 * - 短超时场景（例如 < 40s，或上游 provider 约 15s 才报 ECONNREFUSED）自动按超时的一半收紧，
 *   保证在超时放弃前能触发一次停滞提示与后端探活。
 */
export function resolveProgressHintMs(timeoutMs = resolveTurnTimeoutMs()): number {
  const defaultMs = Math.min(20_000, Math.max(1, Math.floor(timeoutMs / 2)))
  const raw = process.env.PRTS_TURN_PROGRESS_MS
  if (raw === undefined || raw.trim() === '') return defaultMs
  const n = Number(raw)
  if (!Number.isFinite(n)) return defaultMs
  if (n <= 0) return 0
  return Math.floor(n)
}

/**
 * 回合临近硬超时前的强制收敛引导窗口（毫秒，相对总超时的剩余时间）。
 *
 * 解决本地多步深挖在 240s 预算下持续发工具调用、到点直接吐出 `[回合未收敛]` 的问题：
 * - `0` 或负数表示显式关闭引导；
 * - 未配置或非法值：`timeoutMs < 30_000` 返回 0（不干扰极短超时测试），否则按总超时的 25%
 *   钳在 `[15s, 45s]`（240s 回合在 195s 触发，预留 45s 停止新工具调用并输出最终汇总）；
 * - 显式正整数上限钳到 `floor(timeoutMs / 2)`，避免刚开局就催收口。
 */
export function resolveTurnConvergeBeforeMs(
  timeoutMs = resolveTurnTimeoutMs(),
  env: Record<string, string | undefined> = process.env,
): number {
  const defaultMs = timeoutMs < 30_000
    ? 0
    : Math.min(45_000, Math.max(15_000, Math.floor(timeoutMs * 0.25)))
  const raw = env.PRTS_TURN_CONVERGE_BEFORE_MS
  if (raw === undefined || raw.trim() === '') return defaultMs
  const n = Number(raw)
  if (!Number.isFinite(n)) return defaultMs
  if (n <= 0) return 0
  return Math.min(Math.max(1, Math.floor(timeoutMs / 2)), Math.floor(n))
}

/** 超时前注入的收口引导提示，经 `agent.steer` 在下一步边界送达。 */
export function turnConvergeSteerPrompt(remainingMs: number): string {
  const sec = Math.max(5, Math.ceil(remainingMs / 1000))
  return `[系统时间提醒] 本回合剩余预算仅约 ${sec} 秒。请立即停止发起任何新的工具调用，`
    + '仅基于已检索到的证据直接给出简洁、完整的最终答复；若仍有部分条目未查全，如实说明已查到的明细即可。'
}

/**
 * 回合超时（`settled === false`）时给博士的一行提示。
 *
 * 为什么必须提 `/task-bind`：超时只放弃**等待**，不终止账本里的任务——回合被打断
 * 时任务可能停在 active/verifying，模型已登记的步骤仍在账本里。只说「已放弃等待」
 * 会让博士以为事情结束了，实际留下一个孤儿任务（2026-11-14 实测：默认 120s 超时下
 * 用本地 Strata 跑真实盘点任务，超时后任务留在 active，下一轮 serve 启动恢复才把
 * 中断步骤标 unknown，并提示 `/task-bind <taskId>`）。同一件事两个出口必须同一种
 * 说法：本句与 `chat-serve` 启动恢复那句保持一致，否则排查又要多绕一轮。
 *
 * 原句「回合未在时限内收敛，已放弃等待」逐字保留——它已经是日志与文档的引用锚点。
 */
export function turnAbandonNotice(): string {
  return '[prts] 回合未在时限内收敛，已放弃等待'
    + '（任务未取消：/tasks 查看未结任务，/task-bind <taskId> 接回）'
}

/**
 * 等回合收敛：followup 后 status 仍可能是 idle，必须给 kick 留时间。
 *
 * `onStall` 是纯轮询回调：本函数不知道「多久没输出」，也不判断该不该提示——
 * 时间基准由调用方维护（`runChat` 在 delta 出口更新 lastOutputAt），这里只按 50ms
 * 的轮询节奏把机会递出去。不传时零副作用（`src/runtime/subtask.ts` 的子会话路径、
 * 既有超时测试都是这个形态）。回调抛错被吞掉：一条提示不该终止回合。
 */
export async function waitIdle(
  agent: { status: string },
  ms = resolveTurnTimeoutMs(),
  onStall?: (elapsedMs: number) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false
  await new Promise((r) => setTimeout(r, 150))
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (signal?.aborted) return false
    if (agent.status === 'idle' && Date.now() - t0 > 200) return true
    const elapsed = Date.now() - t0
    if (onStall !== undefined) {
      try { onStall(elapsed) } catch { /* 提示失败不终止回合 */ }
    }
    await new Promise((r) => setTimeout(r, 50))
  }
  return false
}
