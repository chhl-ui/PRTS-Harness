/**
 * `bench/research-a04-frozen.json` 冻结守卫单测：锁定双科研场景各 5 题 + 3 道负向盲验题与 contentSha256。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

type FrozenProblem = {
  id: string
  scenario: string
  title: string
  unit: string
  referenceSource: string
  problemSpec: string
  tolerance: number
  expected: Record<string, number>
}

type FrozenNegative = {
  id: string
  baseProblemId: string
  faultKind: string
  corruptedArtifact: Record<string, number>
}

type FrozenA04 = {
  schemaVersion: string
  threshold: {
    positiveTotal: number
    positiveMinPass: number
    negativeTotal: number
    negativeMinCaught: number
    scenarios: string[]
  }
  contentSha256: string
  problems: FrozenProblem[]
  negativeCases: FrozenNegative[]
}

const frozen = JSON.parse(
  readFileSync(new URL('../../bench/research-a04-frozen.json', import.meta.url), 'utf8'),
) as FrozenA04

test('research-a04：schemaVersion、双科研场景各 5 题、3 负向盲验题与 contentSha256 锁定', () => {
  assert.equal(frozen.schemaVersion, 'research-a04-v1')
  assert.equal(frozen.problems.length, 10)
  assert.equal(frozen.negativeCases.length, 3)

  const optics = frozen.problems.filter((p) => p.scenario === 'optics-simulation')
  const stats = frozen.problems.filter((p) => p.scenario === 'statistical-numerical-analysis')
  assert.equal(optics.length, 5)
  assert.equal(stats.length, 5)

  for (const p of frozen.problems) {
    assert.ok(p.unit.length > 0)
    assert.ok(p.referenceSource.length > 0)
    assert.ok(p.tolerance > 0)
    assert.ok(Object.keys(p.expected).length >= 1)
  }

  const actualSha = createHash('sha256')
    .update(JSON.stringify({ problems: frozen.problems, negativeCases: frozen.negativeCases }))
    .digest('hex')
  assert.equal(actualSha, frozen.contentSha256)
})
