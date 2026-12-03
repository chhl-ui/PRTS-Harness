/**
 * 人格 section 热更新（G）：把「启动时算一次」改成「每回合装配时重算」。
 *
 * 背景：`/persona <预设>` 一直提示「切换后需重启」——因为 `start.ts` 在启动时把
 * `renderPrefix()` 的字符串塞进 DSH 的 `personaPrefix` config，而
 * `dsh-system-prompt/lib/index.js:236` 在**构造时**把这个字符串注册成 section。
 *
 * 实测可行的路径（G0 探针，2026-11-14）：
 * - `dsh-system-prompt/lib/index.js:386` 渲染时 `typeof section.text === "function"
 *   ? section.text(context) : section.text` —— **text 支持函数，每次装配都会调用**；
 * - `src/persona/store.ts:203` 的 `activePreset()` **进程内不缓存**，别的连接
 *   （`/persona` 命令自己开的那条）改库后这里立刻看得见；
 * - `:205` 同名 section 重复注册会抛错，所以不能覆盖 DSH 自建的那条——
 *   必须用**不同的名字**，并让 config 的 `personaPrefix` 留空（默认 `""`，
 *   注册出来是空文本，不产生内容）。
 *
 * 因此这里做两件事：注册一个独立的 section（名字不同、order 与
 * `DEPLOYMENT_PERSONA_PREFIX` 对齐=0），并把 `text` 传成**函数**。
 * 结果是：切换预设后**下一回合**就生效，不需要重启。
 */
import type { Context } from '@deepseek-ai/cordis'

/** 与 DSH 内置人格 section 区分开的独立名字（不能重名，重名会抛「already registered」）。 */
export const PERSONA_SECTION_NAME = 'prts-persona'

/**
 * 与 `dsh-system-prompt/lib/index.js:10-12` 的 `SECTION_ORDERS.DEPLOYMENT_PERSONA_PREFIX`
 * 一致。独立常量而不是从包内 import：那是 DSH 的内部表，没有导出。
 * 若 DSH 改了顺序，section 只会排错位置（可见），不会静默丢失人格。
 */
export const PERSONA_SECTION_ORDER = 0

/** DSH `SystemPrompt` service 的最小面（只用到 `section`）。 */
interface SystemPromptLike {
  section(section: { name: string; order: number; text: string | ((context: unknown) => string) }): unknown
}

export interface AttachPersonaSectionOptions {
  /** 按会话解析绑定的人格预设；返回 undefined 时回落到全局 activePreset()。 */
  resolvePresetForSession?: (sessionId: string) => string | undefined
}

function sessionIdFromAssemblyContext(context: unknown): string | undefined {
  const id = (context as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * 把「动态人格 section」挂到运行中的 ctx 上。
 *
 * @param ctx          启动完成后的 cordis Context（`ctx.get('systemPrompt')` 可查）
 * @param renderPrefix 每次装配时调用；接收可选 `preset` 名，缺省直查全局活跃预设
 * @param suffix       拼在人格前缀之后的运行时事实（例如后端标识）
 * @param opts         可选按会话解析绑定人格，保证多频道并存时不互相串台且各自保住 Prompt Cache
 * @returns true = 已注册；false = 没有 systemPrompt service（调用方须大声报错）
 */
export function attachPersonaSection(
  ctx: Pick<Context, 'get'>,
  renderPrefix: (preset?: string) => string,
  suffix = '',
  opts: AttachPersonaSectionOptions = {},
): boolean {
  const systemPrompt = ctx.get('systemPrompt') as SystemPromptLike | undefined
  if (systemPrompt === undefined || typeof systemPrompt.section !== 'function') return false
  systemPrompt.section({
    name: PERSONA_SECTION_NAME,
    order: PERSONA_SECTION_ORDER,
    // 函数——不是字符串。DSH 每次装配 system prompt 都会传入 `{ agent, scope }`，
    // 按会话绑定优先取对应频道预设，未绑定会话回落全局活跃预设。
    text: (context) => {
      const sid = sessionIdFromAssemblyContext(context)
      const bound = sid === undefined ? undefined : opts.resolvePresetForSession?.(sid)
      return renderPrefix(bound) + suffix
    },
  })
  return true
}
