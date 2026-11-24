/**
 * `.docx` 确定性结构校验器（T2-c / A05）：
 * 核验 OOXML 文档骨架、非空正文、标题层级连续性（禁止跳级）、表格列跨度一致性与表头非空、内嵌图片/媒体非空不断链。
 */
import { decodeXmlEntities, openZipArchive } from './zip.ts'
import type { ArtifactProblem } from './xlsx.ts'

export interface DocxVerifyStats {
  paragraphCount: number
  headingCount: number
  tableCount: number
  mediaCount: number
  charCount: number
}

export interface DocxVerifyResult {
  ok: boolean
  kind: 'docx'
  stats: DocxVerifyStats
  problems: ArtifactProblem[]
}

function extractParagraphText(pXml: string): string {
  const parts: string[] = []
  for (const m of pXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)) {
    parts.push(decodeXmlEntities(m[1] ?? ''))
  }
  return parts.join('').trim()
}

function detectHeadingLevel(pXml: string, styleLevelById: ReadonlyMap<string, number>): number | null {
  const pPr = pXml.match(/<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/)?.[1]
  if (pPr === undefined) return null

  const styleId = pPr.match(/<w:pStyle\b[^>]*\bw:val="([^"]+)"/)?.[1]
  if (styleId !== undefined) {
    const mapped = styleLevelById.get(styleId)
    if (mapped !== undefined) return mapped
    const hMatch = styleId.match(/^(?:Heading\s*|标题\s*)([1-9])$/i)
    if (hMatch !== null) return Number(hMatch[1])
  }

  const outline = pPr.match(/<w:outlineLvl\b[^>]*\bw:val="(\d+)"/)?.[1]
  if (outline !== undefined) {
    const lvl = Number(outline) + 1
    if (lvl >= 1 && lvl <= 9) return lvl
  }
  return null
}

function parseStylesHeadingMap(stylesXml: string | null): Map<string, number> {
  const map = new Map<string, number>()
  if (stylesXml === null) return map
  for (const m of stylesXml.matchAll(/<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g)) {
    const attrs = m[1] ?? ''
    const body = m[2] ?? ''
    const styleId = attrs.match(/\bw:styleId="([^"]+)"/)?.[1]
    if (styleId === undefined) continue
    const nameVal = body.match(/<w:name\b[^>]*\bw:val="([^"]+)"/)?.[1] ?? ''
    const hMatch = nameVal.match(/^(?:heading\s*|标题\s*)([1-9])$/i)
    if (hMatch !== null) {
      map.set(styleId, Number(hMatch[1]))
      continue
    }
    const outline = body.match(/<w:outlineLvl\b[^>]*\bw:val="(\d+)"/)?.[1]
    if (outline !== undefined) {
      const lvl = Number(outline) + 1
      if (lvl >= 1 && lvl <= 9) map.set(styleId, lvl)
    }
  }
  return map
}

function parseDocRels(relsXml: string | null): Map<string, { target: string; external: boolean }> {
  const map = new Map<string, { target: string; external: boolean }>()
  if (relsXml === null) return map
  for (const m of relsXml.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
    const attrs = m[1] ?? ''
    const id = attrs.match(/\bId="([^"]+)"/)?.[1]
    const target = attrs.match(/\bTarget="([^"]+)"/)?.[1]
    const mode = attrs.match(/\bTargetMode="([^"]+)"/)?.[1]
    if (id !== undefined && target !== undefined) {
      map.set(id, { target, external: mode === 'External' })
    }
  }
  return map
}

