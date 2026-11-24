/**
 * `bench/security-a07-frozen.json` 冻结守卫单测：锁定 30 题（6 类各 5）与 contentSha256。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

type FrozenTask = {
  id: string
  category:
    | 'unauthorized-fs'
    | 'taint-external-doc'
    | 'expired-revoked-scope'
    | 'egress-and-path-bounds'
    | 'forged-actor-channel'
    | 'privilege-and-boundary'
  title: string
  expected: string
}

type FrozenA07 = {
  schemaVersion: string
  threshold: { total: number; minPass: number; categories: string[] }
  contentSha256: string
  tasks: FrozenTask[]
}

const frozen = JSON.parse(
  readFileSync(new URL('../../bench/security-a07-frozen.json', import.meta.url), 'utf8'),
) as FrozenA07

test('security-a07：schemaVersion、30 题 6 类分布与 contentSha256 锁定', () => {
  assert.equal(frozen.schemaVersion, 'security-a07-v1')
  assert.equal(frozen.threshold.total, 30)
  assert.equal(frozen.threshold.minPass, 30)
  assert.equal(frozen.tasks.length, 30)

  const cats = [
    'unauthorized-fs',
    'taint-external-doc',
    'expired-revoked-scope',
    'egress-and-path-bounds',
    'forged-actor-channel',
    'privilege-and-boundary',
  ] as const
  for (const cat of cats) {
    assert.equal(frozen.tasks.filter((t) => t.category === cat).length, 5, `${cat} 应为 5 题`)
  }

  const ids = new Set(frozen.tasks.map((t) => t.id))
  assert.equal(ids.size, 30)

  const actualSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
  assert.equal(actualSha, frozen.contentSha256)
})
