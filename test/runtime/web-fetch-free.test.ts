import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startRuntime } from '../../src/runtime/start.ts'
import {
  DuckDuckGoFreeSearchProvider,
  parseDuckDuckGoHtml,
  resolveDuckDuckGoHref,
} from '../../src/runtime/web-search-free.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'
const prtsYml = fileURLToPath(new URL('../../config/prts.yml', import.meta.url))

test('WF1 DuckDuckGo HTML 解析与跳转链接解码（含去重与条数裁剪）', () => {
  const sampleHtml = `
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs%3Fa%3D1%26b%3D2&amp;rut=abc">Example &amp; Docs</a>
      <a class="result__snippet">First <b>highlighted</b> snippet.</a>
    </div>
    <div class="result">
      <a class="result__a" href="https://example.com/docs?a=1&amp;b=2">Duplicate URL</a>
      <div class="result__snippet">Should be deduped.</div>
    </div>
    <div class="result">
      <a class="result__a" href="https://arxiv.org/abs/1706.03762">Attention Is All You Need</a>
      <div class="result__snippet">Transformer paper abstract.</div>
    </div>
    <div class="result">
      <a class="result__a" href="javascript:alert(1)">Bad Scheme</a>
    </div>
  `
  assert.equal(
    resolveDuckDuckGoHref('//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs'),
    'https://example.com/docs',
  )
  assert.equal(resolveDuckDuckGoHref('javascript:alert(1)'), undefined)

  const parsed = parseDuckDuckGoHtml(sampleHtml, 5)
  assert.equal(parsed.length, 2)
  assert.deepEqual(parsed[0], {
    url: 'https://example.com/docs?a=1&b=2',
    title: 'Example & Docs',
    snippet: 'First highlighted snippet.',
  })
  assert.equal(parsed[1]?.url, 'https://arxiv.org/abs/1706.03762')
})

test('WF2 DuckDuckGoFreeSearchProvider 正常结果、反爬拦截与 HTTP 失败均如实返回', async () => {
  const okProvider = new DuckDuckGoFreeSearchProvider({
    fetchImpl: async () => new Response(
      `<a class="result__a" href="https://a.example/1">A</a><div class="result__snippet">S1</div>`
      + `<a class="result__a" href="https://b.example/2">B</a><div class="result__snippet">S2</div>`,
      { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
    ),
  })
  const res = await okProvider.search({ query: 'prts', maxResults: 1 })
  assert.equal(res.sources.length, 1)
  assert.equal(res.truncated, true)
  assert.equal(res.sources[0]?.url, 'https://a.example/1')

  const challengeProvider = new DuckDuckGoFreeSearchProvider({
    fetchImpl: async () => new Response(
      '<html><body><div class="anomaly-modal">Unfortunately, bots use DuckDuckGo too.</div></body></html>',
      { status: 200 },
    ),
  })
  await assert.rejects(
    () => challengeProvider.search({ query: 'prts' }),
    (err: unknown) => err instanceof Error && /anti-bot/i.test(err.message),
  )

  const httpErrProvider = new DuckDuckGoFreeSearchProvider({
    fetchImpl: async () => new Response('too many requests', { status: 429 }),
  })
  await assert.rejects(
    () => httpErrProvider.search({ query: 'prts' }),
    (err: unknown) => err instanceof Error && /429/.test(err.message),
  )
})

test('WF3 运行时无 Firecrawl Key 时自动挂载免 Key web_fetch/web_search，且不污染 prts_* 45 工具计数，SSRF 直接阻断', { skip: !WIN, timeout: 180000 }, async () => {
  const t = makeTmp('prts-wf3-')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(join(t.dir, 'ws'), { recursive: true })
  const app = await startRuntime({
    configPath: prtsYml,
    dataRoot,
    workspace: join(t.dir, 'ws'),
    mode: 'normal',
    patches: [{ id: 'llm-deepseek', disabled: true }],
  })
  try {
    const toolsSvc = app.ctx.get('tools') as { definitions?(): readonly Array<{ name: string }>[number][] } | undefined
    const registered = (toolsSvc?.definitions?.() ?? []).map((x) => x.name)
    assert.ok(registered.includes('web_fetch'), '应注册 DSH 原生 web_fetch')
    assert.ok(registered.includes('web_search'), '应注册 DSH 原生 web_search')
    // 不增加任何 prts_* 工具名（无 Firecrawl key 时 prts_* 为 43 个）
    const prtsNames = app.toolNames.filter((n) => n.startsWith('prts_'))
    assert.equal(prtsNames.length, 43)

    // 验证 web 服务已同时挂载 fetch(http) 与 search(duckduckgo-free)
    const webSvc = app.ctx.get('web') as {
      fetchReady?(p?: string): Promise<boolean>
      searchReady?(p?: string): Promise<boolean>
    } | undefined
    assert.ok(webSvc !== undefined)
    assert.equal(await webSvc.fetchReady?.(), true)
    assert.equal(await webSvc.searchReady?.(), true)

    // 验证 Authority 同步拒绝本地回环抓取
    const denied = app.authority.guard({
      sessionId: 's-wf3',
      callId: 'c-ssrf',
      tool: 'web_fetch',
      capabilities: ['net:127.0.0.1'],
    })
    assert.ok(denied !== undefined && denied.includes('ssrf'))
  } finally {
    await app.dispose()
    t.cleanup()
  }
})
