/**
 * 压缩预算：与 `dsh-compaction-basic` 用**同一组规则**，其中压缩余量按窗口比例。
 *
 * ## 为什么是比例（2026-11-14 第二次修正）
 *
 * 第一版把 DSH 的默认余量 65536 当固定常数照搬。它在 1M 窗口下只占 6.25%，看起来无害；
 * 但窗口一小就变成大头：
 *
 * | 窗口 | 固定余量 65536 | 压力预算 = 窗口 − 16384 − 65536 | 占窗口 |
 * |---|---|---|---|
 * | 1,048,576 | 65,536 | 966,656 | 92% |
 * | 262,144 | 65,536 | 180,224 | 68.8% |
 * | 131,072 | 65,536 | **49,152** | **37.5%** |
 *
 * 131072 档实测就是 37.5%：每轮注入 15k，压缩每 1–2 轮触发一次，会话前缀被摘要反复
 * 重写，API 前缀缓存命中率从 77% 掉到 9%。**65536 是按 1M 窗口订的常数，不该原样
 * 带到小窗口**。
 *
 * 改成 `余量 = 窗口 × 1/16` 后：
 * - 1M 窗口：65,536 —— 与既有默认**完全一致**，生产行为不变；
 * - 262,144：16,384 —— 压力预算 229,376（87.5%）；
 * - 131,072：8,192 —— 压力预算 106,496（81.3%），压缩频率回到「每 6–7 轮一次」量级。
 *
 * 也就是把一个**恰好等于原默认值的比例**表达出来：1M 不变，小窗口自动收紧余量。
 *
 * ## 口径
 *
 * - `maxTokens`：单次请求预留输出（DSH `reservedCompletionTokens`），默认 16384，
 *   与 `config/prts.yml` 的 `llm-deepseek.maxTokens` 同值（测试用源文件守卫钉住）。
 * - `headroomRatio`：默认 1/16；`PRTS_COMPACT_HEADROOM_RATIO` 可覆盖。
 * - `headroomTokens`：**显式固定值**，`PRTS_COMPACT_HEADROOM_TOKENS` 可覆盖。给了它
 *   就不再用比例——那是「我知道这个窗口该留多少」的人工判断，优先级高于比例。
 * - `pressureBudget = window − maxTokens − headroom(window)`，与 DSH 同一个算式；
 *   DSH 侧由 `config/prts.yml` 的 `headroomTokens: !!js …DSH_CONTEXT_WINDOW / 16` 对齐。
 *
 * 本文件只做算术与告警，不改压缩行为：真正的开关仍在 DSH。
 */

/** 单次请求预留输出，与 `config/prts.yml` 的 `llm-deepseek.maxTokens` 同值。 */
export const DEFAULT_COMPACT_MAX_TOKENS = 16_384
/**
 * 压缩余量占窗口的比例：1/16 = 6.25%。
 *
 * 取值依据不是拍脑袋：`1,048,576 × 1/16 = 65,536`，正是 `dsh-compaction-basic` 的
 * 默认 headroom——比例只是把那个「按 1M 窗口订的默认」写成可缩放的形状。
 */
export const DEFAULT_COMPACT_HEADROOM_RATIO = 1 / 16

export interface CompactionBudget {
  /** 单次请求预留输出（DSH `reservedCompletionTokens`）。 */
  maxTokens: number
  /** 压缩余量占窗口的比例（默认 1/16）。 */
  headroomRatio: number
  /** 显式固定的余量（`PRTS_COMPACT_HEADROOM_TOKENS`）；给了就不再按比例算。 */
  headroomTokens?: number
  /** 配置写错时的说明——属于「看得见的降级」，不是静默回落。 */
  problems: string[]
}

/** 有限正数原样返回；其余返回 undefined（由调用方决定回落还是报错）。 */
function usablePositive(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function parsePositiveInt(
  raw: string | undefined,
  name: string,
  problems: string[],
): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    problems.push(`${name}=${raw} 不是正整数，已忽略（余量继续按窗口比例算）`)
    return undefined
  }
  return n
}

function parseRatio(raw: string | undefined, problems: string[]): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0 || n >= 1) {
    problems.push(`PRTS_COMPACT_HEADROOM_RATIO=${raw} 必须是 (0,1) 之间的比例，已回落默认 1/16`)
    return undefined
  }
  return n
}

