/**
 * 记忆模块：统一写入编译器（M1 · Unified Observer）。
 *
 * 将原先割裂的中文 `consolidate-facts` 与英文 `session-cards` 统一为单次严格 JSON
 * 抽取协议，一次调用产出三类结构化记忆：
 * - `facts`：带双时态（`validFrom` / `validTo`）、`mode: 'replace' | 'additive'` 与 `priority`；
 * - `preferences`：长期工作风格与格式约束（自动跟随对话主语言）；
 * - `observations`：带事件日期、优先级与实体的致密观察（供 M2 热层观察账本落库）。
 *
 * 向后兼容：若测试或旧模型返回纯 JSON 数组 `[...]`，无损识别为 `facts` 列表。
 */
import type { TextGenerator } from './generate.ts'
import { normalizeSlotKey } from './correction.ts'
import { parseTime } from './time.ts'

export type ObservationPriority = 'P0' | 'P1' | 'P2'

export interface ObserverTurn {
  index: number
  speaker: string
  text: string
  occurredAtMs?: number | null
}

export interface ObservedFact {
  subject: string
  predicate: string
  object: string
  slot: string
  mode: 'replace' | 'additive'
  priority: ObservationPriority
  validFromMs: number | null
  validFromRaw: string | null
  validToMs: number | null
  validToRaw: string | null
  confidence: number
  sourceIndex: number | null
}

export interface ObservedPreference {
  statement: string
  appliesWhen: string | null
  domain: string
  confidence: number
  sourceIndex: number | null
}

export interface ObservedNote {
  eventDateMs: number | null
  eventDateRaw: string | null
  priority: ObservationPriority
  entity: string
  summary: string
  sourceIndex: number | null
}

export interface ObserverOutput {
  facts: ObservedFact[]
  preferences: ObservedPreference[]
  observations: ObservedNote[]
  skipped: number
}

const TURN_CHAR_CAP = 800
const SUBJECT_CAP = 60
const PREDICATE_CAP = 40
const OBJECT_CAP = 600
const SLOT_CAP = 40
const SUMMARY_CAP = 320
const ENTITY_CAP = 60
const DOMAIN_CAP = 40
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

const SOFTWARE_SLOT_RE = /(?:软件|工具链|框架|语言|software|toolchain|framework|language)$/i
const DOC_FILE_VALUE_RE = /\.(?:pdf|docx?|xlsx?|pptx?|txt|md|epub|djvu|csv|rtf|html?|xml|log)(?:["'）)]|\s|$)/i

/** 防止把教材/文档路径（如 *.pdf）误塞进「光学设计软件」等工具类槽位。 */
export function sanitizeFactSlot(slot: string, object: string): string {
  if (slot === '') return ''
  if (SOFTWARE_SLOT_RE.test(slot) && DOC_FILE_VALUE_RE.test(object)) {
    return ''
  }
  return slot
}

function formatUtcDateHeader(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
  const dt = new Date(ms)
  const y = dt.getUTCFullYear()
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const d = String(dt.getUTCDate()).padStart(2, '0')
  const w = WEEKDAYS[dt.getUTCDay()] ?? ''
  return `${y}-${m}-${d} ${w}, `
}

function coercePriority(raw: unknown): ObservationPriority {
  if (raw === 'P0' || raw === 'P1' || raw === 'P2') return raw
  return 'P1'
}

function coerceMode(raw: unknown): 'replace' | 'additive' {
  return raw === 'replace' ? 'replace' : 'additive'
}

function coerceConfidence(raw: unknown, fallback = 0.8): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(1, n))
}

function coerceSourceIndex(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.trunc(raw) : null
}

function parseDateField(raw: unknown): { ms: number | null; raw: string | null } {
  if (typeof raw !== 'string') return { ms: null, raw: null }
  const trimmed = raw.trim()
  if (trimmed === '') return { ms: null, raw: null }
  const ms = parseTime(trimmed)
  return { ms, raw: trimmed.slice(0, 48) }
}

