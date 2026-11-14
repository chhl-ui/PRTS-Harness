/**
 * `probeConsolidateBackend` 的边界用例——补 `consolidate-probe.test.ts` 四条主路径
 * 没钉住的约定：尾斜杠归一、非 2xx 也算不可达、超时走 AbortController 且不 reject、
 * backend 判定是严格等值（拼错 / 空串 / 大小写不符都回落 ollama）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { probeConsolidateBackend } from '../../src/runtime/memory-scheduler.ts'

const failingFetch = (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
const okFetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
const statusFetch = (code: number) => (async () => new Response('{}', { status: code })) as unknown as typeof fetch

test('CPB1 尾斜杠归一：ollama / openai 拼出的 URL 都不出现双斜杠', async () => {
  const ollama = await probeConsolidateBackend({
    env: { PRTS_OLLAMA_URL: 'http://127.0.0.1:11434/' },
    fetchImpl: failingFetch,
  })
  assert.equal(ollama.url, 'http://127.0.0.1:11434/api/version')

  const openai = await probeConsolidateBackend({
    env: { PRTS_CONSOLIDATE_BACKEND: 'openai', PRTS_CONSOLIDATE_BASE: 'http://127.0.0.1:8080/v1//' },
    fetchImpl: failingFetch,
  })
  assert.equal(openai.url, 'http://127.0.0.1:8080/v1/models')
})

test('CPB2 非 2xx 算不可达：给警告而不是当成可用', async () => {
  const r = await probeConsolidateBackend({ env: {}, fetchImpl: statusFetch(503) })
  assert.equal(r.ok, false)
  assert.match(r.warning ?? '', /127\.0\.0\.1:11434\/api\/version/, `警告没点名实际探的地址：${r.warning}`)
})

test('CPB3 超时算不可达且不 reject（AbortController 生效）', async () => {
  const hangFetch = ((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  })) as unknown as typeof fetch
  const r = await probeConsolidateBackend({ env: {}, fetchImpl: hangFetch, timeoutMs: 20 })
  assert.equal(r.ok, false)
  assert.ok(r.warning !== null, '超时后仍无警告——又回到静默跳过')
})

test('CPB4 backend 判定是严格等值：拼错 / 带空格 / 空串都回落 ollama', async () => {
  for (const raw of ['OpenAI', 'openai ', '', 'ollama']) {
    const r = await probeConsolidateBackend({
      env: { PRTS_CONSOLIDATE_BACKEND: raw },
      // 若被误判成 openai，探的就不是 ollama 的 /api/version 了。
      fetchImpl: okFetch,
    })
    assert.equal(r.backend, 'ollama', `PRTS_CONSOLIDATE_BACKEND=${JSON.stringify(raw)} 不该被当成 openai`)
    assert.match(r.url, /:11434\/api\/version$/, `URL 不是 ollama 后端：${r.url}`)
  }
})

test('CPB5 可达时 warning 严格为 null', async () => {
  const r = await probeConsolidateBackend({
    env: { PRTS_OLLAMA_URL: 'http://127.0.0.1:11434' },
    fetchImpl: okFetch,
  })
  assert.equal(r.ok, true)
  assert.equal(r.warning, null)
})
