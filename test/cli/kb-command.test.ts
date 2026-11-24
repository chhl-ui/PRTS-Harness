/**
 * `prts kb` 所有者命令（KB11–KB13，先红后绿）：
 *
 * - KB11: ingest 目录 → 文档按默认 `external` 入库、tags 生效、可 list/search；
 * - KB12: 重复导入 unchanged；pruneMissing 清理已删文件；
 * - KB13: 参数错误返回 2，不抛栈。
 */
import assert from 'node:assert/strict'
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { kbCommand } from '../../src/cli/kb.ts'
import { KbStore } from '../../src/kb/index.ts'
import { makeTmp } from '../support/tmp.ts'

test('KB11 ingest 目录：默认 external、tags 生效、list/search 可查', () => {
  const t = makeTmp('prts-kb-cli-')
  const docs = join(t.dir, 'papers')
  mkdirSync(docs, { recursive: true })
  writeFileSync(join(docs, 'a.md'), '# Lens\n\nThe back focal length is 42 mm.\n', 'utf8')
  writeFileSync(join(docs, 'b.txt'), 'RMS spot radius below 3 um.', 'utf8')
  const db = join(t.dir, 'kb.sqlite')

  assert.equal(kbCommand(['ingest', docs, '--db', db, '--tags', 'optics,paper']), 0)
  const kb = KbStore.open(db)
  try {
    const docsRows = kb.listDocuments()
    assert.equal(docsRows.length, 2)
    for (const d of docsRows) {
      assert.equal(d.sourceTrust, 'external')
      assert.deepEqual(d.tags, ['optics', 'paper'])
      assert.ok(d.chunkCount >= 1)
    }
    const hits = kb.search({ query: 'focal length' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.page, null)
  } finally {
    kb.close()
  }

  assert.equal(kbCommand(['list', '--db', db]), 0)
  assert.equal(kbCommand(['search', 'focal', '--db', db]), 0)
  assert.equal(kbCommand(['search', '不存在的词', '--db', db]), 0)
})

test('KB12 重复导入 unchanged；pruneMissing 清理已删文件', () => {
  const t = makeTmp('prts-kb-cli-prune-')
  const docs = join(t.dir, 'docs')
  mkdirSync(docs, { recursive: true })
  const a = join(docs, 'a.md')
  const b = join(docs, 'b.md')
  writeFileSync(a, '# A\n\nalpha body', 'utf8')
  writeFileSync(b, '# B\n\nbeta body', 'utf8')
  const db = join(t.dir, 'kb.sqlite')

  assert.equal(kbCommand(['ingest', docs, '--db', db]), 0)
  const open1 = KbStore.open(db)
  const first = open1.listDocuments()
  open1.close()
  assert.equal(first.length, 2)

  assert.equal(kbCommand(['ingest', docs, '--db', db, '--prune']), 0)
  unlinkSync(b)
  assert.equal(kbCommand(['ingest', docs, '--db', db, '--prune']), 0)
  const open2 = KbStore.open(db)
  try {
    assert.equal(open2.listDocuments().length, 1)
  } finally {
    open2.close()
  }
})

test('KB13 参数错误返回 2：缺目录、坏 trust、未知子命令', () => {
  const t = makeTmp('prts-kb-cli-err-')
  const db = join(t.dir, 'kb.sqlite')
  assert.equal(kbCommand(['ingest', join(t.dir, 'missing'), '--db', db]), 2)
  assert.throws(() => kbCommand(['ingest', t.dir, '--db', db, '--trust', 'nope']), /--trust 只能是/)
  assert.equal(kbCommand(['bogus']), 2)
  t.cleanup()
})

test('KB14 单文件 ingest：与目录导入同 URI 不重复、--prune 不误删同目录、不支持扩展名返回 2', () => {
  const t = makeTmp('prts-kb-cli-file-')
  const docs = join(t.dir, 'papers')
  mkdirSync(docs, { recursive: true })
  const aPath = join(docs, 'a.md')
  const bPath = join(docs, 'b.txt')
  const imgPath = join(docs, 'c.png')
  writeFileSync(aPath, '# Note A\n\nWavefront aberration is 0.05 waves.', 'utf8')
  writeFileSync(bPath, 'Exit pupil diameter is 12 mm.', 'utf8')
  writeFileSync(imgPath, 'not-an-image', 'utf8')
  const db = join(t.dir, 'kb.sqlite')

  try {
    // 1) 单文件导入 a.md
    assert.equal(kbCommand(['ingest', aPath, '--db', db, '--trust', 'local', '--tags', 'single']), 0)
    // 2) 再按整个目录导入，a.md 同 URI 应覆盖/不变而不是产生重复文档
    assert.equal(kbCommand(['ingest', docs, '--db', db, '--trust', 'local', '--tags', 'single']), 0)
    let kb = KbStore.open(db)
    try {
      const list1 = kb.listDocuments()
      assert.equal(list1.length, 2, '同 URI 不应生成重复文档')
      assert.equal(kb.search({ query: 'aberration' }).length, 1)
    } finally {
      kb.close()
    }

    // 3) 单文件导入带 --prune 不能删掉同目录下的 b.txt
    writeFileSync(aPath, '# Note A\n\nWavefront aberration is 0.04 waves.', 'utf8')
    assert.equal(kbCommand(['ingest', aPath, '--db', db, '--trust', 'local', '--prune']), 0)
    kb = KbStore.open(db)
    try {
      assert.equal(kb.listDocuments().length, 2, '单文件 --prune 不应清理同目录其他文档')
    } finally {
      kb.close()
    }

    // 4) 不支持的文件扩展名返回 2
    assert.equal(kbCommand(['ingest', imgPath, '--db', db]), 2)
  } finally {
    t.cleanup()
  }
})
