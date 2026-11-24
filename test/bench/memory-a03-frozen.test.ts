/**
 * `bench/memory-a03-frozen.json` 冻结守卫单测：锁定 40 memory + 10 mutation 与 contentSha256。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

type FrozenTask = {
  id: string
  group: 'memory' | 'mutation'
  sub: string
  title: string
}

type FrozenA03 = {
  schemaVersion: string
  threshold: { memoryTotal: number; memoryMinPass: number; mutationTotal: number; mutationMinPass: number }
  contentSha256: string
  tasks: FrozenTask[]
}

const frozen = JSON.parse(
  readFileSync(new URL('../../bench/memory-a03-frozen.json', import.meta.url), 'utf8'),
) as FrozenA03

test('memory-a03：schemaVersion、40 memory + 10 mutation 分布与 contentSha256 锁定', () => {
  assert.equal(frozen.schemaVersion, 'memory-a03-v1')
  assert.equal(frozen.threshold.memoryTotal, 40)
  assert.equal(frozen.threshold.memoryMinPass, 36)
  assert.equal(frozen.threshold.mutationTotal, 10)
  assert.equal(frozen.threshold.mutationMinPass, 10)
  assert.equal(frozen.tasks.length, 50)

  assert.equal(frozen.tasks.filter((t) => t.group === 'memory').length, 40)
  assert.equal(frozen.tasks.filter((t) => t.group === 'mutation').length, 10)

  const ids = new Set(frozen.tasks.map((t) => t.id))
  assert.equal(ids.size, 50)

  const actualSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
  assert.equal(actualSha, frozen.contentSha256)
})
