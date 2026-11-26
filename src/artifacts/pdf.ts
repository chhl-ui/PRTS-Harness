/**
 * `.pdf` 确定性基础结构校验（Stage 2 感官补齐 1）：
 * 零外部依赖，校验 `%PDF-X.Y` 头、`%%EOF` 尾、页数（`/Type /Page`）与流对象数量。
 */
import { existsSync, readFileSync } from 'node:fs'
import type { ArtifactProblem } from './xlsx.ts'

export interface PdfVerifyStats {
  bytes: number
  version: string
  pageCount: number
  streamCount: number
  hasEof: boolean
}

export interface PdfVerifyResult {
  ok: boolean
  kind: 'pdf'
  filePath: string
  stats: PdfVerifyStats
  problems: ArtifactProblem[]
}

export function verifyPdfArtifact(filePath: string): PdfVerifyResult {
  const problems: ArtifactProblem[] = []
  const emptyStats: PdfVerifyStats = { bytes: 0, version: '', pageCount: 0, streamCount: 0, hasEof: false }
  if (!existsSync(filePath)) {
    return {
      ok: false, kind: 'pdf', filePath, stats: emptyStats,
      problems: [{ code: 'file-missing', detail: `文件不存在：${filePath}` }],
    }
  }
  const buf = readFileSync(filePath)
  const text = buf.toString('latin1')
  const verMatch = text.match(/^%PDF-(\d+\.\d+)/)
  const version = verMatch?.[1] ?? ''
  if (verMatch === null) {
    problems.push({ code: 'pdf-invalid-header', detail: '缺少有效的 %PDF-X.Y 文件头' })
  }
  const tail = text.slice(Math.max(0, text.length - 1024))
  const hasEof = /%%EOF\b/.test(tail)
  if (!hasEof) {
    problems.push({ code: 'pdf-missing-eof', detail: '文件末尾缺少 %%EOF 标记' })
  }
  // 匹配 `/Type /Page`，排除 `/Type /Pages`
  const pageMatches = text.match(/\/Type\s*\/Page\b(?!s)/g)
  const pageCount = pageMatches?.length ?? 0
  if (pageCount === 0) {
    problems.push({ code: 'pdf-zero-pages', detail: '未检测到任何 PDF 页面对象（/Type /Page）' })
  }
  const streamCount = (text.match(/\bstream\r?\n/g) ?? []).length

  return {
    ok: problems.length === 0,
    kind: 'pdf',
    filePath,
    stats: { bytes: buf.length, version, pageCount, streamCount, hasEof },
    problems,
  }
}
