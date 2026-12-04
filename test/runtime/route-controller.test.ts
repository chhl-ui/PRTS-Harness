/**
 * 云端 / 本地双端点热切与受控混合路由测试（RC1–RC6）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createCostArbiter, openCostStore, priceOf } from '../../src/cost/index.ts'
import { runRoute } from '../../src/cli/commands/system-commands.ts'
import type { TaskId, TaskSnapshot } from '../../src/ledger/index.ts'
import { createHybridRouter, startOfLocalMonth } from '../../src/runtime/hybrid-router.ts'
import { createOwnerMutate } from '../../src/runtime/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner-query.ts'
import { attachRouteController, type RouteAgentLike } from '../../src/runtime/route-controller.ts'
import {
  isPlaceholderApiKey,
  PRTS_CLOUD_PROVIDER,
  PRTS_LOCAL_PROVIDER,
  resolveCloudApiKey,
  resolveRouteEndpoints,
} from '../../src/runtime/route-providers.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'
const prtsYml = fileURLToPath(new URL('../../config/prts.yml', import.meta.url))

function makeBus() {
  const map = new Map<string, Array<(...args: unknown[]) => void>>()
  return {
    on(name: string, fn: (...args: unknown[]) => void) {
      const list = map.get(name) ?? []
      list.push(fn)
      map.set(name, list)
      return () => { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1) }
    },
    emit(name: string, ...args: unknown[]) {
      for (const fn of [...(map.get(name) ?? [])]) fn(...args)
    },
  }
}

function makeFakeAgent(sessionId: string, initial: { provider: string; model: string; reasoningEffort?: string }) {
  let sel = { ...initial }
  const history: Array<{ provider: string; model: string; reasoningEffort?: string }> = []
  const agent: RouteAgentLike = {
    session: { id: sessionId },
    model: {
      current: () => ({ ...sel }),
      select: (next) => {
        sel = { ...next }
        history.push({ ...next })
      },
    },
  }
  return { agent, current: () => sel, history }
}

test('RC1 resolveCloudApiKey 优先级与本地占位符拒收', () => {
  assert.equal(isPlaceholderApiKey('llama-local'), true)
  assert.equal(isPlaceholderApiKey('strata-local'), true)
  assert.equal(isPlaceholderApiKey(''), true)
  assert.equal(isPlaceholderApiKey('sk-real-key-123'), false)

  const t = makeTmp('prts-rc1-')
  try {
    // 仅有本地占位 key → 返回 undefined
    assert.equal(
      resolveCloudApiKey({ dataRoot: t.dir, credentials: { DEEPSEEK_API_KEY: 'llama-local' }, env: { DEEPSEEK_API_KEY: 'llama-local' } }),
      undefined,
    )
    // secrets/deepseek.key 在场 → 正确解析（不受本地占位符干扰）
    mkdirSync(join(t.dir, 'secrets'), { recursive: true })
    writeFileSync(join(t.dir, 'secrets', 'deepseek.key'), 'sk-from-secrets-file\n', 'utf8')
    assert.equal(
      resolveCloudApiKey({ dataRoot: t.dir, credentials: { DEEPSEEK_API_KEY: 'llama-local' }, env: {} }),
      'sk-from-secrets-file',
    )
    // 显式 PRTS_CLOUD_API_KEY 优先级最高
    assert.equal(
      resolveCloudApiKey({ dataRoot: t.dir, env: { PRTS_CLOUD_API_KEY: 'sk-explicit-cloud' } }),
      'sk-explicit-cloud',
    )
  } finally {
    t.cleanup()
  }
})

test('RC2 本地连续工具报错 ≥3 次自动热切 prts-cloud，且按路由单价精确从 $0 切至云端付费', () => {
  const events = makeBus()
  const ctx = makeBus()
  const endpoints = resolveRouteEndpoints({ primaryIsLocal: true, env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080' } })
  const hybridRouter = createHybridRouter({
    config: { enabled: true, escalateAfterErrors: 3, monthlyCapUsd: 5, localModel: endpoints.localModel, cloudModel: endpoints.cloudModel },
    hasCloudKey: () => true,
  })
  const notices: string[] = []
  const fake = makeFakeAgent('s-rc2', { provider: endpoints.localProvider, model: endpoints.localModel, reasoningEffort: 'high' })
  const ctrl = attachRouteController({
    endpoints,
    hybridRouter,
    hasCloudKey: () => true,
    onRouteNotice: (_sid, msg) => notices.push(msg),
    events,
    ctx,
    env: {
      PRTS_PRICE_INPUT_PER_M: '0.28',
      PRTS_PRICE_OUTPUT_PER_M: '0.42',
      PRTS_PRICE_CACHE_READ_PER_M: '0.028',
    },
  })
  try {
    // 初始在本地：$0 计费
    assert.equal(ctrl.isLocalForSession('s-rc2'), true)
    assert.equal(priceOf({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, ctrl.priceForSession('s-rc2')), 0)

    // 前 2 次失败留在本地
    events.emit('tools/result', { agent: fake.agent, name: 'pwsh' }, { isError: true })
    events.emit('tools/result', { agent: fake.agent, name: 'pwsh' }, { isError: true })
    assert.equal(fake.history.length, 0)
    assert.equal(ctrl.snapshot('s-rc2').activeTarget, 'local')

    // 第 3 次失败：自动热切 prts-cloud / deepseek-chat，并保留 reasoningEffort
    events.emit('tools/result', { agent: fake.agent, name: 'pwsh' }, { isError: true })
    assert.equal(fake.history.length, 1)
    assert.deepEqual(fake.current(), { provider: PRTS_CLOUD_PROVIDER, model: 'deepseek-chat', reasoningEffort: 'high' })
    assert.equal(ctrl.isLocalForSession('s-rc2'), false)
    assert.ok(priceOf({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, ctrl.priceForSession('s-rc2')) > 0, '升云后必须按云端单价计费')
    assert.equal(ctrl.snapshot('s-rc2').escalated, true)
    assert.ok(notices.some((n) => n.includes('自动升云')))
  } finally {
    ctrl.dispose()
  }
})

test('RC3 任务/回合级自动回落：active 任务跨轮保持云端，任务离开 active 或无任务 turn/end 自动回落本地', () => {
  const events = makeBus()
  const ctx = makeBus()
  const endpoints = resolveRouteEndpoints({ primaryIsLocal: true, env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080' } })
  const hybridRouter = createHybridRouter({
    config: { enabled: true, escalateAfterErrors: 2, monthlyCapUsd: 5, localModel: endpoints.localModel, cloudModel: endpoints.cloudModel },
    hasCloudKey: () => true,
  })
  let taskPhase: TaskSnapshot['phase'] | undefined = 'active'
  const fakeTask = makeFakeAgent('s-task', { provider: endpoints.localProvider, model: endpoints.localModel })
  const fakeFree = makeFakeAgent('s-free', { provider: endpoints.localProvider, model: endpoints.localModel })
  const ctrl = attachRouteController({
    endpoints,
    hybridRouter,
    hasCloudKey: () => true,
    taskForSession: (sid) => (sid === 's-task' && taskPhase !== undefined ? { id: 't-rc3' as TaskId, phase: taskPhase } : undefined),
    events,
    ctx,
  })
  try {
    // 1) 无绑定任务：2 次报错升云 → turn/end 自动回落本地
    events.emit('tools/result', { agent: fakeFree.agent }, { isError: true })
    events.emit('tools/result', { agent: fakeFree.agent }, { isError: true })
    assert.equal(fakeFree.current().provider, PRTS_CLOUD_PROVIDER)
    ctx.emit('session/event', { id: 's-free' }, { type: 'turn/end' })
    assert.equal(fakeFree.current().provider, endpoints.localProvider)
    assert.equal(ctrl.snapshot('s-free').escalated, false)

    // 2) 绑定 active 任务：2 次报错升云 → turn/end 时任务仍 active → 保持云端
    events.emit('tools/result', { agent: fakeTask.agent }, { isError: true })
    events.emit('tools/result', { agent: fakeTask.agent }, { isError: true })
    assert.equal(fakeTask.current().provider, PRTS_CLOUD_PROVIDER)
    ctx.emit('session/event', { id: 's-task' }, { type: 'turn/end' })
    assert.equal(fakeTask.current().provider, PRTS_CLOUD_PROVIDER, '绑定 active 任务期内应保持云端')

    // 3) 任务进 verifying 后：turn/end 或 maybeFallback 自动回落本地
    taskPhase = 'verifying'
    ctx.emit('session/event', { id: 's-task' }, { type: 'turn/end' })
    assert.equal(fakeTask.current().provider, endpoints.localProvider, '任务离开 active 后应自动回落本地')
    assert.equal(ctrl.snapshot('s-task').activeTarget, 'local')
  } finally {
    ctrl.dispose()
  }
})

test('RC4 预算硬顶与缺云端 Key 安全拦停（零异常、停留在本地）', () => {
  const t = makeTmp('prts-rc4-')
  const cost = openCostStore(t.db('cost.sqlite'))
  try {
    const now = Date.now()
    cost.record({ kind: 'model', inputTokens: 100, outputTokens: 100, usd: 5.0, recordedAtMs: Math.max(now - 1000, startOfLocalMonth(now)) })
    const events = makeBus()
    const endpoints = resolveRouteEndpoints({ primaryIsLocal: true, env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080' } })
    const hybridRouter = createHybridRouter({
      config: { enabled: true, escalateAfterErrors: 1, monthlyCapUsd: 5, localModel: endpoints.localModel, cloudModel: endpoints.cloudModel },
      cost,
      arbiter: createCostArbiter({ cost }),
      hasCloudKey: () => true,
      now: () => now,
    })
    const fake = makeFakeAgent('s-cap', { provider: endpoints.localProvider, model: endpoints.localModel })
    const ctrl = attachRouteController({ endpoints, hybridRouter, hasCloudKey: () => true, events })
    try {
      events.emit('tools/result', { agent: fake.agent }, { isError: true })
      assert.equal(fake.history.length, 0, '触及 $5 月度上限时严禁升云')
      assert.equal(ctrl.snapshot('s-cap').activeTarget, 'local')
      assert.equal(ctrl.snapshot('s-cap').lastReason, 'monthly-cap-reached')
      assert.equal(ctrl.snapshot('s-cap').blockedByBudget, 1)
    } finally {
      ctrl.dispose()
    }
  } finally {
    t.cleanup(cost)
  }
})

test('RC5 CLI /route 与 owner-query(model) / owner-mutate(model.route) 全链路热切', async () => {
  const endpoints = resolveRouteEndpoints({ primaryIsLocal: true, env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080' } })
  const hybridRouter = createHybridRouter({
    config: { enabled: true, escalateAfterErrors: 3, monthlyCapUsd: 5, localModel: endpoints.localModel, cloudModel: endpoints.cloudModel },
    hasCloudKey: () => true,
  })
  const fake = makeFakeAgent('s-rc5', { provider: endpoints.localProvider, model: endpoints.localModel })
  const ctrl = attachRouteController({
    endpoints,
    hybridRouter,
    hasCloudKey: () => true,
    getAgent: (sid) => (sid === 's-rc5' ? fake.agent : undefined),
  })
  try {
    // 1) CLI /route cloud → /route status → /route auto
    const lines: string[] = []
    const chatDeps = { out: (s: string) => lines.push(s), routeController: ctrl } as unknown as Parameters<typeof runRoute>[0]
    await runRoute(chatDeps, fake.agent, 's-rc5', 'cloud')
    assert.equal(fake.current().provider, PRTS_CLOUD_PROVIDER)
    await runRoute(chatDeps, fake.agent, 's-rc5', 'status')
    assert.ok(lines.join('').includes('路由模式：cloud'))
    await runRoute(chatDeps, fake.agent, 's-rc5', 'auto')
    assert.equal(fake.current().provider, endpoints.localProvider)

    // 2) owner-query('model') 包含 routing 快照
    const query = createOwnerQuery({
      sessionsRoot: '',
      currentSessionId: () => 's-rc5',
      agents: { get: (id) => (id === 's-rc5' ? fake.agent : undefined) },
      routeController: ctrl,
    })
    const qRes = await query({ type: 'query', id: 'q-m', what: 'model' })
    assert.equal(qRes.ok, true)
    const qData = (qRes as { ok: true; data: { routing?: { mode: string; activeTarget: string } } }).data
    assert.equal(qData.routing?.mode, 'auto')
    assert.equal(qData.routing?.activeTarget, 'local')

    // 3) owner-mutate('model.route') 热切至云端并回推 model patch
    const patches: unknown[] = []
    const mutate = createOwnerMutate({
      currentSessionId: () => 's-rc5',
      agents: { get: (id) => (id === 's-rc5' ? fake.agent : undefined) },
      routeController: ctrl,
      onPatch: (p) => patches.push(p),
    })
    const mRes = await mutate({ type: 'owner/mutate', id: 'm-r', op: 'model.route', args: { mode: 'cloud' } })
    assert.equal(mRes.ok, true)
    assert.equal(fake.current().provider, PRTS_CLOUD_PROVIDER)
    assert.equal(patches.length, 1)
  } finally {
    ctrl.dispose()
  }
})

test('RC6 真实 startRuntime 注册互补 prts-cloud / prts-local provider 且不影响 deepseek-official', { skip: !WIN, timeout: 180000 }, async () => {
  const t = makeTmp('prts-rc6-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(dataRoot, 'secrets', 'deepseek.key'), 'sk-test-cloud-key', 'utf8')

  const priorBase = process.env.DEEPSEEK_BASE_URL
  const priorKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_BASE_URL = 'http://127.0.0.1:18080'
  process.env.DEEPSEEK_API_KEY = 'llama-local'

  let app: Awaited<ReturnType<typeof startRuntime>> | undefined
  try {
    app = await startRuntime({
      configPath: prtsYml,
      dataRoot,
      workspace: ws,
      mode: 'normal',
      patches: [{ id: 'llm-deepseek', disabled: true }],
    })
    const snap = app.routeController.snapshot('s-rc6')
    assert.equal(snap.mode, 'auto', '本地预设启动默认应为 auto 模式')
    assert.equal(snap.activeTarget, 'local')
    assert.equal(snap.cloudAvailable, true, '本地占位 key 存在时仍应正确读取 secrets/deepseek.key')

    const llm = app.ctx.get('llm') as {
      resolveModelInfo?(provider: string, model: string): Promise<{ context?: { contextWindow?: number } } | undefined>
    }
    const cloudInfo = await llm.resolveModelInfo?.(PRTS_CLOUD_PROVIDER, 'deepseek-chat')
    const localInfo = await llm.resolveModelInfo?.(PRTS_LOCAL_PROVIDER, 'qwen4-35b-a3b')
    assert.equal(cloudInfo?.context?.contextWindow, 1_000_000, 'prts-cloud 应注册并汇报 1M 窗口')
    assert.equal(localInfo?.context?.contextWindow, 262_144, 'prts-local 应注册并汇报 256K 窗口')
  } finally {
    await app?.dispose()
    if (priorBase === undefined) delete process.env.DEEPSEEK_BASE_URL
    else process.env.DEEPSEEK_BASE_URL = priorBase
    if (priorKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = priorKey
    t.cleanup()
  }
})

test('RC7 热切云端后经 model.select 切换子模型时 routing.model 实时同步且附带在 patch 中', async () => {
  const endpoints = resolveRouteEndpoints({ primaryIsLocal: true, env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080' } })
  const hybridRouter = createHybridRouter({
    config: { enabled: true, escalateAfterErrors: 3, monthlyCapUsd: 5, localModel: endpoints.localModel, cloudModel: endpoints.cloudModel },
    hasCloudKey: () => true,
  })
  const fake = makeFakeAgent('s-rc7', { provider: endpoints.localProvider, model: endpoints.localModel, reasoningEffort: 'high' })
  const ctrl = attachRouteController({
    endpoints,
    hybridRouter,
    hasCloudKey: () => true,
    getAgent: (id) => (id === 's-rc7' ? fake.agent : undefined),
  })
  try {
    const rCloud = ctrl.setMode('s-rc7', 'cloud', fake.agent)
    assert.equal(rCloud.ok, true)
    assert.equal(ctrl.snapshot('s-rc7').model, 'deepseek-chat')

    const patches: Array<{ domain?: string; patch?: Record<string, unknown> }> = []
    const mutate = createOwnerMutate({
      currentSessionId: () => 's-rc7',
      agents: { get: (id) => (id === 's-rc7' ? fake.agent : undefined) },
      routeController: ctrl,
      onPatch: (p) => patches.push(p as { domain?: string; patch?: Record<string, unknown> }),
    })
    const mRes = await mutate({ type: 'owner/mutate', id: 'm-sub', op: 'model.select', args: { model: 'deepseek-v4-pro' } })
    assert.equal(mRes.ok, true)
    assert.equal(fake.current().provider, PRTS_CLOUD_PROVIDER)
    assert.equal(fake.current().model, 'deepseek-v4-pro')
    assert.equal(ctrl.snapshot('s-rc7').model, 'deepseek-v4-pro')
    const patchRouting = (patches[0]?.patch as { routing?: { model?: string } } | undefined)?.routing
    assert.equal(patchRouting?.model, 'deepseek-v4-pro')
  } finally {
    ctrl.dispose()
  }
})

test('RC8 onChange 订阅在自动升云、自动回落与手动切换时触发并正确区分 source', () => {
  const events = makeBus()
  const ctx = makeBus()
  const endpoints = resolveRouteEndpoints({ primaryIsLocal: true, env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080' } })
  const hybridRouter = createHybridRouter({
    config: { enabled: true, escalateAfterErrors: 3, monthlyCapUsd: 5, localModel: endpoints.localModel, cloudModel: endpoints.cloudModel },
    hasCloudKey: () => true,
  })
  const fake = makeFakeAgent('s-rc8', { provider: endpoints.localProvider, model: endpoints.localModel })
  let boundPhase: 'active' | 'done' = 'active'
  const ctrl = attachRouteController({
    endpoints,
    hybridRouter,
    hasCloudKey: () => true,
    taskForSession: () => ({ id: 't-rc8' as TaskId, phase: boundPhase }) as Pick<TaskSnapshot, 'id' | 'phase'>,
    getAgent: (id) => (id === 's-rc8' ? fake.agent : undefined),
    events,
    ctx,
  })
  const changes: Array<{ source: string; target: string; escalated: boolean }> = []
  const off = ctrl.onChange((ev) => {
    changes.push({ source: ev.source, target: ev.snapshot.activeTarget, escalated: ev.snapshot.escalated })
  })
  try {
    // 1) 连错 3 次自动升云
    events.emit('tools/result', { agent: fake.agent }, { isError: true })
    events.emit('tools/result', { agent: fake.agent }, { isError: true })
    events.emit('tools/result', { agent: fake.agent }, { isError: true })
    assert.equal(changes.length, 1)
    assert.deepEqual(changes[0], { source: 'auto-escalate', target: 'cloud', escalated: true })

    // 2) 任务完成回合末自动回落
    boundPhase = 'done'
    ctx.emit('session/event', { id: 's-rc8' }, { type: 'turn/end' })
    assert.equal(changes.length, 2)
    assert.deepEqual(changes[1], { source: 'auto-fallback', target: 'local', escalated: false })

    // 3) owner-mutate 来源透传，供 chat-serve 防重复广播
    ctrl.setMode('s-rc8', 'cloud', fake.agent, { source: 'owner-mutate' })
    assert.equal(changes.length, 3)
    assert.equal(changes[2]?.source, 'owner-mutate')
  } finally {
    off()
    ctrl.dispose()
  }
})