/** 构造统一 Observer prompt：带绝对日期头、已登记 slot 词表、近期观察与语言锁定规则。 */
export function buildObserverPrompt(
  turns: readonly ObserverTurn[],
  existingSlots: readonly string[] = [],
  recentObservations: readonly string[] = [],
): string {
  const lines = turns.map((t) => {
    const datePart = formatUtcDateHeader(t.occurredAtMs)
    return `[${t.index}] (${datePart}${t.speaker}) ${t.text.slice(0, TURN_CHAR_CAP)}`
  })
  const slotVocab = existingSlots.length === 0
    ? ''
    : `\n已登记的 slot：${existingSlots.slice(0, 200).join('、')}。\n若事实主题与其中某条相同，必须逐字复用该 slot，不要新造近义词。\n`
  const recentBlock = recentObservations.length === 0
    ? ''
    : `\n近期已记录观察（避免重复输出相同内容）：\n${recentObservations.slice(0, 5).map((s) => `- ${s}`).join('\n')}\n`

  return `你是 PRTS 的记忆编译器。从下面的对话片段中抽取长期有效事实、工作偏好与关键经历观察。

只返回一个 JSON 对象，不要任何解释文字或 Markdown 代码块：
{
  "facts": [
    {"subject": "博士", "predicate": "使用", "object": "...", "slot": "...", "mode": "replace", "priority": "P1", "validFrom": "YYYY-MM-DD 或 null", "validTo": null, "confidence": 0.9, "source_index": 0}
  ],
  "preferences": [
    {"statement": "...", "appliesWhen": "适用场景或 null", "domain": "领域槽名", "confidence": 0.85, "source_index": 0}
  ],
  "observations": [
    {"eventDate": "YYYY-MM-DD 或 null", "priority": "P1", "entity": "核心实体/主题", "summary": "一句致密客观摘要", "source_index": 0}
  ]
}

规则：
- 语言锁定：输出正文、偏好陈述、观察摘要与 slot 必须严格跟随用户对话主语言（中文对话输出中文，英文对话输出英文）；专有名词、软件名、目录路径、版本号与错误码原样保留。
- 时间锚定：结合每条消息头部给出的绝对日期，将「昨天 / 上周三 / 前天 / 11月18日」等相对或简写日期换算为准确 YYYY-MM-DD 写入 validFrom / eventDate；无法确定则填 null，严禁瞎猜。
- subject：用户本人中文对话统一写「博士」（英文对话写 user），他人写具体姓名。
- slot：2~15 字实体级稳定规范名（如 主力镜头 / 光学设计软件 / 实验室），禁止用 偏好/情况/其他/活动/项目 这类泛词；禁止把教材/pdf 文件路径塞进软件/工具链槽。${slotVocab}
- mode：若新事实明确替代同槽旧状态（更换设备/搬迁/改方案）写 "replace"；若属于可并存的多项取值或独立累计经历（多款软件、多类藏品、多场活动、同一游戏的多次不同难度通关时长）写 "additive"，严禁用后一次经历覆盖前一次。
- 数值与明细保真：不要遗漏用户在句尾或 "by the way" / 「顺便提一下」中顺口带过的带明确数量、时长、金额、日期的事实与经历（如收藏数量、游戏时长、花费金额、参加的活动/婚礼/毕业礼），必须保留精确数字与具体类别名（便于上位词与下位词检索）。
- priority：P0 = 硬约束/核心项目目标/用户显式强调事项；P1 = 重要状态变更、里程碑、稳定偏好；P2 = 一般背景事实。
- 只抽对话明确支持的内容，跳过临时报错、单次排错过程、玩笑或假设；无内容时对应数组返回 []。${recentBlock}
对话：
${lines.join('\n')}`
}

function parseFactItem(item: unknown): ObservedFact | null {
  if (item === null || typeof item !== 'object') return null
  const o = item as Record<string, unknown>
  const subject = typeof o.subject === 'string' ? o.subject.trim() : ''
  const predicate = typeof o.predicate === 'string' ? o.predicate.trim() : ''
  const object = typeof o.object === 'string' ? o.object.trim() : ''
  if (subject === '' || predicate === '' || object === '') return null
  const rawSlot = typeof o.slot === 'string' ? normalizeSlotKey(o.slot).slice(0, SLOT_CAP) : ''
  const slot = sanitizeFactSlot(rawSlot, object)
  const vf = parseDateField(o.validFrom ?? o.valid_from)
  const vt = parseDateField(o.validTo ?? o.valid_to)
  return {
    subject: subject.slice(0, SUBJECT_CAP),
    predicate: predicate.slice(0, PREDICATE_CAP),
    object: object.slice(0, OBJECT_CAP),
    slot,
    mode: coerceMode(o.mode),
    priority: coercePriority(o.priority),
    validFromMs: vf.ms,
    validFromRaw: vf.raw,
    validToMs: vt.ms,
    validToRaw: vt.raw,
    confidence: coerceConfidence(o.confidence, 0.8),
    sourceIndex: coerceSourceIndex(o.source_index ?? o.sourceIndex),
  }
}

