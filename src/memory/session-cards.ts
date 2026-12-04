/**
 * T1-a：会话级「心智卡」蒸馏（写入期表示层）。
 *
 * 目标：把一段对话里**没有独立 turn 表述**的隐式偏好、以及被更新过的状态，
 * 提炼成事实层可检索的卡片。不新建表——卡片就是 `mem_facts`：
 * - 隐式偏好：`provenance='inferred'` + `applicable_when` + `confidence`，无 slot；
 * - 状态变更：`slot` + `valid_from_ms`，同槽新值经 `supersedeSameSlot` 取代旧值。
 *
 * 三条硬约束：
 * 1. **严格 JSON**：解析失败整批丢弃（`dropped` 如实计数），不猜、不做自然语言兜底；
 * 2. **幂等**：写入前按 `identity_key` 查在役事实，重复蒸馏不产生复制品；
 * 3. **失败隔离**：单会话失败只记该行 error，其余会话继续。
 *
 * 置信度低于 `minConfidence`（默认 0.6）的卡不写——模型把一次性抱怨提炼成长期偏好，
 * 是这条线最主要的噪声源。
 */
import type { TextGenerator } from './generate.ts'
import type { MemoryStore } from './store.ts'

export interface SessionPreference {
  statement: string
  when: string | null
  confidence: number
}

export interface SessionState {
  subject: string
  predicate: string
  value: string
  slot: string
  validFromMs: number | null
  confidence: number
}

export interface ParsedSessionCards {
  preferences: SessionPreference[]
  states: SessionState[]
  /** 被丢弃的条目数（格式不合法、超上限、去重后重复）。 */
  dropped: number
}

export interface ApplyCardsResult {
  preferencesAdded: number
  statesAdded: number
  /** 已存在同 identity 的在役事实 / 置信度不足。 */
  skipped: number
}

export interface SessionDistillRow {
  sessionId: string
  turns: number
  preferencesAdded: number
  statesAdded: number
  dropped: number
  skipped: number
  error?: string
}

const MAX_PREFERENCES = 1
const MAX_STATES = 5
const MAX_STATEMENT_CHARS = 300
const MAX_SLOT_CHARS = 80

function asString(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > maxChars) return null
  return trimmed
}

function asConfidence(value: unknown): number {
  const n = typeof value === 'number' ? value : Number.NaN
  if (!Number.isFinite(n)) return 0.5
  return Math.max(0, Math.min(1, n))
}

/** ISO 日期 / 毫秒时间戳 → ms；无法解析返回 null（不编造时间）。 */
function asValidFrom(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value)
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  const ms = Date.parse(trimmed)
  return Number.isFinite(ms) ? ms : null
}

/** 从模型输出里取第一个 JSON 对象；容忍 ```json 围栏与前后废话，解析失败返回 null。 */
function extractJsonObject(text: string): unknown {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as unknown
  } catch {
    return null
  }
}

/** 构造蒸馏 prompt：只给 turn 原文，规则写死，输出只允许 JSON。 */
export function buildSessionCardsPrompt(
  turns: ReadonlyArray<{ speaker: string; text: string }>,
): string {
  const transcript = turns
    .map((t) => `${t.speaker === 'user' ? 'USER' : 'ASSISTANT'}: ${t.text.replace(/\s+/g, ' ').trim().slice(0, 800)}`)
    .join('\n')
  return [
    'You extract durable memory cards from one conversation. Output ONE JSON object and nothing else.',
    '',
    'Extract at most:',
    '- 1 implicit preference: a recurring like/dislike/work style that is NOT stated as a standalone fact.',
    '  Write it as a searchable sentence containing concrete nouns, e.g. "prefers RMS spot radius and MTF together in lens design reports".',
    '  Not: "user has preferences".',
    '- up to 5 state changes: durable attributes whose value changed or was established in this conversation',
    '  (location, job, equipment, project status, long-running plan). Skip one-off events and transient moods.',
    '',
    'JSON schema:',
    '{"preferences":[{"statement":"...","when":"when it applies, or null","confidence":0.0}],',
    ' "states":[{"subject":"...","predicate":"...","value":"...","slot":"stable topic noun","validFrom":"ISO date or null","confidence":0.0}]}',
    '',
    'Rules:',
    '- LANGUAGE LOCK: write statement, when, subject, predicate, value, and slot in the SAME primary language as the conversation (Chinese conversation -> Chinese output; English conversation -> English output). Keep proper nouns, software names, file paths, versions, and error codes verbatim.',
    '- confidence is 0..1; only include a card if you would still believe it a month later.',
    '- slot must be a stable topic key in the conversation language (e.g. "主力镜头" or "main-camera"), not a sentence.',
    '- skip anything the user only joked about or asked hypothetically.',
    '',
    'Conversation:',
    transcript,
    '',
    'JSON:',
  ].join('\n')
}

