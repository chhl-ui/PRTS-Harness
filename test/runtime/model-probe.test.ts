/**
 * 模型后端探活：把「不可达」从 120 秒静默变成一句可执行的话。
 *
 * 背景（2026-11-14 实测）：`model-profile.json` 选 strata 而 Strata 没起时，
 * 用户看到「已连接但发消息没反应」——默认回合超时 120s，期间只有 `idle`；
 * ECONNREFUSED 在上游要 ~15s 才 emit `agent/error`，20s 的进度提示来不及。
 * 所以启动时探一次、回合停滞时再探一次，两个时段各自给结论。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runChat } from '../../src/cli/chat.ts'
import {
  clampContextWindow, modelBackendBaseUrl, parseBackendMaxContext, probeModelBackend, stallProbeMessage,
  startupProbeWarning,
} from '../../src/runtime/model-probe.ts'
import { makeTmp } from '../support/tmp.ts'
import type { Context } from '@deepseek-ai/cordis'

async function* lines(...xs: string[]): AsyncIterable<string> {
  for (const x of xs) yield x
}

const refuse: typeof fetch = async () => {
  const err = new TypeError('fetch failed') as TypeError & { cause?: { code: string } }
  err.cause = { code: 'ECONNREFUSED' }
  throw err
}

test('MP1 未配 DEEPSEEK_BASE_URL（官方端点）不探测，也不报警', async () => {
  assert.equal(modelBackendBaseUrl({}), undefined)
  assert.equal(modelBackendBaseUrl({ DEEPSEEK_BASE_URL: '   ' }), undefined)
  const status = await probeModelBackend({ env: {}, fetchImpl: refuse })
  assert.equal(status.skipped, true)
  assert.equal(status.ok, true, '没探测不能算不可达')
  assert.equal(startupProbeWarning(status), null, '官方端点不在启动路径上打网络警告')
  assert.match(stallProbeMessage(status), /官方端点/)
})

test('MP2 可达：启动不打扰，停滞时说明「模型在生成」', async () => {
  const okFetch: typeof fetch = async () => new Response('{}', { status: 200 })
  const status = await probeModelBackend({
    env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:8080/' },
    fetchImpl: okFetch,
  })
  assert.equal(status.ok, true)
  assert.equal(status.baseUrl, 'http://127.0.0.1:8080', '末尾斜杠要归一，否则拼出 //models')
  assert.equal(status.url, 'http://127.0.0.1:8080/models')
  assert.equal(startupProbeWarning(status), null)
  assert.match(stallProbeMessage(status), /可达——模型仍在生成/)
})

test('MP3 拒绝连接：启动警告含地址/原因/修复方式，停滞时点名「端点没起来」', async () => {
  const status = await probeModelBackend({
    env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:8080' },
    fetchImpl: refuse,
  })
  assert.equal(status.ok, false)
  assert.equal(status.detail, 'ECONNREFUSED')
  const warning = startupProbeWarning(status)
  assert.ok(warning !== null)
  assert.match(warning, /http:\/\/127\.0\.0\.1:8080/)
  assert.match(warning, /ECONNREFUSED/)
  assert.match(warning, /120s/, '要说清后果：等到回合超时')
  assert.match(warning, /修复/)
  assert.match(stallProbeMessage(status), /不是模型在思考，是端点没起来/)
})

test('MP4 非 2xx 也是不可达，原因写明 HTTP 状态', async () => {
  const badFetch: typeof fetch = async () => new Response('nope', { status: 500 })
  const status = await probeModelBackend({
    env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:8080' },
    fetchImpl: badFetch,
  })
  assert.equal(status.ok, false)
  assert.equal(status.detail, 'HTTP 500')
})

test('MP4b 真机 fetch 的错误形状：ECONNREFUSED 藏在 cause 或 AggregateError 里', async () => {
  // Node 24 实测：TypeError('fetch failed') → cause 是 AggregateError（双栈）。
  const aggregate: typeof fetch = async () => {
    const err = new TypeError('fetch failed') as TypeError & { cause?: unknown }
    err.cause = new AggregateError([
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8080'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('connect ECONNREFUSED ::1:8080'), { code: 'ECONNREFUSED' }),
    ], 'aggregate')
    throw err
  }
  const status = await probeModelBackend({
    env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:8080' },
    fetchImpl: aggregate,
  })
  assert.equal(status.detail, 'ECONNREFUSED', '警告里写 TypeError 等于没告诉人该修什么')

  // 另一种真机形状：只有 message，没有 code（例如 Node 的「bad port」拦截）。
  const noCode: typeof fetch = async () => {
    const err = new TypeError('fetch failed') as TypeError & { cause?: unknown }
    err.cause = new Error('connect ECONNREFUSED 127.0.0.1:18080')
    throw err
  }
  const status2 = await probeModelBackend({
    env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080' },
    fetchImpl: noCode,
  })
  assert.match(status2.detail, /ECONNREFUSED/)
})

test('MP5 不理会 AbortSignal 的 fetch 也绝不挂住（硬截止）', async () => {
  // 永不 resolve：只有外层 Promise.race 能救。
  const hang: typeof fetch = () => new Promise<Response>(() => { /* 永不 settle */ })
  const t0 = Date.now()
  const status = await probeModelBackend({
    env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:8080' },
    fetchImpl: hang,
    timeoutMs: 120,
  })
  const elapsed = Date.now() - t0
  assert.equal(status.ok, false)
  assert.match(status.detail, /超时/)
  assert.ok(elapsed < 2000, `探活必须快速收敛，实际 ${elapsed}ms`)
})

