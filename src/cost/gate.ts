/**
 * 费用配额闸门（V1-16 的「不超过预先冻结的额度」）。
 *
 * ## 为什么需要它
 *
 * 此前只有计量没有闸门：`cost.summary({ capUsd })` 早就有 `exceeded` 字段，
 * 但生产代码里零消费方——额度设了也不会挡住任何一次模型调用，
 * 「冻结额度」只是账面装饰。
 *
 * 两个消费点，覆盖两类「主动花钱」的发起方：
 * - `src/cli/chat.ts`：博士每一轮开口之前判一次（`/dispatch` 同）；
 * - `src/runtime/wake-clock.ts`：时钟自主开口之前判一次（`canSpend`）。
 * 子任务（`prts_subtask`）由某个已开始的回合派生，父回合被挡住就派生不出来，
 * 因此不单独设点。
 *
 * ## 口径（写死在这里，改口径先改本节）
 *
 * - **只有显式配置 `PRTS_COST_CAP_USD` 才启用**。未配 = 不判，与
 *   `cost.summary` 的 `exceeded` 缺省语义一致；`0` 是合法值（一分钱都不许花）。
 * - 统计起点可用 `PRTS_COST_SINCE` 圈定试用窗口（ISO 8601 或毫秒时间戳），
 *   未配 = 全部历史。
 * - 超限时**不发送本轮**，而不是发送后再截断：闸门的意义是「不再花钱」。
 * - 费用库打不开 / 读失败时**放行**并给出 `warning`：量不到的数不能拿来当禁令。
 *   这不是授权判定，K2a 那条 fail-closed 纪律不适用于观测账——把「账本坏了」
 *   升级成「不许说话」，等于用一个观测缺陷锁死整个入口。
 * - 配置值写错（`abc` / 负数）不静默当没配：`resolveCostCap` 把它们放进 `problems`，
 *   运行时要打出来。静默退化成「闸门不存在」正是这类配置最容易骗过人的地方。
 */
import type { CostBucket, CostStore, CostSummary, PriceTable } from './types.ts'

/** 闸门配置：额度与统计起点都可缺省（缺省 = 该维度不参与判定）。 */
export interface CostCapConfig {
  capUsd?: number
  sinceMs?: number
}

/** 解析结果里额外带「配置写错了」的条目，供启动时打出来。 */
export interface CostCapResolution extends CostCapConfig {
  problems: string[]
}

/** 一次判定的结论。`warning` 是「放行了但账没量到」，调用方应打出来。 */
export interface CostGateResult {
  ok: boolean
  /** 拒绝时的整段提示（含金额与出口），直接 `out`。 */
  message?: string
  /** 放行但账读不出来时的告警。 */
  warning?: string
}

/**
 * 从环境变量解析额度与统计起点。
 *
 * 非法值一律记进 `problems` 且**不生效**——宁可闸门缺席并留下明显告警，
 * 也不要拿一个猜出来的上限（例如把 `abc` 当 0）去拦博士。
 */
export function resolveCostCap(env: Record<string, string | undefined> = process.env): CostCapResolution {
  const problems: string[] = []

  let capUsd: number | undefined
  const rawCap = env.PRTS_COST_CAP_USD
  if (rawCap !== undefined && rawCap.trim() !== '') {
    const n = Number(rawCap)
    if (Number.isFinite(n) && n >= 0) capUsd = n
    else problems.push(`PRTS_COST_CAP_USD=${rawCap} 不是非负数字，本进程不启用费用闸门`)
  }

  let sinceMs: number | undefined
  const rawSince = env.PRTS_COST_SINCE
  if (rawSince !== undefined && rawSince.trim() !== '') {
    const trimmed = rawSince.trim()
    const asNumber = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN
    const parsed = Number.isFinite(asNumber) ? asNumber : Date.parse(trimmed)
    if (Number.isFinite(parsed) && parsed > 0) sinceMs = parsed
    else problems.push(`PRTS_COST_SINCE=${rawSince} 既不是 ISO 8601 也不是毫秒时间戳，统计起点按「全部历史」处理`)
  }

  return {
    ...(capUsd === undefined ? {} : { capUsd }),
    ...(sinceMs === undefined ? {} : { sinceMs }),
    problems,
  }
}

/** 时间窗的人话标签，`/cost` 与拒绝提示共用。 */
export function windowLabel(sinceMs: number | undefined): string {
  return sinceMs === undefined ? '全部历史' : `自 ${new Date(sinceMs).toISOString()} 起算`
}

/**
 * 美元格式化。
 *
 * 为什么不用固定 `toFixed(4)`：本机账目里单次调用只有 `$0.00001078`（Strata 本地
 * 后端 + 缓存 token 计费），四位小数会把它显示成 `$0.0000`——看起来像「不花钱」，
 * 而对账时正好要看这几万分之一。金额越小位数越多，超过 0.01 时再收回到 4 位。
 * 同时消掉 `-0.0000` 这类负零：剩余额度差一点点时显示负数零比显示 0 更让人困惑。
 */