/** 解析模型输出；任何不合法条目计入 dropped，不抛错（蒸馏是增强不是闸门）。 */
export function parseSessionCards(text: string): ParsedSessionCards {
  const obj = extractJsonObject(text)
  if (obj === null || typeof obj !== 'object') return { preferences: [], states: [], dropped: 0 }
  const rec = obj as { preferences?: unknown; states?: unknown }
  const preferences: SessionPreference[] = []
  const states: SessionState[] = []
  let dropped = 0

  if (Array.isArray(rec.preferences)) {
    for (const raw of rec.preferences) {
      if (preferences.length >= MAX_PREFERENCES) { dropped += 1; continue }
      const p = (raw ?? {}) as Record<string, unknown>
      const statement = asString(p.statement, MAX_STATEMENT_CHARS)
      if (statement === null) { dropped += 1; continue }
      const when = p.when === null || p.when === undefined ? null : asString(p.when, 120)
      preferences.push({ statement, when, confidence: asConfidence(p.confidence) })
    }
  }

  if (Array.isArray(rec.states)) {
    const seen = new Set<string>()
    for (const raw of rec.states) {
      if (states.length >= MAX_STATES) { dropped += 1; continue }
      const s = (raw ?? {}) as Record<string, unknown>
      const subject = asString(s.subject, 80)
      const predicate = asString(s.predicate, 80)
      const value = asString(s.value, MAX_STATEMENT_CHARS)
      const slot = asString(s.slot, MAX_SLOT_CHARS)
      if (subject === null || predicate === null || value === null || slot === null) { dropped += 1; continue }
      const dedupeKey = `${slot.toLowerCase()}|${value.toLowerCase()}`
      if (seen.has(dedupeKey)) { dropped += 1; continue }
      seen.add(dedupeKey)
      states.push({
        subject, predicate, value, slot,
        validFromMs: asValidFrom(s.validFrom),
        confidence: asConfidence(s.confidence),
      })
    }
  }

  return { preferences, states, dropped }
}

/** 写入卡片：置信度不足跳过；同 identity 已在役跳过；状态卡同槽取代旧值。 */
export function applySessionCards(
  store: MemoryStore,
  input: {
    sessionId: string
    cards: ParsedSessionCards
    sourceTurnIds: readonly string[]
    minConfidence?: number
    actor?: 'system' | 'model'
    /**
     * 状态卡 slot 命名空间（qa-60 这类「一个库里多个虚构用户」的评测场景）。
     * 不同人共用 `project-status` 这类 slot 时，不隔离会让后写的人把前一个人的状态退役。
     * 生产只有一个用户，不需要传。
     */
    slotPrefix?: string
  },
): ApplyCardsResult {
  const minConfidence = input.minConfidence ?? 0.6
  const actor = input.actor ?? 'system'
  let preferencesAdded = 0
  let statesAdded = 0
  let skipped = 0
  const sourceTurnIds = [...input.sourceTurnIds]

  for (const p of input.cards.preferences) {
    if (p.confidence < minConfidence) { skipped += 1; continue }
    if (store.factIdByIdentity('博士', '偏好', p.statement) !== undefined) { skipped += 1; continue }
    store.assertFact({
      actor,
      subject: '博士',
      predicate: '偏好',
      object: p.statement,
      provenance: 'inferred',
      confirmationBasis: 'model-inferred',
      ...(p.when === null ? {} : { applicableWhen: p.when }),
      confidence: p.confidence,
      sourceTurnIds,
    })
    preferencesAdded += 1
  }

  for (const s of input.cards.states) {
    if (s.confidence < minConfidence) { skipped += 1; continue }
    if (store.factIdByIdentity(s.subject, s.predicate, s.value) !== undefined) { skipped += 1; continue }
    const slot = input.slotPrefix === undefined || input.slotPrefix === ''
      ? s.slot
      : `${input.slotPrefix}:${s.slot}`
    store.assertFact({
      actor,
      subject: s.subject,
      predicate: s.predicate,
      object: s.value,
      provenance: 'inferred',
      confirmationBasis: 'model-inferred',
      slot,
      ...(s.validFromMs === null ? {} : { validFromMs: s.validFromMs }),
      confidence: s.confidence,
      sourceTurnIds,
      // 状态卡：同槽新值取代旧值。preferences 不带 slot，不会误触发。
      supersedeSameSlot: true,
    })
    statesAdded += 1
  }

  return { preferencesAdded, statesAdded, skipped }
}

