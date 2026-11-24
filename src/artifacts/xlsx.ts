/**
 * `.xlsx` 确定性结构校验器（T2-c / A05）：
 * 核验 OOXML 工作簿骨架、非空表头、数据行数、零公式错误码（`#REF!` / `#DIV/0!` 等）以及汇总行真实公式约束。
 */
import { decodeXmlEntities, openZipArchive } from './zip.ts'

export interface ArtifactProblem {
  code: string
  detail: string
}

export interface XlsxVerifyStats {
  sheetCount: number
  nonEmptyRowCount: number
  formulaCount: number
  errorCellCount: number
}

export interface XlsxVerifyResult {
  ok: boolean
  kind: 'xlsx'
  stats: XlsxVerifyStats
  problems: ArtifactProblem[]
}

const EXCEL_ERROR_RE = /^#(?:REF!|DIV\/0!|VALUE!|NAME\?|N\/A|NUM!|NULL!)$/i
const SUMMARY_LABEL_RE = /^(?:合计|总计|小计|平均|平均值|均值|汇总|total|subtotal|sum|average|mean)$/i

function colLettersToIndex(letters: string): number {
  let n = 0
  for (let i = 0; i < letters.length; i++) {
    n = n * 26 + (letters.toUpperCase().charCodeAt(i) - 64)
  }
  return n
}

function indexToColLetters(idx: number): string {
  let x = idx
  let out = ''
  while (x > 0) {
    const rem = (x - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    x = Math.floor((x - 1) / 26)
  }
  return out
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = []
  for (const siMatch of xml.matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g)) {
    const inner = siMatch[1] ?? ''
    const parts: string[] = []
    for (const tMatch of inner.matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)) {
      parts.push(decodeXmlEntities(tMatch[1] ?? ''))
    }
    out.push(parts.join(''))
  }
  return out
}

function parseSheetNameMap(workbookXml: string, relsXml: string | null): Map<string, string> {
  const relById = new Map<string, string>()
  if (relsXml !== null) {
    for (const m of relsXml.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
      const attrs = m[1] ?? ''
      const id = attrs.match(/\bId="([^"]+)"/)?.[1]
      const target = attrs.match(/\bTarget="([^"]+)"/)?.[1]
      if (id !== undefined && target !== undefined) {
        const clean = target.replace(/^\/+/, '')
        relById.set(id, clean.startsWith('xl/') ? clean : `xl/${clean}`)
      }
    }
  }
  const nameByPath = new Map<string, string>()
  let idx = 1
  for (const m of workbookXml.matchAll(/<(?:\w+:)?sheet\b([^>]*?)\/?>/g)) {
    const attrs = m[1] ?? ''
    const name = decodeXmlEntities(attrs.match(/\bname="([^"]+)"/)?.[1] ?? `Sheet${idx}`)
    const rId = attrs.match(/\br:id="([^"]+)"/)?.[1]
    const path = (rId !== undefined ? relById.get(rId) : undefined) ?? `xl/worksheets/sheet${idx}.xml`
    nameByPath.set(path, name)
    idx += 1
  }
  return nameByPath
}

