/**
 * 时钟第三路数据源：`MemoryStore.lonelyFacts` —— 惦记着的事。
 *
 * 这一路与前两路的区别是**不看时间截止**：到期意图看 `fire_at_ms`、停滞任务看
 * `updatedAt`，这里看 `importance` + `last_access_ms`。同一个定时器，读的东西
 * 不一样，说出来的话才不一样。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore, resolveFactMinImportance, DEFAULT_FACT_MIN_IMPORTANCE } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

const DAY = 86_400_000

function open(prefix: string): { store: MemoryStore; cleanup: () => void } {
  const t = makeTmp(prefix)
  const store = MemoryStore.open(t.db())
  return { store, cleanup: () => t.cleanup(store) }
}

function addFact(
  store: MemoryStore,
  opts: { object: string; importance?: number; predicate?: string },
): string {
  return store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: opts.predicate ?? '说过',
    object: opts.object,
    provenance: 'stated',
    confirmationBasis: 'owner-stated',
    origin: 'live',
    ...(opts.importance === undefined ? {} : { importance: opts.importance }),
  })
}

test('L1 重要性高于阈值、且从未被提起 → 命中', () => {
  const { store, cleanup } = open('prts-lonely-l1-')
  try {
    const id = addFact(store, { object: '想去看一次极光', importance: 0.9 })
    const got = store.lonelyFacts({ nowMs: Date.now() })
    assert.equal(got.length, 1)
    assert.equal(got[0]?.factId, id)
    assert.equal(got[0]?.text, '想去看一次极光')
    assert.equal(got[0]?.lastAccessMs, null)
  } finally {
    cleanup()
  }
})

test('L2 重要性只有基线（0.5）→ 不命中：普通旧事不该被念叨', () => {
  const { store, cleanup } = open('prts-lonely-l2-')
  try {
    addFact(store, { object: '今天吃了面' }) // 落 0.5 兜底
    assert.deepEqual(store.lonelyFacts({ nowMs: Date.now() }), [])
  } finally {
    cleanup()
  }
})

test('L3 刚被检索强化过 → 不命中（14 天内提过就闭嘴）', () => {
  const { store, cleanup } = open('prts-lonely-l3-')
  try {
    const id = addFact(store, { object: '答应过要整理参考库', importance: 0.9 })
    const now = Date.now()
    store.reinforceFacts({ factIds: [id], nowMs: now })
    assert.equal(store.lonelyFacts({ nowMs: now }).length, 0, '刚提过的不该再提')

    // 过了 15 天再查，它重新浮出来——冷却不是遗忘。
    assert.equal(store.lonelyFacts({ nowMs: now + 15 * DAY }).length, 1)
  } finally {
    cleanup()
  }
})

test('L4 排序：重要性高的优先，同等重要性时更久没碰的优先', () => {
  const { store, cleanup } = open('prts-lonely-l4-')
  try {
    const now = Date.now()
    const low = addFact(store, { object: '低', predicate: 'p1', importance: 0.7 })
    const hiA = addFact(store, { object: '高A', predicate: 'p2', importance: 0.9 })
    const hiB = addFact(store, { object: '高B', predicate: 'p3', importance: 0.9 })
    // hiA 在 30 天前被碰过，hiB 从未被碰过 → hiB 更「久」
    store.reinforceFacts({ factIds: [hiA], nowMs: now - 30 * DAY })

    const got = store.lonelyFacts({ nowMs: now })
    assert.deepEqual(got.map((g) => g.text), ['高B', '高A', '低'])
  } finally {
    cleanup()
  }
})

test('L5 阈值与条数可调：minImportance 抬高后 0.7 也进不来', () => {
  const { store, cleanup } = open('prts-lonely-l5-')
  try {
    addFact(store, { object: '中等重要', importance: 0.7 })
    const now = Date.now()
    assert.equal(store.lonelyFacts({ nowMs: now, minImportance: 0.75 }).length, 0)
    assert.equal(store.lonelyFacts({ nowMs: now, minImportance: 0.65 }).length, 1)
    assert.equal(store.lonelyFacts({ nowMs: now, limit: 1 }).length, 1)
  } finally {
    cleanup()
  }
})

test('L6 边界：importance 恰好等于阈值也算命中（>= 不是 >）', () => {
  const { store, cleanup } = open('prts-lonely-l6-')
  try {
    addFact(store, { object: '刚好够格', importance: 0.6 })
    assert.equal(store.lonelyFacts({ nowMs: Date.now() }).length, 1)
    assert.equal(store.lonelyFacts({ nowMs: Date.now(), minImportance: 0.61 }).length, 0)
  } finally {
    cleanup()
  }
})

test('L7 阈值解析：默认 0.6，非法值回落默认（与 envNum 同口径）', () => {
  assert.equal(resolveFactMinImportance({}), DEFAULT_FACT_MIN_IMPORTANCE)
  assert.equal(DEFAULT_FACT_MIN_IMPORTANCE, 0.6)
  assert.equal(resolveFactMinImportance({ PRTS_CLOCK_FACT_MIN_IMPORTANCE: '0.75' }), 0.75)
  assert.equal(resolveFactMinImportance({ PRTS_CLOCK_FACT_MIN_IMPORTANCE: '' }), 0.6)
  assert.equal(resolveFactMinImportance({ PRTS_CLOCK_FACT_MIN_IMPORTANCE: '0' }), 0.6, '0 不是合法阈值')
  assert.equal(resolveFactMinImportance({ PRTS_CLOCK_FACT_MIN_IMPORTANCE: '-1' }), 0.6)
  assert.equal(resolveFactMinImportance({ PRTS_CLOCK_FACT_MIN_IMPORTANCE: 'abc' }), 0.6)
})

/**
 * 挂账核查的回归：阈值 0.6 高于生产最高 0.542，`lonelyFacts` 永远返回空。
 * 光看「返回空」分不清「没事可惦记」与「阈值够不着」，所以要有数字。
 */
