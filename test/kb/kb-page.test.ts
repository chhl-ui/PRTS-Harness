/**
 * T2-a 页段级引用（KB4–KB6，先红后绿）：
 *
 * - KB4: `pageStarts` 让每块带 1 起页号；不传时为 null（纯文本无页概念）；
 * - KB5: 库层 roundtrip —— search 命中带 page、`getChunk` 返回块 + 文档、citation 格式不变；
 * - KB6: 旧库（kb_chunks 没有 page 列）打开时自动补列，不丢已有块。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { KbStore, chunkDocument, formatKbCitationsBlock } from '../../src/kb/index.ts'
import { makeTmp } from '../support/tmp.ts'

test('KB4 pageStarts 给每块带页号；不传则为 null', () => {
  const page1 = '# A\n\n' + 'alpha '.repeat(40)
  const page2 = '\n# B\n\n' + 'beta '.repeat(40)
  const content = page1 + page2
  const starts = [0, page1.length]

  const withPages = chunkDocument(content, { maxChunkChars: 200, overlapChars: 0, pageStarts: starts })
  assert.ok(withPages.length >= 2)
  assert.equal(withPages[0]?.page, 1)
  assert.equal(withPages[withPages.length - 1]?.page, 2)
  for (const c of withPages) assert.ok(c.page === 1 || c.page === 2)

  const noPages = chunkDocument(content, { maxChunkChars: 200, overlapChars: 0 })
  assert.ok(noPages.every((c) => c.page === null))

  // 引用契约：每块正文必须逐字等于原文的连续切片（原文按 LF 归一化）
  const normalized = content.replace(/\r\n?/g, '\n')
  for (const c of withPages) {
    assert.equal(normalized.slice(c.charStart, c.charEnd), c.text, `块 ${c.chunkIndex} 与原文切片不一致`)
  }

  // 页起点乱序 / 重复 / 非有限值：规范化后仍按升序算页号
  const messy = chunkDocument(content, {
    maxChunkChars: 200, overlapChars: 0,
    pageStarts: [page1.length, 0, page1.length, Number.NaN, -5],
  })
  assert.equal(messy[0]?.page, 1)
  assert.equal(messy[messy.length - 1]?.page, 2)
})

test('KB5 库层 roundtrip：search 带 page、getChunk 返回块与文档、citation 不变', () => {
  const t = makeTmp('prts-kb-page-')
  const kb = KbStore.open(join(t.dir, 'kb.sqlite'))
  try {
    const p1 = '# Chapter One\n\nThe focal length is 50 mm for this lens.\n'
    const p2 = '\n# Chapter Two\n\nThe RMS spot radius stays below 3 um.\n'
    const doc = kb.ingest({
      uri: 'kb://optics/lens-manual.md',
      title: 'Lens Manual',
      sourceTrust: 'external',
      tags: ['optics'],
      content: p1 + p2,
      pageStarts: [0, p1.length],
    })
    assert.equal(doc.doc.chunkCount, 2)

    const hits = kb.search({ query: 'RMS spot radius' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.page, 2)
    assert.equal(hits[0]?.citation, '[kb:kb://optics/lens-manual.md#chunk-1]')

    const got = kb.getChunk(hits[0].chunkId)
    assert.ok(got !== null)
    assert.equal(got.chunk.page, 2)
    assert.equal(got.document.uri, 'kb://optics/lens-manual.md')
    assert.equal(got.document.sourceTrust, 'external')
    assert.ok(got.chunk.text.includes('RMS spot radius'))
    assert.equal(kb.getChunk('kbdoc-missing#c0'), null)

    const block = formatKbCitationsBlock(hits, 500)
    assert.ok(block.includes('[kb:kb://optics/lens-manual.md#chunk-1] [p.2]'))
    assert.ok(block.includes('[source_trust=external]'))
  } finally {
    kb.close()
    t.cleanup()
  }
})

test('KB6 旧库（kb_chunks 无 page 列）打开时自动补列且已有块可读', () => {
  const t = makeTmp('prts-kb-migrate-')
  const dbPath = join(t.dir, 'legacy.sqlite')
  {
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE kb_documents (
        doc_id TEXT PRIMARY KEY, uri TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
        content_sha256 TEXT NOT NULL, source_trust TEXT NOT NULL DEFAULT 'local',
        tags_json TEXT NOT NULL DEFAULT '[]', chunk_count INTEGER NOT NULL DEFAULT 0,
        byte_length INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE kb_chunks (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT, chunk_id TEXT NOT NULL UNIQUE,
        doc_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, heading TEXT,
        body TEXT NOT NULL, char_start INTEGER NOT NULL, char_end INTEGER NOT NULL,
        token_estimate INTEGER NOT NULL
      );
    `)
    db.prepare(`INSERT INTO kb_documents
      (doc_id, uri, title, content_sha256, source_trust, tags_json, chunk_count, byte_length, updated_at_ms)
      VALUES ('kbdoc-legacy', 'kb://legacy/doc.md', 'Legacy', 'sha', 'local', '[]', 1, 10, 1)`).run()
    db.prepare(`INSERT INTO kb_chunks
      (chunk_id, doc_id, chunk_index, heading, body, char_start, char_end, token_estimate)
      VALUES ('kbdoc-legacy#c0', 'kbdoc-legacy', 0, 'Old', 'legacy body text', 0, 16, 6)`).run()
    db.close()
  }

  const kb = KbStore.open(dbPath)
  try {
    const got = kb.getChunk('kbdoc-legacy#c0')
    assert.ok(got !== null)
    assert.equal(got.chunk.page, null)
    // 补列后仍可正常写入带页号的新块
    kb.ingest({
      uri: 'kb://legacy/new.md', title: 'New', content: '# N\n\nnew page body', pageStarts: [0],
    })
    const hits = kb.search({ query: 'new page' })
    assert.equal(hits[0]?.page, 1)
  } finally {
    kb.close()
    t.cleanup()
  }
})
