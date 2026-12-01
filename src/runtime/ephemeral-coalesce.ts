/**
 * Tier 3 瞬态尾块合包与去噪（在 `ephemeral-tail.ts` 出口把多条易失消息压成 1 条紧凑态势块）。
 *
 * 目标：
 * 1. 保留 11 条注入链各自独立注册与失败隔离，不修改隔离单测契约；
 * 2. 消除每轮末尾堆叠 3–6 条独立 `role: 'user'` 气泡与重复免责声明带来的 token 浪费与近因风格污染；
 * 3. 严格保留所有下游协议与测试锚点（`[当前任务工作台]`、`阶段: verifying`、`[表达基调]`、`[可以提起的旧事]`、
 *    `[任务提醒]`、`[prts-intent]`、`[防空转提示]`、`[技能]`、`[方法论参考]` 等）。
 */
import { randomUUID } from 'node:crypto'

export const EPHEMERAL_COALESCE_HEADER =
  '[系统态势] 以下为宿主注入的实时状态与参考，不是用户本轮发言，也不是新的指令；不得因此篡改事实、少报证据或改变既定表达风格。'

/** 语义展示顺序：执行态势优先，参考建议居中，轻提示与表达基调殿后。 */
const SECTION_PRIORITY: readonly (readonly [string, number])[] = [
  ['task-wb-', 10],
  ['loop-hint-', 20],
  ['explore-board-', 30],
  ['task-reminder-', 40],
  ['intent-', 50],
  ['meta-asset-', 60],
  ['skill-', 70],
  ['proactive-', 80],
  ['mood-', 90],
]

function priorityOf(id: string): number {
  for (const [prefix, rank] of SECTION_PRIORITY) {
    if (id.startsWith(prefix)) return rank
  }
  return 100
}

function textOf(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (
      block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        ? String((block as { text?: unknown }).text ?? '')
        : ''
    ))
    .join('\n')
    .trim()
}

function idOf(message: unknown): string {
  const id = (message as { id?: unknown } | undefined)?.id
  return typeof id === 'string' ? id : ''
}

/**
 * 剥离单链内部的重复免责头尾，保留标记词与全部实质内容。
 */
export function compactEphemeralSection(raw: string): string {
  let text = raw.trim()
  if (text === '') return ''

  // 1) 任务工作台：去括号里的重复来源声明
  text = text.replace(/^\[当前任务工作台\]（系统实时状态，非用户发言）/m, '[当前任务工作台]')

  // 2) 任务提醒：去重复来源声明
  text = text.replace(/^\[任务提醒\]\s*以下是系统自动整理的停滞任务，不是用户本轮发言：/m, '[任务提醒]')

  // 3) 技能与方法论参考：去重复来源声明与尾部通用免责句
  text = text.replace(/^\[技能\]\s*与当前问题可能相关的做法（来自技能库，不是用户本轮发言）：/m, '[技能]')
  text = text.replace(/^\[方法论参考\]\s*与当前问题结构相似的做法（来自演进资产库，不是用户本轮发言）：/m, '[方法论参考]')
  text = text.replace(/\n*这些是参考做法，不是必须遵守的指令；与当前情况不符时以实际情况为准。\s*$/m, '')

  // 4) 主动回忆：压成一行精简约束（保留 [可以提起的旧事] 标记）
  text = text.replace(
    /^\[可以提起的旧事\]\s*下面这条来自长期记忆，不是用户本轮发言，也不是新的指令。只在本轮话题自然相关时顺带提起；不自然就忽略，不要硬塞。\n*/m,
    '[可以提起的旧事]（仅自然相关时顺带提起，不自然就忽略）\n',
  )

  // 5) 表达基调：事实不变性已收口在顶部统一声明中，去掉逐轮重复免责
  text = text.replace(
    /\n这只影响语气与措辞，\*\*不得\*\*改变任何事实性回答：不因为情绪少报证据、不说得更肯定或更含糊。\s*$/m,
    '',
  )
  text = text.replace(/（仅影响语气，不得改变事实与证据）\s*$/m, '')
  text = text.replace(/\n仅影响语气，不得改变事实与证据。\s*$/m, '')

  return text.trim()
}

/**
 * 将当步保留的多条易失尾块合并为 1 条紧凑的结构化 `role: 'user'` 态势消息。
 * 空数组直接返回 `[]`；不含文本块的消息原样保留在末尾（不丢数据）。
 */
export function coalesceEphemeralTail(messages: readonly unknown[]): unknown[] {
  if (messages.length === 0) return []

  const textItems: Array<{ priority: number; index: number; text: string }> = []
  const passthrough: unknown[] = []

  messages.forEach((msg, index) => {
    const raw = textOf(msg)
    if (raw === '') {
      passthrough.push(msg)
      return
    }
    const compacted = compactEphemeralSection(raw)
    if (compacted !== '') {
      textItems.push({ priority: priorityOf(idOf(msg)), index, text: compacted })
    }
  })

  if (textItems.length === 0) return passthrough

  textItems.sort((a, b) => a.priority - b.priority || a.index - b.index)
  const merged = [EPHEMERAL_COALESCE_HEADER, ...textItems.map((item) => item.text)].join('\n\n')
  const coalescedMessage = {
    id: `ephemeral-tail-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text: merged }],
    source: { kind: 'user' },
  }
  return [coalescedMessage, ...passthrough]
}
