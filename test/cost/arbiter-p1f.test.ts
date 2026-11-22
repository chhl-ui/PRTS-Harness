/**
 * P1-f / ADR-22 五路预算分桶与焦点保留仲裁器测试（CA1–CA3）：
 *
 * - CA1：五路通道独立预算上限与并发租赁限制（幂等 release、不互相误杀）；
 * - CA2：focusReserveUsd 焦点通道安全余量保留（低余量时仅放行 focus，拒批后台四路）；
 * - CA3：全局冻结额度超限保护（连同 focus 在内全部拒绝）与环境变量解析容错。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  ALL_ARBITER_LANES,
  createCostArbiter,
  openCostStore,
  resolveArbiterConfigFromEnv,
  type CostStore,
} from '../../src/cost/index.ts'
import { makeTmp } from '../support/tmp.ts'

const tmps: ReturnType<typeof makeTmp>[] = []
const stores: CostStore[] = []

after(() => {
  for (const s of stores) {
    try { s.close() } catch { /* ignore */ }
  }
  for (const t of tmps) t.cleanup()
})

function openTempCost(prefix: string): CostStore {
  const t = makeTmp(prefix)
  tmps.push(t)
  const store = openCostStore(join(t.dir, 'cost.sqlite'))
  stores.push(store)
  return store
}

test('CA1: 五路分桶独立花销上限与并发上限，release 幂等且不连累其余通道', () => {
  assert.equal(ALL_ARBITER_LANES.length, 5)
  const arbiter = createCostArbiter({
    lanes: {
      'background-task': { capUsd: 0.50, maxConcurrent: 1 },
      'cognitive-compile': { capUsd: 0.20, maxConcurrent: 2 },
      'shadow-replay': { capUsd: 0 },
    },
  })

  // capUsd=0 视为明确禁用
  const shadow = arbiter.acquire('shadow-replay')
  assert.equal(shadow.ok, false)
  if (!shadow.ok) assert.equal(shadow.reason, 'lane-cap')

  // 并发限制 1：第 1 次借出后第 2 次必须被 concurrency-limit 拒绝
  const bg1 = arbiter.acquire('background-task')
  assert.equal(bg1.ok, true)
  const bg2 = arbiter.acquire('background-task')
  assert.equal(bg2.ok, false)
  if (!bg2.ok) assert.equal(bg2.reason, 'concurrency-limit')

  // 释放两次（验证幂等）并记账 0.50 USD（达到分桶上限）
  if (bg1.ok) {
    bg1.recordUsd(0.50)
    bg1.release()
    bg1.release()
  }
  assert.equal(arbiter.snapshot()['background-task'].active, 0)

  const bg3 = arbiter.acquire('background-task')
  assert.equal(bg3.ok, false)
  if (!bg3.ok) assert.equal(bg3.reason, 'lane-cap')

  // 其余通道完全不受 background-task 满额影响
  const focus = arbiter.acquire('focus')
  assert.equal(focus.ok, true)
  if (focus.ok) focus.release()
  const comp = arbiter.acquire('cognitive-compile')
  assert.equal(comp.ok, true)
  if (comp.ok) comp.release()
})

test('CA2: focusReserveUsd 在全局余量见底时保护 focus，拦截其余四条后台路', () => {
  const cost = openTempCost('prts-p1f-ca2-')
  // 已花费 0.80 USD，上限 1.00 USD，剩余 0.20 <= reserve 0.25
  cost.record({ kind: 'model', inputTokens: 1000, outputTokens: 200, usd: 0.80 })

  const arbiter = createCostArbiter({
    cost,
    globalCap: { capUsd: 1.00 },
    focusReserveUsd: 0.25,
  })

  for (const bgLane of ['background-task', 'cognitive-compile', 'shadow-replay', 'proactive-wake'] as const) {
    const res = arbiter.check(bgLane)
    assert.equal(res.ok, false, `${bgLane} 应在进入 focusReserveUsd 保留区后被拒`)
    if (!res.ok) assert.equal(res.reason, 'focus-reserve')
  }

  const focusRes = arbiter.acquire('focus')
  assert.equal(focusRes.ok, true, 'focus 通道应可使用预留安全余量')
  if (focusRes.ok) focusRes.release()
})

test('CA3: globalCap 超限全通道拒批 & resolveArbiterConfigFromEnv 解析与坏值忽略', () => {
  const cost = openTempCost('prts-p1f-ca3-')
  cost.record({ kind: 'model', inputTokens: 1000, outputTokens: 500, usd: 0.60 })

  const envCfg = resolveArbiterConfigFromEnv({
    PRTS_FOCUS_RESERVE_USD: '0.1',
    PRTS_LANE_CAP_FOCUS: '0.9',
    PRTS_LANE_CAP_BG_TASK: 'not-a-number',
    PRTS_LANE_CAP_COMPILE: '-3',
    PRTS_LANE_CAP_PROACTIVE: '0.25',
  })
  assert.equal(envCfg.focusReserveUsd, 0.1)
  assert.equal(envCfg.lanes?.focus?.capUsd, 0.9)
  assert.equal(envCfg.lanes?.['background-task'], undefined)
  assert.equal(envCfg.lanes?.['cognitive-compile'], undefined)
  assert.equal(envCfg.lanes?.['proactive-wake']?.capUsd, 0.25)

  const arbiter = createCostArbiter({
    cost,
    globalCap: { capUsd: 0.50 },
    ...envCfg,
  })
  for (const lane of ALL_ARBITER_LANES) {
    const res = arbiter.check(lane)
    assert.equal(res.ok, false)
    if (!res.ok) assert.equal(res.reason, 'global-cap')
  }
})
