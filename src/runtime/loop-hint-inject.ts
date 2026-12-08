/**
 * 防空转软干预注入器（配合 `ToolLoopGuard.consumeHint`）。
 *
 * 当 `ToolLoopGuard` 检测到连续同参重复、连续工具报错或单工具空转刷屏时，
 * 在下一轮 `agent/pre-step` 注入一条 `[防空转提示]` 瞬态尾块，引导模型立刻换路
 * 或调用 `prts_task_block` 退出，而不是原地打转直到超时。
 */
import { randomUUID } from 'node:crypto'
import type { LoopHintEvent } from './tool-loop-guard.ts'

type Decision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[] }

export interface LoopHintDeps {
  consumeHint(sessionId: string): LoopHintEvent | undefined
}

export interface LoopHintInjection {
  dispose(): void
}

function formatLoopHint(hint: LoopHintEvent): string {
  if (hint.kind === 'consecutive-denials') {
    return `[防空转提示] 工具 ${hint.tool} 在本轮已连续被权限/审批拒绝 ${hint.count} 次并已熔断。严禁更换 URL 或参数继续重试该工具；请立刻改用本地工具、基于已有信息直接给出最终答案，或诚实说明缺少权限并结束本轮。`
  }
  if (hint.kind === 'identical-repeat') {
    if (hint.count >= 5) {
      return `[防空转提示] 工具 ${hint.tool} 已被硬拦截（第 ${hint.count} 次重复相同参数）。请立刻停止再调用该工具，直接基于前序已获得的数据做出决策并输出最终答案；若确实缺关键条件请调用 prts_task_block 说明原因。`
    }
    return `[防空转提示] 工具 ${hint.tool} 已被连续以相同参数调用 ${hint.count} 次。请勿重复相同调用；请检查前序输出、更换方法/参数，或若缺关键条件请调用 prts_task_block 说明原因。`
  }
  if (hint.kind === 'consecutive-errors') {
    return `[防空转提示] 工具调用已连续报错 ${hint.count} 次（最近一次：${hint.tool}）。请先停下来核对报错根因、文件路径或工具参数，切勿继续盲试；若条件确实缺失，请调用 prts_task_block。`
  }
  return `[防空转提示] 你已连续调用 ${hint.tool} ${hint.count} 次。请停止继续枚举检索或重复读取：若已找到所需信息请立刻进入下一步产出；若目标材料确认不存在，请直接如实说明（如 NOT_FOUND）或调用 prts_task_block。`
}

export function attachLoopHintInjection(
  hookCtx: { on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void },
  deps: LoopHintDeps,
): LoopHintInjection {
  const off = hookCtx.on('agent/pre-step', async (payload, next) => {
    const decision = await next() as Decision | null | undefined
    try {
      if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
      const sessionId = (payload as { agent?: { session?: { id?: string } } } | undefined)?.agent?.session?.id ?? ''
      if (sessionId === '') return decision

      const hint = deps.consumeHint(sessionId)
      if (hint === undefined) return decision

      return {
        ...decision,
        messages: [
          ...decision.messages,
          {
            id: `loop-hint-${randomUUID()}`,
            role: 'user',
            content: [{ type: 'text', text: formatLoopHint(hint) }],
            source: { kind: 'user' },
          },
        ],
      }
    } catch (error) {
      console.error(`[prts] loop hint inject failed: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  })

  return {
    dispose: () => { off() },
  }
}
