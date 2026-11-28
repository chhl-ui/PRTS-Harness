/**
 * 巩固费用计量：把生成器的 usage 记进 cost 库的 `consolidation` 账户（V1-16）。
 *
 * 此前 cost.record 只由对话 usage chunk 调用，`cost.summary().consolidation` 恒 0，
 * 「模型费用与巩固费用分开计量」只成立一个账户。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { consolidationPriceFromEnv, priceFromEnv } from '../../src/cost/pricing.ts'
import { withGenerationCost } from '../../src/cost/meter-generation.ts'
import type { TextGenerator } from '../../src/memory/generate.ts'

const PRICE = { inputPerM: 1_000_000, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 }

test('CG1 generateWithUsage 的 usage 记进 consolidation 账户，金额按巩固单价折算', async () => {
  const recs: Array<{ kind: string; inputTokens: number; outputTokens: number; usd: number }> = []
  const inner: TextGenerator = {
    model: 'm',
    async generate() { return 'x' },
    async generateWithUsage() { return { text: 'x', usage: { inputTokens: 10, outputTokens: 5 } } },
  }
  const g = withGenerationCost(inner, { cost: { record: (r) => { recs.push(r) } }, price: PRICE })
  assert.equal(g.model, 'm')
  assert.equal(await g.generate('p'), 'x')
  assert.deepEqual(recs, [{ kind: 'consolidation', inputTokens: 10, outputTokens: 5, usd: 10 }])
})

test('CG2 旧生成器（没有 generateWithUsage）照常出文本，不记账', async () => {
  const recs: unknown[] = []
  const legacy: TextGenerator = { model: 'm', async generate() { return 'legacy' } }
  const g = withGenerationCost(legacy, { cost: { record: (r) => { recs.push(r) } }, price: PRICE })
  assert.equal(await g.generate('p'), 'legacy')
  assert.deepEqual(recs, [])
})

test('CG3 记账抛错不影响生成结果（费用是观测，不是闸门）', async () => {
  const errors: string[] = []
  const inner: TextGenerator = {
    model: 'm',
    async generate() { return 'x' },
    async generateWithUsage() { return { text: 'x', usage: { inputTokens: 1, outputTokens: 1 } } },
  }
  const g = withGenerationCost(inner, {
    cost: { record: () => { throw new Error('cost db gone') } },
    price: PRICE,
    onError: (m) => { errors.push(m) },
  })
  assert.equal(await g.generate('p'), 'x')
  assert.ok(errors.some((e) => e.includes('cost db gone')), JSON.stringify(errors))
})

test('CG4 巩固单价只读 PRTS_PRICE_CONSOLIDATION_*；模型单价不串账', () => {
  const env = {
    PRTS_PRICE_INPUT_PER_M: '999',
    PRTS_PRICE_OUTPUT_PER_M: '888',
    PRTS_PRICE_CONSOLIDATION_INPUT_PER_M: '2',
    PRTS_PRICE_CONSOLIDATION_OUTPUT_PER_M: '3',
  }
  assert.deepEqual(consolidationPriceFromEnv(env), { inputPerM: 2, outputPerM: 3, cacheReadPerM: 0, cacheWritePerM: 0 })
  assert.deepEqual(priceFromEnv(env), { inputPerM: 999, outputPerM: 888, cacheReadPerM: 0, cacheWritePerM: 0 })
  // 未配置就是 0（只记 token，不拿模型价冒充巩固价）。
  assert.deepEqual(consolidationPriceFromEnv({ PRTS_PRICE_INPUT_PER_M: '999' }), { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 })
  assert.deepEqual(consolidationPriceFromEnv({ PRTS_PRICE_CONSOLIDATION_INPUT_PER_M: '-1' }).inputPerM, 0)
})

test('CG5 运行时的两个生成器点都套了计量（源码守卫）', () => {
  const source = readFileSync(fileURLToPath(new URL('../../src/runtime/boot/memory-runtime.ts', import.meta.url)), 'utf8')
  const uses = source.match(/meterGeneration\(/g) ?? []
  assert.ok(uses.length >= 2, `memory-runtime.ts 应把摘要与巩固两个生成器都包进 meterGeneration，实际出现 ${uses.length} 次`)
})
