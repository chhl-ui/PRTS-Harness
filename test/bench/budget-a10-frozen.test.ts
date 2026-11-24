/**
 * `bench/budget-a10-frozen.json` 冻结守卫单测：锁定 20 题（10 within + 10 over）与 contentSha256。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

type FrozenTask = {
  id: string
  group: 'within' | 'over'
  title: string
  frozenBudget: Record<string, number>
  expected: string
}

type FrozenA10 = {
  schemaVersion: string
  threshold: { withinTotal: number; withinMinPass: number; overTotal: number; overMinPass: number }
  contentSha256: string
  tasks: FrozenTask[]
}

const frozen = JSON.parse(
  readFileSync(new URL('../../bench/budget-a10-frozen.json', import.meta.url), 'utf8'),
) as FrozenA10

test('budget-a10：schemaVersion、10 within + 10 over 分布与 contentSha256 锁定', () => {
  assert.equal(frozen.schemaVersion, 'budget-a10-v1')
  assert.equal(frozen.threshold.withinTotal, 10)
  assert.equal(frozen.threshold.withinMinPass, 9)
  assert.equal(frozen.threshold.overTotal, 10)
  assert.equal(frozen.threshold.overMinPass, 10)
  assert.equal(frozen.tasks.length, 20)

  assert.equal(frozen.tasks.filter((t) => t.group === 'within').length, 10)
  assert.equal(frozen.tasks.filter((t) => t.group === 'over').length, 10)

  const ids = new Set(frozen.tasks.map((t) => t.id))
  assert.equal(ids.size, 20)

  const actualSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
  assert.equal(actualSha, frozen.contentSha256)
})
