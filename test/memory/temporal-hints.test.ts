import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTemporalHints } from '../../src/memory/temporal-hints.ts'

const NOW = Date.UTC(2023, 4, 8, 12, 0) // 2023-05-08 12:00 UTC
const DAY = 86_400_000
const MAY8 = Date.UTC(2023, 4, 8)

test('TH1 相对日期：today / yesterday', () => {
  assert.deepEqual(parseTemporalHints('what did I do today?', NOW), [
    { fromMs: MAY8, toMs: MAY8 + DAY - 1, label: 'today' },
  ])
  assert.deepEqual(parseTemporalHints('what did I do yesterday?', NOW), [
    { fromMs: MAY8 - DAY, toMs: MAY8 - 1, label: 'yesterday' },
  ])
})

test('TH2 N 天/周之前', () => {
  assert.deepEqual(parseTemporalHints('what happened 3 days ago?', NOW), [
    { fromMs: MAY8 - 3 * DAY, toMs: MAY8 - 2 * DAY - 1, label: '3 days ago' },
  ])
  assert.deepEqual(parseTemporalHints('what happened 1 week ago?', NOW), [
    { fromMs: MAY8 - 7 * DAY, toMs: MAY8 - 1, label: '1 week ago' },
  ])
})

test('TH3 last week / last month / last year', () => {
  assert.deepEqual(parseTemporalHints('what did I do last week?', NOW), [
    { fromMs: MAY8 - 7 * DAY, toMs: MAY8 - 1, label: 'last week' },
  ])
  assert.deepEqual(parseTemporalHints('what did I do last month?', NOW), [
    { fromMs: Date.UTC(2023, 3, 1), toMs: Date.UTC(2023, 4, 1) - 1, label: 'last month' },
  ])
  assert.deepEqual(parseTemporalHints('what did I do last year?', NOW), [
    { fromMs: Date.UTC(2022, 0, 1), toMs: Date.UTC(2023, 0, 1) - 1, label: 'last year' },
  ])
})

test('TH4 绝对日期：ISO / 英文日期', () => {
  assert.deepEqual(parseTemporalHints('what did I do on 2023-04-10?', NOW), [
    { fromMs: Date.UTC(2023, 3, 10), toMs: Date.UTC(2023, 3, 11) - 1, label: '2023-04-10' },
  ])
  assert.deepEqual(parseTemporalHints('what did I do on 10 April 2023?', NOW), [
    { fromMs: Date.UTC(2023, 3, 10), toMs: Date.UTC(2023, 3, 11) - 1, label: '10 April 2023' },
  ])
})

test('TH5 in 2023 / in March 2023', () => {
  assert.deepEqual(parseTemporalHints('what did I do in 2023?', NOW), [
    { fromMs: Date.UTC(2023, 0, 1), toMs: Date.UTC(2024, 0, 1) - 1, label: '2023' },
  ])
  assert.deepEqual(parseTemporalHints('what did I do in March 2023?', NOW), [
    { fromMs: Date.UTC(2023, 2, 1), toMs: Date.UTC(2023, 3, 1) - 1, label: 'march 2023' },
  ])
})

test('TH6 没有时间线索返回空数组，不猜', () => {
  assert.deepEqual(parseTemporalHints('what is my favourite coffee?', NOW), [])
  assert.deepEqual(parseTemporalHints('', NOW), [])
})

test('TH7 重复线索去重', () => {
  const hints = parseTemporalHints('yesterday and 1 day ago', NOW)
  assert.equal(hints.length, 1)
  assert.equal(hints[0].label, 'yesterday')
})
