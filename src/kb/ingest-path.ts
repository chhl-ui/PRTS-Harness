/**
 * 共享的知识库路径导入助手（CLI `prts kb ingest` 与所有者管道 `kb.ingest` 同源复用）。
 *
 * - 支持单文件（`.md` / `.txt` / `.pdf`）与目录递归同步；
 * - 默认 `sourceTrust = 'external'`（命中即给会话打外部污点）；
 * - 单文件大小（默认 50 MiB）与目录文件数上限（默认 200 篇）在写入前预检，防止误选大目录卡死。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { extractPdfText, extractPdfTextAsync } from './pdf.ts'
import type { KbStore } from './store.ts'
import type { KbDocument, KbSourceTrust } from './types.ts'

export const KB_TEXT_EXTENSIONS = ['.md', '.txt'] as const
export const KB_ALL_EXTENSIONS = ['.md', '.txt', '.pdf'] as const
export const DEFAULT_KB_MAX_FILE_BYTES = 50 * 1024 * 1024
export const DEFAULT_KB_MAX_DIR_FILES = 200

const SKIP_DIRS = new Set(['.git', 'node_modules'])

export interface IngestPathOptions {
  targetPath: string
  sourceTrust?: KbSourceTrust
  tags?: readonly string[]
  includePdf?: boolean
  pruneMissing?: boolean
  maxFileBytes?: number
  maxDirFiles?: number
  /** 测试可注入 PDF 提取器替身，避免单测依赖本机 python/pypdf。 */
  extractPdf?: (filePath: string) => { text: string; pageStarts: number[] }
}

export interface IngestPathAsyncOptions extends Omit<IngestPathOptions, 'extractPdf'> {
  /** 测试可注入同步或异步 PDF 提取器替身。 */
  extractPdf?: (filePath: string) => { text: string; pageStarts: number[] } | Promise<{ text: string; pageStarts: number[] }>
}

export interface IngestPathSummary {
  kind: 'file' | 'directory'
  resolvedPath: string
  sourceTrust: KbSourceTrust
  inserted: number
  updated: number
  unchanged: number
  removed: number
  doc?: KbDocument
  usedPdf: boolean
  pruneSkipped?: boolean
}

function preflightDirectory(
  rootDir: string,
  extSet: ReadonlySet<string>,
  maxFileBytes: number,
  maxDirFiles: number,
): { fileCount: number; hasPdf: boolean } {
  let fileCount = 0
  let hasPdf = false
  const walk = (cur: string): void => {
    const entries = readdirSync(cur, { withFileTypes: true })
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue
      const full = join(cur, ent.name)
      if (ent.isDirectory()) {
        walk(full)
        continue
      }
      if (!ent.isFile()) continue
      const ext = extname(ent.name).toLowerCase()
      if (!extSet.has(ext)) continue
      fileCount += 1
      if (fileCount > maxDirFiles) {
        throw new Error(`目录内可导入文档超过上限（>${maxDirFiles} 篇），请缩小导入目录范围`)
      }
      const st = statSync(full)
      if (st.size > maxFileBytes) {
        throw new Error(`文件过大（${ent.name}，${Math.ceil(st.size / (1024 * 1024))} MiB），上限 ${Math.floor(maxFileBytes / (1024 * 1024))} MiB`)
      }
      if (ext === '.pdf') hasPdf = true
    }
  }
  walk(rootDir)
  return { fileCount, hasPdf }
}

