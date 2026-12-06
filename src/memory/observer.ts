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

/** 根据对话正文判断主语言：拉丁字母为主且 CJK 稀少时返回 `'en'`，否则 `'zh'`。 */
function detectPrimaryLanguage(turns: readonly ObserverTurn[]): 'zh' | 'en' {
  let cjk = 0
  let latin = 0
  for (const t of turns) {
    const s = t.text
    for (let i = 0; i < s.length; i += 1) {
      const code = s.charCodeAt(i)
      if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) {
        cjk += 1
      } else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
        latin += 1
      }
    }
  }
  const total = cjk + latin
  if (total === 0) return 'zh'
  return latin >= 20 && cjk < 20 && cjk / total < 0.15 ? 'en' : 'zh'
}

/** 构造统一 Observer prompt：带绝对日期头、已登记 slot 词表、近期观察与语言自适应规则。 */
export function buildObserverPrompt(
  turns: readonly ObserverTurn[],
  existingSlots: readonly string[] = [],
  recentObservations: readonly string[] = [],
): string {
  const lang = detectPrimaryLanguage(turns)
  const lines = turns.map((t) => {
    const datePart = formatUtcDateHeader(t.occurredAtMs)
    return `[${t.index}] (${datePart}${t.speaker}) ${t.text.slice(0, TURN_CHAR_CAP)}`
  })

  if (lang === 'en') {
    const slotVocab = existingSlots.length === 0
      ? ''
      : `\nExisting canonical slots: ${existingSlots.slice(0, 200).join(', ')}.\nReuse an existing slot verbatim whenever the topic matches; do not invent synonyms.\n`
    const recentBlock = recentObservations.length === 0
      ? ''
      : `\nRecent observations (do not duplicate):\n${recentObservations.slice(0, 5).map((s) => `- ${s}`).join('\n')}\n`

    return `You are PRTS's memory compiler. Extract durable facts, user preferences, and key experiential observations from the dialogue below.

Return ONLY one valid JSON object (no explanation, no markdown fences):
{
  "facts": [
    {"subject": "user", "predicate": "uses", "object": "...", "slot": "...", "mode": "replace", "priority": "P1", "validFrom": "YYYY-MM-DD or null", "validTo": null, "confidence": 0.9, "source_index": 0}
  ],
  "preferences": [
    {"statement": "...", "appliesWhen": "context or null", "domain": "domain_slot", "confidence": 0.85, "source_index": 0}
  ],
  "observations": [
    {"eventDate": "YYYY-MM-DD or null", "priority": "P1", "entity": "core entity/topic", "summary": "concise factual summary", "source_index": 0}
  ]
}

Rules:
- Language lock: Output all text, slots, domains, entities, and summaries in English matching the dialogue; keep proper nouns, paths, versions, and error codes verbatim.
- Time anchoring: Convert relative dates ("yesterday", "last Wednesday") using each turn's UTC date header into YYYY-MM-DD for validFrom/eventDate; otherwise null.
- subject: Use "user" for the primary user, or the specific person's name for others.
- slot: 2-40 char stable entity-level canonical key (e.g. primary_camera, music_style); avoid vague words like preference/other/activity.${slotVocab}
- mode: Use "replace" when a new state explicitly supersedes an older one in the same slot; use "additive" for independent co-existing items or cumulative experiences.
- Preference evolution fidelity: When the user abandons, reverses, or updates a prior preference (e.g. quits a club, stops writing reviews, changes taste), record BOTH the change/reason and the latest preference state; never emit an already-abandoned preference as a current positive fact.
- Numeric & detail fidelity: Preserve exact counts, durations, prices, dates, and concrete item names even when mentioned casually ("by the way").
- priority: P0 = hard constraints/core goals; P1 = state changes, milestones, stable preferences; P2 = background facts.
- Extract only dialogue-supported items; return [] for empty arrays.${recentBlock}
Dialogue:
${lines.join('\n')}`
  }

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
- 偏好演进保真：当用户放弃、反转或更新先前偏好（如退出组织、放弃某做法、改变口味）时，必须同时记录变更原因与最新状态，严禁把已放弃的旧偏好单独抽成当前正面事实。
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

function parsePreferenceItem(item: unknown): ObservedPreference | null {
  if (item === null || typeof item !== 'object') return null
  const p = item as Record<string, unknown>
  const statement = typeof p.statement === 'string' ? p.statement.trim() : ''
  if (statement === '') return null
  const appliesWhen = typeof p.appliesWhen === 'string' && p.appliesWhen.trim() !== ''
    ? p.appliesWhen.trim().slice(0, 120)
    : null
  const rawDomain = typeof p.domain === 'string' ? normalizeSlotKey(p.domain).slice(0, DOMAIN_CAP) : ''
  return {
    statement: statement.slice(0, OBJECT_CAP),
    appliesWhen,
    domain: rawDomain === '' ? '偏好' : rawDomain,
    confidence: coerceConfidence(p.confidence, 0.8),
    sourceIndex: coerceSourceIndex(p.source_index ?? p.sourceIndex),
  }
}

function parseObservationItem(item: unknown): ObservedNote | null {
  if (item === null || typeof item !== 'object') return null
  const n = item as Record<string, unknown>
  const entity = typeof n.entity === 'string' ? n.entity.trim() : ''
  const summary = typeof n.summary === 'string' ? n.summary.trim() : ''
  if (entity === '' || summary === '') return null
  const ed = parseDateField(n.eventDate ?? n.event_date)
  return {
    eventDateMs: ed.ms,
    eventDateRaw: ed.raw,
    priority: coercePriority(n.priority),
    entity: entity.slice(0, ENTITY_CAP),
    summary: summary.slice(0, SUMMARY_CAP),
    sourceIndex: coerceSourceIndex(n.source_index ?? n.sourceIndex),
  }
}

/** 从指定起点扫描一段平衡的 JSON 容器（`{...}` 或 `[...]`），正确跳过字符串字面量与转义字符。 */
function findBalancedJsonEnd(text: string, start: number, openChar: '{' | '['): number {
  const closeChar = openChar === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === openChar) {
      depth += 1
    } else if (ch === closeChar) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/** 剥离思考段 `<think>...</think>` 并提取最可能是 Observer JSON 的候选切片（代码块优先）。 */
function prepareObserverCandidate(raw: string): string {
  let text = raw.trim()
  // 剥离所有已闭合的 <think>...</think>；若仅有未闭合 <think> 且后面无闭合，则保留原样给下方扫描器兜底
  const withoutClosedThink = text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '').trim()
  if (withoutClosedThink !== '') text = withoutClosedThink

  // 优先提取最后一个 Markdown 代码块（```json ... ``` 或 ``` ... ```）
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)]
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    const inner = fenced[i]![1]?.trim() ?? ''
    if (inner.startsWith('{') || inner.startsWith('[')) return inner
  }
  return text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
}

