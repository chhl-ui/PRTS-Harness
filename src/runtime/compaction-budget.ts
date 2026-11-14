/**
 * 压缩预算：与 `dsh-compaction-basic` 用**同一组常数**。
 *
 * ## 为什么单独成文件（2026-11-14 只读核验的结论）
 *
 * 此前 PRTS 的压缩决策层把装配层的 `DEFAULT_OUTPUT_RESERVE`（8192）与
 * `DEFAULT_SAFETY_MARGIN`（2048）当成压缩预算参数，而真正执行压缩的是
 * `dsh-compaction-basic`，它用的是：
 * - `reservedCompletionTokens` = 适配器的 `maxTokens`（本仓配置 16384），
 * - `headroomTokens` = 65536（上游默认，本仓未覆盖）。
 *
 * 两套数在 1M 窗口下**恰好一致**（都是 `min(0.8×窗口, …)` = 800k），所以生产上
 * 从未暴露；窗口一小就分叉：
 *
 * | 窗口 | PRTS 旧算法 | DSH 实际 | 后果 |
 * |---|---|---|---|
 * | 1,048,576 | 800,000 | 800,000 | 一致，问题隐形 |
 * | 262,144 | 209,715 | 180,224 | 差 16% |
 * | 131,072 | 104,857 | 49,152 | 差 2.1 倍 |
 *
 * 131072 档就是这样「PRTS 说没超、DSH 已经压了 19 次」，而 PRTS 的这条结论还
 * 控制着压缩后记忆回填的开关（`start.ts` 的 `compactPressure`）——策略永不判
 * `compact`，回填就永不启用。这是**两套预算模型**造成的死连接，不是阶段叠加。
 *
 * ## 口径
 *
 * - `maxTokens`：单次请求预留输出（DSH 的 `reservedCompletionTokens`），默认 16384。
 *   与 `config/prts.yml` 的 `llm-deepseek.maxTokens` 同值，由
 *   `test/runtime/compaction-budget.test.ts` 的源文件守卫钉住，防两处漂移。
 * - `headroomTokens`：压缩余量（DSH 的 `headroomTokens`），默认 65536（上游默认值）。
 * - 两者都可用 `PRTS_COMPACT_MAX_TOKENS` / `PRTS_COMPACT_HEADROOM_TOKENS` 覆盖；
 *   非法值回落默认并记进 `problems`，**不静默失效**（否则又回到「配了却按别的数跑」）。
 * - `pressureBudget = window − maxTokens − headroomTokens`，与 DSH 同一个算式。
 *
 * 本文件只做算术与告警，不改压缩行为：真正的开关仍在 DSH。
 */

/** 单次请求预留输出，与 `config/prts.yml` 的 `llm-deepseek.maxTokens` 同值。 */
export const DEFAULT_COMPACT_MAX_TOKENS = 16_384
/** 压缩余量：沿用 `dsh-compaction-basic` 的默认值（`config.headroomTokens ?? 65536`）。 */
export const DEFAULT_COMPACT_HEADROOM_TOKENS = 65_536

export interface CompactionBudget {
  /** 单次请求预留输出（DSH `reservedCompletionTokens`）。 */
  maxTokens: number
  /** 压缩余量（DSH `headroomTokens`）。 */
  headroomTokens: number
  /** 配置写错时的说明——属于「看得见的降级」，不是静默回落。 */
  problems: string[]
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  problems: string[],
): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    problems.push(`${name}=${raw} 不是正整数，按默认 ${fallback} 处理（压缩预算与 DSH 可能不一致）`)
    return fallback
  }
  return n
}

/**
 * 解析压缩预算。
 *
 * 默认值不是「随便挑的常数」，而是 DSH 那两个解析式的默认：改动这里必须同时改
 * `config/prts.yml`（maxTokens）或显式覆盖 DSH 的 headroomTokens，否则两套数又分叉。
 */
export function resolveCompactionBudget(
  env: Record<string, string | undefined> = process.env,
): CompactionBudget {
  const problems: string[] = []
  return {
    maxTokens: parsePositiveInt(env.PRTS_COMPACT_MAX_TOKENS, DEFAULT_COMPACT_MAX_TOKENS,
      'PRTS_COMPACT_MAX_TOKENS', problems),
    headroomTokens: parsePositiveInt(env.PRTS_COMPACT_HEADROOM_TOKENS, DEFAULT_COMPACT_HEADROOM_TOKENS,
      'PRTS_COMPACT_HEADROOM_TOKENS', problems),
    problems,
  }
}

/**
 * 压力预算：窗口减去输出预留与压缩余量。
 *
 * 与 `dsh-compaction-basic` 的 `pressureBudgetTokens` 同一个算式（`lib/index.js:130`），
 * 负值表示「窗口连预留都装不下」，DSH 会抛 `TargetPressureConfigError`。
 */
export function compactionPressureBudget(window: number, budget: CompactionBudget): number {
  return window - budget.maxTokens - budget.headroomTokens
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
 * - 压力预算 < 窗口一半：压缩会被频繁触发。131072 档实测每 1–2 轮一次，会话前缀
 *   被摘要反复重写，API 前缀缓存命中率从 77% 掉到 9%。
 */
export function compactionBudgetWarning(window: number, budget: CompactionBudget): string | null {
  if (!Number.isFinite(window) || window <= 0) return null
  const pressure = compactionPressureBudget(window, budget)
  if (pressure <= 0) {
    return `[prts] 压缩预算无效：窗口 ${window} ≤ 输出预留 ${budget.maxTokens} + 余量 ${budget.headroomTokens}`
      + '——dsh-compaction-basic 会拒绝该配置，压缩永不触发'
  }
  const share = pressure / window
  if (share >= 0.5) return null
  return `[prts] 压缩压力预算只占窗口 ${(share * 100).toFixed(1)}%`
    + `（窗口 ${window}、预留 ${budget.maxTokens}、余量 ${budget.headroomTokens} = ${pressure}）`
    + '——压缩会被频繁触发（实测小窗口每 1–2 轮一次，前缀缓存随之失效）；'
    + '调小 PRTS_COMPACT_HEADROOM_TOKENS 或确认部署窗口'
}
