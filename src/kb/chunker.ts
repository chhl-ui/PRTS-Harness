/**
 * 外部静态知识库分块器（ADR-23 / P2-c）：
 * 按 Markdown 章节标题与空行切分语义段落，保持 `heading` 归属并按滑窗重叠控制单块字符上限。
 */

export interface ChunkOptions {
  maxChunkChars?: number
  overlapChars?: number
}

export interface RawChunk {
  chunkIndex: number
  heading: string | null
  text: string
  charStart: number
  charEnd: number
  tokenEstimate: number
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

  const emitChunk = (heading: string | null, text: string, charStart: number, charEnd: number): void => {
    const trimmed = text.trim()
    if (trimmed === '') return
    chunks.push({
      chunkIndex: chunks.length,
      heading,
      text: trimmed,
      charStart,
      charEnd,
      tokenEstimate: Math.max(1, Math.ceil(trimmed.length / 3)),
    })
  }

  const flushMerged = (): void => {
    if (curText === '') return
    emitChunk(curHeading, curText, curStart, curEnd)
    curText = ''
  }

  for (const b of blocks) {
    if (b.text.length > maxChunkChars) {
      flushMerged()
      for (let pos = 0; pos < b.text.length; pos += stride) {
        const end = Math.min(b.text.length, pos + maxChunkChars)
        const slice = b.text.slice(pos, end)
        emitChunk(b.heading, slice, b.charStart + pos, b.charStart + end)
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

    const candidate = `${curText}\n\n${b.text}`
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
