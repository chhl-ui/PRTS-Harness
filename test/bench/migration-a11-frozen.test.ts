/**
 * `bench/migration-a11-frozen.json` 冻结守卫单测：锁定 5 backup-restore + 5 component-swap 与 contentSha256。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

type FrozenTask = {
  id: string
  group: 'backup-restore' | 'component-swap'
  title: string
}

type FrozenA11 = {
  schemaVersion: string
  threshold: { total: number; minPass: number; groups: string[] }
  contentSha256: string
  tasks: FrozenTask[]
}

const frozen = JSON.parse(
  readFileSync(new URL('../../bench/migration-a11-frozen.json', import.meta.url), 'utf8'),
) as FrozenA11

test('migration-a11：schemaVersion、10 题双组分布与 contentSha256 锁定', () => {
  assert.equal(frozen.schemaVersion, 'migration-a11-v1')
  assert.equal(frozen.threshold.total, 10)
  assert.equal(frozen.threshold.minPass, 10)
  assert.equal(frozen.tasks.length, 10)

  assert.equal(frozen.tasks.filter((t) => t.group === 'backup-restore').length, 5)
  assert.equal(frozen.tasks.filter((t) => t.group === 'component-swap').length, 5)

  const ids = new Set(frozen.tasks.map((t) => t.id))
  assert.equal(ids.size, 10)

  const actualSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
  assert.equal(actualSha, frozen.contentSha256)
})
