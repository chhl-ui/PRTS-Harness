/**
 * 外部静态知识库分块器（ADR-23 / P2-c）：
 * 按 Markdown 章节标题与空行切分语义段落，保持 `heading` 归属并按滑窗重叠控制单块字符上限。
 */

export interface ChunkOptions {
  maxChunkChars?: number
  overlapChars?: number
  /**
   * 各页起始字符偏移（升序）。PDF 提取器给出后，每块带 1 起的页号；
   * 不传则 page 为 null（纯文本 / Markdown 没有页概念）。
   */
  pageStarts?: readonly number[]
}

export interface RawChunk {
  chunkIndex: number
  heading: string | null
  page: number | null
  /** 原文的连续切片（LF 归一化后）；`content.slice(charStart, charEnd)` 必须逐字相等。 */
  text: string
  charStart: number
  charEnd: number
  tokenEstimate: number
}

/** 把调用方给的页起点规范化：只留有限非负数、升序去重；空数组视同不传。 */
function normalizePageStarts(raw: readonly number[] | undefined): number[] {
  if (raw === undefined) return []
  const cleaned: number[] = []
  for (const v of raw) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) continue
    cleaned.push(Math.floor(v))
  }
  cleaned.sort((a, b) => a - b)
  const out: number[] = []
  for (const v of cleaned) if (out.length === 0 || v !== out[out.length - 1]) out.push(v)
  return out
}

/** 偏移落在第几页（1 起）；页起点为空时返回 null。 */
function pageOf(starts: readonly number[], offset: number): number | null {
  if (starts.length === 0) return null
  let page = 1
  for (let i = 0; i < starts.length; i += 1) {
    if (starts[i] <= offset) page = i + 1
    else break
  }
  return page
}

const DEFAULT_MAX_CHUNK_CHARS = 1200
const DEFAULT_OVERLAP_CHARS = 120
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/

interface Block {
  heading: string | null
  text: string
  charStart: number
  charEnd: number
}

/** 将文档切分为带章节归属、字符区间与 token 估算的确定性分块列表。 */
export function chunkDocument(content: string, opts: ChunkOptions = {}): RawChunk[] {
  const normalized = content.replace(/\r\n?/g, '\n')
  if (normalized.trim() === '') return []

  const maxChunkChars = Math.max(
    16,
    typeof opts.maxChunkChars === 'number' && Number.isFinite(opts.maxChunkChars)
      ? Math.floor(opts.maxChunkChars)
      : DEFAULT_MAX_CHUNK_CHARS,
  )
  const rawOverlap = typeof opts.overlapChars === 'number' && Number.isFinite(opts.overlapChars)
    ? Math.max(0, Math.floor(opts.overlapChars))
    : DEFAULT_OVERLAP_CHARS
  const overlapChars = Math.min(Math.floor(maxChunkChars / 3), rawOverlap)
  const stride = Math.max(1, maxChunkChars - overlapChars)
  const pageStarts = normalizePageStarts(opts.pageStarts)

  // 第一步：按标题行与空行切出自然段落块
  const lines = normalized.split('\n')
  const blocks: Block[] = []
  let activeHeading: string | null = null
  let bufLines: string[] = []
  let bufStart = 0
  let offset = 0

  const flushBuf = (endPos: number): void => {
    if (bufLines.length === 0) return
    const text = bufLines.join('\n').trim()
    bufLines = []
    if (text === '') return
    const rawBlock = normalized.slice(bufStart, endPos)
    const leadWs = rawBlock.search(/\S/)
    const charStart = leadWs >= 0 ? bufStart + leadWs : bufStart
    const charEnd = charStart + text.length
    blocks.push({ heading: activeHeading, text, charStart, charEnd })
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const lineEnd = offset + line.length
    const hMatch = HEADING_RE.exec(line)
    if (hMatch !== null) {
      flushBuf(offset)
      activeHeading = hMatch[2].trim()
      bufStart = offset
      bufLines.push(line)
    } else if (line.trim() === '') {
      flushBuf(offset)
    } else {
      if (bufLines.length === 0) bufStart = offset
      bufLines.push(line)
    }
    offset = lineEnd + (i < lines.length - 1 ? 1 : 0)
  }
  flushBuf(normalized.length)

  if (blocks.length === 0) return []

  // 第二步：同节内合并短段落，超长段落按滑窗步长切分
  const chunks: RawChunk[] = []
  let curHeading: string | null = blocks[0].heading
  let curText = ''
  let curStart = blocks[0].charStart
  let curEnd = blocks[0].charEnd

  const emitChunk = (heading: string | null, charStart: number, charEnd: number): void => {
    // 正文取**原文的连续切片**，不做二次 trim：引用契约要求「excerpt 逐字等于源」，
    // 合并段落之间的空白也来自原文。`charStart/charEnd` 因此永远能回切出同一段文本。
    const text = normalized.slice(charStart, charEnd)
    if (text.trim() === '') return
    chunks.push({
      chunkIndex: chunks.length,
      heading,
      page: pageOf(pageStarts, charStart),
      text,
      charStart,
      charEnd,
      tokenEstimate: Math.max(1, Math.ceil(text.trim().length / 3)),
    })
  }

  const flushMerged = (): void => {
    if (curText === '') return
    emitChunk(curHeading, curStart, curEnd)
    curText = ''
  }

  for (const b of blocks) {
    if (b.text.length > maxChunkChars) {
      flushMerged()
      for (let pos = 0; pos < b.text.length; pos += stride) {
        const end = Math.min(b.text.length, pos + maxChunkChars)
        emitChunk(b.heading, b.charStart + pos, b.charStart + end)
        if (end >= b.text.length) break
      }
      curHeading = b.heading
      continue
    }

    if (curText === '') {
      curHeading = b.heading
      curText = b.text
      curStart = b.charStart
      curEnd = b.charEnd
      continue
    }

    const candidate = normalized.slice(curStart, b.charEnd)
    if (b.heading === curHeading && candidate.length <= maxChunkChars) {
      curText = candidate
      curEnd = b.charEnd
    } else {
      flushMerged()
      curHeading = b.heading
      curText = b.text
      curStart = b.charStart
      curEnd = b.charEnd
    }
  }
  flushMerged()

  return chunks
}
