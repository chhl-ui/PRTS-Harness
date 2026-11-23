/**
 * `bench/qa-60-frozen.json` 的守卫：把 60 题冻结基准钉住。
 *
 * 这份文件是 T0-b 的标尺。它被改动而没人知道，意味着后面所有 QA 基线数字都失去
 * 可比性——所以这里钉四件事：题数与分层、轮转交错顺序、字段完整性、内容哈希。
 * 要改样本必须是显式的「解冻 v2」（改 schemaVersion 与本文件一起改）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const TYPES = [
  'knowledge-update',
  'multi-session',
  'single-session-assistant',
  'single-session-preference',
  'single-session-user',
  'temporal-reasoning',
] as const

type FrozenQuestion = {
  questionId: string
  questionType: string
  question: string
  questionDate: string
  answer: string
  goldTurnIds: string[]
  answerSessionIds: string[]
  sessionCount: number
}

type Frozen = {
  schemaVersion: string
  source: { path: string; sha256: string; totalQuestions: number }
  sampling: { salt: string; perType: number; types: string[] }
  questions: FrozenQuestion[]
  contentSha256: string
}

const frozen = JSON.parse(
  readFileSync(new URL('../../bench/qa-60-frozen.json', import.meta.url), 'utf8'),
) as Frozen

test('qa-60：schemaVersion、salt 与每类 10 题', () => {
  assert.equal(frozen.schemaVersion, 'qa-60-v1')
  assert.equal(frozen.sampling.salt, 'prts-qa-60-v1')
  assert.equal(frozen.sampling.perType, 10)
  assert.deepEqual(frozen.sampling.types, [...TYPES])
  assert.equal(frozen.questions.length, 60)
  const counts = new Map<string, number>()
  for (const q of frozen.questions) counts.set(q.questionType, (counts.get(q.questionType) ?? 0) + 1)
  assert.deepEqual([...counts.keys()].sort(), [...TYPES].sort())
  for (const type of TYPES) assert.equal(counts.get(type), 10, `${type} 应恰好 10 题`)
})

test('qa-60：六题型轮转交错（任何前缀都均衡）', () => {
  for (const [i, q] of frozen.questions.entries()) {
    assert.equal(q.questionType, TYPES[i % TYPES.length], `第 ${i + 1} 题题型顺序被打乱`)
  }
})

test('qa-60：contentSha256 与题目内容一致（改动即解冻 v2）', () => {
  const actual = createHash('sha256').update(JSON.stringify(frozen.questions)).digest('hex')
  assert.equal(actual, frozen.contentSha256)
  assert.match(frozen.source.sha256, /^[0-9a-f]{64}$/)
  assert.equal(frozen.source.totalQuestions, 500)
})

test('qa-60：每题字段完整、gold 非空、questionId 唯一', () => {
  const seen = new Set<string>()
  for (const q of frozen.questions) {
    assert.ok(q.questionId.length > 0)
    assert.ok(!seen.has(q.questionId), `重复 questionId：${q.questionId}`)
    seen.add(q.questionId)
    assert.ok(q.questionType.length > 0)
    assert.ok(q.question.length > 0)
    assert.equal(typeof q.answer, 'string', `${q.questionId} 的 answer 未字符串化`)
    assert.ok(q.answer.length > 0)
    assert.ok(q.questionDate.length > 0)
    assert.ok(q.goldTurnIds.length > 0, `${q.questionId} 缺 gold——无法切分命中/未命中`)
    for (const id of q.goldTurnIds) assert.match(id, /^turn-[0-9a-f]{32}$/)
    assert.ok(Array.isArray(q.answerSessionIds))
    assert.ok(Number.isInteger(q.sessionCount) && q.sessionCount > 0)
  }
})
