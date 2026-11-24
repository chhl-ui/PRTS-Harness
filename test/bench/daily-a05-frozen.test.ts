/**
 * `bench/daily-a05-frozen.json` 冻结守卫单测：锁定 12 题（6 xlsx + 6 docx）与 contentSha256。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

type FrozenTask = {
  id: string
  format: 'xlsx' | 'docx'
  outputFile: string
  title: string
  prompt: string
  checks: Record<string, unknown>
}

type FrozenA05 = {
  schemaVersion: string
  threshold: { total: number; minPass: number; formats: string[] }
  contentSha256: string
  tasks: FrozenTask[]
}

const frozen = JSON.parse(
  readFileSync(new URL('../../bench/daily-a05-frozen.json', import.meta.url), 'utf8'),
) as FrozenA05

test('daily-a05：schemaVersion、12 题双格式分布与 contentSha256 锁定', () => {
  assert.equal(frozen.schemaVersion, 'daily-a05-v1')
  assert.equal(frozen.threshold.total, 12)
  assert.equal(frozen.threshold.minPass, 11)
  assert.equal(frozen.tasks.length, 12)

  const xlsxCount = frozen.tasks.filter((t) => t.format === 'xlsx').length
  const docxCount = frozen.tasks.filter((t) => t.format === 'docx').length
  assert.equal(xlsxCount, 6)
  assert.equal(docxCount, 6)

  const ids = new Set(frozen.tasks.map((t) => t.id))
  assert.equal(ids.size, 12)

  const actualSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
  assert.equal(actualSha, frozen.contentSha256)
})
