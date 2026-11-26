/**
 * T2-c / A05 交付物结构校验统一入口（`.xlsx` / `.docx` / `.md` / `.json` / `.csv`）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, extname, resolve } from 'node:path'
import { verifyDocxArtifact, type DocxVerifyStats } from './docx.ts'
import { verifyPdfArtifact, type PdfVerifyStats } from './pdf.ts'
import { verifyPngArtifact, type PngVerifyStats } from './png.ts'
import { verifyXlsxArtifact, type ArtifactProblem, type XlsxVerifyStats } from './xlsx.ts'

export type { ArtifactProblem, XlsxVerifyResult, XlsxVerifyStats } from './xlsx.ts'
export type { DocxVerifyResult, DocxVerifyStats } from './docx.ts'
export type { PngVerifyResult, PngVerifyStats } from './png.ts'
export type { PdfVerifyResult, PdfVerifyStats } from './pdf.ts'
export type { DocInspectResult } from './inspect.ts'
export { verifyXlsxArtifact } from './xlsx.ts'
export { verifyDocxArtifact } from './docx.ts'
export { verifyPngArtifact } from './png.ts'
export { verifyPdfArtifact } from './pdf.ts'
export { inspectDocumentStructure } from './inspect.ts'

export interface MarkdownVerifyStats {
  lineCount: number
  headingCount: number
  tableCount: number
  charCount: number
}

export interface JsonVerifyStats {
  bytes: number
  topLevelType: string
  keyCount?: number
}

export interface CsvVerifyStats {
  rowCount: number
  columnCount: number
  headerBlankCount: number
}

export type ArtifactVerifyStats = Partial<
  XlsxVerifyStats & DocxVerifyStats & MarkdownVerifyStats & JsonVerifyStats & CsvVerifyStats & PngVerifyStats & PdfVerifyStats
>

export interface ArtifactVerifyResult {
  ok: boolean
  kind: 'xlsx' | 'docx' | 'markdown' | 'json' | 'csv' | 'png' | 'pdf'
  filePath: string
  stats: ArtifactVerifyStats
  problems: ArtifactProblem[]
}

export function isStructuredDeliverablePath(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase()
  return ext === '.xlsx' || ext === '.docx'
}

export function verifyMarkdownArtifact(filePath: string): ArtifactVerifyResult {
  const problems: ArtifactProblem[] = []
  if (!existsSync(filePath)) {
    return {
      ok: false,
      kind: 'markdown',
      filePath,
      stats: { lineCount: 0, headingCount: 0, tableCount: 0, charCount: 0 },
      problems: [{ code: 'file-missing', detail: `文件不存在：${filePath}` }],
    }
  }
  const raw = readFileSync(filePath, 'utf8')
  const lines = raw.split(/\r?\n/)
  const charCount = raw.trim().length
  if (charCount === 0) {
    problems.push({ code: 'md-empty', detail: 'Markdown 文档为空' })
  }

  let headingCount = 0
  let prevLvl = 0
  let inCodeFence = false
  let tableCount = 0
  let inTable = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (/^```/.test(line.trim())) {
      inCodeFence = !inCodeFence
      continue
    }
    if (inCodeFence) continue

    const hm = line.match(/^(#{1,6})\s+(.+)$/)
    if (hm !== null) {
      const lvl = hm[1]!.length
      headingCount += 1
      if (prevLvl > 0 && lvl > prevLvl + 1) {
        problems.push({
          code: 'md-heading-skip',
          detail: `第 ${i + 1} 行标题从 H${prevLvl} 跳级至 H${lvl}`,
        })
      }
      prevLvl = lvl
    }

    if (/^\|.+\|\s*$/.test(line.trim())) {
      if (!inTable) {
        inTable = true
        tableCount += 1
      }
    } else {
      inTable = false
    }

    for (const img of line.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
      const target = img[1]?.trim() ?? ''
      if (target !== '' && !/^https?:\/\//i.test(target) && !target.startsWith('data:')) {
        const imgPath = resolve(dirname(filePath), target)
        if (!existsSync(imgPath)) {
          problems.push({ code: 'md-broken-image', detail: `第 ${i + 1} 行引用本地图片不存在：${target}` })
        }
      }
    }
  }

  return {
    ok: problems.length === 0,
    kind: 'markdown',
    filePath,
    stats: { lineCount: lines.length, headingCount, tableCount, charCount },
    problems,
  }
}

function hasUtf8Bom(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
}

export function verifyJsonArtifact(filePath: string): ArtifactVerifyResult {
  const resolved = resolve(filePath)
  const problems: ArtifactProblem[] = []
  if (!existsSync(resolved)) {
    return {
      ok: false,
      kind: 'json',
      filePath: resolved,
      stats: { bytes: 0, topLevelType: 'missing' },
      problems: [{ code: 'file-missing', detail: `文件不存在：${resolved}` }],
    }
  }
  const buf = readFileSync(resolved)
  let topLevelType = 'invalid'
  let keyCount: number | undefined
  if (hasUtf8Bom(buf)) {
    problems.push({
      code: 'json-utf8-bom',
      detail: '检测到 UTF-8 BOM（0xEF 0xBB 0xBF），严格 JSON 解析器会报错',
    })
  }
  const rawText = (hasUtf8Bom(buf) ? buf.subarray(3) : buf).toString('utf8')
  try {
    const parsed = JSON.parse(rawText) as unknown
    if (parsed === null) {
      topLevelType = 'null'
    } else if (Array.isArray(parsed)) {
      topLevelType = 'array'
    } else if (typeof parsed === 'object') {
      topLevelType = 'object'
      keyCount = Object.keys(parsed as Record<string, unknown>).length
    } else {
      topLevelType = typeof parsed
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    problems.push({ code: 'json-syntax-error', detail: `JSON 语法错误：${msg}` })
  }

  return {
    ok: problems.length === 0,
    kind: 'json',
    filePath: resolved,
    stats: {
      bytes: buf.length,
      topLevelType,
      ...(keyCount === undefined ? {} : { keyCount }),
    },
    problems,
  }
}

/** RFC 4180 引号感知的轻量单行 CSV 解析器。 */
function parseCsvRow(line: string): string[] {
  const cells: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        cur += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      cells.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  cells.push(cur)
  return cells
}

