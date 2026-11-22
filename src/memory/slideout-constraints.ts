/**
 * 滑出前关键约束即时抽取（P1-c 后半 / ADR-03 / ADR-13）。
 *
 * 在会话触发压缩或写出 `compaction/summary` 时，对将被折叠/滑出的用户轮次做确定性规则扫描，
 * 抽取显式声明的关键约束并幂等写入 `mem_facts`（`inferred` / `model-inferred`），
 * 仅标记 `proposePinFact`（`proposed_pin = 1`，绝不越权置 `pinned = 1`）。
 */
import type { MemoryStore } from './store.ts'
import { minSourceTrust } from './trust.ts'
import type { SourceTrust } from './types.ts'

export interface SlideOutTurnInput {
  turnId: string
  speaker: string
  text: string
  sourceTrust?: SourceTrust
}

export interface ParsedConstraint {
  key: string | null
  text: string
}

export interface ExtractedConstraint {
  key: string | null
  text: string
  sourceTurnId: string
  sourceTrust?: SourceTrust
}

const SYNTHETIC_PREFIXES = [
  '[记忆检索]',
  '[长期稳定上下文',
  '[自主动机]',
  '[情绪状态]',
  '[技能',
  '[会话回顾]',
  '[任务提醒]',
  '[owner-ui]',
] as const