function usd(n: number): string {
  const abs = Math.abs(n)
  const digits = abs === 0 ? 4 : abs < 0.01 ? 6 : 4
  const rounded = Number(n.toFixed(digits))
  return `$${(rounded === 0 ? 0 : rounded).toFixed(digits)}`
}

function tokens(n: number): string {
  return n.toLocaleString('en-US')
}

/** 一个账户的一行：未缓存输入 / 缓存读 / 缓存写 / 输出 / 金额。 */
function bucketLine(label: string, b: CostBucket): string {
  return `  ${label}   输入 ${tokens(b.inputTokens)}`
    + ` · 缓存读 ${tokens(b.cacheReadTokens)} · 缓存写 ${tokens(b.cacheWriteTokens)}`
    + ` · 输出 ${tokens(b.outputTokens)} · ${usd(b.usd)}`
}

/**
 * 判一次是否还能开口。同步：`node:sqlite` 是同步 API，调用点在 followup 之前。
 */
export function checkCostGate(
  cost: CostStore | undefined,
  cfg: CostCapConfig,
): CostGateResult {
  if (cost === undefined || cfg.capUsd === undefined) return { ok: true }
  let summary: CostSummary
  try {
    summary = cost.summary({
      capUsd: cfg.capUsd,
      ...(cfg.sinceMs === undefined ? {} : { sinceMs: cfg.sinceMs }),
    })
  } catch (error) {
    return {
      ok: true,
      warning: `费用库读取失败，本轮放行：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!summary.exceeded) return { ok: true }
  return {
    ok: false,
    message: `[prts] 费用已超冻结额度：${usd(summary.totalUsd)} / ${usd(cfg.capUsd)}`
      + `（${windowLabel(cfg.sinceMs)}）——本轮未发送。\n`
      + '        /cost 查看明细；调大 PRTS_COST_CAP_USD（或清空 PRTS_COST_DB）可解除。\n',
  }
}

/** `/cost` 报告所需的全部数字（先算好再渲染，渲染是纯函数好测）。 */
export interface CostReportInput {
  model: CostBucket
  consolidation: CostBucket
  totalUsd: number
  todayUsd: number
  capUsd?: number
  sinceMs?: number
  /** 模型侧单价；四个都为 0 = 没配价，金额不可信，必须说出来。 */
  price: PriceTable
  /** 巩固侧单价；`PRTS_PRICE_CONSOLIDATION_*`。 */
  consolidationPrice: PriceTable
}

/**
 * 渲染 `/cost`：两个账户分开列，额度与今日各一行。
 *
 * 「单价未配置」必须显式提示：否则一屏 $0.0000 看起来像「没花钱」，
 * 实际是「没配价，金额无从计算」——两者对判断费用结构的意义完全相反。
 * 缓存 token 同理：Anthropic 兼容后端（本机 Strata）把 prompt 大部分记在
 * `cache_creation_input_tokens` 里，`input_tokens` 只剩 1；忽略了缓存列，
 * 账面上就会变成「模型只读了 1 个 token」。
 */
export function renderCostReport(input: CostReportInput): string {
  const lines = [
    `[prts] 费用（${windowLabel(input.sinceMs)}）`,
    bucketLine('模型', input.model),
    bucketLine('巩固', input.consolidation),
  ]
  if (input.capUsd === undefined) {
    lines.push(`  合计   ${usd(input.totalUsd)}（未设额度；配 PRTS_COST_CAP_USD 才启用闸门）`)
  } else {
    const remaining = input.capUsd - input.totalUsd
    lines.push(`  合计   ${usd(input.totalUsd)} / 额度 ${usd(input.capUsd)}`
      + `（剩余 ${usd(remaining)}；${remaining < 0 ? '已超，新回合会被拒' : '未超'}）`)
  }
  lines.push(`  今日   ${usd(input.todayUsd)}`)

  const pricesConfigured = [input.price.inputPerM, input.price.outputPerM,
    input.price.cacheReadPerM, input.price.cacheWritePerM].some((n) => n > 0)
  if (!pricesConfigured) {
    lines.push('  单价未配置（PRTS_PRICE_*）：token 数真实，usd 恒 0')
  }
  const cacheTokens = input.model.cacheReadTokens + input.model.cacheWriteTokens
    + input.consolidation.cacheReadTokens + input.consolidation.cacheWriteTokens
  if (cacheTokens > 0 && input.price.cacheReadPerM === 0 && input.price.cacheWritePerM === 0) {
    // 有缓存 token 却没配缓存单价：usd 少算的是 prompt 的绝大部分，不是零头。
    lines.push(`  缓存 token ${tokens(cacheTokens)} 条未计价（PRTS_PRICE_CACHE_READ_PER_M /`
      + ' PRTS_PRICE_CACHE_WRITE_PER_M 未配）：usd 已低估这部分输入')
  }
  return `${lines.join('\n')}\n`
}

/** 本地自然日零点（毫秒）。`/cost` 的「今日」用它，避免时区漂移。 */
export function startOfLocalDay(nowMs: number): number {
  const d = new Date(nowMs)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