export function ingestPathToKb(kb: KbStore, opts: IngestPathOptions): IngestPathSummary {
  const root = resolve(opts.targetPath)
  if (!existsSync(root)) {
    throw new Error(`路径不存在：${root}`)
  }
  const st = statSync(root)
  const sourceTrust: KbSourceTrust = opts.sourceTrust ?? 'external'
  const tags = opts.tags ?? []
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_KB_MAX_FILE_BYTES
  const maxDirFiles = opts.maxDirFiles ?? DEFAULT_KB_MAX_DIR_FILES
  const pdfExtractor = opts.extractPdf ?? extractPdfText

  if (st.isFile()) {
    const ext = extname(root).toLowerCase()
    if (!(KB_ALL_EXTENSIONS as readonly string[]).includes(ext)) {
      throw new Error(`不支持的文件类型 ${ext || '(无扩展名)'}（仅支持 .md / .txt / .pdf）`)
    }
    if (st.size > maxFileBytes) {
      throw new Error(`文件过大（${Math.ceil(st.size / (1024 * 1024))} MiB），上限 ${Math.floor(maxFileBytes / (1024 * 1024))} MiB`)
    }
    const dirPosix = resolve(dirname(root)).replace(/\\/g, '/').replace(/\/+$/, '')
    const name = basename(root)
    const uri = `kb-dir://${dirPosix}/${name}`
    let content: string
    let pageStarts: number[] | undefined
    const usedPdf = ext === '.pdf'
    if (usedPdf) {
      const pdf = pdfExtractor(root)
      content = pdf.text
      pageStarts = pdf.pageStarts
    } else {
      content = readFileSync(root, 'utf8')
    }
    const out = kb.ingest({
      uri,
      title: name,
      content,
      ...(pageStarts === undefined ? {} : { pageStarts }),
      sourceTrust,
      tags,
    })
    return {
      kind: 'file',
      resolvedPath: root,
      sourceTrust,
      inserted: out.status === 'inserted' ? 1 : 0,
      updated: out.status === 'updated' ? 1 : 0,
      unchanged: out.status === 'unchanged' ? 1 : 0,
      removed: 0,
      doc: out.doc,
      usedPdf,
      ...(opts.pruneMissing === true ? { pruneSkipped: true } : {}),
    }
  }

  if (!st.isDirectory()) {
    throw new Error(`不是文件或目录：${root}`)
  }

  const includePdf = opts.includePdf === true
  const extensions = includePdf ? [...KB_ALL_EXTENSIONS] : [...KB_TEXT_EXTENSIONS]
  const pre = preflightDirectory(root, new Set(extensions), maxFileBytes, maxDirFiles)

  const result = kb.ingestDirectory(root, {
    extensions,
    sourceTrust,
    tags,
    pruneMissing: opts.pruneMissing === true,
    ...(includePdf
      ? {
        readFile: (fullPath: string, relPosix: string) => {
          if (extname(relPosix).toLowerCase() === '.pdf') {
            const pdf = pdfExtractor(fullPath)
            return { content: pdf.text, pageStarts: pdf.pageStarts }
          }
          return { content: readFileSync(fullPath, 'utf8') }
        },
      }
      : {}),
  })

  return {
    kind: 'directory',
    resolvedPath: root,
    sourceTrust,
    inserted: result.inserted,
    updated: result.updated,
    unchanged: result.unchanged,
    removed: result.removed,
    usedPdf: pre.hasPdf,
  }
}

function collectDirectoryFiles(
  rootDir: string,
  extSet: ReadonlySet<string>,
  maxFileBytes: number,
  maxDirFiles: number,
): Array<{ fullPath: string; relPosix: string; ext: string }> {
  const files: Array<{ fullPath: string; relPosix: string; ext: string }> = []
  const walk = (cur: string): void => {
    const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue
      const full = join(cur, ent.name)
      if (ent.isDirectory()) {
        walk(full)
        continue
      }
      if (!ent.isFile()) continue
      const ext = extname(ent.name).toLowerCase()
      if (!extSet.has(ext)) continue
      if (files.length >= maxDirFiles) {
        throw new Error(`目录内可导入文档超过上限（>${maxDirFiles} 篇），请缩小导入目录范围`)
      }
      const st = statSync(full)
      if (st.size > maxFileBytes) {
        throw new Error(`文件过大（${ent.name}，${Math.ceil(st.size / (1024 * 1024))} MiB），上限 ${Math.floor(maxFileBytes / (1024 * 1024))} MiB`)
      }
      files.push({
        fullPath: full,
        relPosix: relative(rootDir, full).replace(/\\/g, '/'),
        ext,
      })
    }
  }
  walk(rootDir)
  return files
}

/**
 * 异步非阻塞路径导入（专供 serve 进程内所有者管道 `kb.ingest`）：
 * PDF 解析走异步子进程且每篇之间礼让事件循环，避免大 PDF 阻塞 Supervisor 心跳导致误杀重启。
 */
