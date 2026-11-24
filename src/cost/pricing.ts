/**
 * 费用计价：token × 单价 → 美元。
 *
 * 单价单位是「每百万 token」，与 DeepSeek / OpenAI 等厂商的报价口径一致——
 * 直接抄价目表就能配，不需要再做换算。
 *
 * 未配置单价时返回 0：**只记 token，不编造金额**。宁可账面上是 0 但 token
 * 数真实可查，也不要写一个猜出来的数字让「费用」变成不可信的估算。
 */
import type { PriceTable } from './types.ts'

const PER_MILLION = 1_000_000

/** 有限正数原样返回，其余（负数 / NaN / Infinity / undefined）按 0。 */
function nonNegative(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

export interface UsageLike {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

/**
 * 一次调用的美元费用。四路 token 分别计价后求和再除百万——
 * 先除后乘会在小额 token 上引入累计误差。
 */
export function priceOf(usage: UsageLike, price: PriceTable): number {
  const totalTokensUsd = (
    nonNegative(usage.inputTokens) * nonNegative(price.inputPerM)
    + nonNegative(usage.outputTokens) * nonNegative(price.outputPerM)
    + nonNegative(usage.cacheReadTokens) * nonNegative(price.cacheReadPerM)
    + nonNegative(usage.cacheWriteTokens) * nonNegative(price.cacheWritePerM)
  )
  return totalTokensUsd / PER_MILLION
}

/** 从环境变量读单价表。非法值（空串 / NaN / 负数）一律回落 0。 */
export function priceFromEnv(env: Record<string, string | undefined> = process.env): PriceTable {
  const read = (name: string): number => readPrice(env, name)
  return {
    inputPerM: read('PRTS_PRICE_INPUT_PER_M'),
    outputPerM: read('PRTS_PRICE_OUTPUT_PER_M'),
    cacheReadPerM: read('PRTS_PRICE_CACHE_READ_PER_M'),
    cacheWritePerM: read('PRTS_PRICE_CACHE_WRITE_PER_M'),
  }
}

/**
 * 巩固侧单价（V1-16 分账）：`PRTS_PRICE_CONSOLIDATION_INPUT_PER_M` /
 * `PRTS_PRICE_CONSOLIDATION_OUTPUT_PER_M`。未配置为 0。
 *
 * 为什么不复用模型价表：对话与巩固是两台后端（DeepSeek API vs 本地 Strata/Ollama），
 * 单价不同；把模型价套到本地巩固上会把「算力成本」算成「API 账单」，两本账又混了。
 * 本地后端通常没有 API 账单，配不配都只影响 usd 列，token 数照记。
 */
export function consolidationPriceFromEnv(env: Record<string, string | undefined> = process.env): PriceTable {
  const read = (name: string): number => readPrice(env, name)
  return {
    inputPerM: read('PRTS_PRICE_CONSOLIDATION_INPUT_PER_M'),
    outputPerM: read('PRTS_PRICE_CONSOLIDATION_OUTPUT_PER_M'),
    cacheReadPerM: 0,
    cacheWritePerM: 0,
  }
}

/** 有限正数原样返回，其余（负数 / NaN / Infinity / undefined）按 0。 */
function readPrice(env: Record<string, string | undefined>, name: string): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return 0
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * 解析当前生效的模型单价表：
 * 本地模型（`placeholderKey !== ''`）默认不套用云端 API 单价（usd 记 0，token 照记），
 * 除非显式设 `PRTS_PRICE_APPLY_LOCAL=1`。
 */
export function resolveActiveModelPrice(
  isLocalProfile: boolean,
  env: Record<string, string | undefined> = process.env,
): PriceTable {
  if (isLocalProfile && env.PRTS_PRICE_APPLY_LOCAL !== '1') {
    return { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 }
  }
  return priceFromEnv(env)
}