test('MP6 回合停滞时打印探测结论（可达 / 不可达都算）', async () => {
  const tmp = makeTmp('prts-model-probe-')
  const printed: string[] = []
  const oldTimeout = process.env.PRTS_TURN_TIMEOUT_MS
  const oldProgress = process.env.PRTS_TURN_PROGRESS_MS
  process.env.PRTS_TURN_TIMEOUT_MS = '1200'
  process.env.PRTS_TURN_PROGRESS_MS = '200'
  try {
    const startedAt = Date.now()
    const agent = {
      get status(): string {
        // 前 500ms 一直在跑：足够让 waitIdle 的 200ms 停滞阈值触发一次。
        return Date.now() - startedAt < 500 ? 'running' : 'idle'
      },
      followup: () => { /* 不产生 delta：模拟「没输出」 */ },
      session: { id: 'sess-probe', append: () => { /* 不写事件 */ } },
    }
    const ctx = {
      get(name: string): unknown {
        if (name !== 'agents') return undefined
        return {
          get: () => undefined,
          async create(): Promise<unknown> {
            return { agent, dispose: async () => { /* noop */ } }
          },
        }
      },
      on: () => () => {},
    } as unknown as Context
    await runChat({
      ctx,
      lines: lines('你好', '/exit'),
      out: (t) => printed.push(t),
      cwd: tmp.dir,
      dataRoot: tmp.dir,
      probeModelBackend: async () => ({
        baseUrl: 'http://127.0.0.1:9', url: 'http://127.0.0.1:9/models',
        ok: false, skipped: false, detail: 'ECONNREFUSED',
      }),
    })
    const text = printed.join('')
    assert.match(text, /尚未收到模型输出/, '原有的通用停滞提示保留')
    assert.match(text, /后端探测：http:\/\/127\.0\.0\.1:9 不可达（ECONNREFUSED）/, '停滞时要给出可执行结论')
  } finally {
    if (oldTimeout === undefined) delete process.env.PRTS_TURN_TIMEOUT_MS
    else process.env.PRTS_TURN_TIMEOUT_MS = oldTimeout
    if (oldProgress === undefined) delete process.env.PRTS_TURN_PROGRESS_MS
    else process.env.PRTS_TURN_PROGRESS_MS = oldProgress
    tmp.cleanup()
  }
})