/** 在整段 JSON 因 max_tokens 被截断时，从 `"facts"` / `"preferences"` / `"observations"` 数组中逐条抢救完整闭合的对象。 */
function salvageTruncatedObserver(text: string): ObserverOutput | null {
  const facts: ObservedFact[] = []
  const preferences: ObservedPreference[] = []
  const observations: ObservedNote[] = []
  let skipped = 0
  let foundAnySection = false

  const extractSectionObjects = (key: 'facts' | 'preferences' | 'observations'): unknown[] => {
    const re = new RegExp(`"${key}"\\s*:\\s*\\[`, 'g')
    let match: RegExpExecArray | null = null
    let lastMatch: RegExpExecArray | null = null
    while ((match = re.exec(text)) !== null) lastMatch = match
    if (lastMatch === null) return []
    foundAnySection = true
    const out: unknown[] = []
    let i = lastMatch.index + lastMatch[0].length
    while (i < text.length) {
      // 跳过空白与逗号
      while (i < text.length && (text[i] === ' ' || text[i] === '\n' || text[i] === '\r' || text[i] === '\t' || text[i] === ',')) {
        i += 1
      }
      if (i >= text.length || text[i] === ']') break
      if (text[i] !== '{') break
      const end = findBalancedJsonEnd(text, i, '{')
      if (end < 0) {
        // 截断在当前对象中途
        skipped += 1
        break
      }
      try {
        out.push(JSON.parse(text.slice(i, end + 1)))
      } catch {
        skipped += 1
      }
      i = end + 1
    }
    return out
  }

  for (const item of extractSectionObjects('facts')) {
    const f = parseFactItem(item)
    if (f === null) skipped += 1
    else facts.push(f)
  }
  for (const item of extractSectionObjects('preferences')) {
    const p = parsePreferenceItem(item)
    if (p === null) skipped += 1
    else preferences.push(p)
  }
  for (const item of extractSectionObjects('observations')) {
    const n = parseObservationItem(item)
    if (n === null) skipped += 1
    else observations.push(n)
  }

  if (!foundAnySection || (facts.length === 0 && preferences.length === 0 && observations.length === 0)) {
    return null
  }
  return { facts, preferences, observations, skipped }
}

