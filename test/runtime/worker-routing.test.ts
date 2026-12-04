/**
 * Phase 1 · 异构多模型路由底座与 4 类专才 Role Blueprint 回归（WR1–WR4）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openCostStore } from '../../src/cost/index.ts'
import { createCostArbiter } from '../../src/cost/arbiter.ts'
import { attachRouteController } from '../../src/runtime/route-controller.ts'
import { createHybridRouter } from '../../src/runtime/hybrid-router.ts'
import {
  PRTS_CLOUD_PROVIDER,
  PRTS_LOCAL_PROVIDER,
  resolveRouteEndpoints,
} from '../../src/runtime/route-providers.ts'
import { createLocalGpuMutex } from '../../src/runtime/gpu-mutex.ts'
import { acquireWorkerResources } from '../../src/runtime/execution/resource-broker.ts'
import {
  RESEARCHER_ALLOWED_TOOLS,
  resolveWorkerProfile,
  WORKER_PROFILES,
} from '../../src/runtime/worker-profiles.ts'
import { createWorkerRouteResolver } from '../../src/runtime/worker-routing.ts'
import { validateAndClampPolicyBundle } from '../../src/skills/policy-bundle.ts'
import { makeTmp } from '../support/tmp.ts'

test('WR1 专才 Role Blueprint 工具边界与旧角色兼容映射', () => {
  const researcher = WORKER_PROFILES.researcher
  assert.equal(researcher.defaultRoute, 'local-prefer')
  assert.equal(researcher.reasoningEffort, 'low')
  assert.equal(researcher.isolation, 'readonly')
  for (const forbidden of ['write', 'edit', 'apply_patch', 'pwsh', 'bash', 'prts_subtask', 'prts_explore_start']) {
    assert.ok(!RESEARCHER_ALLOWED_TOOLS.includes(forbidden as never), `researcher 不得包含 ${forbidden}`)
  }

  assert.equal(resolveWorkerProfile({ role: 'scout' }).id, 'researcher')
  assert.equal(resolveWorkerProfile({ role: 'deep' }).id, 'analyst')
  assert.equal(resolveWorkerProfile({ role: 'verify' }).id, 'verifier')
  assert.equal(resolveWorkerProfile({ profile: 'coder' }).id, 'coder')
  assert.equal(WORKER_PROFILES.coder.defaultRoute, 'cloud-prefer')
  assert.equal(WORKER_PROFILES.verifier.defaultRoute, 'cloud-prefer')
})

test('WR2 createWorkerRouteResolver 异构默认路由、并发升云与缺失 Key / 预算超顶回落', () => {
  const endpoints = resolveRouteEndpoints({ primaryIsLocal: true })
  let hasKey = true
  let spentUsd = 0
  const resolver = createWorkerRouteResolver({
    endpoints,
    hasCloudKey: () => hasKey,
    cost: {
      summary: () => ({
        totalUsd: spentUsd,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        model: {} as never,
        consolidation: {} as never,
        exceeded: false,
      }),
    },
    monthlyCapUsd: 5,
  })

  // 单路 researcher 走本地 $0
  const rSingle = resolver({ profile: 'researcher', role: 'scout', concurrencyHint: 1 })
  assert.equal(rSingle.target, 'local')
  assert.equal(rSingle.isLocal, true)
  assert.equal(rSingle.reasoningEffort, 'low')

  // 并发 researcher (>=2) 与 coder/analyst/verifier 在有 Key 且未超顶时走云端
  const rParallel = resolver({ profile: 'researcher', role: 'scout', concurrencyHint: 2 })
  assert.equal(rParallel.target, 'cloud')
  assert.equal(rParallel.isLocal, false)
  assert.equal(rParallel.provider, PRTS_CLOUD_PROVIDER)

  const rCoder = resolver({ profile: 'coder', role: 'deep' })
  assert.equal(rCoder.target, 'cloud')
  assert.equal(rCoder.isLocal, false)

  // 触发月度硬顶 ($5.00) -> 确定性回落本地
  spentUsd = 5.01
  const rCapFallback = resolver({ profile: 'coder', role: 'deep' })
  assert.equal(rCapFallback.target, 'local')
  assert.equal(rCapFallback.isLocal, true)
  assert.match(rCapFallback.reason, /^fallback-local:/)

  // 恢复额度但缺少云端 Key -> 确定性回落本地
  spentUsd = 0
  hasKey = false
  const rNoKey = resolver({ profile: 'verifier', role: 'verify' })
  assert.equal(rNoKey.target, 'local')
  assert.equal(rNoKey.isLocal, true)
  assert.match(rNoKey.reason, /^fallback-local:/)
})

test('WR3 RouteController.registerSessionRoute 精确区分本地 $0 与云端单价，且云端旁路 LocalGpuMutex', async () => {
  const t = makeTmp('prts-wr-3-')
  const cost = openCostStore(t.db('cost.sqlite'))
  try {
    const endpoints = resolveRouteEndpoints({ primaryIsLocal: true })
    const arbiter = createCostArbiter({ cost })
    const hybridRouter = createHybridRouter({
      config: { enabled: true, escalateAfterErrors: 3, monthlyCapUsd: 5, localModel: endpoints.localModel, cloudModel: endpoints.cloudModel },
      cost,
      arbiter,
      hasCloudKey: () => true,
    })
    const rc = attachRouteController({
      endpoints,
      hybridRouter,
      hasCloudKey: () => true,
      env: { PRTS_PRICE_INPUT_PER_M: '0.28', PRTS_PRICE_OUTPUT_PER_M: '0.42' },
    })

    rc.registerSessionRoute('subtask-local-1', PRTS_LOCAL_PROVIDER, endpoints.localModel)
    rc.registerSessionRoute('subtask-cloud-1', PRTS_CLOUD_PROVIDER, endpoints.cloudModel)

    assert.equal(rc.isLocalForSession('subtask-local-1'), true)
    assert.equal(rc.priceForSession('subtask-local-1').inputPerM, 0)
    assert.equal(rc.isLocalForSession('subtask-cloud-1'), false)
    assert.ok(rc.priceForSession('subtask-cloud-1').inputPerM > 0)

    // 前台占用本地 GPU 时，云端分支不传 gpuMutex 应立即拿到资源，不受阻塞
    const gpuMutex = createLocalGpuMutex({ enabled: true, backgroundSlots: 1 })
    const releaseFg = gpuMutex.acquireForeground('primary-1')
    try {
      const cloudRes = await acquireWorkerResources({
        arbiter,
        lane: 'background-task',
        label: 'cloud-worker',
        wallDeadlineMs: Date.now() + 2_000,
      })
      assert.equal(cloudRes.ok, true)
      if (cloudRes.ok) cloudRes.lease.release()
    } finally {
      releaseFg()
    }

    rc.dispose()
  } finally {
    t.cleanup(cost)
  }
})

test('WR4 PolicyBundle L0 校验 cloudMaxConcurrent 与 workerRouting 越界裁剪', () => {
  const { bundle, clamped } = validateAndClampPolicyBundle({
    exploration: {
      triggerMode: 'manual',
      maxScoutBranches: 3,
      maxDeepBranches: 2,
      localMaxConcurrent: 1,
      cloudMaxConcurrent: 99,
      scoutThinkingBudget: 384,
      boardInjectMaxTokens: 500,
      autoPruneOnLoop: true,
      workerRouting: {
        scout: 'cloud',
        deep: 'invalid-route',
        verifier: 'local',
      },
    },
  })
  assert.equal(bundle.exploration?.cloudMaxConcurrent, 5)
  assert.deepEqual(bundle.exploration?.workerRouting, {
    scout: 'cloud',
    deep: 'auto',
    verifier: 'local',
  })
  assert.ok(clamped.some((c) => c.includes('cloudMaxConcurrent')))
  assert.ok(clamped.some((c) => c.includes('workerRouting.deep')))
})
