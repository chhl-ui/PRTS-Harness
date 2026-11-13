/**
 * `PRTS_CLOCK_STALE_HOURS` 的解析语义（CS1—CS6）。
 *
 * ## 为什么单独测这个
 *
 * `docs/TODO.md` §G2 ① 记着一条实测缺陷：`PRTS_CLOCK_STALE_HOURS=0` **表达不出来**——
 * `start.ts` 的 `envNum` 要求 `raw > 0`，传 0 会被静默回落成默认 2h。用户以为关掉了
 * 「停滞任务」这路数据源，实际仍在按 2 小时判定。
 *
 * ## 为什么不能只是「允许 0」
 *
 * 光把 `raw > 0` 改成 `raw >= 0` 会**把语义改反**：现在消费端是
 * `if (nowMs - task.updatedAt < clockStaleMs) continue`，`staleMs = 0` 时该比较恒为
 * false，于是**每一个** blocked/verifying 任务都会被当成「停滞」进候选——比不配还糟。
 * 所以 0 必须被显式定义为「关闭这路数据源」，由解析函数返回 0、由消费端据此跳过，
 * 而不是让比较运算自己「算」出一个语义。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createDueCollector, resolveClockStaleMs,
  type ClockDueSources, type StaleTaskLike,
} from '../../src/runtime/wake-clock.ts'

const HOUR = 3_600_000

test('CS1: 未设置时用默认 2 小时', () => {
  assert.equal(resolveClockStaleMs(undefined), 2 * HOUR)
})

test('CS2: 空串按未设置处理（不能用 Number("") === 0 的巧合）', () => {
  assert.equal(resolveClockStaleMs(''), 2 * HOUR)
  assert.equal(resolveClockStaleMs('   '), 2 * HOUR)
})

test('CS3: 0 是合法值，表示关闭这路数据源（不是回落默认）', () => {
  assert.equal(resolveClockStaleMs('0'), 0, '0 必须原样返回——回落成 2h 会让「关闭」静默失效')
})

test('CS4: 正数小时数原样换算', () => {
  assert.equal(resolveClockStaleMs('1'), 1 * HOUR)
  assert.equal(resolveClockStaleMs('0.5'), 0.5 * HOUR)
  assert.equal(resolveClockStaleMs('48'), 48 * HOUR)
})

test('CS5: 负数/非数字回落默认，不静默变成 0', () => {
  assert.equal(resolveClockStaleMs('-1'), 2 * HOUR)
  assert.equal(resolveClockStaleMs('abc'), 2 * HOUR)
  assert.equal(resolveClockStaleMs('NaN'), 2 * HOUR)
  assert.equal(resolveClockStaleMs('Infinity'), 2 * HOUR)
})

test('CS6: 极小正值不被 floor 成 0（否则「配了 1 秒」会变成「关闭」）', () => {
  const ms = resolveClockStaleMs('0.0001')
  assert.ok(ms > 0, `正数不得被压成 0（会意外关闭数据源），实际 ${ms}`)
})

// —— 消费端：0 必须**关掉这一路**，而不是让比较运算算出「全部停滞」。
//
// 这两条断言的是行为，不是源码文本：`createDueCollector` 就是 `start.ts` 里
// `collectDue` 的真实实现，`clockStaleMs` 走的就是 `resolveClockStaleMs`。

const NOW = 1_760_000_000_000

const staleTask = (id: string, phase: 'blocked' | 'verifying', updatedAt: number): StaleTaskLike =>
  ({ id, phase, title: id, updatedAt })

const sources = (over: Partial<ClockDueSources>): ClockDueSources => ({
  dueIntents: () => [],
  tasks: () => [],
  clockStaleMs: resolveClockStaleMs(undefined),
  ...over,
})

test('CS7: staleMs=0 时停滞的 blocked/verifying 任务不进候选（0 = 关闭这路数据源）', () => {
  const collect = createDueCollector(sources({
    clockStaleMs: resolveClockStaleMs('0'),
    tasks: () => [
      staleTask('t-blocked', 'blocked', NOW - 48 * HOUR),
      staleTask('t-verifying', 'verifying', NOW - 48 * HOUR),
    ],
  }))
  assert.deepEqual(collect(NOW), [], '0 是「关掉」，不是「所有任务都算停滞」')
})

test('CS8: staleMs=0 只关停停滞这路，到期 intent 照常进（不是把整个时钟关了）', () => {
  const collect = createDueCollector(sources({
    clockStaleMs: resolveClockStaleMs('0'),
    tasks: () => [staleTask('t-blocked', 'blocked', NOW - 48 * HOUR)],
    dueIntents: () => [{ intentId: 'i-1', fireAtMs: NOW - 60_000, action: '给博士倒杯水' }],
  }))
  const due = collect(NOW)
  assert.equal(due.length, 1, `只应有到期意图这一条，实际 ${JSON.stringify(due)}`)
  assert.equal(due[0]?.kind, 'intent')
  assert.equal(due[0]?.refId, 'i-1')
})

test('CS9: 非 0 阈值下停滞任务照常进（证明 CS7 的绿不是「怎么配都不进」）', () => {
  const collect = createDueCollector(sources({
    clockStaleMs: resolveClockStaleMs('2'),
    tasks: () => [
      staleTask('t-fresh', 'blocked', NOW - 30 * 60_000),
      staleTask('t-old', 'verifying', NOW - 3 * HOUR),
    ],
  }))
  const due = collect(NOW)
  assert.equal(due.length, 1, `只有超过阈值的那条该进，实际 ${JSON.stringify(due)}`)
  assert.equal(due[0]?.kind, 'stale-task')
  assert.equal(due[0]?.refId, 't-old')
  assert.match(String(due[0]?.text), /等你验收/)
})
