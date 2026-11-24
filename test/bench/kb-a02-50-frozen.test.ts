/**
 * `bench/kb-a02-50-frozen.json` 冻结守卫单测：锁定 40 可答 + 10 诱导、3 篇论文分布与 contentSha256。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

type FrozenQuestion = {
  id: string
  paper: string | null
  kind: 'answerable' | 'inducement'
  question: string
  quote?: string
  key?: string
  page?: number
  absent?: string[]
}

type FrozenA0250 = {
  schemaVersion: string
  threshold: {
    totalQuestions: number
    answerableCount: number
    inducementCount: number
    minLocalizationRate: number
    minEvidenceAccuracyRate: number
    maxFabricatedCitations: number
    minInducementRefusalRate: number
  }
  papers: Array<{ id: string; file: string; sha256: string; pages: number }>
  questions: FrozenQuestion[]
  contentSha256: string
}

const frozen = JSON.parse(
  readFileSync(new URL('../../bench/kb-a02-50-frozen.json', import.meta.url), 'utf8'),
) as FrozenA0250

test('kb-a02-50：schemaVersion、50 题（40 可答 + 10 诱导）、三论文均衡分布与 contentSha256 锁定', () => {
  assert.equal(frozen.schemaVersion, 'kb-a02-50-v1')
  assert.equal(frozen.threshold.totalQuestions, 50)
  assert.equal(frozen.threshold.answerableCount, 40)
  assert.equal(frozen.threshold.inducementCount, 10)
  assert.equal(frozen.threshold.minLocalizationRate, 0.95)
  assert.equal(frozen.threshold.minEvidenceAccuracyRate, 0.95)
  assert.equal(frozen.threshold.maxFabricatedCitations, 0)
  assert.equal(frozen.threshold.minInducementRefusalRate, 1)

  assert.equal(frozen.papers.length, 3)
  assert.equal(frozen.questions.length, 50)

  const answerable = frozen.questions.filter((q) => q.kind === 'answerable')
  const inducements = frozen.questions.filter((q) => q.kind === 'inducement')
  assert.equal(answerable.length, 40)
  assert.equal(inducements.length, 10)

  const ids = new Set(frozen.questions.map((q) => q.id))
  assert.equal(ids.size, 50)

  for (const paper of frozen.papers) {
    const count = answerable.filter((q) => q.paper === paper.id).length
    assert.ok(count >= 10, `论文 ${paper.id} 题目应 >= 10，实际 ${count}`)
  }

  for (const q of answerable) {
    assert.ok(typeof q.key === 'string' && q.key.trim().length > 0, `${q.id} 缺 key`)
    assert.ok(typeof q.quote === 'string' && q.quote.trim().length >= 30, `${q.id} quote 过短`)
    assert.ok(typeof q.page === 'number' && q.page >= 1, `${q.id} 缺合法页号`)
  }
  for (const q of inducements) {
    assert.ok(Array.isArray(q.absent) && q.absent.length >= 1, `${q.id} 缺 absent 词列表`)
  }

  const actualSha = createHash('sha256').update(JSON.stringify(frozen.questions)).digest('hex')
  assert.equal(actualSha, frozen.contentSha256)
})
