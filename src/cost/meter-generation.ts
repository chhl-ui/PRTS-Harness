/**
 * 给生成器套上费用计量（V1-16「巩固费用」这一半）。
 *
 * 背景：`cost.record` 此前只由 `agent/assistant-stream` 的 usage chunk 调用，
 * 记的是**对话模型**；巩固（事实抽取 / 会话摘要）走 `TextGenerator`，一分钱也没进账，
 * 于是 `cost.summary()` 的 `consolidation` 账户恒为 0，「两个账户分开计量」只成立一个。
 *
 * 做法：包装 `TextGenerator`，在 `generateWithUsage` 返回后把后端上报的 token 记进
 * `kind:'consolidation'`。**不估算**：后端没给 usage 就只发请求、不记账——
 * 猜出来的 token 会让费用表变成不可信数字（与 `pricing.ts` 的「未配单价只记 token」同一条纪律）。
 *
 * 不碰 `TextGenerator` 的旧调用方：测试替身 / 第三方适配器没有 `generateWithUsage`
 * 时退回 `generate`，照常返回文本、跳过记账。
 */
import type { GeneratorUsage, TextGenerator } from '../memory/generate.ts'
import { priceOf } from './pricing.ts'
import type { PriceTable } from './types.ts'

export interface GenerationCostDeps {
  /** 只需要 record；传最小结构，测试不必开 sqlite。 */
  cost: { record(input: {
    kind: string
    inputTokens: number
    outputTokens: number
    usd: number
  }): void }
  /** 巩固账户单价（未配置时全 0，金额仍记 0）。 */
  price: PriceTable
  /** 账户名，默认 `'consolidation'`（与 `CostKind` 一致）。 */
  kind?: string
  /** 记账失败时的日志出口；默认 console.error。 */
  onError?: (message: string) => void
}

export function withGenerationCost(generator: TextGenerator, deps: GenerationCostDeps): TextGenerator {
  const kind = deps.kind ?? 'consolidation'
  const onError = deps.onError ?? ((message: string) => console.error(message))
  const record = (usage: GeneratorUsage): void => {
    try {
      deps.cost.record({ kind, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, usd: priceOf(usage, deps.price) })
    } catch (error) {
      // 计量失败不能把一次成功的生成变成失败——与 cost.record 在运行时里的纪律一致。
      try { onError(`[prts] consolidation cost record failed: ${error instanceof Error ? error.message : String(error)}`) } catch { /* 日志也失败就闭嘴 */ }
    }
  }
  const generateWithUsage = async (prompt: string): Promise<{ text: string; usage?: GeneratorUsage }> => {
    const result = generator.generateWithUsage !== undefined
      ? await generator.generateWithUsage(prompt)
      : { text: await generator.generate(prompt) }
    if (result.usage !== undefined) record(result.usage)
    return result
  }
  return {
    model: generator.model,
    async generate(prompt: string): Promise<string> {
      return (await generateWithUsage(prompt)).text
    },
    generateWithUsage,
  }
}
