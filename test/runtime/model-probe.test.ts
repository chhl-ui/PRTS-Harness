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
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { runChat } from '../../src/cli/chat.ts'
import {
  attachModelBackendHeartbeat, clampContextWindow, heartbeatTransitionMessage, modelBackendBaseUrl,
  parseBackendMaxContext, probeModelBackend, resolveBackendHeartbeatFailureThreshold,
  resolveBackendHeartbeatIntervalMs, stallProbeMessage, startupProbeWarning,
  type ModelBackendHealthTransition, type ModelBackendStatus,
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

// ——— 运行期独立心跳探活（HB1—HB6） ———

const localUpStatus = (maxContext = 524_288): ModelBackendStatus => ({
  baseUrl: 'http://127.0.0.1:8080',
  url: 'http://127.0.0.1:8080/models',
  ok: true,
  skipped: false,
  detail: 'HTTP 200',
  maxContext,
})

const localDownStatus = (detail = 'ECONNREFUSED'): ModelBackendStatus => ({
  baseUrl: 'http://127.0.0.1:8080',
  url: 'http://127.0.0.1:8080/models',
  ok: false,
  skipped: false,
  detail,
})

test('HB1 官方端点（skipped=true）或 intervalMs=0 时为纯 no-op，不创建定时器', async () => {
  assert.equal(resolveBackendHeartbeatIntervalMs('0'), 0)
  assert.equal(resolveBackendHeartbeatIntervalMs('off'), 0)
  assert.equal(resolveBackendHeartbeatIntervalMs(undefined), 15_000)
  assert.equal(resolveBackendHeartbeatFailureThreshold('0'), 2)
  assert.equal(resolveBackendHeartbeatFailureThreshold('3'), 3)

  let calls = 0
  const hbOfficial = attachModelBackendHeartbeat({
    initialStatus: { ok: true, skipped: true, detail: '官方端点：不探测' },
    probe: async () => { calls += 1; return localUpStatus() },
    intervalMs: 10,
  })
  assert.equal(hbOfficial.snapshot().state, 'disabled')
  await new Promise((r) => setTimeout(r, 35))
  assert.equal(calls, 0, '官方端点不得发起周期探活')
  hbOfficial.dispose()

  const hbOff = attachModelBackendHeartbeat({
    initialStatus: localUpStatus(),
    probe: async () => { calls += 1; return localDownStatus() },
    intervalMs: 0,
  })
  assert.equal(hbOff.snapshot().state, 'disabled')
  await new Promise((r) => setTimeout(r, 35))
  assert.equal(calls, 0, 'intervalMs=0 必须完全关闭心跳')
  hbOff.dispose()
})

test('HB2 运行中途挂掉：连续失败达到阈值（默认 2 次）才 up→down，单次抖动不误报，恢复立即 down→up', async () => {
  const transitions: ModelBackendHealthTransition[] = []
  const seq: ModelBackendStatus[] = [
    localDownStatus('超时未响应'), // 第 1 次失败：仅抖动，保持 up
    localUpStatus(),              // 恢复：consecutiveFailures 清零
    localDownStatus('ECONNREFUSED'), // 第 1 次失败：保持 up
    localDownStatus('ECONNREFUSED'), // 第 2 次失败：up → down
    localDownStatus('ECONNREFUSED'), // 持续 down：不重复刷告警
    localUpStatus(262_144),          // 恢复：立即 down → up
  ]
  let idx = 0
  const hb = attachModelBackendHeartbeat({
    initialStatus: localUpStatus(),
    probe: async () => seq[Math.min(idx++, seq.length - 1)]!,
    intervalMs: 60_000, // 测试走 probeNow 确定性驱动
    failureThreshold: 2,
  })
  const off = hb.onTransition((ev) => transitions.push(ev))
  try {
    assert.equal(hb.snapshot().state, 'up')

    await hb.probeNow()
    assert.equal(hb.snapshot().state, 'up', '单次失败（长预填抖动）不得误判 down')
    assert.equal(hb.snapshot().consecutiveFailures, 1)
    assert.equal(transitions.length, 0)

    await hb.probeNow()
    assert.equal(hb.snapshot().state, 'up')
    assert.equal(hb.snapshot().consecutiveFailures, 0)

    await hb.probeNow()
    assert.equal(hb.snapshot().state, 'up')
    assert.equal(transitions.length, 0)

    await hb.probeNow()
    assert.equal(hb.snapshot().state, 'down', '连续 2 次失败必须切为 down')
    assert.equal(transitions.length, 1)
    assert.equal(transitions[0]!.from, 'up')
    assert.equal(transitions[0]!.to, 'down')
    assert.match(heartbeatTransitionMessage(transitions[0]!) ?? '', /运行中途断开.*ECONNREFUSED/)

    await hb.probeNow()
    assert.equal(hb.snapshot().state, 'down')
    assert.equal(hb.snapshot().consecutiveFailures, 3)
    assert.equal(transitions.length, 1, '持续 down 不得重复发跃迁事件')

    await hb.probeNow()
    assert.equal(hb.snapshot().state, 'up', '单次成功即恢复 up')
    assert.equal(hb.snapshot().consecutiveFailures, 0)
    assert.equal(hb.snapshot().maxContext, 262_144)
    assert.equal(transitions.length, 2)
    assert.equal(transitions[1]!.from, 'down')
    assert.equal(transitions[1]!.to, 'up')
    assert.match(heartbeatTransitionMessage(transitions[1]!) ?? '', /已恢复在线/)
  } finally {
    off()
    hb.dispose()
  }
})

test('HB3 冷启动期（initialStatus.ok=false）保持 starting 不误报掉线，首次就绪后进入 up 才监控掉线', async () => {
  const transitions: ModelBackendHealthTransition[] = []
  let current = localDownStatus('ECONNREFUSED')
  const hb = attachModelBackendHeartbeat({
    initialStatus: current,
    probe: async () => current,
    intervalMs: 60_000,
    failureThreshold: 2,
  })
  hb.onTransition((ev) => transitions.push(ev))
  try {
    assert.equal(hb.snapshot().state, 'starting')
    await hb.probeNow()
    await hb.probeNow()
    assert.equal(hb.snapshot().state, 'starting', '从未就绪过不能误报成「运行中途挂掉」')
    assert.equal(transitions.length, 0)

    current = localUpStatus()
    await hb.probeNow()
    assert.equal(hb.snapshot().state, 'up')
    assert.equal(transitions.length, 1)
    assert.equal(transitions[0]!.from, 'starting')
    assert.equal(transitions[0]!.to, 'up')
    assert.equal(heartbeatTransitionMessage(transitions[0]!), null, '冷启动首次就绪由延迟重探活播报，不重复刷屏')

    current = localDownStatus('ECONNRESET')
    await hb.probeNow()
    await hb.probeNow()
    assert.equal(hb.snapshot().state, 'down')
    assert.equal(transitions.length, 2)
    assert.equal(transitions[1]!.from, 'up')
    assert.equal(transitions[1]!.to, 'down')
  } finally {
    hb.dispose()
  }
})

test('HB4 周期调度防重入，且 dispose 后立即停止不再触发探活或回调', async () => {
  let concurrent = 0
  let maxConcurrent = 0
  let totalCalls = 0
  const hb = attachModelBackendHeartbeat({
    initialStatus: localUpStatus(),
    probe: async () => {
      concurrent += 1
      totalCalls += 1
      if (concurrent > maxConcurrent) maxConcurrent = concurrent
      await new Promise((r) => setTimeout(r, 25))
      concurrent -= 1
      return localUpStatus()
    },
    intervalMs: 10,
  })
  await Promise.all([hb.probeNow(), hb.probeNow()])
  assert.equal(maxConcurrent, 1, '并发 probeNow 必须复用在飞 Promise，禁止重入')
  hb.dispose()
  const afterDispose = totalCalls
  await new Promise((r) => setTimeout(r, 45))
  assert.equal(totalCalls, afterDispose, 'dispose 后不得再发任何探活')
})

test('HB5 chat 运行中途后端掉线后，下一轮发消息前自动重新执行 awaitBackendReady', async () => {
  const tmp = makeTmp('prts-hb-chat')
  let backendDown = false
  let readyCalls = 0
  const printed: string[] = []
  try {
    const fakeAgent = {
      status: 'idle' as 'idle' | 'running',
      session: { id: 'sess-hb5' },
      followup() {
        this.status = 'running'
        setTimeout(() => { this.status = 'idle' }, 10)
      },
    }
    const fakeCtx = {
      get: (name: string) => name === 'agents' ? {
        get: () => fakeAgent,
        create: async () => fakeAgent,
        releaseSession: () => undefined,
      } : undefined,
      events: { on: () => () => {} },
    } as unknown as Context

    let turnNo = 0
    await runChat({
      ctx: fakeCtx,
      lines: (async function* () {
        yield '第一句'
        // 模拟第一轮完成后、第二轮开始前，本地后端中途崩溃
        backendDown = true
        yield '第二句'
        yield '/exit'
      })(),
      out: (s) => { printed.push(s) },
      cwd: tmp.dir,
      dataRoot: tmp.dir,
      sessionId: 'sess-hb5',
      isBackendDown: () => backendDown,
      awaitBackendReady: async () => {
        readyCalls += 1
        turnNo += 1
        backendDown = false
        return { ready: true, detail: `ready-${turnNo}` }
      },
    })
    assert.equal(readyCalls, 2, '首轮 1 次 + 运行中途掉线后第 2 轮必须再次触发 awaitBackendReady 自愈重拉')
  } finally {
    tmp.cleanup()
  }
})

test('HB6 运行时挂接独立心跳并随 dispose 清理（源码守卫）', () => {
  const start = readFileSync(fileURLToPath(new URL('../../src/runtime/start.ts', import.meta.url)), 'utf8')
    + '\n'
    + readFileSync(fileURLToPath(new URL('../../src/runtime/boot/lifecycle-services.ts', import.meta.url)), 'utf8')
  const serve = readFileSync(fileURLToPath(new URL('../../src/cli/chat-serve.ts', import.meta.url)), 'utf8')
  const main = readFileSync(fileURLToPath(new URL('../../src/cli/chat-main.ts', import.meta.url)), 'utf8')
  assert.match(start, /attachModelBackendHeartbeat\(/, 'start.ts 必须挂载运行期独立心跳')
  assert.match(start, /modelBackendHeartbeat/, '心跳必须注册进 disposables 按序清理')
  assert.match(serve, /modelBackendHealth\.onTransition/, 'chat-serve 必须订阅心跳跃迁并推送告警')
  assert.match(main, /modelBackendHealth\.onTransition/, 'chat-main 必须订阅心跳跃迁并打印告警')
})

test('HB7 真实本地 HTTP 端点中途关闭与恢复：周期心跳自动检测 up→down→up', async () => {
  const startServer = (port: number) => new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
    const srv = createServer((req, res) => {
      if (req.url === '/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-strata', meta: { n_ctx: 524_288 } }] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    srv.once('error', reject)
    srv.listen(port, '127.0.0.1', () => resolve(srv))
  })
  const closeServer = (srv: ReturnType<typeof createServer>) => new Promise<void>((resolve) => {
    srv.close(() => resolve())
  })

  let srv = await startServer(0)
  const port = (srv.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`
  const env = { DEEPSEEK_BASE_URL: baseUrl, PRTS_LLM_MODEL: 'mock-strata' }

  const initial = await probeModelBackend({ env, timeoutMs: 800 })
  assert.equal(initial.ok, true)
  assert.equal(initial.maxContext, 524_288)

  const transitions: ModelBackendHealthTransition[] = []
  const hb = attachModelBackendHeartbeat({
    initialStatus: initial,
    probe: () => probeModelBackend({ env, timeoutMs: 800 }),
    intervalMs: 40,
    failureThreshold: 2,
  })
  hb.onTransition((ev) => transitions.push(ev))

  const waitFor = async (pred: () => boolean, limitMs = 3000): Promise<void> => {
    const end = Date.now() + limitMs
    while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 25))
    assert.ok(pred(), '等待心跳状态跃迁超时')
  }

  try {
    // 1) 模拟运行中途本地引擎崩溃退出
    await closeServer(srv)
    await waitFor(() => hb.snapshot().state === 'down')
    assert.equal(transitions.length, 1)
    assert.equal(transitions[0]!.from, 'up')
    assert.equal(transitions[0]!.to, 'down')
    assert.match(transitions[0]!.snapshot.detail, /ECONNREFUSED|超时/)

    // 2) 模拟重新拉起本地引擎
    srv = await startServer(port)
    await waitFor(() => hb.snapshot().state === 'up')
    assert.equal(transitions.length, 2)
    assert.equal(transitions[1]!.from, 'down')
    assert.equal(transitions[1]!.to, 'up')
    assert.equal(hb.snapshot().maxContext, 524_288)
  } finally {
    hb.dispose()
    await closeServer(srv).catch(() => {})
  }
})
