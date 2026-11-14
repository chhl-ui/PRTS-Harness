/**
 * `probeConsolidateBackend` 的加固用例——主用例（`consolidate-probe.test.ts`）与
 * 边界用例（`consolidate-probe-boundaries.test.ts`）没钉住的三件事：
 *
 * 1. 探活真是 **GET** 且带 `AbortController` 的 signal（不是 POST、不是裸 fetch）。
 * 2. `url` 字段就是**实际 fetch 的那一串**——警告里点名的地址和真正探的地址不能是两回事。
 * 3. 「绝不挂住」是硬保证：只靠 `AbortController` 通知不够，不理会 signal 的 fetch
 *    实现会让启动路径上的自检永久挂起，必须由外层硬截止兜住。
 * 4. 不传 `env` 时读的是 `process.env`（缺省语义）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_CONSOLIDATE_PROBE_TIMEOUT_MS,
  probeConsolidateBackend,
} from '../../src/runtime/memory-scheduler.ts'

type Call = { url: string; init: RequestInit | undefined }

/** 记录调用并立即返回 200。 */
const recordingOk = (calls: Call[]) => (async (url: string, init?: RequestInit) => {
  calls.push({ url, init })
  return new Response('{}', { status: 200 })
}) as unknown as typeof fetch

test('CPH1 探活是 GET 且带 AbortController 的 signal', async () => {
  const calls: Call[] = []
  await probeConsolidateBackend({ env: {}, fetchImpl: recordingOk(calls) })
  assert.equal(calls.length, 1, '探活应只发一次请求')
  const init = calls[0]?.init
  assert.ok(init?.signal instanceof AbortSignal, '没给 signal——超时对不配 signal 的 fetch 无效')
  const method = (init?.method ?? 'GET').toUpperCase()
  assert.equal(method, 'GET', `探活必须用 GET，实际 ${method}`)
})

test('CPH2 url 字段与实际请求的 URL 逐字一致（两后端）', async () => {
  const cases = [
    { env: {}, backend: 'ollama' as const },
    {
      env: { PRTS_CONSOLIDATE_BACKEND: 'openai', PRTS_CONSOLIDATE_BASE: 'http://127.0.0.1:18080/v1' },
      backend: 'openai' as const,
    },
  ]
  for (const c of cases) {
    const calls: Call[] = []
    const r = await probeConsolidateBackend({ env: c.env, fetchImpl: recordingOk(calls) })
    assert.equal(r.backend, c.backend)
    assert.equal(calls[0]?.url, r.url, `警告里点名的 ${r.url} 与实际探的 ${calls[0]?.url} 不是同一个地址`)
  }
})

test('CPH3 不理会 abort signal 的 fetch 也挂不住：外层硬截止放行', async () => {
  // 永不 resolve、也不监听 signal——只靠 AbortController 会让 await 永远等下去。
  const stubbornFetch = (() => new Promise<Response>(() => {})) as unknown as typeof fetch
  const startedAt = Date.now()
  const r = await probeConsolidateBackend({ env: {}, fetchImpl: stubbornFetch, timeoutMs: 30 })
  const elapsed = Date.now() - startedAt
  assert.equal(r.ok, false, '挂住的探活被当成了可达')
  assert.ok(elapsed < 2000, `探活挂住了 ${elapsed}ms——启动路径上的自检必须自己收尾`)
  assert.match(r.warning ?? '', /127\.0\.0\.1:11434\/api\/version/, `警告没点名实际探的地址：${r.warning}`)
})

test('CPH4 不传 env 时读 process.env（缺省语义）', async () => {
  const saved = {
    backend: process.env.PRTS_CONSOLIDATE_BACKEND,
    base: process.env.PRTS_CONSOLIDATE_BASE,
  }
  process.env.PRTS_CONSOLIDATE_BACKEND = 'openai'
  process.env.PRTS_CONSOLIDATE_BASE = 'http://127.0.0.1:18080/v1'
  try {
    const calls: Call[] = []
    const r = await probeConsolidateBackend({ fetchImpl: recordingOk(calls) })
    assert.equal(r.backend, 'openai', '没读到 process.env 里的后端选择')
    assert.equal(r.url, 'http://127.0.0.1:18080/v1/models')
  } finally {
    if (saved.backend === undefined) delete process.env.PRTS_CONSOLIDATE_BACKEND
    else process.env.PRTS_CONSOLIDATE_BACKEND = saved.backend
    if (saved.base === undefined) delete process.env.PRTS_CONSOLIDATE_BASE
    else process.env.PRTS_CONSOLIDATE_BASE = saved.base
  }
})

test('CPH5 警告是单行且三要素齐全（URL / 静默跳过后果 / 修复方式）', async () => {
  const failingFetch = (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
  const r = await probeConsolidateBackend({ env: {}, fetchImpl: failingFetch })
  const warning = r.warning ?? ''
  assert.ok(!/[\r\n]/.test(warning), `警告不是单行：${JSON.stringify(warning)}`)
  assert.match(warning, /http:\/\/127\.0\.0\.1:11434\/api\/version/, '没点名实际探的 URL')
  assert.match(warning, /静默跳过/, '没说清后果（静默跳过）')
  assert.match(warning, /检索仍可用/, '没说清哪部分不受影响')
  assert.match(warning, /PRTS_CONSOLIDATE_BACKEND=openai/, '没给修复方式')
  assert.match(warning, /PRTS_CONSOLIDATE_BASE/, '没给修复方式的第二个旋钮')
})

test('CPH6 默认超时常量是 1500ms（接入方按它写文档不会漂）', () => {
  assert.equal(DEFAULT_CONSOLIDATE_PROBE_TIMEOUT_MS, 1500)
})
