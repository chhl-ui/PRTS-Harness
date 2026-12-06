/**
 * 只读文档结构探针（Stage 2 工具补齐 2：`prts_doc_inspect` 底层实现）。
 *
 * 一步返回 `.xlsx` / `.docx` / `.pdf` / `.csv` / `.json` / `.png` 的页数、工作表、
 * 表头、标题大纲或像素尺寸，消除模型多轮写 `pwsh` 试探脚本。纯只读、零外部依赖。
 */
import { existsSync, readFileSync } from 'node:fs'
import { extname, resolve } from 'node:path'
import { verifyPdfArtifact } from './pdf.ts'
import { verifyPngArtifact } from './png.ts'
import { decodeXmlEntities, openZipArchive, type ZipArchive } from './zip.ts'

function readOptionalText(zip: ZipArchive, entryName: string): string | null {
  return zip.has(entryName) ? zip.readText(entryName) : null
}

export interface DocInspectResult {
  ok: boolean
  kind: string
  filePath: string
  summary: string
  structure: Record<string, unknown>
}

function inspectXlsx(filePath: string): DocInspectResult {
  const zip = openZipArchive(filePath)
  const wbXml = readOptionalText(zip, 'xl/workbook.xml')
  const relsXml = readOptionalText(zip, 'xl/_rels/workbook.xml.rels')
  const ssXml = readOptionalText(zip, 'xl/sharedStrings.xml')
  if (wbXml === null) {
    return { ok: false, kind: 'xlsx', filePath, summary: '无效 .xlsx：缺少 xl/workbook.xml', structure: {} }
  }
  const shared: string[] = []
  if (ssXml !== null) {
    for (const si of ssXml.matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g)) {
      const parts: string[] = []
      for (const t of (si[1] ?? '').matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)) {
        parts.push(decodeXmlEntities(t[1] ?? ''))
      }
      shared.push(parts.join(''))
    }
  }
  const relMap = new Map<string, string>()
  if (relsXml !== null) {
    for (const m of relsXml.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
      const attrs = m[1] ?? ''
      const id = attrs.match(/\bId="([^"]+)"/)?.[1]
      const target = attrs.match(/\bTarget="([^"]+)"/)?.[1]
      if (id !== undefined && target !== undefined) {
        const clean = target.replace(/^\/+/, '')
        relMap.set(id, clean.startsWith('xl/') ? clean : `xl/${clean}`)
      }
    }
  }
  const sheets: Array<{ name: string; rows: number; columns: number; headers: string[] }> = []
  for (const m of wbXml.matchAll(/<(?:\w+:)?sheet\b([^>]*?)\/?>/g)) {
    const attrs = m[1] ?? ''
    const name = decodeXmlEntities(attrs.match(/\bname="([^"]+)"/)?.[1] ?? `Sheet${sheets.length + 1}`)
    const rid = attrs.match(/\br:id="([^"]+)"/)?.[1]
    const entry = (rid !== undefined ? relMap.get(rid) : undefined) ?? `xl/worksheets/sheet${sheets.length + 1}.xml`
    const xml = readOptionalText(zip, entry)
    if (xml === null) { sheets.push({ name, rows: 0, columns: 0, headers: [] }); continue }
    const rowMatches = [...xml.matchAll(/<(?:\w+:)?row\b[^>]*>([\s\S]*?)<\/(?:\w+:)?row>/g)]
    const headers: string[] = []
    if (rowMatches.length > 0) {
      for (const cm of rowMatches[0]![1]!.matchAll(/<(?:\w+:)?c\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?c>/g)) {
        const cAttrs = cm[1] ?? ''
        const cBody = cm[2] ?? ''
        const t = cAttrs.match(/\bt="([^"]+)"/)?.[1] ?? ''
        let val = ''
        if (t === 'inlineStr') {
          val = decodeXmlEntities(cBody.match(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/)?.[1] ?? '')
        } else {
          const rawV = cBody.match(/<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/)?.[1] ?? ''
          val = t === 's' ? (shared[Number(rawV)] ?? '') : decodeXmlEntities(rawV)
        }
        headers.push(val)
        if (headers.length >= 20) break
      }
    }
    sheets.push({ name, rows: rowMatches.length, columns: headers.length, headers })
  }
  const summary = `XLSX 共 ${sheets.length} 个工作表：`
    + sheets.map((s) => `${s.name}(${s.rows}行, 表头:[${s.headers.join(', ')}])`).join('；')
  return { ok: true, kind: 'xlsx', filePath, summary, structure: { sheetCount: sheets.length, sheets } }
}

