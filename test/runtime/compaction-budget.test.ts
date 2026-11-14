/**
 * 压缩预算：与 `dsh-compaction-basic` 同源，且压缩余量**按窗口比例**（1/16）。
 *
 * 两条历史缺陷，各自有回归：
 * 1. 2026-11-14 上午：PRTS 策略用装配层的 8192/2048，DSH 用 16384/65536 → 131072 档
 *    阈值 104,857 vs 49,152，策略永不判 compact，压缩后记忆回填永不启用。
 * 2. 同日：把 65536 当固定常数照搬到小窗口 → 131072 档压力预算只剩 37.5%，
 *    压缩每 1–2 轮一次、前缀缓存命中率 77% → 9%。改为 `窗口 × 1/16` 后
 *    1M 下仍是 65,536（与上游默认完全一致），131072 下是 8,192（压力预算 81.3%）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_COMPACT_HEADROOM_RATIO, DEFAULT_COMPACT_MAX_TOKENS,
  compactionBudgetWarning, compactionPressureBudget, headroomForWindow, pressureShare,
  resolveCompactionBudget,
} from '../../src/runtime/compaction-budget.ts'
import { decideCompaction } from '../../src/runtime/compaction-policy.ts'

const readUtf8 = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

test('CB1 默认值与两处配置同源：maxTokens=16384、余量=窗口/16，1M 下正好 65,536', () => {
  const budget = resolveCompactionBudget({})
  assert.equal(budget.maxTokens, 16_384)
  assert.equal(budget.headroomRatio, 1 / 16)
  assert.equal(budget.headroomTokens, undefined, '默认不是固定余量，而是按窗口算')
  assert.deepEqual(budget.problems, [])

  // 比例不是拍脑袋：1M × 1/16 必须正好等于上游默认 headroom。
  const plugin = readUtf8('../../node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js')
  const h = plugin.match(/headroomTokens\s*\?\?\s*(\d+)/)
  assert.ok(h !== null, 'dsh-compaction-basic 里找不到 headroomTokens 默认值——上游可能改了默认')
  assert.equal(1_048_576 * DEFAULT_COMPACT_HEADROOM_RATIO, Number(h[1]),
    '比例在 1M 窗口下必须复现上游默认 65,536，否则大窗口行为会被这次改动悄悄改掉')

  // config/prts.yml 必须用同一个比例表达式，且 maxTokens 与常量同值。
  const yml = readUtf8('../../config/prts.yml')
  assert.equal(Number(yml.match(/maxTokens:\s*(\d+)/)?.[1]), DEFAULT_COMPACT_MAX_TOKENS)
  assert.match(yml, /headroomTokens:\s*!!js Math\.floor\(Number\(process\.env\.DSH_CONTEXT_WINDOW \?\? 1000000\) \/ 16\)/,
    'config 的 headroom 表达式必须与 DEFAULT_COMPACT_HEADROOM_RATIO 同源（窗口/16）')
})

test('CB2 余量按窗口缩放；env 可覆盖；非法值回落并报出', () => {
  const budget = resolveCompactionBudget({})
  assert.equal(headroomForWindow(1_048_576, budget), 65_536)
  assert.equal(headroomForWindow(262_144, budget), 16_384)
  assert.equal(headroomForWindow(131_072, budget), 8_192)
  assert.equal(headroomForWindow(8_192, budget), 512)
  assert.equal(headroomForWindow(0, budget), 0, '窗口非法时返回 0，由决定层判 capacity-unknown')

  const ratio = resolveCompactionBudget({ PRTS_COMPACT_HEADROOM_RATIO: '0.125' })
  assert.equal(ratio.headroomRatio, 0.125)
  assert.equal(headroomForWindow(131_072, ratio), 16_384)

  // 显式固定值优先于比例（那是「我知道这个窗口该留多少」的人工判断）。
  const fixed = resolveCompactionBudget({ PRTS_COMPACT_HEADROOM_TOKENS: '65536' })
  assert.equal(fixed.headroomTokens, 65_536)
  assert.equal(headroomForWindow(131_072, fixed), 65_536)

  const bad = resolveCompactionBudget({
    PRTS_COMPACT_MAX_TOKENS: '0',
    PRTS_COMPACT_HEADROOM_RATIO: '2',
    PRTS_COMPACT_HEADROOM_TOKENS: 'abc',
  })
  assert.equal(bad.maxTokens, DEFAULT_COMPACT_MAX_TOKENS)
  assert.equal(bad.headroomRatio, DEFAULT_COMPACT_HEADROOM_RATIO)
  assert.equal(bad.headroomTokens, undefined)
  assert.equal(bad.problems.length, 3)
  assert.match(bad.problems.join('\n'), /PRTS_COMPACT_MAX_TOKENS/)
  assert.match(bad.problems.join('\n'), /PRTS_COMPACT_HEADROOM_RATIO/)
  assert.match(bad.problems.join('\n'), /PRTS_COMPACT_HEADROOM_TOKENS/)
})

test('CB3 131072 档：比例余量把触发线从 49,152 抬到 104,857（66,660 不再触发）', () => {
  const budget = resolveCompactionBudget({})
  assert.equal(compactionPressureBudget(131_072, budget), 106_496)
  const decide = (used: number, headroom: number) => decideCompaction({
    usedTokens: used, contextWindow: 131_072, thresholdRatio: 0.8,
    outputReserve: budget.maxTokens, safetyMargin: headroom, enabled: true,
  }).action

  // 阈值 = min(0.8×131072 = 104,857.6, 压力 106,496) = 104,857.6
  assert.equal(decide(66_660, 8_192), 'skip', '比例余量下，66,660 不该触发压缩')
  assert.equal(decide(104_857, 8_192), 'skip', '还差 0.6 个 token 不算超限（阈值不做取整）')
  assert.equal(decide(104_858, 8_192), 'compact', '越过阈值即触发')
  // 旧行为对照：固定 65,536 余量时 49,152 就触发——这正是「每 1–2 轮一次」的来源。
  assert.equal(decide(66_660, 65_536), 'compact', '固定余量的旧行为必须可复现，证明改动确实改了触发点')
})

test('CB4 262144 档：压力预算 229,376，阈值 209,715', () => {
  const budget = resolveCompactionBudget({})
  assert.equal(compactionPressureBudget(262_144, budget), 229_376)
  const at = (used: number) => decideCompaction({
    usedTokens: used, contextWindow: 262_144, thresholdRatio: 0.8,
    outputReserve: budget.maxTokens, safetyMargin: headroomForWindow(262_144, budget), enabled: true,
  }).action
  assert.equal(at(209_715), 'skip', '阈值是 209,715.2（0.8×262144），209,715 还差一点')
  assert.equal(at(209_716), 'compact')
})

test('CB5 压力预算占比与告警：正常窗口不告警，小窗口/固定大余量才告警', () => {
  const budget = resolveCompactionBudget({})
  assert.ok(Math.abs(pressureShare(1_048_576, budget) - 966_656 / 1_048_576) < 1e-9)
  assert.equal(compactionBudgetWarning(1_048_576, budget), null, '1M 下 92.2%')
  assert.equal(compactionBudgetWarning(262_144, budget), null, '262K 下 87.5%')
  assert.equal(compactionBudgetWarning(131_072, budget), null, '131K 下 81.3%——比例余量要修的就是这里')

  const small = compactionBudgetWarning(32_768, budget)
  assert.ok(small !== null)
  assert.match(small!, /43\.8%/, '输出预留相对窗口过大时必须告警')

  const broken = compactionBudgetWarning(20_000, budget)
  assert.ok(broken !== null)
  assert.match(broken!, /压缩预算无效|只占窗口/, '窗口装不下开销时要明确报出来')

  // 显式固定 65,536 的旧病理仍可复现（也仍有告警兜底）。
  const fixed = resolveCompactionBudget({ PRTS_COMPACT_HEADROOM_TOKENS: '65536' })
  const warn = compactionBudgetWarning(131_072, fixed)
  assert.ok(warn !== null)
  assert.match(warn!, /37\.5%/)
})