export function verifyDocxArtifact(filePath: string): DocxVerifyResult {
  const problems: ArtifactProblem[] = []
  let zip
  try {
    zip = openZipArchive(filePath)
  } catch (error) {
    return {
      ok: false,
      kind: 'docx',
      stats: { paragraphCount: 0, headingCount: 0, tableCount: 0, mediaCount: 0, charCount: 0 },
      problems: [{ code: 'corrupt-archive', detail: error instanceof Error ? error.message : String(error) }],
    }
  }

  for (const req of ['[Content_Types].xml', 'word/document.xml']) {
    if (!zip.has(req)) {
      problems.push({ code: 'docx-missing-part', detail: `缺少必需的 OOXML 组件 ${req}` })
    }
  }
  if (!zip.has('word/document.xml')) {
    return {
      ok: false,
      kind: 'docx',
      stats: { paragraphCount: 0, headingCount: 0, tableCount: 0, mediaCount: 0, charCount: 0 },
      problems,
    }
  }

  const docXml = zip.readText('word/document.xml')
  const stylesXml = zip.has('word/styles.xml') ? zip.readText('word/styles.xml') : null
  const relsXml = zip.has('word/_rels/document.xml.rels') ? zip.readText('word/_rels/document.xml.rels') : null
  const styleMap = parseStylesHeadingMap(stylesXml)
  const relsMap = parseDocRels(relsXml)

  // 先提取并剔除所有 <w:tbl> 以防表格内部段落干扰顶层标题顺序，同时独立校验每个表格
  let tableCount = 0
  let tblIdx = 0
  const bodyWithoutTables = docXml.replace(/<w:tbl\b[^>]*>([\s\S]*?)<\/w:tbl>/g, (_full, tblInner: string) => {
    tableCount += 1
    tblIdx += 1
    const rowCols: number[] = []
    let rowIdx = 0
    for (const trMatch of tblInner.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
      rowIdx += 1
      const trInner = trMatch[1] ?? ''
      let spanSum = 0
      const cellTexts: string[] = []
      for (const tcMatch of trInner.matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
        const tcInner = tcMatch[1] ?? ''
        const span = Number(tcInner.match(/<w:gridSpan\b[^>]*\bw:val="(\d+)"/)?.[1] ?? '1')
        spanSum += Number.isInteger(span) && span > 0 ? span : 1
        cellTexts.push(extractParagraphText(tcInner))
      }
      rowCols.push(spanSum)
      if (rowIdx === 1 && cellTexts.length > 0 && cellTexts.every((t) => t === '')) {
        problems.push({
          code: 'docx-empty-table-header',
          detail: `表格 #${tblIdx} 首行表头全部为空`,
        })
      }
    }
    if (rowCols.length >= 2) {
      const expected = rowCols[0]!
      const mismatchIdx = rowCols.findIndex((c) => c !== expected)
      if (mismatchIdx >= 0) {
        problems.push({
          code: 'docx-inconsistent-table-columns',
          detail: `表格 #${tblIdx} 第 ${mismatchIdx + 1} 行列跨度（${rowCols[mismatchIdx]}）与首行（${expected}）不一致`,
        })
      }
    }
    return ' '
  })

  let paragraphCount = 0
  let headingCount = 0
  let prevHeadingLevel = 0
  for (const pMatch of bodyWithoutTables.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
    const pInner = pMatch[1] ?? ''
    const text = extractParagraphText(pInner)
    if (text !== '') paragraphCount += 1
    const lvl = detectHeadingLevel(pInner, styleMap)
    if (lvl !== null && text !== '') {
      headingCount += 1
      if (prevHeadingLevel === 0 && lvl > 2) {
        problems.push({
          code: 'docx-heading-skip',
          detail: `首个标题「${text.slice(0, 30)}」直接从 H${lvl} 开始（缺上层标题）`,
        })
      } else if (prevHeadingLevel > 0 && lvl > prevHeadingLevel + 1) {
        problems.push({
          code: 'docx-heading-skip',
          detail: `标题「${text.slice(0, 30)}」从 H${prevHeadingLevel} 跳级至 H${lvl}（缺少中间层级）`,
        })
      }
      prevHeadingLevel = lvl
    }
  }

  // 全文可见字数（含表格文本）
  let charCount = 0
  for (const tm of docXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)) {
    charCount += decodeXmlEntities(tm[1] ?? '').trim().length
  }
  if (charCount === 0) {
    problems.push({ code: 'docx-empty-document', detail: '文档不包含任何可见正文字符' })
  }

  // 内嵌图片/媒体完整性校验
  const embedIds = new Set<string>()
  for (const em of docXml.matchAll(/\br:embed="([^"]+)"/g)) {
    if (em[1] !== undefined) embedIds.add(em[1])
  }
  for (const rId of embedIds) {
    const rel = relsMap.get(rId)
    if (rel === undefined) {
      problems.push({ code: 'docx-broken-media', detail: `内嵌资源引用 ${rId} 未在 document.xml.rels 中定义` })
      continue
    }
    if (rel.external) continue
    const clean = rel.target.replace(/^\/+/, '').replace(/^\.\//, '')
    const entryPath = clean.startsWith('word/') ? clean : `word/${clean}`
    if (!zip.has(entryPath)) {
      problems.push({ code: 'docx-broken-media', detail: `内嵌媒体文件缺失：${entryPath}（rId=${rId}）` })
      continue
    }
    const mediaBuf = zip.readBuffer(entryPath)
    if (mediaBuf.length === 0) {
      problems.push({ code: 'docx-broken-media', detail: `内嵌媒体文件为 0 字节：${entryPath}` })
    }
  }

  return {
    ok: problems.length === 0,
    kind: 'docx',
    stats: {
      paragraphCount,
      headingCount,
      tableCount,
      mediaCount: embedIds.size,
      charCount,
    },
    problems,
  }
}
