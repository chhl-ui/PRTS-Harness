/**
 * Stage 3 · 受控混合本地/云端路由（HR1–HR4，月度硬上限 $5.00）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCostArbiter, openCostStore } from '../../src/cost/index.ts'
import {
  createHybridRouter,
  DEFAULT_HYBRID_MONTHLY_CAP_USD,
  resolveHybridRouteConfig,
  startOfLocalMonth,
} from '../../src/runtime/hybrid-router.ts'
import { makeTmp } from '../support/tmp.ts'

test('HR1 默认配置：月度上限 $5.00，默认关闭，环境变量可控', () => {
  const def = resolveHybridRouteConfig({ env: {} })
  assert.equal(def.monthlyCapUsd, DEFAULT_HYBRID_MONTHLY_CAP_USD)
  assert.equal(def.monthlyCapUsd, 5)
  assert.equal(def.enabled, false)
  assert.equal(def.escalateAfterErrors, 3)

  const on = resolveHybridRouteConfig({
    policy: { enabled: false, escalateAfterErrors: 2 },
    env: { PRTS_HYBRID_ROUTE: 'on', PRTS_HYBRID_MONTHLY_CAP_USD: '5' },
  })
  assert.equal(on.enabled, true)
  assert.equal(on.escalateAfterErrors, 2)
})

test('HR2 连续报错达阈值才升级云端，成功后归零', () => {
  const router = createHybridRouter({
    config: { enabled: true, escalateAfterErrors: 3, monthlyCapUsd: 5, localModel: 'local', cloudModel: 'deepseek-chat' },
    hasCloudKey: () => true,
  })
  router.recordToolOutcome('s1', false)
  router.recordToolOutcome('s1', false)
  assert.equal(router.decideRoute('s1').target, 'local')

  router.recordToolOutcome('s1', false)
  const esc = router.decideRoute('s1')
  assert.equal(esc.target, 'cloud')
  assert.equal(esc.escalated, true)
  assert.equal(esc.model, 'deepseek-chat')

  router.recordToolOutcome('s1', true)
  assert.equal(router.consecutiveErrors('s1'), 0)
  assert.equal(router.decideRoute('s1').target, 'local')
})

test('HR3 月度 $5.00 硬上限：本月 <$5 放行，>=$5 拒升；上月花销不计入本月', () => {
  const t = makeTmp('prts-hr-3-')
  const cost = openCostStore(t.db('cost.sqlite'))
  try {
    const now = new Date(2026, 10, 26, 12, 0, 0).getTime()
    const prevMonth = startOfLocalMonth(now) - 86_400_000
    // 上月花 $10 不影响本月额度
    cost.record({ kind: 'model', inputTokens: 100, outputTokens: 100, usd: 10, recordedAtMs: prevMonth })
    // 本月花 $4.99 → 仍允许升级
    cost.record({ kind: 'model', inputTokens: 100, outputTokens: 100, usd: 4.99, recordedAtMs: now - 1000 })

    const router = createHybridRouter({
      config: { enabled: true, escalateAfterErrors: 2, monthlyCapUsd: 5, localModel: 'local', cloudModel: 'deepseek-chat' },
      cost,
      hasCloudKey: () => true,
      now: () => now,
    })
    router.recordToolOutcome('s1', false)
    router.recordToolOutcome('s1', false)
    const ok = router.decideRoute('s1')
    assert.equal(ok.target, 'cloud')
    assert.ok(Math.abs(ok.remainingUsd - 0.01) < 1e-6)

    // 再花 $0.01 → 本月 $5.00 达上限，强制停留在本地
    cost.record({ kind: 'model', inputTokens: 10, outputTokens: 10, usd: 0.01, recordedAtMs: now })
    const blocked = router.decideRoute('s1')
    assert.equal(blocked.target, 'local')
    assert.equal(blocked.reason, 'monthly-cap-reached')
    assert.equal(router.status().blockedByBudget, 1)
  } finally { t.cleanup(cost) }
})

test('HR4 缺失云端密钥或 CostArbiter 拒批均安全降级本地', () => {
  const noKey = createHybridRouter({
    config: { enabled: true, escalateAfterErrors: 1, monthlyCapUsd: 5, localModel: 'local', cloudModel: 'cloud' },
    hasCloudKey: () => false,
  })
  noKey.recordToolOutcome('s1', false)
  assert.equal(noKey.decideRoute('s1').reason, 'cloud-key-missing')

  const arbiter = createCostArbiter({ lanes: { focus: { capUsd: 0 } } })
  const arbDenied = createHybridRouter({
    config: { enabled: true, escalateAfterErrors: 1, monthlyCapUsd: 5, localModel: 'local', cloudModel: 'cloud' },
    hasCloudKey: () => true,
    arbiter,
  })
  arbDenied.recordToolOutcome('s1', false)
  const d = arbDenied.decideRoute('s1')
  assert.equal(d.target, 'local')
  assert.match(d.reason, /arbiter-denied/)
})
