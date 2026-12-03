/**
 * 所有者通道 KB 直操测试（KM1–KM5）：
 * - KM1：kb.ingest 单文件（相对工作区路径），默认 sourceTrust='external'，发 kb 域 state/patch
 * - KM2：kb.ingest 目录（含 PDF 提取器注入 + tags + sourceTrust='local'），支持增量更新
 * - KM3：kb.ingest 硬拒绝受保护目录（dataRoot 内部及 dataRoot 的祖先目录）
 * - KM4：kb.remove 移除已入库文献并同步更新总数；不存在的 uri 回 bad-request
 * - KM5：不支持扩展名 / 无效 trust / 未配置 kb 均返回清晰错误码
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Authority } from '../../src/authority/index.ts'
import { KbStore } from '../../src/kb/index.ts'
import { createOwnerMutate, type OwnerMutatePatch } from '../../src/runtime/owner-mutate.ts'
import { makeTmp } from '../support/tmp.ts'

test('KM1 kb.ingest 单文件（相对路径）默认打 external 信任级并广播 kb state/patch', async () => {
  const t = makeTmp('prts-kb-mut-')
  const ws = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  writeFileSync(join(ws, 'paper.md'), '# Optical Design\n\nParaxial imaging equation holds.', 'utf8')

  const kb = KbStore.open(join(dataRoot, 'kb.sqlite'))
  const authority = Authority.open(join(dataRoot, 'core.sqlite'), {
    workspaceRoots: [ws],
    protectedRoots: [dataRoot],
  })
  const patches: OwnerMutatePatch[] = []
  try {
    const mutate = createOwnerMutate({
      kb,
      authority,
      workspace: ws,
      dataRoot,
      currentSessionId: () => 's1',
      onPatch: (p) => patches.push(p),
    })

    const res = await mutate({
      type: 'owner/mutate',
      id: 'm1',
      op: 'kb.ingest',
      args: { path: 'paper.md', tags: ['optics', 'notes'] },
    })
    assert.equal(res.ok, true)
    if (res.ok) {
      const data = res.data as { kind: string; inserted: number; sourceTrust: string; totalDocs: number; doc: { tags: string[] } }
      assert.equal(data.kind, 'file')
      assert.equal(data.inserted, 1)
      assert.equal(data.sourceTrust, 'external', '默认必须为 external 以触发外部污点')
      assert.equal(data.totalDocs, 1)
      assert.deepEqual(data.doc.tags, ['notes', 'optics'])
    }
    assert.equal(patches.length, 1)
    assert.equal(patches[0]!.domain, 'kb')
    assert.equal(patches[0]!.op, 'kb.ingest')
  } finally {
    authority.close()
    kb.close()
    t.cleanup()
  }
})

test('KM2 kb.ingest 目录（含 PDF 提取器与 local 信任级）与增量重复导入', async () => {
  const t = makeTmp('prts-kb-dir-')
  const ws = join(t.dir, 'ws')
  const docsDir = join(t.dir, 'papers')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(docsDir, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  writeFileSync(join(docsDir, 'a.txt'), 'First note content', 'utf8')
  writeFileSync(join(docsDir, 'b.pdf'), '%PDF-1.4 dummy', 'utf8')

  const kb = KbStore.open(join(dataRoot, 'kb.sqlite'))
  try {
    const mutate = createOwnerMutate({
      kb,
      workspace: ws,
      dataRoot,
      currentSessionId: () => 's1',
      extractPdf: () => ({ text: 'Page one text\n\nPage two text', pageStarts: [0, 15] }),
    })

    const first = await mutate({
      type: 'owner/mutate',
      id: 'm2',
      op: 'kb.ingest',
      args: { path: docsDir, sourceTrust: 'local', tags: 'manual,ref', includePdf: true },
    })
    assert.equal(first.ok, true)
    if (first.ok) {
      const d = first.data as { kind: string; inserted: number; totalDocs: number; usedPdf: boolean }
      assert.equal(d.kind, 'directory')
      assert.equal(d.inserted, 2)
      assert.equal(d.totalDocs, 2)
      assert.equal(d.usedPdf, true)
    }

    const second = await mutate({
      type: 'owner/mutate',
      id: 'm3',
      op: 'kb.ingest',
      args: { path: docsDir, sourceTrust: 'local', tags: 'manual,ref', includePdf: true },
    })
    assert.equal(second.ok, true)
    if (second.ok) {
      const d = second.data as { inserted: number; unchanged: number }
      assert.equal(d.inserted, 0)
      assert.equal(d.unchanged, 2)
    }
  } finally {
    kb.close()
    t.cleanup()
  }
})

test('KM3 kb.ingest 拒绝受保护目录（dataRoot 内部及包含 dataRoot 的祖先目录）', async () => {
  const t = makeTmp('prts-kb-prot-')
  const ws = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(dataRoot, 'secrets', 'leak.txt'), 'secret-key', 'utf8')

  const kb = KbStore.open(join(dataRoot, 'kb.sqlite'))
  const authority = Authority.open(join(dataRoot, 'core.sqlite'), {
    workspaceRoots: [ws],
    protectedRoots: [dataRoot],
  })
  try {
    const mutate = createOwnerMutate({
      kb,
      authority,
      workspace: ws,
      dataRoot,
      currentSessionId: () => 's1',
    })

    const inside = await mutate({
      type: 'owner/mutate',
      id: 'm4',
      op: 'kb.ingest',
      args: { path: join(dataRoot, 'secrets', 'leak.txt') },
    })
    assert.equal(inside.ok, false)
    if (!inside.ok) assert.equal(inside.error.code, 'forbidden')

    const ancestor = await mutate({
      type: 'owner/mutate',
      id: 'm5',
      op: 'kb.ingest',
      args: { path: t.dir },
    })
    assert.equal(ancestor.ok, false)
    if (!ancestor.ok) assert.equal(ancestor.error.code, 'forbidden')
    assert.equal(kb.listDocuments().length, 0)
  } finally {
    authority.close()
    kb.close()
    t.cleanup()
  }
})

test('KM4 kb.remove 移除文献并更新计数；不存在的 uri 返回 bad-request', async () => {
  const t = makeTmp('prts-kb-rm-')
  const ws = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  writeFileSync(join(ws, 'doc.md'), 'hello kb', 'utf8')

  const kb = KbStore.open(join(dataRoot, 'kb.sqlite'))
  try {
    const mutate = createOwnerMutate({ kb, workspace: ws, dataRoot, currentSessionId: () => 's1' })
    const ing = await mutate({ type: 'owner/mutate', id: 'm6', op: 'kb.ingest', args: { path: 'doc.md' } })
    assert.equal(ing.ok, true)
    const uri = ing.ok ? (ing.data as { doc: { uri: string } }).doc.uri : ''

    const rm = await mutate({ type: 'owner/mutate', id: 'm7', op: 'kb.remove', args: { uri } })
    assert.equal(rm.ok, true)
    if (rm.ok) {
      assert.equal((rm.data as { totalDocs: number }).totalDocs, 0)
    }

    const again = await mutate({ type: 'owner/mutate', id: 'm8', op: 'kb.remove', args: { uri } })
    assert.equal(again.ok, false)
    if (!again.ok) assert.equal(again.error.code, 'bad-request')
  } finally {
    kb.close()
    t.cleanup()
  }
})

test('KM5 不支持的扩展名 / 无效 trust / 未配置 kb 均返回清晰错误码', async () => {
  const t = makeTmp('prts-kb-err-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'bin.exe'), 'MZ', 'utf8')

  const noKb = createOwnerMutate({ workspace: ws, currentSessionId: () => 's1' })
  const unavail = await noKb({ type: 'owner/mutate', id: 'm9', op: 'kb.ingest', args: { path: 'bin.exe' } })
  assert.equal(unavail.ok, false)
  if (!unavail.ok) assert.equal(unavail.error.code, 'unavailable')

  const kb = KbStore.open(join(t.dir, 'kb.sqlite'))
  try {
    const mutate = createOwnerMutate({ kb, workspace: ws, currentSessionId: () => 's1' })
    const badExt = await mutate({ type: 'owner/mutate', id: 'm10', op: 'kb.ingest', args: { path: 'bin.exe' } })
    assert.equal(badExt.ok, false)
    if (!badExt.ok) assert.equal(badExt.error.code, 'bad-request')

    const badTrust = await mutate({
      type: 'owner/mutate',
      id: 'm11',
      op: 'kb.ingest',
      args: { path: 'bin.exe', sourceTrust: 'root' },
    })
    assert.equal(badTrust.ok, false)
    if (!badTrust.ok) assert.equal(badTrust.error.code, 'bad-request')
  } finally {
    kb.close()
    t.cleanup()
  }
})

test('KM6 kb.ingest 异步解析 PDF 不阻塞事件循环（保证 Supervisor 心跳照常触发）', async () => {
  const t = makeTmp('prts-kb-async-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'big.pdf'), '%PDF-1.4 dummy', 'utf8')
  const kb = KbStore.open(join(t.dir, 'kb.sqlite'))
  try {
    let ticks = 0
    const timer = setInterval(() => { ticks += 1 }, 10)
    try {
      const mutate = createOwnerMutate({
        kb,
        workspace: ws,
        currentSessionId: () => 's1',
        extractPdf: async () => {
          await new Promise((r) => setTimeout(r, 60))
          return { text: 'Async PDF page 1\n\nPage 2', pageStarts: [0, 18] }
        },
      })
      const res = await mutate({
        type: 'owner/mutate',
        id: 'm12',
        op: 'kb.ingest',
        args: { path: 'big.pdf' },
      })
      assert.equal(res.ok, true)
      assert.ok(ticks >= 2, `异步 PDF 解析期间事件循环应保持活跃，实得 ticks=${ticks}`)
    } finally {
      clearInterval(timer)
    }
  } finally {
    kb.close()
    t.cleanup()
  }
})
