/**
 * 情绪峰值采样（E）：让「情绪决定事实有多重」这条链路真的能触发。
 *
 * 背景（2026-11-14 实测）：`importance = 0.5 + 0.35 × valence`，而写入时读的是
 * `emotion.get().valence`——**读时按 3 小时半衰期衰减后的当前值**
 * （`emotion/store.ts:123` 的 `factor = 0.5^(elapsed/halfLifeMs)`）。
 * 事实巩固由空闲调度触发，等它跑起来，+0.5 的「欣慰」早已衰减到残值：
 * 生产 59 条事实最高 importance = 0.542，反推采样时 valence ≈ 0.12，
 * 而 `lonelyFacts` 的门槛是 0.6（`DEFAULT_FACT_MIN_IMPORTANCE`）——整条
 * 「惦记」路径在生产上从不触发。
 *
 * 修法不是降阈值（实测 0.55 也不够：max=0.542），而是**取事件窗口内的峰值**：
 * 人脑是在编码时给记忆打情绪标签，不是回忆时重算余温。这里钉住这条语义。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { EmotionStore } from '../../src/emotion/index.ts'
import type { EmotionActor } from '../../src/emotion/index.ts'
import { importanceFromValence } from '../../src/memory/lifecycle.ts'
import { DEFAULT_FACT_MIN_IMPORTANCE } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

const owner: EmotionActor = { kind: 'owner' }
const HOUR = 3_600_000

function open(): { store: EmotionStore; tmp: ReturnType<typeof makeTmp> } {
  const tmp = makeTmp('prts-emotion-peak-')
  return { store: EmotionStore.open(join(tmp.dir, 'emotion.sqlite')), tmp }
}

test('PV1 窗口内多条事件取最大 valence（不是最后一条、也不是当前投影）', () => {
  const { store, tmp } = open()
  try {
    const now = Date.now()
    store.update(owner, { valence: 0.5, arousal: 0.4, label: '欣慰', reason: 'r', atMs: now - 4 * HOUR })
    store.update(owner, { valence: -0.3, arousal: 0.4, label: '受挫', reason: 'r', atMs: now - HOUR })
    // 当前投影是 -0.3 且已衰减；峰值必须是 0.5
    assert.equal(store.peakValenceSince(now - 6 * HOUR), 0.5)
  } finally {
    store.close()
    tmp.cleanup()
  }
})

test('PV2 窗口外的事件不计（峰值只看指定时间窗）', () => {
  const { store, tmp } = open()
  try {
    const now = Date.now()
    store.update(owner, { valence: 0.9, arousal: 0.5, label: '很久以前', reason: 'r', atMs: now - 20 * HOUR })
    assert.equal(store.peakValenceSince(now - 6 * HOUR), undefined, '20 小时前的峰值不属于 6 小时窗口')
    assert.equal(store.peakValenceSince(now - 24 * HOUR), 0.9, '放宽窗口后同一个峰值必须出现')
  } finally {
    store.close()
    tmp.cleanup()
  }
})

test('PV3 空库返回 undefined（不编一个 0 当情绪）', () => {
  const { store, tmp } = open()
  try {
    assert.equal(store.peakValenceSince(Date.now() - 6 * HOUR), undefined)
  } finally {
    store.close()
    tmp.cleanup()
  }
})

test('PV4 算术契约：峰值 0.5 能越过 0.6 门槛，残值 0.12 越不过——这就是必须取峰值的理由', () => {
  // 生产实测 max importance = 0.542 → 采样时 valence ≈ 0.12。
  assert.ok(
    importanceFromValence(0.5) >= DEFAULT_FACT_MIN_IMPORTANCE,
    '正向峰值（欣慰 +0.5）折算后必须够得着惦记门槛',
  )
  assert.ok(
    importanceFromValence(0.12) < DEFAULT_FACT_MIN_IMPORTANCE,
    '衰减残值（0.12）折算是 0.542 < 0.6——正是「惦记」路径从不触发的机械原因',
  )
  // 负向峰值不能把事实压成 0：clamp 下界由 lifecycle 保证
  assert.ok(importanceFromValence(-1) >= 0, '负效价不得产生负重要性')
})

test('PV5 上界 untilMs：晚于 turn 发生时刻的情绪事件不得逆向污染更早的事实', () => {
  const { store, tmp } = open()
  try {
    const t0 = 1_700_000_000_000
    // t0 时刻没有情绪；4 小时后（t0 + 4h）发生一次正向「欣慰 +0.5」
    store.update(owner, { valence: 0.5, arousal: 0.4, label: '欣慰', reason: 'later', atMs: t0 + 4 * HOUR })
    // 查 [t0 - 6h, t0 + 60s]（t0 那条 turn 的编码窗口）：不应命中 4 小时后的情绪
    assert.equal(
      store.peakValenceSince(t0 - 6 * HOUR, t0 + 60_000),
      undefined,
      '晚于 turn 的正向情绪不得逆向污染早期事实',
    )
    // 查 [t0 - 2h, t0 + 5h]（涵盖 t0 + 4h 那条 turn 的编码窗口）：应命中 0.5
    assert.equal(store.peakValenceSince(t0 - 2 * HOUR, t0 + 5 * HOUR), 0.5)
  } finally {
    store.close()
    tmp.cleanup()
  }
})
