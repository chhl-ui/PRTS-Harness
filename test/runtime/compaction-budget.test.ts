/**
 * 压缩预算必须与 `dsh-compaction-basic` 同源（2026-11-14 只读核验的回归）。
 *
 * 缺陷原样：PRTS 策略层用 8192/2048 算阈值，DSH 实际用 16384/65536 算；
 * 1M 窗口下两者恰好一致，窗口一小就分叉——131072 档 PRTS 阈值 104,857、
 * DSH 阈值 49,152。于是「PRTS 说没超、DSH 已压 19 次」，而 PRTS 的结论还控制
 * 压缩后记忆回填的开关（`compactPressure`），回填永不启用。
 *
 * 这组用例把三件事钉住：默认值与 DSH 配置一致、真实窗口下的判定与 DSH 一致、
 * 预算过小时有可见告警。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_COMPACT_HEADROOM_TOKENS, DEFAULT_COMPACT_MAX_TOKENS,
  compactionBudgetWarning, compactionPressureBudget, pressureShare, resolveCompactionBudget,
} from '../../src/runtime/compaction-budget.ts'
import { decideCompaction } from '../../src/runtime/compaction-policy.ts'

const readUtf8 = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

test('CB1 默认值与 DSH 同源：maxTokens=16384、headroom=65536，且 config 里的 maxTokens 不被改漂', () => {
  const budget = resolveCompactionBudget({})
  assert.equal(budget.maxTokens, 16_384)
  assert.equal(budget.headroomTokens, 65_536)
  assert.deepEqual(budget.problems, [])

  // 源文件守卫：config/prts.yml 的 llm-deepseek.maxTokens 必须与常量同值。
  const yml = readUtf8('../../config/prts.yml')
  const m = yml.match(/maxTokens:\s*(\d+)/)
  assert.ok(m !== null, 'config/prts.yml 里找不到 maxTokens——守卫失去锚点')
  assert.equal(Number(m[1]), DEFAULT_COMPACT_MAX_TOKENS,
    'config 的 maxTokens 与压缩预算常量不一致：DSH 的 reservedCompletionTokens 会与 PRTS 策略再次分叉')

  // 上游默认 headroom 也必须是 65536：常量照抄错了，两套数又会对不上。
  const plugin = readUtf8('../../node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js')
  const h = plugin.match(/headroomTokens\s*\?\?\s*(\d+)/)
  assert.ok(h !== null, 'dsh-compaction-basic 里找不到 headroomTokens 默认值——上游可能改了默认')
  assert.equal(Number(h[1]), DEFAULT_COMPACT_HEADROOM_TOKENS,
    '本仓 headroom 常量与上游默认不一致')
})

test('CB2 环境变量可覆盖；非法值回落默认并报出来（不静默失效）', () => {
  const over = resolveCompactionBudget({ PRTS_COMPACT_MAX_TOKENS: '4096', PRTS_COMPACT_HEADROOM_TOKENS: '32768' })
  assert.equal(over.maxTokens, 4096)
  assert.equal(over.headroomTokens, 32768)
  assert.deepEqual(over.problems, [])

  const bad = resolveCompactionBudget({ PRTS_COMPACT_MAX_TOKENS: '0', PRTS_COMPACT_HEADROOM_TOKENS: 'abc' })
  assert.equal(bad.maxTokens, DEFAULT_COMPACT_MAX_TOKENS, '0 不是合法预留——否则生成阶段会溢出')
  assert.equal(bad.headroomTokens, DEFAULT_COMPACT_HEADROOM_TOKENS)
  assert.equal(bad.problems.length, 2)
  assert.match(bad.problems[0]!, /PRTS_COMPACT_MAX_TOKENS/)
  assert.match(bad.problems[1]!, /PRTS_COMPACT_HEADROOM_TOKENS/)
})

test('CB3 真实窗口下的判定与 DSH 一致（131072 档：66,660 已用 → compact）', () => {
  const budget = resolveCompactionBudget({})
  const decision = decideCompaction({
    usedTokens: 66_660,
    contextWindow: 131_072,
    thresholdRatio: 0.8,
    outputReserve: budget.maxTokens,
    safetyMargin: budget.headroomTokens,
    enabled: true,
  })
  // 旧算法（8192/2048）在同一个 usedTokens 下会判 skip——这正是缺陷本体。
  const old = decideCompaction({
    usedTokens: 66_660,
    contextWindow: 131_072,
    thresholdRatio: 0.8,
    outputReserve: 8_192,
    safetyMargin: 2_048,
    enabled: true,
  })
  assert.equal(decision.action, 'compact', '统一预算后，66,660 在 131072 窗口应判超限')
  assert.equal(old.action, 'skip', '旧算法的对照：同一时刻它判「没超」，与 DSH 相反')
})

test('CB4 262144 档：150,000 未超、185,000 超限（压力预算 180,224）', () => {
  const budget = resolveCompactionBudget({})
  const at = (used: number) => decideCompaction({
    usedTokens: used, contextWindow: 262_144, thresholdRatio: 0.8,
    outputReserve: budget.maxTokens, safetyMargin: budget.headroomTokens, enabled: true,
  }).action
  assert.equal(compactionPressureBudget(262_144, budget), 180_224)
  assert.equal(at(150_000), 'skip')
  assert.equal(at(185_000), 'compact')
})

test('CB5 压力预算占比与告警：131072 档必告警（37.5%），1M 档不告警', () => {
  const budget = resolveCompactionBudget({})
  assert.ok(Math.abs(pressureShare(131_072, budget) - 49_152 / 131_072) < 1e-9)
  const small = compactionBudgetWarning(131_072, budget)
  assert.ok(small !== null)
  assert.match(small!, /37\.5%/)
  assert.match(small!, /PRTS_COMPACT_HEADROOM_TOKENS/)

  const large = compactionBudgetWarning(1_048_576, budget)
  assert.equal(large, null, '1M 窗口下预算是 91.4% 窗口，不该告警')

  // 窗口连预留都装不下：DSH 会抛错，必须先说出来。
  const broken = compactionBudgetWarning(70_000, budget)
  assert.ok(broken !== null)
  assert.match(broken!, /压缩预算无效/)
})

test('CB6 覆盖到安全区间后不再告警（32768 的 headroom 在 262144 窗口下占 68.8%）', () => {
  const budget = resolveCompactionBudget({ PRTS_COMPACT_HEADROOM_TOKENS: '32768' })
  assert.equal(compactionBudgetWarning(262_144, budget), null)
  const d = decideCompaction({
    usedTokens: 200_000, contextWindow: 262_144, thresholdRatio: 0.8,
    outputReserve: budget.maxTokens, safetyMargin: budget.headroomTokens, enabled: true,
  })
  assert.equal(d.action, 'skip', '阈值 min(0.8×窗口=209715, 压力 212,992) = 209,715，200k 未超')
})