/**
 * 解析压缩预算。
 *
 * 默认值不是「随便挑的常数」：`maxTokens` 必须与 `config/prts.yml` 同值，`headroomRatio`
 * 必须与 `config/prts.yml` 的 `headroomTokens` 表达式同源（都是 `DSH_CONTEXT_WINDOW / 16`），
 * 否则两套数又分叉——那正是本次修掉的那个缺陷。
 */
export function resolveCompactionBudget(
  env: Record<string, string | undefined> = process.env,
): CompactionBudget {
  const problems: string[] = []
  const maxTokensOverride = parsePositiveInt(env.PRTS_COMPACT_MAX_TOKENS, 'PRTS_COMPACT_MAX_TOKENS', problems)
  const ratioOverride = parseRatio(env.PRTS_COMPACT_HEADROOM_RATIO, problems)
  const tokensOverride = parsePositiveInt(env.PRTS_COMPACT_HEADROOM_TOKENS, 'PRTS_COMPACT_HEADROOM_TOKENS', problems)
  return {
    maxTokens: maxTokensOverride ?? DEFAULT_COMPACT_MAX_TOKENS,
    headroomRatio: ratioOverride ?? DEFAULT_COMPACT_HEADROOM_RATIO,
    ...(tokensOverride === undefined ? {} : { headroomTokens: tokensOverride }),
    problems,
  }
}

/**
 * 这个窗口的压缩余量：显式固定值优先，否则 `窗口 × 比例`（至少 1）。
 *
 * 窗口非法时返回 0——调用方（`decideCompaction`）会先判 `capacity-unknown`，
 * 不会拿这个 0 去算阈值。
 */
export function headroomForWindow(window: number, budget: CompactionBudget): number {
  if (budget.headroomTokens !== undefined) return budget.headroomTokens
  if (!Number.isFinite(window) || window <= 0) return 0
  return Math.max(1, Math.floor(window * budget.headroomRatio))
}

/**
 * 压力预算：窗口减去输出预留与压缩余量。
 *
 * 与 `dsh-compaction-basic` 的 `pressureBudgetTokens` 同一个算式（`lib/index.js:130`），
 * 负值表示「窗口连预留都装不下」，DSH 会抛 `TargetPressureConfigError`。
 */
export function compactionPressureBudget(window: number, budget: CompactionBudget): number {
  return window - budget.maxTokens - headroomForWindow(window, budget)
}

/** 压力预算占窗口的比例（0–1）；窗口非法时返回 0。 */
export function pressureShare(window: number, budget: CompactionBudget): number {
  if (!Number.isFinite(window) || window <= 0) return 0
  return compactionPressureBudget(window, budget) / window
}

/**
 * 启动/首次拿到窗口时该打的告警；不需要告警时返回 `null`。
 *
 * 两条判据都来自实测：
 * - 压力预算 ≤ 0：压缩永不触发（DSH 直接抛错），此时任何「压缩策略」都是空的；
 * - 压力预算 < 窗口一半：压缩会被频繁触发。改成比例余量后，正常窗口都应落在 80% 附近，
 *   还能低于一半就说明 `maxTokens` 相对窗口过大（小窗口 + 大输出预留，或显式固定余量过大）。
 */
export function compactionBudgetWarning(window: number, budget: CompactionBudget): string | null {
  if (!Number.isFinite(window) || window <= 0) return null
  const headroom = headroomForWindow(window, budget)
  const pressure = compactionPressureBudget(window, budget)
  if (pressure <= 0) {
    return `[prts] 压缩预算无效：窗口 ${window} ≤ 输出预留 ${budget.maxTokens} + 余量 ${headroom}`
      + '——dsh-compaction-basic 会拒绝该配置，压缩永不触发'
  }
  const share = pressure / window
  if (share >= 0.5) return null
  return `[prts] 压缩压力预算只占窗口 ${(share * 100).toFixed(1)}%`
    + `（窗口 ${window}、预留 ${budget.maxTokens}、余量 ${headroom} = ${pressure}）`
    + '——压缩会被频繁触发（实测小窗口每 1–2 轮一次，前缀缓存随之失效）；'
    + '检查输出预留是否相对窗口过大，或调小 PRTS_COMPACT_HEADROOM_TOKENS'
}
