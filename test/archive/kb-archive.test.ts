/**
 * T2-a 归档：KB 随全量归档导出/导入（KB14）。
 *
 * 静态文献不是事实账本（无哈希链），但它是博士的资料，不能因为「不是链」就在迁移时丢掉。
 * 口径：导出用 `VACUUM INTO` 一致性副本 + sha256；导入先逐文件校验 sha，再核对条数。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryStore } from '../../src/memory/index.ts'
import { KbStore } from '../../src/kb/index.ts'
import { exportArchive, importArchive } from '../../src/cli/archive.ts'
import { makeTmp } from '../support/tmp.ts'

test('KB14 KB 随归档导出/导入：文档、页号、信任等级与标签不丢', () => {
  const t = makeTmp('prts-kb-archive-')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(dataRoot, { recursive: true })

  // 归档导出要求 memory.sqlite 或 core.sqlite 至少一个存在（既有前置条件）。
  const mem = MemoryStore.open(join(dataRoot, 'memory.sqlite'))
  mem.close()
  const kb = KbStore.open(join(dataRoot, 'kb.sqlite'))
  try {
    kb.ingest({
      uri: 'kb-dir://papers/optics.md', title: 'optics.md', sourceTrust: 'external',
      tags: ['optics'], content: '# Lens\n\nEFFL 50 mm.\n# Spot\n\nRMS 3 um.\n',
      pageStarts: [0, 20],
    })
  } finally {
    kb.close()
  }

  const outDir = join(t.dir, 'archive')
  const exported = exportArchive({ dataRoot, outDir })
  assert.ok(existsSync(join(outDir, 'kb.sqlite')))
  assert.ok(exported.sha256['kb.sqlite'] !== undefined)
  assert.equal(exported.counts['kb_documents'], 1)
  assert.ok((exported.counts['kb_chunks'] ?? 0) >= 1)
  const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')) as {
    sha256: Record<string, string>
  }
  assert.ok(manifest.sha256['kb.sqlite'] !== undefined)

  const restoredRoot = join(t.dir, 'restored')
  importArchive({ archiveDir: outDir, dataRoot: restoredRoot })

  const restored = KbStore.open(join(restoredRoot, 'kb.sqlite'))
  try {
    const docs = restored.listDocuments()
    assert.equal(docs.length, 1)
    assert.equal(docs[0]?.sourceTrust, 'external')
    assert.deepEqual(docs[0]?.tags, ['optics'])
    const hits = restored.search({ query: 'RMS' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.page, 2)
  } finally {
    restored.close()
    t.cleanup()
  }
})
