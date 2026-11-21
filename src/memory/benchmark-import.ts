/**
 * 基准数据集导入辅助模块（从 `src/memory/store.ts` 抽离）。
 *
 * 导入的 turn 一律 `origin='benchmark'`——默认不进验收路径（设计稿 §6.4）。
 * `dedupeKey` 让重复导入幂等。
 */
import { parseTime } from './time.ts'
import type { ImportStats, RecordTurnInput } from './types.ts'

export type RecordTurnFn = (input: RecordTurnInput) => string

/**
 * 导入 LoCoMo 结构（`locomo10.json`）。
 *
 * 结构实测（2026-11-01）：每个 sample 有 `sample_id` 与 `conversation`；
 * `conversation` 里 `session_<N>` 是 turn 数组，`session_<N>_date_time` 是
 * **自由文本时间**（`"1:56 pm on 8 May, 2023"`），turn 有 `speaker` / `dia_id` / `text`。
 */
export function importLoCoMoData(recordTurn: RecordTurnFn, data: unknown): ImportStats {
  if (!Array.isArray(data)) throw new Error('memory: importLoCoMo 需要数组')
  let sessions = 0
  let turns = 0
  let unparsedTime = 0

  for (const raw of data) {
    const sample = raw as { sample_id?: string; conversation?: Record<string, unknown> }
    const sampleId = sample.sample_id ?? 'unknown'
    const conv = sample.conversation ?? {}

    for (const key of Object.keys(conv)) {
      if (!/^session_\d+$/.test(key)) continue
      const list = conv[key]
      if (!Array.isArray(list)) continue

      const dateRaw = conv[`${key}_date_time`]
      const occurredRaw = typeof dateRaw === 'string' ? dateRaw : undefined
      if (occurredRaw !== undefined && parseTime(occurredRaw) === null) unparsedTime++
      sessions++

      list.forEach((t, i) => {
        const turn = t as { speaker?: string; dia_id?: string; text?: string }
        recordTurn({
          actor: 'system',
          sessionId: `${sampleId}/${key}`,
          turnIndex: i,
          ...(turn.dia_id === undefined ? {} : { externalId: turn.dia_id }),
          speaker: turn.speaker ?? 'unknown',
          text: turn.text ?? '',
          ...(occurredRaw === undefined ? {} : { occurredRaw }),
          origin: 'benchmark',
          dedupeKey: `${sampleId}|${key}|${i}`,
        })
        turns++
      })
    }
  }
  return { sessions, turns, evidence: 0, unparsedTime }
}

/**
 * 导入 LongMemEval 结构（`longmemeval_oracle.json` 等）。
 *
 * 实测字段：`question_id` / `haystack_session_ids` / `haystack_dates` /
 * `haystack_sessions`（每会话是一个 turn 列表，turn 是 `{role, content}`，
 * 证据 turn 额外带 `has_answer: true`）。
 *
 * `sessionId` 带 `question_id` 前缀——不同 question 的 `haystack_session_ids`
 * 可能重名，不加前缀会撞车。
 */
export function importLongMemEvalData(recordTurn: RecordTurnFn, data: unknown): ImportStats {
  if (!Array.isArray(data)) throw new Error('memory: importLongMemEval 需要数组')
  let sessions = 0
  let turns = 0
  let evidence = 0
  let unparsedTime = 0

  for (const raw of data) {
    const q = raw as {
      question_id?: string
      haystack_session_ids?: string[]
      haystack_dates?: string[]
      haystack_sessions?: Array<Array<{ role?: string; content?: string; has_answer?: boolean }>>
    }
    const qid = q.question_id ?? 'unknown'
    const ids = q.haystack_session_ids ?? []
    const dates = q.haystack_dates ?? []

    ;(q.haystack_sessions ?? []).forEach((turnList, si) => {
      const sid = ids[si] ?? `s${si}`
      const dateRaw = dates[si]
      if (typeof dateRaw === 'string' && parseTime(dateRaw) === null) unparsedTime++
      sessions++

      turnList.forEach((t, ti) => {
        const isEvidence = t.has_answer === true
        if (isEvidence) evidence++
        recordTurn({
          actor: 'system',
          sessionId: `${qid}/${sid}`,
          turnIndex: ti,
          speaker: t.role ?? 'unknown',
          text: t.content ?? '',
          ...(typeof dateRaw === 'string' ? { occurredRaw: dateRaw } : {}),
          origin: 'benchmark',
          isEvidence,
          dedupeKey: `${qid}|${sid}|${ti}`,
        })
        turns++
      })
    })
  }
  return { sessions, turns, evidence, unparsedTime }
}