/**
 * 会话结束时蒸馏一段（`prts chat` 退出路径用）。
 *
 * 与 `distillSessions` 的区别：只处理一个会话、返回该行的统计（或 undefined 表示
 * 被开关关掉），并把「turn 太少」也当成结构化结果而不是异常——退出路径上不值得
 * 为一段 0 轮会话报错。
 */
export async function distillSessionOnEnd(
  store: MemoryStore,
  sessionId: string,
  opts: {
    generator: TextGenerator
    enabled?: boolean
    maxTurns?: number
    minConfidence?: number
  },
): Promise<SessionDistillRow | undefined> {
  if (opts.enabled === false) return undefined
  const maxTurns = Math.max(2, opts.maxTurns ?? 60)
  const turns = store.turnsForSession(sessionId, { limit: maxTurns })
  if (turns.length < 2) {
    return {
      sessionId, turns: turns.length, preferencesAdded: 0, statesAdded: 0, dropped: 0, skipped: 0,
      error: 'too-few-turns',
    }
  }
  const { rows } = await distillSessions(store, {
    generator: opts.generator,
    sessionIds: [sessionId],
    maxTurns,
    ...(opts.minConfidence === undefined ? {} : { minConfidence: opts.minConfidence }),
  })
  return rows[0]
}

/**
 * 按会话蒸馏：取 turn → 生成 → 严格解析 → 写卡。单会话失败只记 error。
 *
 * `store.turnsForSession` 默认 40 条；长会话只取前 40 条会漏掉后段结论，
 * 所以这里默认 60，并在 prompt 里按原顺序给出。
 */
export interface SessionDistillTotals {
  turns: number
  preferencesAdded: number
  statesAdded: number
  dropped: number
  skipped: number
  errors: number
}

export async function distillSessions(
  store: MemoryStore,
  opts: {
    generator: TextGenerator
    sessionIds: readonly string[]
    maxTurns?: number
    minConfidence?: number
    actor?: 'system' | 'model'
    /**
     * 由会话 id 求状态卡 slot 前缀；返回 undefined 表示不隔离（生产单用户）。
     * 评测里多个人格共用 slot 时必须传（见 applySessionCards.slotPrefix）。
     */
    slotPrefixOfSession?: (sessionId: string) => string | undefined
    /** 每完成一个会话回调一次（CLI/脚本用来报进度）。 */
    onProgress?: (row: SessionDistillRow) => void
  },
): Promise<{ rows: SessionDistillRow[]; totals: SessionDistillTotals }> {
  const maxTurns = Math.max(2, opts.maxTurns ?? 60)
  const rows: SessionDistillRow[] = []

  for (const sessionId of opts.sessionIds) {
    let row: SessionDistillRow
    try {
      const turns = store.turnsForSession(sessionId, { limit: maxTurns })
      if (turns.length < 2) {
        row = {
          sessionId, turns: turns.length, preferencesAdded: 0, statesAdded: 0, dropped: 0, skipped: 0,
          error: 'too-few-turns',
        }
      } else {
        const text = await opts.generator.generate(buildSessionCardsPrompt(turns))
        const cards = parseSessionCards(text)
        const applied = applySessionCards(store, {
          sessionId,
          cards,
          sourceTurnIds: turns.map((t) => t.turnId),
          ...(opts.minConfidence === undefined ? {} : { minConfidence: opts.minConfidence }),
          ...(opts.actor === undefined ? {} : { actor: opts.actor }),
          ...(opts.slotPrefixOfSession === undefined
            ? {}
            : { slotPrefix: opts.slotPrefixOfSession(sessionId) }),
        })
        row = {
          sessionId, turns: turns.length,
          preferencesAdded: applied.preferencesAdded,
          statesAdded: applied.statesAdded,
          dropped: cards.dropped,
          skipped: applied.skipped,
        }
      }
    } catch (error) {
      row = {
        sessionId, turns: 0, preferencesAdded: 0, statesAdded: 0, dropped: 0, skipped: 0,
        error: error instanceof Error ? error.message : String(error),
      }
    }
    rows.push(row)
    opts.onProgress?.(row)
  }

  const totals: SessionDistillTotals = {
    turns: rows.reduce((n, r) => n + r.turns, 0),
    preferencesAdded: rows.reduce((n, r) => n + r.preferencesAdded, 0),
    statesAdded: rows.reduce((n, r) => n + r.statesAdded, 0),
    dropped: rows.reduce((n, r) => n + r.dropped, 0),
    skipped: rows.reduce((n, r) => n + r.skipped, 0),
    errors: rows.filter((r) => r.error !== undefined).length,
  }
  return { rows, totals }
}
