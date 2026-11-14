/**
 * 查询侧时间线索解析（P1a，2026-11-14）。
 *
 * 为什么需要：LongMemEval 的 temporal-reasoning 题经常在**问题里**给时间线索
 * （yesterday / 3 days ago / last week / in 2023 / on 10 April 2023），
 * 而现有检索只用词面匹配，线索被整体丢掉——这一类占 80/263 漏检。
 *
 * 边界：**只解析明确形态，不猜**。解析失败返回空数组，调用方不得把空数组
 * 当成别的含义。时间基准是 `nowMs`，窗口一律 UTC 半开区间 [fromMs, toMs]。
 */
import { parseTime } from './time.ts'

export interface TemporalHint {
  fromMs: number
  toMs: number
  label: string
}

const DAY = 86_400_000

const MONTHS: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
}

function startOfUtcDay(ms: number): number {
  const d = new Date(ms)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
}

function dayWindow(ms: number): { fromMs: number; toMs: number } {
  const fromMs = startOfUtcDay(ms)
  return { fromMs, toMs: fromMs + DAY - 1 }
}

function monthWindow(year: number, month: number): { fromMs: number; toMs: number } {
  // Date.UTC 会规范化越界的 month（0..11 之外），所以 month-1 也能正确回退年份
  const fromMs = Date.UTC(year, month, 1)
  const next = new Date(fromMs)
  const toMs = Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 1) - 1
  return { fromMs, toMs }
}

function yearWindow(year: number): { fromMs: number; toMs: number } {
  return { fromMs: Date.UTC(year, 0, 1), toMs: Date.UTC(year + 1, 0, 1) - 1 }
}

export function parseTemporalHints(text: string, nowMs: number): TemporalHint[] {
  if (text.trim() === '') return []
  const lower = text.toLowerCase()
  const today = startOfUtcDay(nowMs)
  const out: TemporalHint[] = []
  const seen = new Set<string>()
  const push = (label: string, w: { fromMs: number; toMs: number }): void => {
    const key = `${w.fromMs}|${w.toMs}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ ...w, label })
  }

  // ---- 相对日期 ----
  if (/\btoday\b/.test(lower)) push('today', dayWindow(today))
  if (/\byesterday\b/.test(lower)) push('yesterday', dayWindow(today - DAY))
  if (/\blast week\b/.test(lower)) push('last week', { fromMs: today - 7 * DAY, toMs: today - 1 })
  if (/\blast month\b/.test(lower)) {
    const d = new Date(today)
    push('last month', monthWindow(d.getUTCFullYear(), d.getUTCMonth() - 1))
  }
  if (/\blast year\b/.test(lower)) {
    const d = new Date(today)
    push('last year', yearWindow(d.getUTCFullYear() - 1))
  }

  const ago = /\b(\d+)\s+(days?|weeks?|months?|years?)\s+ago\b/.exec(lower)
  if (ago !== null) {
    const n = Number(ago[1])
    const unit = ago[2]
    if (Number.isFinite(n) && n > 0) {
      if (unit.startsWith('day')) {
        push(`${n} days ago`, dayWindow(today - n * DAY))
      } else if (unit.startsWith('week')) {
        // n 个整周之前的那 7 天：1 week ago = [today-7d, today-1]
        push(`${n} week${n === 1 ? '' : 's'} ago`, { fromMs: today - n * 7 * DAY, toMs: today - (n - 1) * 7 * DAY - 1 })
      } else if (unit.startsWith('month')) {
        const d = new Date(today)
        push(`${n} month${n === 1 ? '' : 's'} ago`, monthWindow(d.getUTCFullYear(), d.getUTCMonth() - n))
      } else {
        const d = new Date(today)
        push(`${n} year${n === 1 ? '' : 's'} ago`, yearWindow(d.getUTCFullYear() - n))
      }
    }
  }

  // ---- 绝对日期：交给已有的 parseTime，不重写解析规则 ----
  const datePatterns = [
    /\b\d{4}-\d{2}-\d{2}\b/,
    /\b\d{4}\/\d{1,2}\/\d{1,2}\b/,
    /\b\d{1,2}\s+[A-Za-z]+\s+\d{4}\b/,
    /\b[A-Za-z]+\s+\d{1,2},?\s+\d{4}\b/,
  ]
  for (const re of datePatterns) {
    const m = re.exec(text)
    if (m === null) continue
    const ms = parseTime(m[0])
    if (ms !== null) push(m[0], dayWindow(ms))
  }

  // ---- in <Month> <YYYY> / in <YYYY> ----
  const monthYear = /\bin\s+([a-z]+)\s+(\d{4})\b/.exec(lower)
  if (monthYear !== null) {
    const month = MONTHS[monthYear[1]]
    if (month !== undefined) push(`${monthYear[1]} ${monthYear[2]}`, monthWindow(Number(monthYear[2]), month))
  }
  const year = /\bin\s+(\d{4})\b/.exec(lower)
  if (year !== null) push(year[1], yearWindow(Number(year[1])))

  return out.sort((a, b) => a.fromMs - b.fromMs)
}