export async function ingestPathToKbAsync(kb: KbStore, opts: IngestPathAsyncOptions): Promise<IngestPathSummary> {
  const root = resolve(opts.targetPath)
  if (!existsSync(root)) {
    throw new Error(`路径不存在：${root}`)
  }
  const st = statSync(root)
  const sourceTrust: KbSourceTrust = opts.sourceTrust ?? 'external'
  const tags = opts.tags ?? []
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_KB_MAX_FILE_BYTES
  const maxDirFiles = opts.maxDirFiles ?? DEFAULT_KB_MAX_DIR_FILES
  const pdfExtractor = opts.extractPdf ?? extractPdfTextAsync

  if (st.isFile()) {
    const ext = extname(root).toLowerCase()
    if (!(KB_ALL_EXTENSIONS as readonly string[]).includes(ext)) {
      throw new Error(`不支持的文件类型 ${ext || '(无扩展名)'}（仅支持 .md / .txt / .pdf）`)
    }
    if (st.size > maxFileBytes) {
      throw new Error(`文件过大（${Math.ceil(st.size / (1024 * 1024))} MiB），上限 ${Math.floor(maxFileBytes / (1024 * 1024))} MiB`)
    }
    const dirPosix = resolve(dirname(root)).replace(/\\/g, '/').replace(/\/+$/, '')
    const name = basename(root)
    const uri = `kb-dir://${dirPosix}/${name}`
    const usedPdf = ext === '.pdf'
    let content: string
    let pageStarts: number[] | undefined
    if (usedPdf) {
      const pdf = await pdfExtractor(root)
      content = pdf.text
      pageStarts = pdf.pageStarts
    } else {
      content = readFileSync(root, 'utf8')
    }
    const out = kb.ingest({
      uri,
      title: name,
      content,
      ...(pageStarts === undefined ? {} : { pageStarts }),
      sourceTrust,
      tags,
    })
    return {
      kind: 'file',
      resolvedPath: root,
      sourceTrust,
      inserted: out.status === 'inserted' ? 1 : 0,
      updated: out.status === 'updated' ? 1 : 0,
      unchanged: out.status === 'unchanged' ? 1 : 0,
      removed: 0,
      doc: out.doc,
      usedPdf,
      ...(opts.pruneMissing === true ? { pruneSkipped: true } : {}),
    }
  }

  if (!st.isDirectory()) {
    throw new Error(`不是文件或目录：${root}`)
  }

  const includePdf = opts.includePdf === true
  const extensions = includePdf ? [...KB_ALL_EXTENSIONS] : [...KB_TEXT_EXTENSIONS]
  const files = collectDirectoryFiles(root, new Set(extensions), maxFileBytes, maxDirFiles)
  const prefix = `kb-dir://${root.replace(/\\/g, '/').replace(/\/+$/, '')}/`
  const seenUris = new Set<string>()
  let inserted = 0
  let updated = 0
  let unchanged = 0
  let removed = 0
  let usedPdf = false

  for (const f of files) {
    const uri = `${prefix}${f.relPosix}`
    seenUris.add(uri)
    let content: string
    let pageStarts: number[] | undefined
    if (f.ext === '.pdf') {
      usedPdf = true
      const pdf = await pdfExtractor(f.fullPath)
      content = pdf.text
      pageStarts = pdf.pageStarts
    } else {
      content = readFileSync(f.fullPath, 'utf8')
    }
    const out = kb.ingest({
      uri,
      title: f.relPosix,
      content,
      ...(pageStarts === undefined ? {} : { pageStarts }),
      sourceTrust,
      tags,
    })
    if (out.status === 'inserted') inserted += 1
    else if (out.status === 'updated') updated += 1
    else unchanged += 1
    await new Promise<void>((r) => setImmediate(r))
  }

  if (opts.pruneMissing === true) {
    for (const d of kb.listDocuments()) {
      if (d.uri.startsWith(prefix) && !seenUris.has(d.uri)) {
        if (kb.removeByUri(d.uri)) removed += 1
      }
    }
  }

  return {
    kind: 'directory',
    resolvedPath: root,
    sourceTrust,
    inserted,
    updated,
    unchanged,
    removed,
    usedPdf,
  }
}
