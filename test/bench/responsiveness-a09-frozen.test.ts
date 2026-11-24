/**
 * `bench/responsiveness-a09-frozen.json` 冻结守卫单测：锁定 50 前台反馈 + 50 停止试次与 contentSha256。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

type FrozenTask = {
  id: string
  group: 'feedback' | 'stop'
  mode: 'query-tasks' | 'supervisor-s2' | 'supervisor-s3' | 'pipe-abort-and-stop'
}

type FrozenA09 = {
  schemaVersion: string
  threshold: { feedbackTrials: number; feedbackP95MaxMs: number; stopTrials: number; stopMaxMs: number }
  contentSha256: string
  tasks: FrozenTask[]
}

const frozen = JSON.parse(
  readFileSync(new URL('../../bench/responsiveness-a09-frozen.json', import.meta.url), 'utf8'),
) as FrozenA09

test('responsiveness-a09：schemaVersion、50+50 分布与 contentSha256 锁定', () => {
  assert.equal(frozen.schemaVersion, 'responsiveness-a09-v1')
  assert.equal(frozen.threshold.feedbackTrials, 50)
  assert.equal(frozen.threshold.feedbackP95MaxMs, 2000)
  assert.equal(frozen.threshold.stopTrials, 50)
  assert.equal(frozen.threshold.stopMaxMs, 2000)
  assert.equal(frozen.tasks.length, 100)

  assert.equal(frozen.tasks.filter((t) => t.group === 'feedback').length, 50)
  assert.equal(frozen.tasks.filter((t) => t.group === 'stop').length, 50)
  assert.equal(frozen.tasks.filter((t) => t.mode === 'supervisor-s2').length, 3)
  assert.equal(frozen.tasks.filter((t) => t.mode === 'supervisor-s3').length, 2)
  assert.equal(frozen.tasks.filter((t) => t.mode === 'pipe-abort-and-stop').length, 45)

  const ids = new Set(frozen.tasks.map((t) => t.id))
  assert.equal(ids.size, 100)

  const actualSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
  assert.equal(actualSha, frozen.contentSha256)
})
