/**
 * T2-c / A05 交付物结构校验统一入口（`.xlsx` / `.docx` / `.md`）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, extname, resolve } from 'node:path'
import { verifyDocxArtifact, type DocxVerifyStats } from './docx.ts'
import { verifyXlsxArtifact, type ArtifactProblem, type XlsxVerifyStats } from './xlsx.ts'

export type { ArtifactProblem, XlsxVerifyResult, XlsxVerifyStats } from './xlsx.ts'
export type { DocxVerifyResult, DocxVerifyStats } from './docx.ts'
export { verifyXlsxArtifact } from './xlsx.ts'
export { verifyDocxArtifact } from './docx.ts'

export interface MarkdownVerifyStats {
  lineCount: number
  headingCount: number
  tableCount: number
  charCount: number
}

export type ArtifactVerifyStats = Partial<XlsxVerifyStats & DocxVerifyStats & MarkdownVerifyStats>

export interface ArtifactVerifyResult {
  ok: boolean
  kind: 'xlsx' | 'docx' | 'markdown'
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
  return {
    ok: false,
    kind: 'markdown',
    filePath: resolved,
    stats: {},
    problems: [{ code: 'unsupported-extension', detail: `不支持的结构校验扩展名：${ext || '(无)'}（支持 .xlsx / .docx / .md）` }],
  }
}