const CONSTRAINT_CUE_RE = /(?:约束|要求|规则|限制|前提|底线|务必|必须|不要|禁止|不得|切忌|记住|确认以下|以下约束|固定为|设定为|保持|\bconstraint\b|\bconstraints\b|\brequirement\b|\brequirements\b|\brule\b|\brules\b|\bmust\s+not\b|\bmust\b|\bnever\b|\balways\b|\bdo\s+not\b|\bdon't\b|\bremember\s+that\b|\bkeep\s+in\s+mind\b)/i
const HEADER_CUE_RE = /(?:约束|要求|规则|限制|前提|底线|记住|如下|constraint|constraints|requirement|requirements|rule|rules)/i
const LIST_INTRO_RE = /(?:以下(?:约束|要求|规则|内容)?|下列|几个(?:约束|规则)|下面\s*\d+\s*个(?:约束|要求|规则)|(?:constraint|rule|requirement)s?\s*[:：]|[:：]\s*$)/i
const ACK_TAIL_RE = /^(?:现在)?(?:请)?只?回复|^please\s+(?:only\s+)?reply/i
const KEY_STOPWORDS_RE = /^(?:must|never|always|should|do|don't|please|remember|note|不要|禁止|不得|必须|务必|记住|切忌|以下|下面|请)$/i
const VALUE_CUE_RE = /\b(?:must|never|should|not|be|are|is)\b|必须|不要|禁止|不得/i

function isSyntheticMessage(text: string): boolean {
  const t = text.trim()
  return SYNTHETIC_PREFIXES.some((prefix) => t.startsWith(prefix))
}

function stripBulletPrefix(line: string): { text: string; isBullet: boolean } {
  const m = /^(?:[-*•]+|\(?\d+[.)、]|\[\d+\])\s*(.+)$/.exec(line.trim())
  if (m === null) return { text: line.trim(), isBullet: false }
  return { text: m[1]!.trim(), isBullet: true }
}

function cleanClause(raw: string): string {
  return raw
    .trim()
    .replace(/^[\s\-*•·、,，;；:：.。]+/, '')
    .replace(/[\s;；,，、.。]+$/, '')
    .replace(/^(?:记住|请记住|务必记住|注意|请务必)[,，:：\s]+/, '')
    .trim()
}

function looksLikePureQuestion(clause: string): boolean {
  const t = clause.trim()
  if (t === '') return true
  if (/[?？]$/.test(t) && !/[:：=]/.test(t)) return true
  if (/(?:是什么|有哪些|还记得|对吗|是不是|请(?:逐条)?列出|请回答)[?？]?$/.test(t) && !/[:：=]/.test(t)) {
    return true
  }
  return false
}

function extractKeyFromClause(clause: string, insideStructuredList: boolean): string | null {
  const kv = /^([A-Za-z0-9_\u4e00-\u9fff-]{1,16})\s*[:：=]\s*(.+)$/.exec(clause)
  if (kv !== null) {
    const k = kv[1]!.trim()
    if (!/^https?$/i.test(k) && !KEY_STOPWORDS_RE.test(k)) return k
  }
  if (insideStructuredList) {
    const spaceKv = /^([A-Za-z0-9_\u4e00-\u9fff]{1,8})\s+([^\s].{0,48})$/.exec(clause)
    if (spaceKv !== null) {
      const k = spaceKv[1]!.trim()
      const v = spaceKv[2]!.trim()
      if (!KEY_STOPWORDS_RE.test(k) && !VALUE_CUE_RE.test(v) && !/\s{2,}/.test(v)) {
        return k
      }
    }
  }
  return null
}

function splitHeaderAndBody(line: string): { unwrapped: boolean; body: string } {
  const sep = /[:：]/.exec(line)
  if (sep === null) return { unwrapped: false, body: line }
  const lhs = line.slice(0, sep.index).trim()
  const rhs = line.slice(sep.index + 1).trim()
  if (rhs !== '' && HEADER_CUE_RE.test(lhs)) {
    return { unwrapped: true, body: rhs }
  }
  return { unwrapped: false, body: line }
}

function stripQuotedText(s: string): string {
  return s.replace(/「[^」]*」/g, '').replace(/"[^"]*"/g, '')
}

function splitCandidateSegments(body: string, unwrapped: boolean): string[] {
  // 按中文句号/英文句号（排除小数点如 7.5 与路径 .env/.ts）切句，并剔除「只回复…」尾句
  const sentences = body
    .split(/(?:。+|(?<!\.)\.(?=\s|$))/)
    .map((s) => s.trim())
    .filter((s) => s !== '' && !ACK_TAIL_RE.test(stripQuotedText(s)))

  const segments: string[] = []
  for (const sent of sentences) {
    const bySemicolon = sent.split(/[;；]/).map((s) => s.trim()).filter((s) => s !== '')
    if (bySemicolon.length > 1) {
      segments.push(...bySemicolon)
      continue
    }
    if (unwrapped) {
      const byComma = sent.split(/[，、]/).map((s) => s.trim()).filter((s) => s !== '')
      if (byComma.length >= 2) {
        const structuredCount = byComma.filter(
          (item) => extractKeyFromClause(item, true) !== null || CONSTRAINT_CUE_RE.test(item),
        ).length
        if (structuredCount >= 2) {
          segments.push(...byComma)
          continue
        }
      }
    }
    segments.push(sent)
  }
  return segments
}

export function parseConstraintsFromText(text: string): ParsedConstraint[] {
  if (typeof text !== 'string' || text.trim() === '' || isSyntheticMessage(text)) {
    return []
  }

  const results: ParsedConstraint[] = []
  const seen = new Set<string>()
  let inListContext = false

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmedLine = rawLine.trim()
    if (trimmedLine === '') continue

    const { text: withoutBullet, isBullet } = stripBulletPrefix(trimmedLine)
    const hasCue = CONSTRAINT_CUE_RE.test(stripQuotedText(withoutBullet))
    const introducesList = hasCue && LIST_INTRO_RE.test(withoutBullet)

    if (!hasCue && !(inListContext && isBullet)) {
      if (!isBullet) inListContext = false
      continue
    }

    const { unwrapped, body } = splitHeaderAndBody(withoutBullet)
    if (introducesList) {
      inListContext = true
      if (unwrapped && body === '') continue
      if (withoutBullet.endsWith(':') || withoutBullet.endsWith('：')) continue
    }

    const structured = inListContext || isBullet || unwrapped
    const segments = splitCandidateSegments(body, unwrapped)
    for (const seg of segments) {
      const cleaned = cleanClause(seg)
      if (cleaned.length < 2 || cleaned.length > 200) continue
      if (looksLikePureQuestion(cleaned)) continue

      const key = extractKeyFromClause(cleaned, structured)
      if (!hasCue && !structured && key === null) continue
      // 若整行是从纯 header 解开且仍包含无实质的提示词（如单独一句「已记住」），丢弃
      if (!CONSTRAINT_CUE_RE.test(stripQuotedText(cleaned)) && key === null && !inListContext && !unwrapped) {
        continue
      }

      const norm = cleaned.toLowerCase()
      if (seen.has(norm)) continue
      seen.add(norm)
      results.push({ key, text: cleaned })
    }
  }

  return results
}

export function extractSlideOutConstraints(
  store: MemoryStore,
  turns: readonly SlideOutTurnInput[],
  opts: { sessionId?: string; maxConstraints?: number } = {},
): { extracted: number; added: number; factIds: string[] } {
  const maxConstraints = Math.max(1, Math.floor(opts.maxConstraints ?? 20))
  const candidates: ExtractedConstraint[] = []
  const seenText = new Set<string>()

  for (const turn of turns) {
    if (turn.speaker !== 'user') continue
    const parsed = parseConstraintsFromText(turn.text)
    for (const item of parsed) {
      const norm = item.text.toLowerCase()
      if (seenText.has(norm)) continue
      seenText.add(norm)
      candidates.push({
        key: item.key,
        text: item.text,
        sourceTurnId: turn.turnId,
        ...(turn.sourceTrust === undefined ? {} : { sourceTrust: turn.sourceTrust }),
      })
      if (candidates.length >= maxConstraints) break
    }
    if (candidates.length >= maxConstraints) break
  }

  const factIds: string[] = []
  let added = 0
  for (const item of candidates) {
    const existing = store.findActiveFact('博士', '会话约束', item.text)
    if (existing !== null) {
      factIds.push(existing.factId)
      if (!existing.pinned && !existing.proposedPin) {
        try {
          store.proposePinFact({
            actor: 'system',
            factId: existing.factId,
            reason: `slide-out constraint${opts.sessionId ? ` (${opts.sessionId})` : ''}`,
          })
        } catch { /* 不阻断其余条目 */ }
      }
      continue
    }

    const derivedTrust = minSourceTrust([item.sourceTrust ?? 'local', 'local'])
    const factId = store.assertFact({
      actor: 'system',
      subject: '博士',
      predicate: '会话约束',
      object: item.text,
      slot: item.key ?? '会话约束',
      provenance: 'inferred',
      confirmationBasis: 'model-inferred',
      origin: 'live',
      importance: 0.85,
      sourceTurnIds: [item.sourceTurnId],
      ...(derivedTrust === 'local' ? {} : { sourceTrust: derivedTrust }),
    })
    added += 1
    factIds.push(factId)
    try {
      store.proposePinFact({
        actor: 'system',
        factId,
        reason: `slide-out constraint${opts.sessionId ? ` (${opts.sessionId})` : ''}`,
      })
    } catch { /* 提议钉住失败不影响事实已落库 */ }
  }

  return { extracted: candidates.length, added, factIds }
}