export function verifyXlsxArtifact(
  filePath: string,
  opts: { requireFormula?: boolean } = {},
): XlsxVerifyResult {
  const problems: ArtifactProblem[] = []
  let zip
  try {
    zip = openZipArchive(filePath)
  } catch (error) {
    return {
      ok: false,
      kind: 'xlsx',
      stats: { sheetCount: 0, nonEmptyRowCount: 0, formulaCount: 0, errorCellCount: 0 },
      problems: [{ code: 'corrupt-archive', detail: error instanceof Error ? error.message : String(error) }],
    }
  }

  for (const req of ['[Content_Types].xml', 'xl/workbook.xml']) {
    if (!zip.has(req)) {
      problems.push({ code: 'xlsx-missing-part', detail: `缺少必需的 OOXML 组件 ${req}` })
    }
  }
  const sheetEntries = zip.names().filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n)).sort()
  if (sheetEntries.length === 0) {
    problems.push({ code: 'xlsx-no-sheets', detail: '工作簿不包含任何工作表（xl/worksheets/sheet*.xml）' })
    return {
      ok: false,
      kind: 'xlsx',
      stats: { sheetCount: 0, nonEmptyRowCount: 0, formulaCount: 0, errorCellCount: 0 },
      problems,
    }
  }

  const sharedStrings = zip.has('xl/sharedStrings.xml')
    ? parseSharedStrings(zip.readText('xl/sharedStrings.xml'))
    : []
  const wbXml = zip.has('xl/workbook.xml') ? zip.readText('xl/workbook.xml') : ''
  const wbRels = zip.has('xl/_rels/workbook.xml.rels') ? zip.readText('xl/_rels/workbook.xml.rels') : null
  const nameByPath = parseSheetNameMap(wbXml, wbRels)

  let nonEmptyRowCount = 0
  let formulaCount = 0
  let errorCellCount = 0
  let hasSummaryRowWithoutFormula = false

  for (const sheetPath of sheetEntries) {
    const sheetName = nameByPath.get(sheetPath) ?? sheetPath
    const xml = zip.readText(sheetPath)
    let sheetFormulas = 0
    let sheetHasSummaryNumericRow = false
    let headerChecked = false

    for (const rowMatch of xml.matchAll(/<(?:\w+:)?row\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?row>/g)) {
      const rowAttrs = rowMatch[1] ?? ''
      const rowBody = rowMatch[2] ?? ''
      const rowNum = Number(rowAttrs.match(/\br="(\d+)"/)?.[1] ?? '0')
      const cells = new Map<number, { ref: string; text: string; hasFormula: boolean; isNumeric: boolean }>()

      let autoCol = 0
      for (const cellMatch of rowBody.matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
        autoCol += 1
        const cAttrs = cellMatch[1] ?? ''
        const cBody = cellMatch[2] ?? ''
        const refAttr = cAttrs.match(/\br="([A-Za-z]+)(\d+)"/)
        const colIdx = refAttr !== null ? colLettersToIndex(refAttr[1]!) : autoCol
        const cellRef = refAttr !== null ? `${refAttr[1]!.toUpperCase()}${refAttr[2]!}` : `${indexToColLetters(colIdx)}${rowNum || '?'}`
        const cellType = cAttrs.match(/\bt="([^"]+)"/)?.[1] ?? ''

        const fMatch = cBody.match(/<(?:\w+:)?f\b[^>]*>([\s\S]*?)<\/(?:\w+:)?f>|<(?:\w+:)?f\b[^>]*\/>/)
        const hasFormula = fMatch !== null
        if (hasFormula) {
          formulaCount += 1
          sheetFormulas += 1
        }

        let text = ''
        if (cellType === 's') {
          const vRaw = cBody.match(/<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/)?.[1]?.trim() ?? ''
          const sIdx = Number(vRaw)
          text = Number.isInteger(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx]! : ''
        } else if (cellType === 'inlineStr') {
          const parts: string[] = []
          for (const tm of cBody.matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)) {
            parts.push(decodeXmlEntities(tm[1] ?? ''))
          }
          text = parts.join('')
        } else {
          const vRaw = cBody.match(/<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/)?.[1] ?? ''
          text = decodeXmlEntities(vRaw.trim())
        }

        const trimmed = text.trim()
        if (cellType === 'e' || EXCEL_ERROR_RE.test(trimmed)) {
          errorCellCount += 1
          problems.push({
            code: 'xlsx-error-value',
            detail: `${sheetName}!${cellRef} 存在公式求值错误值 ${trimmed || '(type=e)'}`,
          })
        }

        const isNumeric = trimmed !== '' && Number.isFinite(Number(trimmed))
        cells.set(colIdx, { ref: cellRef, text: trimmed, hasFormula, isNumeric })
      }

      const nonEmptyCols = [...cells.entries()].filter(([, v]) => v.text !== '' || v.hasFormula).map(([k]) => k)
      if (nonEmptyCols.length === 0) continue
      nonEmptyRowCount += 1

      if (!headerChecked) {
        headerChecked = true
        const minCol = Math.min(...nonEmptyCols)
        const maxCol = Math.max(...nonEmptyCols)
        for (let c = minCol; c <= maxCol; c++) {
          const cell = cells.get(c)
          if (cell === undefined || (cell.text === '' && !cell.hasFormula)) {
            problems.push({
              code: 'xlsx-blank-header',
              detail: `${sheetName}!${indexToColLetters(c)}${rowNum || 1} 表头列为空`,
            })
          }
        }
      } else {
        const hasSummaryLabel = [...cells.values()].some((c) => SUMMARY_LABEL_RE.test(c.text))
        const hasNumber = [...cells.values()].some((c) => c.isNumeric)
        if (hasSummaryLabel && hasNumber) {
          sheetHasSummaryNumericRow = true
        }
      }
    }

    if (sheetHasSummaryNumericRow && sheetFormulas === 0) {
      hasSummaryRowWithoutFormula = true
    }
  }

  if (nonEmptyRowCount < 2) {
    problems.push({
      code: 'xlsx-too-few-rows',
      detail: `工作簿有效非空行数不足（实得 ${nonEmptyRowCount} 行，至少需表头 + 1 行数据）`,
    })
  }
  if ((opts.requireFormula === true || hasSummaryRowWithoutFormula) && formulaCount === 0) {
    problems.push({
      code: 'xlsx-missing-formula',
      detail: '表格包含汇总/计算要求但未检测到任何 Excel 公式（<f>），禁止硬编码计算结果',
    })
  }

  return {
    ok: problems.length === 0,
    kind: 'xlsx',
    stats: {
      sheetCount: sheetEntries.length,
      nonEmptyRowCount,
      formulaCount,
      errorCellCount,
    },
    problems,
  }
}
