/**
 * 四条「0 有意义」的 env **在装配层的接线**（`docs/TODO.md` §L L1—L4）。
 *
 * ## 为什么解析函数有测试还需要这一组
 *
 * `env-zero-clock-scheduler.test.ts` 的 P 组证明「`parseMinGapMs('0')` 返回 0」，
 * 但它证明不了 `start.ts` 真的调了它——「解析函数已落地，装配层还在 `envNum(...)`」
 * 这一种半成品状态下，0 照样被静默回落成默认值，博士「配了却等于没配」的症状
 * 一模一样。所以这里对装配层做文本级钉死（与 `env-zero-registry.test.ts` 的 G2
 * 同一手法：读源码文本本身就是判据的一部分）。
 *
 * 三条：
 * - W1 `start.ts` 四条都走专用解析函数，且名字不再出现在 `envNum` 调用点；
 * - W2 登记表对这四条的判定是 `means-off` + 有 `resolver` + 在 `MANUAL_NUMERIC_ENV`；
 * - W3「手写名单不在 `envNum` 调用点」这条不变式真的会红（合成输入喂进去）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ENV_NUMERIC_REGISTRY,
  MANUAL_NUMERIC_ENV,
  findManualListViolations,
  scanEnvNumCalls,
  type EnvNumericRegistration,
} from '../../src/runtime/env-registry.ts'

const ROOT = join(import.meta.dirname, '..', '..')
const START = [
  readFileSync(join(ROOT, 'src', 'runtime', 'start.ts'), 'utf8'),
  readFileSync(join(ROOT, 'src', 'runtime', 'boot', 'memory-runtime.ts'), 'utf8'),
  readFileSync(join(ROOT, 'src', 'runtime', 'boot', 'wake-clock-wiring.ts'), 'utf8'),
].join('\n')

/** 四条迁移项的单一清单：env 名 / 解析函数 / 解析函数所在文件。 */
const MIGRATED: readonly { name: string; parse: string; file: string }[] = [
  { name: 'PRTS_CLOCK_MIN_GAP_MS', parse: 'parseMinGapMs', file: 'wake-clock.ts' },
  { name: 'PRTS_CLOCK_DAILY_CAP', parse: 'parseDailyCap', file: 'wake-clock.ts' },
  { name: 'PRTS_CONSOLIDATE_RULES_MAX', parse: 'parseRulesMaxTurns', file: 'memory-scheduler.ts' },
  { name: 'PRTS_CONSOLIDATE_FACTS_MAX', parse: 'parseFactsLimit', file: 'memory-scheduler.ts' },
]

test('W1 装配层：四条都由专用解析函数读取，且不再出现在 envNum 调用点', () => {
  const calls = scanEnvNumCalls(START)
  const scanned = new Set(calls.map((c) => c.name))
  for (const m of MIGRATED) {
    // 允许换行/多空格：钉的是「解析函数吃的是这个 env」，不是某一种排版。
    const wiring = new RegExp(`${m.parse}\\(\\s*process\\.env\\.${m.name}\\s*\\)`)
    assert.match(START, wiring,
      `${m.name} 没有接到 ${m.parse}(process.env.${m.name})——0 还会被 envNum 吃掉`)
    assert.equal(scanned.has(m.name), false,
      `${m.name} 仍是 envNum('${m.name}', ...) 调用点：envNum 要求 >0，0 会被静默回落`)
  }
})

test('W2 登记表：四条判 means-off、带 resolver、在 MANUAL_NUMERIC_ENV 里', () => {
  for (const m of MIGRATED) {
    const entry = ENV_NUMERIC_REGISTRY.find((e) => e.name === m.name)
    assert.ok(entry !== undefined, `登记表缺 ${m.name}——未登记的解析点等于没有语义交代`)
    assert.equal(entry.source, 'manual', `${m.name} 已不走 envNum，source 应为 manual`)
    assert.equal(entry.zero, 'means-off', `${m.name} 的 0 是合法取值，判 invalid 等于把缺陷写进表里`)
    assert.equal(entry.resolver, `src/runtime/${m.file}:${m.parse}`,
      `${m.name} 的 resolver 指错了位置（d 项断言靠它指路）`)
    assert.ok(MANUAL_NUMERIC_ENV.includes(m.name),
      `${m.name} 没进 MANUAL_NUMERIC_ENV——手写解析点名单会漏掉它`)
  }
})

test('W3 不变式：手写名单项不得仍在 envNum 调用点，且这条判定真的会红', () => {
  const scanned = [...new Set(scanEnvNumCalls(START).map((c) => c.name))]
  // 正向：当前状态满足不变式（否则就是「解析函数落地了、接线没迁完」）。
  assert.deepEqual(findManualListViolations(MANUAL_NUMERIC_ENV, ENV_NUMERIC_REGISTRY, scanned), [])

  // 反向：合成一条「名单里有、envNum 还在调」的输入，必须点名报红——
  // 否则这条不变式只是注释里的一句话。
  const synthetic: EnvNumericRegistration[] = [
    { name: 'PRTS_SYNTHETIC_MANUAL', source: 'manual', zero: 'means-off', reason: '合成输入', resolver: 'src/x.ts:parseX' },
  ]
  const violations = findManualListViolations(
    ['PRTS_SYNTHETIC_MANUAL'],
    synthetic,
    ['PRTS_SYNTHETIC_MANUAL'],
  )
  assert.equal(violations.length, 1, `合成输入没被判红：${JSON.stringify(violations)}`)
  assert.match(violations[0]!, /PRTS_SYNTHETIC_MANUAL/)
  assert.match(violations[0]!, /envNum/, `违规消息没说清「接线没迁完」：${violations[0]}`)
})
