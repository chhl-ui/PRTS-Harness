/**
 * P2-c / ADR-23 外部静态知识库 KB 测试（KB1–KB3）：
 *
 * - KB1: 增量摄入与去重跳过（sha256 未变 unchanged 不改时间）、更新重建清除旧 FTS 索引、
 *        目录递归同步（跳过 .git/node_modules）及 pruneMissing 精准清理已删文件；
 * - KB2: 统一检索（2 字中文、长英文术语、FTS5 特殊字符安全、零时间衰减、tags/uriPrefix/allowedTrusts 过滤）
 *        与 formatKbCitationsBlock citation + source_trust 渲染及长度边界；
 * - KB3: 与 MemoryStore 物理隔离验证：并行开库摄入与检索 KB，不改动 mem_facts/mem_turns 且记忆链零波动。
 */
import assert from 'node:assert/strict'
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { KbStore, formatKbCitationsBlock } from '../../src/kb/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

test('KB1 增量摄入去重、更新清理旧索引、与目录递归增量同步及 pruneMissing', () => {
  const t = makeTmp('prts-kb1-')
  let now = 1_700_000_000_000
  const kb = KbStore.open(join(t.dir, 'kb.sqlite'), { now: () => now })
  try {
    const r1 = kb.ingest({
      uri: 'kb://manuals/solver-guide.md',
      title: 'Solver Reference Guide',
      sourceTrust: 'local',
      tags: ['cfd', 'solver'],
      content: '# Introduction\n\nUse Crank-Nicolson time stepping for unconditional stability.\n\n# Boundary Conditions\n\nDirichlet boundary enforced explicitly.\n',
    })
    assert.equal(r1.status, 'inserted')
    assert.equal(r1.doc.chunkCount, 2)
    assert.deepEqual(r1.doc.tags, ['cfd', 'solver'])

    // 内容与元数据不变 -> unchanged，不刷新 updatedAtMs
    now += 60_000
    const r2 = kb.ingest({
      uri: 'kb://manuals/solver-guide.md',
      title: 'Solver Reference Guide',
      sourceTrust: 'local',
      tags: ['solver', 'cfd'], // 顺序不同但集合一致
      content: '# Introduction\n\nUse Crank-Nicolson time stepping for unconditional stability.\n\n# Boundary Conditions\n\nDirichlet boundary enforced explicitly.\n',
    })
    assert.equal(r2.status, 'unchanged')
    assert.equal(r2.doc.updatedAtMs, 1_700_000_000_000)

    // 更新内容 -> 旧词从 FTS 清除、新词可检出
    now += 60_000
    const r3 = kb.ingest({
      uri: 'kb://manuals/solver-guide.md',
      title: 'Solver Reference Guide',
      sourceTrust: 'local',
      tags: ['solver', 'cfd'],
      content: '# Updated Scheme\n\nUse Runge-Kutta fourth-order integrator cleanly.\n',
    })
    assert.equal(r3.status, 'updated')
    assert.equal(r3.doc.chunkCount, 1)
    assert.equal(kb.search({ query: 'Crank-Nicolson' }).length, 0)
    const rkHits = kb.search({ query: 'Runge-Kutta' })
    assert.equal(rkHits.length, 1)
    assert.equal(rkHits[0]?.citation, '[kb:kb://manuals/solver-guide.md#chunk-0]')

    // 目录同步与 pruneMissing
    const docsDir = join(t.dir, 'docs')
    mkdirSync(join(docsDir, 'nested'), { recursive: true })
    mkdirSync(join(docsDir, '.git'), { recursive: true })
    mkdirSync(join(docsDir, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(docsDir, 'a.md'), '# Alpha\n\nAlpha specification text.\n', 'utf8')
    writeFileSync(join(docsDir, 'nested', 'b.txt'), 'Beta numerical constant list.', 'utf8')
    writeFileSync(join(docsDir, '.git', 'HEAD.md'), 'IGNORED_SENTINEL_DOTGIT inside .git', 'utf8')
    writeFileSync(join(docsDir, 'node_modules', 'pkg', 'c.md'), 'IGNORED_SENTINEL_NM inside node_modules', 'utf8')

    const d1 = kb.ingestDirectory(docsDir, { sourceTrust: 'external', tags: ['paper'], pruneMissing: true })
    assert.deepEqual(d1, { inserted: 2, updated: 0, unchanged: 0, removed: 0 })
    assert.equal(kb.search({ query: 'IGNORED_SENTINEL' }).length, 0)

    // 删除 nested/b.txt 并修改 a.md 后再次 pruneMissing，且不影响前面 kb://manuals/solver-guide.md
    unlinkSync(join(docsDir, 'nested', 'b.txt'))
    writeFileSync(join(docsDir, 'a.md'), '# Alpha\n\nAlpha updated specification text.\n', 'utf8')
    const d2 = kb.ingestDirectory(docsDir, { sourceTrust: 'external', tags: ['paper'], pruneMissing: true })
    assert.deepEqual(d2, { inserted: 0, updated: 1, unchanged: 0, removed: 1 })
    assert.equal(kb.search({ query: 'Beta numerical' }).length, 0)
    assert.ok(kb.getByUri('kb://manuals/solver-guide.md') !== null)
  } finally {
    kb.close()
    t.cleanup()
  }
})

test('KB2 静态检索无时间衰减、支持 2 字中文与 FTS5 特殊字符安全、过滤与 citation 渲染', () => {
  const t = makeTmp('prts-kb2-')
  const twoYearsAgo = 1_650_000_000_000
  const justNow = twoYearsAgo + 730 * 86_400_000
  let clock = twoYearsAgo

  const kb = KbStore.open(join(t.dir, 'kb.sqlite'), { now: () => clock })
  try {
    const sharedText = '# Phonon Dispersion\n\n碳化硅晶体声子谱测试标准差为 1e-5。Phonon dispersion curves benchmark.\n'
    kb.ingest({
      uri: 'kb://archive/old-doc.md',
      title: 'Old Standard',
      sourceTrust: 'owner',
      tags: ['physics', 'benchmark'],
      content: sharedText,
    })

    clock = justNow
    kb.ingest({
      uri: 'kb://archive/new-doc.md',
      title: 'Old Standard',
      sourceTrust: 'external',
      tags: ['physics', 'draft'],
      content: sharedText,
    })

    // 1) 零时间衰减：相隔 2 年的同文同元文档分数完全一致
    const res = kb.search({ query: 'Dispersion curves' })
    assert.equal(res.length, 2)
    assert.equal(res[0]?.score, res[1]?.score)
    assert.equal(res[0]?.uri, 'kb://archive/new-doc.md')
    assert.equal(res[1]?.uri, 'kb://archive/old-doc.md')

    // 2) 2 字中文短词精确召回
    const zhHits = kb.search({ query: '声子' })
    assert.equal(zhHits.length, 2)

    // 3) 含引号、括号、星号等 FTS5 危险符号的查询不抛语法错
    const symHits = kb.search({ query: '"声子" (Phonon* OR test)' })
    assert.equal(symHits.length, 2)

    // 4) 过滤 tags / uriPrefix / allowedTrusts
    const filtered = kb.search({
      query: '声子',
      tags: ['benchmark'],
      allowedTrusts: ['owner', 'local'],
      uriPrefix: 'kb://archive/',
    })
    assert.equal(filtered.length, 1)
    assert.equal(filtered[0]?.uri, 'kb://archive/old-doc.md')
    assert.equal(filtered[0]?.sourceTrust, 'owner')

    // 5) formatKbCitationsBlock 保留 [source_trust=...] 与 citation 并尊重上限
    const extHits = kb.search({ query: '声子', allowedTrusts: ['external'] })
    const block = formatKbCitationsBlock(extHits, 500)
    assert.ok(block.includes('[kb:kb://archive/new-doc.md#chunk-0]'))
    assert.ok(block.includes('[source_trust=external]'))
    assert.equal(formatKbCitationsBlock(res, 10), '') // 第一条都塞不下时不截断拼半截
  } finally {
    kb.close()
    t.cleanup()
  }
})

test('KB3 与 MemoryStore 物理隔离：KB 写入检索不改变对话记忆库事件链或行数', () => {
  const t = makeTmp('prts-kb3-')
  const mem = MemoryStore.open(join(t.dir, 'memory.sqlite'))
  const kb = KbStore.open(join(t.dir, 'kb.sqlite'))
  try {
    mem.assertFact({
      actor: 'owner',
      subject: '博士',
      predicate: '偏好语言',
      object: '中文',
      provenance: 'stated',
      confirmationBasis: 'owner-stated',
    })
    const factsBefore = mem.search({ text: '中文', scope: 'prts' }).length

    kb.ingest({
      uri: 'kb://ext/article.md',
      sourceTrust: 'external',
      content: '# 中文物理学文献\n\n使用中文与英文对照术语。',
      tags: ['external-paper'],
    })
    const kbHits = kb.search({ query: '文献' })
    assert.equal(kbHits.length, 1)

    // 记忆库未受任何写入或污染
    assert.equal(mem.search({ text: '文献', scope: 'prts' }).length, 0)
    assert.equal(mem.search({ text: '中文', scope: 'prts' }).length, factsBefore)
    assert.equal(mem.verifyChain().ok, true)
  } finally {
    kb.close()
    mem.close()
    t.cleanup()
  }
})
