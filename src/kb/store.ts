/**
 * 外部静态知识库 KB（ADR-23 / P2-c）：
 *
 * 与对话记忆库（`memory.sqlite`）物理隔离：
 * - 独立库文件 `kb.sqlite`（WAL + `busy_timeout = 5000` + `foreign_keys = ON`）；
 * - 文档按 `uri` 增量更新：内容/元数据 sha256 未变时跳过重建；更新时同步清理并重建 FTS5 trigram；
 * - **无时间衰减、无访问计数副作用**：静态技术手册/文献不会随时间老化，且 479 题对话检索门禁完全不受影响；
 * - 命中携带统一引用标识（`[kb:<uri>#chunk-<n>]`）与显式 `sourceTrust` 标记。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { sha256hex } from '../chain/index.ts'
import { chunkDocument } from './chunker.ts'
import type {
  KbChunk,
  KbChunkRef,
  KbDocument,
  KbIngestDirectoryOptions,
  KbIngestDirectoryResult,
  KbIngestInput,
  KbIngestResult,
  KbSearchHit,
  KbSearchQuery,
  KbSourceTrust,
} from './types.ts'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kb_documents (
  doc_id          TEXT PRIMARY KEY,
  uri             TEXT NOT NULL UNIQUE,
  title           TEXT NOT NULL,
  content_sha256  TEXT NOT NULL,
  source_trust    TEXT NOT NULL DEFAULT 'local' CHECK (source_trust IN ('owner','local','external')),
  tags_json       TEXT NOT NULL DEFAULT '[]',
  chunk_count     INTEGER NOT NULL DEFAULT 0,
  byte_length     INTEGER NOT NULL DEFAULT 0,
  updated_at_ms   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kb_chunks (
  rowid           INTEGER PRIMARY KEY AUTOINCREMENT,
  chunk_id        TEXT NOT NULL UNIQUE,
  doc_id          TEXT NOT NULL REFERENCES kb_documents(doc_id) ON DELETE CASCADE,
  chunk_index     INTEGER NOT NULL,
  heading         TEXT,
  page            INTEGER,
  body            TEXT NOT NULL,
  char_start      INTEGER NOT NULL,
  char_end        INTEGER NOT NULL,
  token_estimate  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_doc ON kb_chunks(doc_id, chunk_index);

CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts_chunks USING fts5(body, tokenize='trigram');
`

const VALID_TRUSTS = new Set<KbSourceTrust>(['owner', 'local', 'external'])
const DEFAULT_EXTENSIONS = ['.md', '.txt']
const SKIP_DIRS = new Set(['.git', 'node_modules'])
const MAX_SNIPPET_CHARS = 240

interface DocRow {
  doc_id: string
  uri: string
  title: string
  content_sha256: string
  source_trust: KbSourceTrust
  tags_json: string
  chunk_count: number
  byte_length: number
  updated_at_ms: number
}

interface ChunkJoinRow {
  chunk_id: string
  doc_id: string
  chunk_index: number
  heading: string | null
  page: number | null
  body: string
  uri: string
  title: string
  source_trust: KbSourceTrust
  tags_json: string
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`)
}

function stableDocId(uri: string): string {
  return `kbdoc-${createHash('sha256').update(uri, 'utf8').digest('hex').slice(0, 24)}`
}

function stableChunkId(docId: string, chunkIndex: number): string {
  return `${docId}#c${chunkIndex}`
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!Array.isArray(tags) || tags.length === 0) return []
  const uniq = new Set<string>()
  for (const t of tags) {
    if (typeof t === 'string') {
      const trimmed = t.trim()
      if (trimmed !== '') uniq.add(trimmed)
    }
  }
  return [...uniq].sort()
}

function mapDocRow(r: DocRow): KbDocument {
  return {
    docId: r.doc_id,
    uri: r.uri,
    title: r.title,
    contentSha256: r.content_sha256,
    sourceTrust: r.source_trust,
    tags: JSON.parse(r.tags_json) as string[],
    chunkCount: r.chunk_count,
    byteLength: r.byte_length,
    updatedAtMs: r.updated_at_ms,
  }
}

function extractQueryTokens(rawQuery: string): string[] {
  const cleaned = rawQuery.trim()
  if (cleaned === '') return []
  const parts = cleaned
    .split(/[\s,.;:!?()[\]{}<>"'`~@#$%^&*+=|\\/\-，。；：！？（）【】《》“”‘’、]+/)
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p !== '')
  const uniq = new Set<string>(parts)
  if (uniq.size === 0) {
    uniq.add(cleaned.toLowerCase())
  }
  return [...uniq].slice(0, 24)
}

function countOccurrences(haystackLower: string, needleLower: string): number {
  if (needleLower === '' || haystackLower === '') return 0
  let count = 0
  let pos = 0
  while (count < 5) {
    const idx = haystackLower.indexOf(needleLower, pos)
    if (idx < 0) break
    count += 1
    pos = idx + needleLower.length
  }
  return count
}

function buildSnippet(text: string, tokens: readonly string[]): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= MAX_SNIPPET_CHARS) return flat

  const lower = flat.toLowerCase()
  let firstIdx = -1
  for (const tok of tokens) {
    const idx = lower.indexOf(tok)
    if (idx >= 0 && (firstIdx < 0 || idx < firstIdx)) firstIdx = idx
  }
  if (firstIdx < 0) {
    return `${flat.slice(0, MAX_SNIPPET_CHARS - 3)}...`
  }

  const start = Math.max(0, firstIdx - 60)
  const end = Math.min(flat.length, start + MAX_SNIPPET_CHARS)
  const prefix = start > 0 ? '...' : ''
  const suffix = end < flat.length ? '...' : ''
  return `${prefix}${flat.slice(start, end)}${suffix}`
}

function dirUriPrefix(dirPath: string): string {
  const resolved = resolve(dirPath).replace(/\\/g, '/').replace(/\/+$/, '')
  return `kb-dir://${resolved}/`
}

export class KbStore {
  private readonly db: DatabaseSync
  private readonly now: () => number

  private constructor(db: DatabaseSync, now: () => number) {
    this.db = db
    this.now = now
  }

  static open(dbPath: string, opts: { now?: () => number } = {}): KbStore {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA foreign_keys = ON')
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec(SCHEMA)
        // 旧库补列：`CREATE TABLE IF NOT EXISTS` 不会给已存在的表加列。
        // 页号是 T2-a 新增的引用维度，旧库升级后必须能读到 page（null = 无页概念）。
        const cols = db.prepare('PRAGMA table_info(kb_chunks)').all() as Array<{ name: string }>
        if (!cols.some((c) => c.name === 'page')) {
          db.exec('ALTER TABLE kb_chunks ADD COLUMN page INTEGER')
        }
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
      return new KbStore(db, opts.now ?? (() => Date.now()))
    } catch (err) {
      try { db.close() } catch { /* ignore */ }
      throw err
    }
  }

  close(): void {
    this.db.close()
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw err
    }
  }

  private deleteDocChunksAndFts(docId: string): void {
    // 必须先按 rowid 清 kb_fts_chunks 再删 kb_chunks，避免 FTS5 残存孤儿 rowid。
    this.db.prepare(
      'DELETE FROM kb_fts_chunks WHERE rowid IN (SELECT rowid FROM kb_chunks WHERE doc_id = ?)',
    ).run(docId)
    this.db.prepare('DELETE FROM kb_chunks WHERE doc_id = ?').run(docId)
  }

  /** 增量摄入单篇文档：内容与元数据 sha256 一致时零写入跳过。 */
  ingest(input: KbIngestInput): KbIngestResult {
    if (typeof input?.uri !== 'string' || input.uri.trim() === '') {
      throw new Error('kb: uri must be a non-empty string')
    }
    if (typeof input.content !== 'string') {
      throw new Error('kb: content must be a string')
    }
    const uri = input.uri.trim()
    const sourceTrust: KbSourceTrust = input.sourceTrust ?? 'local'
    if (!VALID_TRUSTS.has(sourceTrust)) {
      throw new Error(`kb: invalid sourceTrust ${String(sourceTrust)}`)
    }
    const title = (typeof input.title === 'string' && input.title.trim() !== '')
      ? input.title.trim()
      : (basename(uri) || uri)
    const tags = normalizeTags(input.tags)
    const tagsJson = JSON.stringify(tags)
    const byteLength = Buffer.byteLength(input.content, 'utf8')
    const contentSha256 = sha256hex(Buffer.from(input.content, 'utf8'))

    return this.tx(() => {
      const existing = this.db.prepare('SELECT * FROM kb_documents WHERE uri = ?').get(uri) as DocRow | undefined
      if (
        existing !== undefined
        && existing.content_sha256 === contentSha256
        && existing.title === title
        && existing.source_trust === sourceTrust
        && existing.tags_json === tagsJson
      ) {
        return { status: 'unchanged' as const, doc: mapDocRow(existing) }
      }

      const nowMs = this.now()
      const docId = existing?.doc_id ?? stableDocId(uri)
      const chunks = chunkDocument(input.content, {
        maxChunkChars: input.maxChunkChars,
        overlapChars: input.overlapChars,
        pageStarts: input.pageStarts,
      })

      if (existing !== undefined) {
        this.deleteDocChunksAndFts(docId)
        this.db.prepare(
          `UPDATE kb_documents
              SET title = ?, content_sha256 = ?, source_trust = ?, tags_json = ?,
                  chunk_count = ?, byte_length = ?, updated_at_ms = ?
            WHERE doc_id = ?`,
        ).run(title, contentSha256, sourceTrust, tagsJson, chunks.length, byteLength, nowMs, docId)
      } else {
        this.db.prepare(
          `INSERT INTO kb_documents
            (doc_id, uri, title, content_sha256, source_trust, tags_json, chunk_count, byte_length, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(docId, uri, title, contentSha256, sourceTrust, tagsJson, chunks.length, byteLength, nowMs)
      }

      const insertChunk = this.db.prepare(
        `INSERT INTO kb_chunks
          (chunk_id, doc_id, chunk_index, heading, page, body, char_start, char_end, token_estimate)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insertFts = this.db.prepare('INSERT INTO kb_fts_chunks(rowid, body) VALUES (?, ?)')

      for (const c of chunks) {
        const res = insertChunk.run(
          stableChunkId(docId, c.chunkIndex),
          docId,
          c.chunkIndex,
          c.heading,
          c.page,
          c.text,
          c.charStart,
          c.charEnd,
          c.tokenEstimate,
        )
        insertFts.run(res.lastInsertRowid, c.text)
      }

      const updatedRow = this.db.prepare('SELECT * FROM kb_documents WHERE doc_id = ?').get(docId) as unknown as DocRow
      return {
        status: existing === undefined ? ('inserted' as const) : ('updated' as const),
        doc: mapDocRow(updatedRow),
      }
    })
  }

  /** 递归增量同步目录，可配合 `pruneMissing` 清理该目录下已删除文件的索引。 */
  ingestDirectory(dirPath: string, opts: KbIngestDirectoryOptions = {}): KbIngestDirectoryResult {
    if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
      throw new Error(`kb: directory does not exist: ${dirPath}`)
    }
    const extSet = new Set(
      (opts.extensions ?? DEFAULT_EXTENSIONS).map((e) => e.trim().toLowerCase()),
    )
    const rootResolved = resolve(dirPath)
    const prefix = dirUriPrefix(rootResolved)
    const seenUris = new Set<string>()
    const result: KbIngestDirectoryResult = { inserted: 0, updated: 0, unchanged: 0, removed: 0 }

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
        const relPosix = relative(rootResolved, full).replace(/\\/g, '/')
        const uri = `${prefix}${relPosix}`
        seenUris.add(uri)
        const read = opts.readFile === undefined
          ? { content: readFileSync(full, 'utf8') }
          : opts.readFile(full, relPosix)
        const out = this.ingest({
          uri,
          title: relPosix,
          content: read.content,
          ...(read.pageStarts === undefined ? {} : { pageStarts: read.pageStarts }),
          sourceTrust: opts.sourceTrust,
          tags: opts.tags,
          maxChunkChars: opts.maxChunkChars,
          overlapChars: opts.overlapChars,
        })
        result[out.status] += 1
      }
    }
    walk(rootResolved)

    if (opts.pruneMissing === true) {
      const existing = this.db.prepare('SELECT uri FROM kb_documents WHERE uri LIKE ? ESCAPE \'\\\'')
        .all(`${escapeLike(prefix)}%`) as Array<{ uri: string }>
      for (const row of existing) {
        if (!seenUris.has(row.uri)) {
          if (this.removeByUri(row.uri)) result.removed += 1
        }
      }
    }

    return result
  }

  removeByUri(uri: string): boolean {
    return this.tx(() => {
      const row = this.db.prepare('SELECT doc_id FROM kb_documents WHERE uri = ?').get(uri) as { doc_id: string } | undefined
      if (row === undefined) return false
      this.deleteDocChunksAndFts(row.doc_id)
      this.db.prepare('DELETE FROM kb_documents WHERE doc_id = ?').run(row.doc_id)
      return true
    })
  }

  getByUri(uri: string): KbDocument | null {
    const row = this.db.prepare('SELECT * FROM kb_documents WHERE uri = ?').get(uri) as DocRow | undefined
    return row === undefined ? null : mapDocRow(row)
  }

  listDocuments(): KbDocument[] {
    const rows = this.db.prepare('SELECT * FROM kb_documents ORDER BY uri ASC').all() as unknown as DocRow[]
    return rows.map(mapDocRow)
  }

  chunksForDoc(docId: string): KbChunk[] {
    const rows = this.db.prepare('SELECT * FROM kb_chunks WHERE doc_id = ? ORDER BY chunk_index ASC').all(docId) as Array<{
      chunk_id: string
      doc_id: string
      chunk_index: number
      heading: string | null
      page: number | null
      body: string
      char_start: number
      char_end: number
      token_estimate: number
    }>
    return rows.map((r) => ({
      chunkId: r.chunk_id,
      docId: r.doc_id,
      chunkIndex: r.chunk_index,
      heading: r.heading,
      page: r.page,
      text: r.body,
      charStart: r.char_start,
      charEnd: r.char_end,
      tokenEstimate: r.token_estimate,
    }))
  }

  /**
   * 按 chunkId 或引用串（`[kb:uri#chunk-N]` / `uri#chunk-N`）读回单块原文与所属文档。
   * 返回 null 表示块不存在（被重新导入后旧 chunkId 会失效——引用过期要说清楚，不返回别的内容）。
   */
  getChunk(chunkId: string): KbChunkRef | null {
    type ChunkRow = {
      chunk_id: string
      doc_id: string
      chunk_index: number
      heading: string | null
      page: number | null
      body: string
      char_start: number
      char_end: number
      token_estimate: number
    }
    let row = this.db.prepare('SELECT * FROM kb_chunks WHERE chunk_id = ?').get(chunkId) as ChunkRow | undefined
    if (row === undefined) {
      let ref = chunkId.trim()
      const bracket = /^\[(?:kb:)?([^\]]+)\]$/i.exec(ref)
      if (bracket !== null) {
        ref = bracket[1].trim()
      } else if (/^kb:(?:kb:\/\/|kb-dir:\/\/)/i.test(ref)) {
        ref = ref.slice(3)
      }
      const match = /^(.+)#chunk-(\d+)$/.exec(ref)
      if (match !== null) {
        const uri = match[1]
        const chunkIndex = Number(match[2])
        if (Number.isSafeInteger(chunkIndex) && chunkIndex >= 0) {
          row = this.db.prepare(
            'SELECT c.* FROM kb_chunks c JOIN kb_documents d ON d.doc_id = c.doc_id WHERE d.uri = ? AND c.chunk_index = ?',
          ).get(uri, chunkIndex) as ChunkRow | undefined
        }
      } else if (ref !== '' && !ref.includes('#')) {
        row = this.db.prepare(
          'SELECT c.* FROM kb_chunks c JOIN kb_documents d ON d.doc_id = c.doc_id WHERE d.uri = ? AND c.chunk_index = 0',
        ).get(ref) as ChunkRow | undefined
      }
    }
    if (row === undefined) return null
    const doc = this.db.prepare('SELECT * FROM kb_documents WHERE doc_id = ?').get(row.doc_id) as DocRow | undefined
    if (doc === undefined) return null
    return {
      chunk: {
        chunkId: row.chunk_id,
        docId: row.doc_id,
        chunkIndex: row.chunk_index,
        heading: row.heading,
        page: row.page,
        text: row.body,
        charStart: row.char_start,
        charEnd: row.char_end,
        tokenEstimate: row.token_estimate,
      },
      document: mapDocRow(doc),
    }
  }

  /**
   * 纯只读静态知识库检索（无时间衰减、无访问计数写回）：
   * 合并 FTS5 trigram（≥ 3 字符词）与 LIKE 精确子串（补齐 1–2 字中文、标题与章节标题）。
   */
  search(query: KbSearchQuery): KbSearchHit[] {
    const tokens = extractQueryTokens(query.query)
    if (tokens.length === 0) return []

    const limit = Math.max(1, Math.min(100, Math.floor(query.limit ?? 8)))
    const candidateCap = Math.max(limit * 8, 64)
    const longTokens = tokens.filter((t) => t.length >= 3)
    const byChunkId = new Map<string, ChunkJoinRow>()

    if (longTokens.length > 0) {
      const ftsMatch = longTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
      const ftsRows = this.db.prepare(
        `SELECT c.chunk_id, c.doc_id, c.chunk_index, c.heading, c.page, c.body,
                d.uri, d.title, d.source_trust, d.tags_json
           FROM kb_fts_chunks
           JOIN kb_chunks c ON c.rowid = kb_fts_chunks.rowid
           JOIN kb_documents d ON d.doc_id = c.doc_id
          WHERE kb_fts_chunks MATCH ?
          ORDER BY bm25(kb_fts_chunks)
          LIMIT ?`,
      ).all(ftsMatch, candidateCap) as unknown as ChunkJoinRow[]
      for (const r of ftsRows) byChunkId.set(r.chunk_id, r)
    }

    // 标题/章节/短词（< 3 字符）兜底召回：FTS5 trigram 对 1–2 字中文返回 0 命中且不索引 title
    const likeTokens = tokens.slice(0, 12)
    const likeClauses = likeTokens.map(
      () => "(c.body LIKE ? ESCAPE '\\' OR COALESCE(c.heading, '') LIKE ? ESCAPE '\\' OR d.title LIKE ? ESCAPE '\\')",
    )
    const likeParams = likeTokens.flatMap((t) => {
      const pat = `%${escapeLike(t)}%`
      return [pat, pat, pat]
    })
    const likeRows = this.db.prepare(
      `SELECT c.chunk_id, c.doc_id, c.chunk_index, c.heading, c.page, c.body,
              d.uri, d.title, d.source_trust, d.tags_json
         FROM kb_chunks c
         JOIN kb_documents d ON d.doc_id = c.doc_id
        WHERE (${likeClauses.join(' OR ')})
        ORDER BY d.uri ASC, c.chunk_index ASC
        LIMIT ?`,
    ).all(...likeParams, candidateCap) as unknown as ChunkJoinRow[]
    for (const r of likeRows) byChunkId.set(r.chunk_id, r)

    const filterTags = normalizeTags(query.tags)
    const allowedTrusts = query.allowedTrusts === undefined ? null : new Set(query.allowedTrusts)
    const uriPrefix = query.uriPrefix?.trim()

    const scored: Array<{ chunkIndex: number; hit: KbSearchHit }> = []
    for (const row of byChunkId.values()) {
      if (uriPrefix !== undefined && uriPrefix !== '' && !row.uri.startsWith(uriPrefix)) continue
      if (allowedTrusts !== null && !allowedTrusts.has(row.source_trust)) continue
      const rowTags = JSON.parse(row.tags_json) as string[]
      if (filterTags.length > 0 && !filterTags.every((t) => rowTags.includes(t))) continue

      const bodyLower = row.body.toLowerCase()
      const titleLower = row.title.toLowerCase()
      const headingLower = (row.heading ?? '').toLowerCase()

      let matchedDistinct = 0
      let score = 0
      for (const tok of tokens) {
        const bodyHits = countOccurrences(bodyLower, tok)
        const titleHits = countOccurrences(titleLower, tok)
        const headingHits = countOccurrences(headingLower, tok)
        if (bodyHits > 0 || titleHits > 0 || headingHits > 0) {
          matchedDistinct += 1
        }
        score += bodyHits * 0.5 + titleHits * 3 + headingHits * 2
      }
      if (matchedDistinct === 0) continue

      const coverage = matchedDistinct / tokens.length
      const finalScore = Number((coverage * 10 + score).toFixed(6))
      scored.push({
        chunkIndex: row.chunk_index,
        hit: {
          chunkId: row.chunk_id,
          docId: row.doc_id,
          uri: row.uri,
          title: row.title,
          heading: row.heading,
          page: row.page,
          snippet: buildSnippet(row.body, tokens),
          text: row.body,
          score: finalScore,
          sourceTrust: row.source_trust,
          tags: rowTags,
          citation: `[kb:${row.uri}#chunk-${row.chunk_index}]`,
        },
      })
    }

    scored.sort((a, b) =>
      b.hit.score - a.hit.score
      || a.hit.uri.localeCompare(b.hit.uri)
      || a.chunkIndex - b.chunkIndex,
    )
    return scored.slice(0, limit).map((s) => s.hit)
  }
}

/** 格式化统一静态知识库检索引用块（含 `citation` 与 `source_trust` 标记）。 */
export function formatKbCitationsBlock(hits: readonly KbSearchHit[], maxChars?: number): string {
  if (hits.length === 0) return ''
  const limit = maxChars !== undefined && Number.isFinite(maxChars) && maxChars > 0
    ? Math.floor(maxChars)
    : Number.POSITIVE_INFINITY
  const blocks: string[] = []
  let total = 0

  for (const hit of hits) {
    const head = hit.heading ? ` > ${hit.heading}` : ''
    const page = hit.page === null ? '' : ` [p.${hit.page}]`
    const entry = `${hit.citation}${page} [source_trust=${hit.sourceTrust}] ${hit.title}${head}\n${hit.snippet}`
    const sep = blocks.length > 0 ? 2 : 0
    if (total + sep + entry.length > limit) break
    blocks.push(entry)
    total += sep + entry.length
  }
  return blocks.join('\n\n')
}