export function verifyCsvArtifact(filePath: string): ArtifactVerifyResult {
  const resolved = resolve(filePath)
  const problems: ArtifactProblem[] = []
  if (!existsSync(resolved)) {
    return {
      ok: false,
      kind: 'csv',
      filePath: resolved,
      stats: { rowCount: 0, columnCount: 0, headerBlankCount: 0 },
      problems: [{ code: 'file-missing', detail: `文件不存在：${resolved}` }],
    }
  }
  const buf = readFileSync(resolved)
  if (hasUtf8Bom(buf)) {
    problems.push({
      code: 'csv-utf8-bom',
      detail: '检测到 UTF-8 BOM（0xEF 0xBB 0xBF），标准 CSV/Python 读取时可能污染首列表头名',
    })
  }
  const rawText = (hasUtf8Bom(buf) ? buf.subarray(3) : buf).toString('utf8')
  const nonEmptyLines = rawText
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')

  if (nonEmptyLines.length === 0) {
    problems.push({ code: 'csv-empty', detail: 'CSV 文件为空' })
    return {
      ok: false,
      kind: 'csv',
      filePath: resolved,
      stats: { rowCount: 0, columnCount: 0, headerBlankCount: 0 },
      problems,
    }
  }

  const headerCells = parseCsvRow(nonEmptyLines[0]!)
  const columnCount = headerCells.length
  const headerBlankCount = headerCells.filter((c) => c.trim() === '').length
  if (headerBlankCount > 0) {
    problems.push({
      code: 'csv-blank-header',
      detail: `CSV 表头存在 ${headerBlankCount} 个空单元格`,
    })
  }

  for (let i = 1; i < nonEmptyLines.length; i += 1) {
    const cells = parseCsvRow(nonEmptyLines[i]!)
    if (cells.length !== columnCount) {
      problems.push({
        code: 'csv-column-mismatch',
        detail: `第 ${i + 1} 行列数 (${cells.length}) 与表头列数 (${columnCount}) 不一致`,
      })
    }
  }

  return {
    ok: problems.length === 0,
    kind: 'csv',
    filePath: resolved,
    stats: {
      rowCount: nonEmptyLines.length,
      columnCount,
      headerBlankCount,
    },
    problems,
  }
}

export function verifyArtifact(
  filePath: string,
  opts: { requireFormula?: boolean } = {},
): ArtifactVerifyResult {
  const resolved = resolve(filePath)
  const ext = extname(resolved).toLowerCase()
  if (ext === '.xlsx') {
    const r = verifyXlsxArtifact(resolved, opts)
    return { ...r, filePath: resolved }
  }
  if (ext === '.docx') {
    const r = verifyDocxArtifact(resolved)
    return { ...r, filePath: resolved }
  }
  if (ext === '.md' || ext === '.markdown') {
    return verifyMarkdownArtifact(resolved)
  }
  if (ext === '.json') {
    return verifyJsonArtifact(resolved)
  }
  if (ext === '.csv') {
    return verifyCsvArtifact(resolved)
  }
  if (ext === '.png') {
    return verifyPngArtifact(resolved)
  }
  if (ext === '.pdf') {
    return verifyPdfArtifact(resolved)
  }
  return {
    ok: false,
    kind: 'markdown',
    filePath: resolved,
    stats: {},
    problems: [{ code: 'unsupported-extension', detail: `不支持的结构校验扩展名：${ext || '(无)'}（支持 .xlsx / .docx / .md / .json / .csv / .png / .pdf）` }],
  }
}