test('L8 可观测量：有效事实数 / 最高重要性 / 达阈候选数三个数都拿得到', () => {
  const { store, cleanup } = open('prts-lonely-l8-')
  try {
    const now = Date.now()
    addFact(store, { object: '基线旧事', predicate: 'p1' })                      // 0.5
    addFact(store, { object: '弱正向', predicate: 'p2', importance: 0.542 })     // 生产当前最高
    addFact(store, { object: '够格', predicate: 'p3', importance: 0.62 })        // 过阈值

    const stats = store.factImportanceStats({ nowMs: now })
    assert.equal(stats.active, 3)
    assert.equal(stats.maxImportance, 0.62)
    assert.equal(stats.eligible, 1, '只有 ≥0.6 且闲置够久的那条算候选')
    assert.equal(stats.minImportance, DEFAULT_FACT_MIN_IMPORTANCE)

    // 生产形状：没有一条到 0.6 → eligible 0，但 max 能说明差多少。
    const lowOnly = store.factImportanceStats({ nowMs: now, minImportance: 0.7 })
    assert.equal(lowOnly.eligible, 0)
    assert.equal(lowOnly.maxImportance, 0.62)

    // 刚被碰过的事实不算候选（与 lonelyFacts 同口径）。
    store.reinforceFacts({ factIds: [store.lonelyFacts({ nowMs: now })[0]!.factId], nowMs: now })
    assert.equal(store.factImportanceStats({ nowMs: now }).eligible, 0)
    assert.equal(store.factImportanceStats({ nowMs: now + 15 * DAY }).eligible, 1)
  } finally {
    cleanup()
  }
})

test('L8b 空库：max 是 null 而不是 0（「没有事实」与「事实重要性为 0」要分清）', () => {
  const { store, cleanup } = open('prts-lonely-l8b-')
  try {
    const stats = store.factImportanceStats({ nowMs: Date.now() })
    assert.equal(stats.active, 0)
    assert.equal(stats.maxImportance, null)
    assert.equal(stats.eligible, 0)
  } finally {
    cleanup()
  }
})