function hydrateObserverRecord(rec: { facts?: unknown; preferences?: unknown; observations?: unknown }): ObserverOutput {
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
      const p = parsePreferenceItem(item)
      if (p === null) skipped++
      else preferences.push(p)
    }
  }
  if (Array.isArray(rec.observations)) {
    for (const item of rec.observations) {
      const n = parseObservationItem(item)
      if (n === null) skipped++
      else observations.push(n)
    }
  }
  return { facts, preferences, observations, skipped }
}

/** 解析统一 Observer 输出；支持剥离思考段、代码块提取、截断 JSON 逐条抢救，并向后兼容旧 JSON 数组格式。 */
export function parseObserverOutput(raw: string): ObserverOutput {
  const cleaned = prepareObserverCandidate(raw)
  if (cleaned === '') {
    return { facts: [], preferences: [], observations: [], skipped: 1 }
  }

  // 1) 直接尝试解析整体（覆盖最常见的标准 JSON 对象或旧版 JSON 数组）
  try {
    const direct = JSON.parse(cleaned) as unknown
    if (Array.isArray(direct)) {
      const facts: ObservedFact[] = []
      let skipped = 0
      for (const item of direct) {
        const f = parseFactItem(item)
        if (f === null) skipped++
        else facts.push(f)
      }
      return { facts, preferences: [], observations: [], skipped }
    }
    if (direct !== null && typeof direct === 'object') {
      return hydrateObserverRecord(direct as { facts?: unknown; preferences?: unknown; observations?: unknown })
    }
  } catch { /* 继续走平衡括号扫描与截断抢救 */ }

  // 2) 扫描所有平衡的 `{...}` 对象，优先选择包含 Observer 顶层键的最后一个完整对象
  let bestObj: { facts?: unknown; preferences?: unknown; observations?: unknown } | null = null
  for (let i = 0; i < cleaned.length; i += 1) {
    if (cleaned[i] !== '{') continue
    const end = findBalancedJsonEnd(cleaned, i, '{')
    if (end < 0) continue
    try {
      const parsed = JSON.parse(cleaned.slice(i, end + 1)) as unknown
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>
        if ('facts' in rec || 'preferences' in rec || 'observations' in rec) {
          bestObj = rec as { facts?: unknown; preferences?: unknown; observations?: unknown }
        }
      }
      i = end
    } catch { /* 非法碎片跳过 */ }
  }
  if (bestObj !== null) {
    return hydrateObserverRecord(bestObj)
  }

  // 3) 截断抢救：当思考模型耗尽 max_tokens 截断在最后一条对象中途时，优先于旧版数组回退抢救已完整闭合的条目
  //    （避免新版对象中完整闭合的内层 `"facts": [...]` 被误当成旧版顶层数组提前返回而丢弃 preferences/observations）。
  const salvaged = salvageTruncatedObserver(cleaned)
  if (salvaged !== null) return salvaged

  // 4) 兼容旧格式：扫描平衡的顶层 `[...]` 数组（不会被前导说明中的 `[1]` 撞毁）
  for (let i = 0; i < cleaned.length; i += 1) {
    if (cleaned[i] !== '[') continue
    const end = findBalancedJsonEnd(cleaned, i, '[')
    if (end < 0) continue
    try {
      const parsed = JSON.parse(cleaned.slice(i, end + 1)) as unknown
      if (Array.isArray(parsed)) {
        const facts: ObservedFact[] = []
        let skipped = 0
        for (const item of parsed) {
          const f = parseFactItem(item)
          if (f === null) skipped++
          else facts.push(f)
        }
        if (facts.length > 0 || parsed.length === 0) {
          return { facts, preferences: [], observations: [], skipped }
        }
      }
      i = end
    } catch { /* 跳过类似 [1] 或非 JSON 方括号 */ }
  }

  return { facts: [], preferences: [], observations: [], skipped: 1 }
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