function inspectDocx(filePath: string): DocInspectResult {
  const zip = openZipArchive(filePath)
  const docXml = readOptionalText(zip, 'word/document.xml')
  if (docXml === null) {
    return { ok: false, kind: 'docx', filePath, summary: '无效 .docx：缺少 word/document.xml', structure: {} }
  }
  const paragraphs = [...docXml.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)]
  const headings: string[] = []
  for (const pm of paragraphs) {
    const pXml = pm[0]
    const style = pXml.match(/<w:pStyle\b[^>]*\bw:val="([^"]+)"/)?.[1] ?? ''
    if (/^(?:Heading|标题|[Hh]\d)/i.test(style) || /<w:outlineLvl\b/.test(pXml)) {
      const txt = [...pXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => decodeXmlEntities(m[1] ?? '')).join('').trim()
      if (txt !== '') headings.push(txt)
      if (headings.length >= 20) break
    }
  }
  const tables: Array<{ rows: number; headers: string[] }> = []
  for (const tm of docXml.matchAll(/<w:tbl\b[\s\S]*?<\/w:tbl>/g)) {
    const rows = [...tm[0].matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)]
    const headers: string[] = []
    if (rows.length > 0) {
      for (const cell of rows[0]![0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)) {
        const txt = [...cell[0].matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => decodeXmlEntities(m[1] ?? '')).join('').trim()
        headers.push(txt)
        if (headers.length >= 20) break
      }
    }
    tables.push({ rows: rows.length, headers })
  }
  const summary = `DOCX 共 ${paragraphs.length} 段、${headings.length} 个标题、${tables.length} 张表格`
  return {
    ok: true, kind: 'docx', filePath, summary,
    structure: { paragraphCount: paragraphs.length, headings, tableCount: tables.length, tables },
  }
}

function inspectPdf(filePath: string): DocInspectResult {
  const res = verifyPdfArtifact(filePath)
  const raw = existsSync(filePath) ? readFileSync(filePath, 'latin1') : ''
  const title = raw.match(/\/Title\s*\(([^)]{1,120})\)/)?.[1]
  const summary = `PDF v${res.stats.version || '?'}：${res.stats.pageCount} 页，${res.stats.bytes} 字节，${res.stats.streamCount} 个流`
    + (res.ok ? '' : `（异常：${res.problems.map((p) => p.code).join(', ')}）`)
  return {
    ok: res.ok, kind: 'pdf', filePath, summary,
    structure: { ...res.stats, ...(title === undefined ? {} : { title }), problems: res.problems },
  }
}

function inspectCsv(filePath: string): DocInspectResult {
  const buf = readFileSync(filePath)
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
  const lines = (hasBom ? buf.subarray(3) : buf).toString('utf8').split(/\r?\n/).filter((l) => l.trim() !== '')
  const headers = lines.length === 0 ? [] : lines[0]!.split(',').map((s) => s.trim().replace(/^"|"$/g, ''))
  const summary = `CSV 共 ${lines.length} 行、${headers.length} 列，表头：[${headers.slice(0, 20).join(', ')}]${hasBom ? '（含 UTF-8 BOM）' : ''}`
  return {
    ok: lines.length > 0, kind: 'csv', filePath, summary,
    structure: { rowCount: lines.length, columnCount: headers.length, headers: headers.slice(0, 20), hasBom },
  }
}

function inspectJson(filePath: string): DocInspectResult {
  const buf = readFileSync(filePath)
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
  const text = (hasBom ? buf.subarray(3) : buf).toString('utf8')
  try {
    const parsed = JSON.parse(text) as unknown
    if (Array.isArray(parsed)) {
      const itemKeys = parsed[0] !== null && typeof parsed[0] === 'object' ? Object.keys(parsed[0] as Record<string, unknown>).slice(0, 20) : []
      return {
        ok: true, kind: 'json', filePath,
        summary: `JSON 数组，共 ${parsed.length} 项${itemKeys.length > 0 ? `，首项键：[${itemKeys.join(', ')}]` : ''}`,
        structure: { topLevelType: 'array', length: parsed.length, itemKeys, hasBom },
      }
    }
    if (parsed !== null && typeof parsed === 'object') {
      const keys = Object.keys(parsed as Record<string, unknown>)
      return {
        ok: true, kind: 'json', filePath,
        summary: `JSON 对象，共 ${keys.length} 键：[${keys.slice(0, 20).join(', ')}]`,
        structure: { topLevelType: 'object', keyCount: keys.length, keys: keys.slice(0, 40), hasBom },
      }
    }
    return { ok: true, kind: 'json', filePath, summary: `JSON 标量 (${typeof parsed})`, structure: { topLevelType: typeof parsed, hasBom } }
  } catch (error) {
    return {
      ok: false, kind: 'json', filePath,
      summary: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
      structure: { hasBom },
    }
  }
}

export function inspectDocumentStructure(filePath: string): DocInspectResult {
  const resolved = resolve(filePath)
  if (!existsSync(resolved)) {
    return { ok: false, kind: 'missing', filePath: resolved, summary: `文件不存在：${resolved}`, structure: {} }
  }
  const ext = extname(resolved).toLowerCase()
  if (ext === '.xlsx') return inspectXlsx(resolved)
  if (ext === '.docx') return inspectDocx(resolved)
  if (ext === '.pdf') return inspectPdf(resolved)
  if (ext === '.csv') return inspectCsv(resolved)
  if (ext === '.json') return inspectJson(resolved)
  if (ext === '.png') {
    const res = verifyPngArtifact(resolved)
    return {
      ok: res.ok, kind: 'png', filePath: resolved,
      summary: `PNG ${res.stats.width}x${res.stats.height}（bitDepth=${res.stats.bitDepth}, 非空白像素 ${(res.stats.nonBlankPixelRatio * 100).toFixed(1)}%）`,
      structure: { ...res.stats, problems: res.problems },
    }
  }
  return {
    ok: false, kind: 'unsupported', filePath: resolved,
    summary: `不支持的探针格式：${ext || '(无)'}（支持 .xlsx / .docx / .pdf / .csv / .json / .png）`,
    structure: {},
  }
}
