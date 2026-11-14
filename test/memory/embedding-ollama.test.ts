/**
 * Ollama embedding 后端：默认不占显存（`options.num_gpu = 0`）。
 *
 * 为什么钉这一条（2026-11-14 排查本机 Strata，证据在 `C:\local-llm\ollama-serve*.log`）：
 * Windows（WDDM）下 CUDA 的显存可见性按进程统计——日志实测 Ollama 在报
 * `gpu memory … free="14.4 GiB"` 之后照样 `offloaded 25/25 layers to GPU`，把 bge-m3
 * 整个放上显卡。同机再跑 Strata（16 GB 卡上约占 15 GiB）时两者叠加会超额分配——这是
 * **推算**：那份日志里 Ollama 还载过第二个生成模型，账目混在一起，未隔离验证，
 * 不能把某一次冻结直接归因给它。bge-m3 在 CPU 上约 20ms/条，本来就不需要显卡；
 * 所以嵌入请求默认显式要求 CPU，是零代价的降风险。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OllamaEmbedder, resolveEmbedGpuLayers } from '../../src/memory/embedding.ts'

/** 造一个记录请求并返回指定响应的 fetch 替身。 */
function fakeFetch(payload: unknown, status = 200): {
  fetchImpl: typeof fetch
  calls: Array<{ url: string; body: Record<string, unknown> }>
} {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return { fetchImpl, calls }
}

test('OE1 默认请求显式要求 CPU：options.num_gpu = 0', async () => {
  const { fetchImpl, calls } = fakeFetch({ embeddings: [[0.1, 0.2], [0.3, 0.4]] })
  const e = new OllamaEmbedder({ fetchImpl })
  const vecs = await e.embed(['甲', '乙'])
  assert.deepEqual(vecs, [[0.1, 0.2], [0.3, 0.4]])
  assert.equal(calls[0]?.url, 'http://127.0.0.1:11434/api/embed')
  assert.deepEqual(calls[0]?.body, { model: 'bge-m3', input: ['甲', '乙'], options: { num_gpu: 0 } })
})

test('OE2 gpuLayers 可显式放开：给层数就透传，auto 则不带 options（交给 Ollama 自行决定）', async () => {
  const layered = fakeFetch({ embeddings: [[1]] })
  await new OllamaEmbedder({ fetchImpl: layered.fetchImpl, gpuLayers: 25 }).embed(['甲'])
  assert.deepEqual(layered.calls[0]?.body.options, { num_gpu: 25 })

  const auto = fakeFetch({ embeddings: [[1]] })
  await new OllamaEmbedder({ fetchImpl: auto.fetchImpl, gpuLayers: 'auto' }).embed(['甲'])
  assert.ok(!('options' in (auto.calls[0]?.body ?? {})), 'auto 不带 options')

  // 非法层数（负数、小数、NaN）回落到 0，而不是把垃圾值发给 Ollama。
  for (const bad of [-1, 1.5, Number.NaN]) {
    const f = fakeFetch({ embeddings: [[1]] })
    await new OllamaEmbedder({ fetchImpl: f.fetchImpl, gpuLayers: bad }).embed(['甲'])
    assert.deepEqual(f.calls[0]?.body.options, { num_gpu: 0 }, `gpuLayers=${String(bad)}`)
  }
})

test('OE3 空输入不发请求；返回条数不符、空向量、非 2xx 都抛错', async () => {
  const none = fakeFetch({ embeddings: [] })
  assert.deepEqual(await new OllamaEmbedder({ fetchImpl: none.fetchImpl }).embed([]), [])
  assert.equal(none.calls.length, 0)

  await assert.rejects(
    () => new OllamaEmbedder({ fetchImpl: fakeFetch({ embeddings: [[0.1]] }).fetchImpl }).embed(['甲', '乙']),
    /返回形状不对/,
  )
  await assert.rejects(
    () => new OllamaEmbedder({ fetchImpl: fakeFetch({ embeddings: [[]] }).fetchImpl }).embed(['甲']),
    /空向量/,
  )
  await assert.rejects(
    () => new OllamaEmbedder({ fetchImpl: fakeFetch({ error: 'boom' }, 500).fetchImpl }).embed(['甲']),
    /HTTP 500/,
  )
})

test('OE4 环境解析：0 合法（只用 CPU）、auto 透传、非法值落到 0', () => {
  assert.equal(resolveEmbedGpuLayers(undefined), 0)
  assert.equal(resolveEmbedGpuLayers(''), 0)
  assert.equal(resolveEmbedGpuLayers('  '), 0)
  assert.equal(resolveEmbedGpuLayers('0'), 0)
  assert.equal(resolveEmbedGpuLayers(' 12 '), 12)
  assert.equal(resolveEmbedGpuLayers('auto'), 'auto')
  assert.equal(resolveEmbedGpuLayers('AUTO'), 'auto')
  for (const bad of ['-1', '1.5', 'NaN', 'many', '0x10']) {
    assert.equal(resolveEmbedGpuLayers(bad), 0, `非法值 ${bad} 必须落到 0，不能发给 Ollama`)
  }
})