test('MP6b 探活结果晚于回合收敛时不再打印（避免事后炮）', async () => {
  const tmp = makeTmp('prts-model-probe-late-')
  const printed: string[] = []
  const oldTimeout = process.env.PRTS_TURN_TIMEOUT_MS
  const oldProgress = process.env.PRTS_TURN_PROGRESS_MS
  process.env.PRTS_TURN_TIMEOUT_MS = '1200'
  process.env.PRTS_TURN_PROGRESS_MS = '150'
  try {
    const startedAt = Date.now()
    const agent = {
      get status(): string {
        return Date.now() - startedAt < 400 ? 'running' : 'idle'
      },
      followup: () => { /* 无输出 */ },
      session: { id: 'sess-late', append: () => { /* noop */ } },
    }
    const ctx = {
      get(name: string): unknown {
        if (name !== 'agents') return undefined
        return {
          get: () => undefined,
          async create(): Promise<unknown> {
            return { agent, dispose: async () => { /* noop */ } }
          },
        }
      },
      on: () => () => {},
    } as unknown as Context
    await runChat({
      ctx,
      lines: lines('你好', '/exit'),
      out: (t) => printed.push(t),
      cwd: tmp.dir,
      dataRoot: tmp.dir,
      // 回合在 ~400ms 收敛，探活 900ms 才回来：那时再说「后端不可达」已是噪音。
      probeModelBackend: () => new Promise((resolve) => {
        setTimeout(() => resolve({
          baseUrl: 'http://127.0.0.1:9', url: 'http://127.0.0.1:9/models',
          ok: false, skipped: false, detail: 'ECONNREFUSED',
        }), 900)
      }),
    })
    assert.doesNotMatch(printed.join(''), /后端探测/, '回合已结束，迟到的探活结论不该再打')
  } finally {
    if (oldTimeout === undefined) delete process.env.PRTS_TURN_TIMEOUT_MS
    else process.env.PRTS_TURN_TIMEOUT_MS = oldTimeout
    if (oldProgress === undefined) delete process.env.PRTS_TURN_PROGRESS_MS
    else process.env.PRTS_TURN_PROGRESS_MS = oldProgress
    tmp.cleanup()
  }
})

