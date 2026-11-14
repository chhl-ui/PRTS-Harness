/**
 * 生成器把后端上报的 usage 带回来（V1-16 巩固费用分账的前置）。
 *
 * 只认响应里的真实计数字段：Ollama `/api/generate` 的 `prompt_eval_count` /
 * `eval_count`，OpenAI 兼容 `/chat/completions` 的 `usage.prompt_tokens` /
 * `usage.completion_tokens`。**没有就不给**——本地估算会污染费用表。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OllamaGenerator, OpenAIGenerator } from '../../src/memory/generate.ts'

const fetchJson = (body: unknown, status = 200): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch

test('GU1 Ollama：generateWithUsage 带 prompt_eval_count/eval_count，generate 仍只回文本', async () => {
  const g = new OllamaGenerator({ fetchImpl: fetchJson({ response: 'ok', prompt_eval_count: 120, eval_count: 30 }) })
  const r = await g.generateWithUsage('p')
  assert.deepEqual(r, { text: 'ok', usage: { inputTokens: 120, outputTokens: 30 } })
  assert.equal(await g.generate('p'), 'ok')
})

test('GU2 OpenAI 兼容：usage.prompt_tokens/completion_tokens 映射为 input/output', async () => {
  const g = new OpenAIGenerator({
    fetchImpl: fetchJson({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 200, completion_tokens: 50 } }),
  })
  const r = await g.generateWithUsage('p')
  assert.deepEqual(r, { text: 'ok', usage: { inputTokens: 200, outputTokens: 50 } })
})

test('GU3 后端不给 usage：usage 为 undefined（不估算）', async () => {
  const ollama = new OllamaGenerator({ fetchImpl: fetchJson({ response: 'ok' }) })
  assert.deepEqual(await ollama.generateWithUsage('p'), { text: 'ok' })
  const openai = new OpenAIGenerator({ fetchImpl: fetchJson({ choices: [{ message: { content: 'ok' } }] }) })
  assert.deepEqual(await openai.generateWithUsage('p'), { text: 'ok' })
})

test('GU4 计数缺一项或为负数：按无 usage 处理，不写半条数据', async () => {
  const half = new OllamaGenerator({ fetchImpl: fetchJson({ response: 'ok', prompt_eval_count: 10 }) })
  assert.deepEqual(await half.generateWithUsage('p'), { text: 'ok' })
  const negative = new OpenAIGenerator({
    fetchImpl: fetchJson({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: -1, completion_tokens: 5 } }),
  })
  assert.deepEqual(await negative.generateWithUsage('p'), { text: 'ok' })
})