/** 解析统一 Observer 输出；非法条目逐条跳过；向后兼容旧 JSON 数组格式。 */
export function parseObserverOutput(raw: string): ObserverOutput {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const objStart = cleaned.indexOf('{')
  const arrStart = cleaned.indexOf('[')

  // 向后兼容旧格式：顶层直接是 JSON 数组 `[...]`
  if (arrStart >= 0 && (objStart < 0 || arrStart < objStart)) {
    const arrEnd = cleaned.lastIndexOf(']')
    if (arrEnd > arrStart) {
      try {
        const parsed = JSON.parse(cleaned.slice(arrStart, arrEnd + 1)) as unknown
        if (Array.isArray(parsed)) {
          const facts: ObservedFact[] = []
          let skipped = 0
          for (const item of parsed) {
            const f = parseFactItem(item)
            if (f === null) skipped++
            else facts.push(f)
          }
          return { facts, preferences: [], observations: [], skipped }
        }
      } catch {
        return { facts: [], preferences: [], observations: [], skipped: 1 }
      }
    }
  }

  const objEnd = cleaned.lastIndexOf('}')
  if (objStart < 0 || objEnd <= objStart) {
    return { facts: [], preferences: [], observations: [], skipped: 1 }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned.slice(objStart, objEnd + 1))
  } catch {
    return { facts: [], preferences: [], observations: [], skipped: 1 }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { facts: [], preferences: [], observations: [], skipped: 1 }
  }
  const rec = parsed as { facts?: unknown; preferences?: unknown; observations?: unknown }
  const facts: ObservedFact[] = []
  const preferences: ObservedPreference[] = []
  const observations: ObservedNote[] = []
  let skipped = 0

  if (Array.isArray(rec.facts)) {
    for (const item of rec.facts) {
      const f = parseFactItem(item)
      if (f === null) skipped++
      else facts.push(f)
    }
  }

  if (Array.isArray(rec.preferences)) {
    for (const item of rec.preferences) {
      if (item === null || typeof item !== 'object') { skipped++; continue }
      const p = item as Record<string, unknown>
      const statement = typeof p.statement === 'string' ? p.statement.trim() : ''
      if (statement === '') { skipped++; continue }
      const appliesWhen = typeof p.appliesWhen === 'string' && p.appliesWhen.trim() !== ''
        ? p.appliesWhen.trim().slice(0, 120)
        : null
      const rawDomain = typeof p.domain === 'string' ? normalizeSlotKey(p.domain).slice(0, DOMAIN_CAP) : ''
      preferences.push({
        statement: statement.slice(0, OBJECT_CAP),
        appliesWhen,
        domain: rawDomain === '' ? '偏好' : rawDomain,
        confidence: coerceConfidence(p.confidence, 0.8),
        sourceIndex: coerceSourceIndex(p.source_index ?? p.sourceIndex),
      })
    }
  }

  if (Array.isArray(rec.observations)) {
    for (const item of rec.observations) {
      if (item === null || typeof item !== 'object') { skipped++; continue }
      const n = item as Record<string, unknown>
      const entity = typeof n.entity === 'string' ? n.entity.trim() : ''
      const summary = typeof n.summary === 'string' ? n.summary.trim() : ''
      if (entity === '' || summary === '') { skipped++; continue }
      const ed = parseDateField(n.eventDate ?? n.event_date)
      observations.push({
        eventDateMs: ed.ms,
        eventDateRaw: ed.raw,
        priority: coercePriority(n.priority),
        entity: entity.slice(0, ENTITY_CAP),
        summary: summary.slice(0, SUMMARY_CAP),
        sourceIndex: coerceSourceIndex(n.source_index ?? n.sourceIndex),
      })
    }
  }

  return { facts, preferences, observations, skipped }
}

/** 便捷封装：一批 turn → 统一 Observer 模型抽取。 */
export async function runObserver(
  generator: TextGenerator,
  turns: readonly ObserverTurn[],
  existingSlots: readonly string[] = [],
  recentObservations: readonly string[] = [],
): Promise<ObserverOutput> {
  const raw = await generator.generate(buildObserverPrompt(turns, existingSlots, recentObservations))
  return parseObserverOutput(raw)
}