test('MP7 运行时启动时探一次并暴露同一个探针（源码守卫）', () => {
  const start = readFileSync(fileURLToPath(new URL('../../src/runtime/start.ts', import.meta.url)), 'utf8')
  const preflight = readFileSync(fileURLToPath(new URL('../../src/runtime/boot/sandbox-preflight.ts', import.meta.url)), 'utf8')
  assert.match(preflight, /await modelProbe\(\)/, '启动必须真的探一次')
  assert.match(
    preflight,
    /else if \(probeWarning !== null\) \{\s*console\.error\(probeWarning\)/,
    '不可达仍要打警告（刚自动拉起后端的加载窗口除外）',
  )
  assert.match(
    preflight,
    /PRTS_LOCAL_BACKEND_STARTING/,
    'PRTS 自己刚拉起后端时不能打「端点没起 / 去启动它」那句——那是加载中',
  )
  assert.match(start, /probeModelBackend: modelProbe/, 'chat 的停滞提示要复用同一个探针')
})

/**
 * 以下三条（MP8—MP10）钉「配置窗口不得超过后端真实上限」。
 *
 * 背景（2026-11-14 排查本机 Strata）：PRTS 的装配窗口来自 `DSH_CONTEXT_WINDOW`
 * （profile 里的一个数），后端的真实上限是引擎启动参数 `--max-context`，两者此前
 * 没有任何对照——profile 写 262144 而引擎按 65536 起时，超出的请求只会在后端被拒。
 * 架构需求 §5.3 的预算式是 `min(配置上限, 模型窗口 − 输出预留 − 安全余量)`：
 * 「模型窗口」必须取后端实报值，而不是把配置值当成模型窗口。
 */
const STRATA_MODELS_BODY = JSON.stringify({
  object: 'list',
  data: [
    {
      id: 'qwen3.8-flash-next-iq3_xxs', object: 'model', status: { value: 'loaded' },
      meta: { n_ctx: 65536 },
      architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    },
  ],
})

test('MP8 探针顺带读出后端上报的上下文上限；读不出不影响可达结论', async () => {
  // Strata 的 /models 形状（serve/server.py：meta.n_ctx = 引擎 --max-context）。
  assert.equal(parseBackendMaxContext(STRATA_MODELS_BODY), 65536)
  // 多个条目时按模型名取，取不到再退第一条。
  const two = JSON.stringify({ data: [{ id: 'a', meta: { n_ctx: 4096 } }, { id: 'b', meta: { n_ctx: 32768 } }] })
  assert.equal(parseBackendMaxContext(two, 'b'), 32768)
  assert.equal(parseBackendMaxContext(two, 'missing'), 4096)
  // 另一种已见过的形状（NInfer）：context_length 在条目顶层。
  assert.equal(parseBackendMaxContext(JSON.stringify({ data: [{ id: 'm', context_length: 262144 }] })), 262144)
  // 读不出就是 undefined：坏 JSON、没有 data、非正数、非数字都不许抛、不许编一个数。
  for (const body of ['{ not json', '{}', '{"data":[]}', '{"data":[{"id":"m"}]}',
    '{"data":[{"id":"m","meta":{"n_ctx":0}}]}', '{"data":[{"id":"m","meta":{"n_ctx":"65536"}}]}', '{"data":"x"}']) {
    assert.equal(parseBackendMaxContext(body), undefined, body)
  }

  const okFetch: typeof fetch = async () => new Response(STRATA_MODELS_BODY, { status: 200 })
  const status = await probeModelBackend({
    env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:8080', PRTS_LLM_MODEL: 'qwen3.8-flash-next-iq3_xxs' },
    fetchImpl: okFetch,
  })
  assert.equal(status.ok, true)
  assert.equal(status.maxContext, 65536)

  // 响应头 200 之后读正文失败：端点是活的，结论仍是可达，只是拿不到上限。
  const brokenBody: typeof fetch = async () => ({
    ok: true, status: 200,
    text: async () => { throw new Error('socket hang up') },
  }) as unknown as Response
  const partial = await probeModelBackend({
    env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:8080' },
    fetchImpl: brokenBody,
  })
  assert.equal(partial.ok, true, '正文读不出不能把一个活着的端点判成不可达')
  assert.equal(partial.maxContext, undefined)
})

test('MP9 装配窗口取 min(配置窗口, 后端上限)：超了就收紧并说明，其余情况不动', () => {
  const reachable = (maxContext?: number): Parameters<typeof clampContextWindow>[1] => ({
    baseUrl: 'http://127.0.0.1:8080', url: 'http://127.0.0.1:8080/models',
    ok: true, skipped: false, detail: 'HTTP 200',
    ...(maxContext === undefined ? {} : { maxContext }),
  })

  const over = clampContextWindow(262_144, reachable(65_536))
  assert.equal(over.window, 65_536, '配置比后端大：按后端上限装配')
  assert.ok(over.note !== null)
  assert.match(over.note!, /262144/)
  assert.match(over.note!, /65536/)
  assert.match(over.note!, /http:\/\/127\.0\.0\.1:8080/)
  assert.match(over.note!, /model-profile\.json|--max-context/, '要说清去哪里把两边对齐')

  // 后端更大或相等：配置值就是博士选的工作窗口，不放大、不打扰。
  assert.deepEqual(clampContextWindow(65_536, reachable(262_144)), { window: 65_536, note: null })
  assert.deepEqual(clampContextWindow(65_536, reachable(65_536)), { window: 65_536, note: null })
  // 后端没报上限 / 官方端点没探 / 不可达：没有依据就不改。
  assert.deepEqual(clampContextWindow(262_144, reachable()), { window: 262_144, note: null })
  assert.deepEqual(
    clampContextWindow(1_000_000, { ok: true, skipped: true, detail: '官方端点：不探测' }),
    { window: 1_000_000, note: null },
  )
  assert.deepEqual(
    clampContextWindow(262_144, { ...reachable(65_536), ok: false, detail: 'ECONNREFUSED' }),
    { window: 262_144, note: null },
    '不可达时的 maxContext 不可信',
  )
  // 配置值本身非法：交回原有解析去处理，这里不替它决定。
  for (const bad of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) {
    const r = clampContextWindow(bad, reachable(65_536))
    assert.equal(r.note, null)
    assert.ok(Object.is(r.window, bad))
  }
})

test('MP10 运行时在 boot 之前按后端上限收紧窗口（源码守卫）', () => {
  const start = readFileSync(fileURLToPath(new URL('../../src/runtime/start.ts', import.meta.url)), 'utf8')
  const preflight = readFileSync(fileURLToPath(new URL('../../src/runtime/boot/sandbox-preflight.ts', import.meta.url)), 'utf8')
  assert.ok(preflight.indexOf('clampContextWindow(') !== -1, '启动路径必须调用 clampContextWindow')
  assert.match(preflight, /process\.env\.DSH_CONTEXT_WINDOW = String\(/, '收紧结果要落回 DSH_CONTEXT_WINDOW，三处预算才同源')
  const preflightAt = start.indexOf('runBootPreflight(')
  const bootAt = start.indexOf('bootWithDiagnostics(')
  assert.ok(preflightAt !== -1 && bootAt !== -1)
  assert.ok(preflightAt < bootAt, 'config/prts.yml 在 boot 时求值 DSH_CONTEXT_WINDOW，收紧必须发生在 boot 之前')
})
