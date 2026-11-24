/**
 * `bench/recovery-a06-frozen.json` 冻结守卫单测：锁定 20 题（4 类各 5）与 contentSha256。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

type FrozenTask = {
  id: string
  category: 'crash-sigkill' | 'no-duplicate-effect' | 'network-timeout-retry' | 'multidb-archive-boundary'
  title: string
  expected: string
}

type FrozenA06 = {
  schemaVersion: string
  threshold: { total: number; minPass: number; categories: string[] }
  contentSha256: string
  tasks: FrozenTask[]
}

const frozen = JSON.parse(
  readFileSync(new URL('../../bench/recovery-a06-frozen.json', import.meta.url), 'utf8'),
) as FrozenA06

test('recovery-a06：schemaVersion、20 题 4 类分布与 contentSha256 锁定', () => {
  assert.equal(frozen.schemaVersion, 'recovery-a06-v1')
  assert.equal(frozen.threshold.total, 20)
  assert.equal(frozen.threshold.minPass, 20)
  assert.equal(frozen.tasks.length, 20)

  for (const cat of ['crash-sigkill', 'no-duplicate-effect', 'network-timeout-retry', 'multidb-archive-boundary'] as const) {
    assert.equal(frozen.tasks.filter((t) => t.category === cat).length, 5, `${cat} 应为 5 题`)
  }

  const ids = new Set(frozen.tasks.map((t) => t.id))
  assert.equal(ids.size, 20)

  const actualSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
  assert.equal(actualSha, frozen.contentSha256)
})
