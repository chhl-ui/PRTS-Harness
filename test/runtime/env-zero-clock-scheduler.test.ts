/**
 * env 数值「0 有意义」的四条：`PRTS_CLOCK_MIN_GAP_MS` / `PRTS_CLOCK_DAILY_CAP` /
 * `PRTS_CONSOLIDATE_RULES_MAX` / `PRTS_CONSOLIDATE_FACTS_MAX`（`docs/TODO.md` §L L1—L4）。
 *
 * ## 为什么这四条要单独一组测试
 *
 * 它们的共同病因不是「0 没有语义」，而是「0 走 `envNum` 被静默回落默认」——
 * `start.ts` 的 `envNum` 要求 `> 0`，于是博士配了 0（不节流 / 今天不开口 /
 * 关掉这一路巩固），实际得到的是「按默认开」。症状是**看起来配了、其实没配**。
 *
 * 判据分两层，缺一不可：
 * 1. **解析层**：专用解析函数必须原样返回 0（P 组）——否则消费端永远收不到 0。
 * 2. **消费层**：0 传到组件后必须真的「不生效」，而不是被比较运算算成别的
 *    （`at - last < 0` 恒 false 是天然正确；`dayCount >= 0` 恒 true 也是；
 *    但巩固的两路需要显式短路——`Math.max(1, limit)` 会把 0 偷偷变成 1，
 *    `maxTurns=0` 会让 `stopped='budget'` 触发 500ms 空转）（C 组）。
 *
 * 第二层不能只靠读源码自证：C1/C2 断言「真的投递了两次 / 真的没投递」，
 * C3—C5 断言「游标不动 / 生成器零调用 / 800ms 内不再跑第二轮」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore, type TextGenerator } from '../../src/memory/index.ts'
import {
  attachWakeClock,
  parseDailyCap,
  parseMinGapMs,
  type WakeReason,
} from '../../src/runtime/wake-clock.ts'
import {
  attachMemoryScheduler,
  parseFactsLimit,
  parseRulesMaxTurns,
} from '../../src/runtime/memory-scheduler.ts'
import { makeTmp } from '../support/tmp.ts'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const reason = (id = 'r1'): WakeReason => ({ kind: 'intent', text: '该吃药了', refId: id })

const factGen = (): TextGenerator => ({
  model: 'fake',
  async generate() {
    return JSON.stringify([{ subject: '博士', predicate: '饮品偏好', object: '美式', source_index: 0 }])
  },
})

// ——— P：解析层。0 原样返回；非法值回落默认 ———

test('P1 parseMinGapMs：0＝不节流，负数/非数/空值回落 30 分钟', () => {
  assert.equal(parseMinGapMs('0'), 0, '0 必须是「不节流」而不是回落 30 分钟')
  assert.equal(parseMinGapMs(undefined), 30 * 60_000)
  assert.equal(parseMinGapMs(''), 30 * 60_000)
  assert.equal(parseMinGapMs('   '), 30 * 60_000)
  assert.equal(parseMinGapMs('-1'), 30 * 60_000, '负数不是「关掉」，是配错了')
  assert.equal(parseMinGapMs('abc'), 30 * 60_000)
  assert.equal(parseMinGapMs('1500'), 1500)
})

test('P2 parseDailyCap：0＝今天不开口，负数/小数/非数回落 8', () => {
  assert.equal(parseDailyCap('0'), 0, '0 必须是「今天不开口」而不是回落 8')
  assert.equal(parseDailyCap(undefined), 8)
  assert.equal(parseDailyCap(''), 8)
  assert.equal(parseDailyCap('-1'), 8)
  assert.equal(parseDailyCap('1.5'), 8, '半次开口不成立——小数按非法处理')
  assert.equal(parseDailyCap('abc'), 8)
  assert.equal(parseDailyCap('5'), 5)
})

test('P3 parseRulesMaxTurns：0＝关掉规则巩固这一路，负数/小数/非数回落 500', () => {
  assert.equal(parseRulesMaxTurns('0'), 0, '0 必须是「这一路不跑」而不是回落 500')
  assert.equal(parseRulesMaxTurns(undefined), 500)
  assert.equal(parseRulesMaxTurns(''), 500)
  assert.equal(parseRulesMaxTurns('-1'), 500)
  assert.equal(parseRulesMaxTurns('1.5'), 500)
  assert.equal(parseRulesMaxTurns('abc'), 500)
  assert.equal(parseRulesMaxTurns('20'), 20)
})

test('P4 parseFactsLimit：0＝关掉事实抽取这一路，负数/小数/非数回落 20', () => {
  assert.equal(parseFactsLimit('0'), 0, '0 必须是「这一路不跑」而不是回落 20')
  assert.equal(parseFactsLimit(undefined), 20)
  assert.equal(parseFactsLimit(''), 20)
  assert.equal(parseFactsLimit('-1'), 20)
  assert.equal(parseFactsLimit('1.5'), 20)
  assert.equal(parseFactsLimit('abc'), 20)
  assert.equal(parseFactsLimit('3'), 3)
})

// ——— C：消费层。0 必须在行为上真的「不生效」 ———

test('C1 minGapMs=0：两次相邻 tick 都投递（不节流）', async () => {
  const delivered: WakeReason[] = []
  const clock = attachWakeClock({
    collectDue: () => [reason()],
    deliver: async (r) => { delivered.push(r); return 's1' },
    onFired: () => {},
    minGapMs: 0,
  })
  await clock.tick()
  await clock.tick()
  assert.equal(delivered.length, 2, 'minGapMs=0 时第二次 tick 不该被节流挡住')
  assert.equal(clock.stats().skipped, 0)
})

test('C2 dailyCap=0：一次也不投递，且计入 skipped', async () => {
  const delivered: WakeReason[] = []
  const clock = attachWakeClock({
    collectDue: () => [reason()],
    deliver: async (r) => { delivered.push(r); return 's1' },
    onFired: () => {},
    minGapMs: 0,
    dailyCap: 0,
  })
  await clock.tick()
  await clock.tick()
  assert.equal(delivered.length, 0, 'dailyCap=0 必须完全不开口')
  assert.ok(clock.stats().skipped >= 2, `被上限挡下的 tick 要计数：${JSON.stringify(clock.stats())}`)
})

test('C3 rulesMaxTurns=0：规则巩固整段跳过，游标不前进', async () => {
  const t = makeTmp('prts-zc3-'); const store = MemoryStore.open(t.db())
  try {
    store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: 'Sony A7C2 到货了' })
    const sch = attachMemoryScheduler({ store, rulesMaxTurns: 0, idleMs: 60_000 })
    try {
      await sch.runOnce()
      const st = sch.stats()
      assert.equal(st.rulesTurns, 0, '0 条预算就该一条也不处理')
      assert.equal(store.consolidationCursor(), 0, '游标不得因空跑而前进')
      assert.equal(st.lastError, null)
    } finally { sch.dispose() }
  } finally { t.cleanup(store) }
})

test('C4 factsLimit=0：生成器一次也不被调用，规则巩固照常', async () => {
  const t = makeTmp('prts-zc4-'); const store = MemoryStore.open(t.db())
  try {
    store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: 'Godox V1 闪光灯' })
    let genCalls = 0
    const sch = attachMemoryScheduler({
      store,
      generator: async () => { genCalls++; return factGen() },
      factsLimit: 0,
      idleMs: 60_000,
    })
    try {
      await sch.runOnce()
      const st = sch.stats()
      assert.equal(genCalls, 0, 'factsLimit=0 时连探活都不该发生——这一路是关掉的')
      assert.equal(st.factsTurns, 0)
      assert.equal(st.modelSkips, 0, '关闭不是「模型缺席」，不该记进 modelSkips')
      assert.ok(st.rulesTurns >= 1, '关掉事实抽取不该影响规则巩固')
    } finally { sch.dispose() }
  } finally { t.cleanup(store) }
})

test('C5 两路都关：不因 stopped=budget 排下一轮（无 500ms 空转）', async () => {
  // 未短路时 maxTurns=0 会让 consolidateRules 返回 stopped='budget'，
  // runOnce 末尾 schedule(500) → 800ms 内 runs 从 1 变 2，形成无限空转。
  const t = makeTmp('prts-zc5-'); const store = MemoryStore.open(t.db())
  try {
    store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: 'Tamron 35-150 镜头' })
    const sch = attachMemoryScheduler({ store, rulesMaxTurns: 0, factsLimit: 0, idleMs: 60_000 })
    try {
      await sch.runOnce()
      await sleep(800)
      assert.equal(sch.stats().runs, 1, `两路都关时不该排下一轮：${JSON.stringify(sch.stats())}`)
    } finally { sch.dispose() }
  } finally { t.cleanup(store) }
})
