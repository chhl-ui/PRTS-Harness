/**
 * T2-a 模型侧 KB 工具（KB7–KB10，先红后绿）：
 *
 * - KB7: 只注册两个只读工具；search 返回带 citation/page 的命中，空命中明确提示「不要编引用」；
 * - KB8: 外部文献命中 → 经 Authority 打会话 external 污点（真实 Authority 断言 isSessionTainted）；
 * - KB9: 读单块返回全文/页号/字符区间；chunkId 失效时抛「引用已过期」而不是猜内容；
 * - KB10: 内部（owner/local）文献不触发污点。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { KbStore } from '../../src/kb/index.ts'
import { Authority } from '../../src/authority/index.ts'
import { createKbTools } from '../../src/runtime/kb-tools.ts'
import { makeTmp } from '../support/tmp.ts'

interface RegisteredTool {
  name: string
  execute(args: unknown, exec: unknown): Promise<unknown>
}

function captureTools() {
  const defs: RegisteredTool[] = []
  const registry = {
    register(definition: unknown): () => void {
      defs.push(definition as RegisteredTool)
      return () => {}
    },
  }
  return { defs, registry }
}

function execFor(sessionId: string) {
  return { callId: 'call-1', agent: { session: { id: sessionId } } }
}

test('KB7 只注册两个只读工具；search 命中带 citation/page，空命中不编引用', async () => {
  const t = makeTmp('prts-kb-tools-')
  const kb = KbStore.open(join(t.dir, 'kb.sqlite'))
  try {
    const page1 = '# Front\n\n' + 'x'.repeat(150) + '\n'
    const page2 = '# Rear\n\nThe back focal length is 42 mm.\n'
    kb.ingest({
      uri: 'kb-dir://papers/lens.pdf.md', title: 'Lens Manual', sourceTrust: 'external',
      pageStarts: [0, page1.length],
      content: page1 + page2,
    })
    const { defs, registry } = captureTools()
    const tools = createKbTools(registry, { store: kb })
    assert.deepEqual([...tools.names], ['prts_kb_search', 'prts_kb_read_chunk'])
    assert.equal(defs.length, 2)

    const search = defs.find((d) => d.name === 'prts_kb_search')!
    const hit = (await search.execute({ query: 'back focal length' }, execFor('s1'))) as {
      count: number; tainted: boolean; message: string
    }
    assert.equal(hit.count, 1)
    assert.equal(hit.tainted, false) // 没传 authority：只能读、不能隔离
    assert.match(hit.message, /\[kb:kb-dir:\/\/papers\/lens\.pdf\.md#chunk-1\] \[p\.2\]/)
    assert.match(hit.message, /未能标记污点/)

    const miss = (await search.execute({ query: '完全不存在的术语' }, execFor('s1'))) as { count: number; message: string }
    assert.equal(miss.count, 0)
    assert.match(miss.message, /不要编造引用/)
  } finally {
    kb.close()
    t.cleanup()
  }
})

test('KB8 外部文献命中 → 真实 Authority 打会话污点', async () => {
  const t = makeTmp('prts-kb-taint-')
  const kb = KbStore.open(join(t.dir, 'kb.sqlite'))
  const authority = Authority.open(join(t.dir, 'core.sqlite'), {
    workspaceRoots: [t.dir], protectedRoots: [],
  })
  try {
    kb.ingest({
      uri: 'kb://external/paper.md', title: 'External Paper', sourceTrust: 'external',
      content: '# Abstract\n\nExternal paper claims a 70% speedup.',
    })
    const { defs, registry } = captureTools()
    createKbTools(registry, { store: kb, authority })
    const search = defs.find((d) => d.name === 'prts_kb_search')!

    assert.equal(authority.isSessionTainted('s-taint'), false)
    const out = (await search.execute({ query: 'speedup' }, execFor('s-taint'))) as {
      tainted: boolean; message: string
    }
    assert.equal(out.tainted, true)
    assert.match(out.message, /external 污点/)
    assert.equal(authority.isSessionTainted('s-taint'), true)
    const taints = authority.sessionTaintsOf('s-taint')
    assert.equal(taints.length, 1)
    assert.equal(taints[0]?.source, 'kb')

    // 重复检索不堆积污点记录（同 taintId 覆盖）
    await search.execute({ query: 'paper' }, execFor('s-taint'))
    assert.equal(authority.sessionTaintsOf('s-taint').length, 1)
  } finally {
    authority.close()
    kb.close()
    t.cleanup()
  }
})

test('KB9 读单块返回全文/页号/区间；失效 chunkId 抛「引用已过期」', async () => {
  const t = makeTmp('prts-kb-read-')
  const kb = KbStore.open(join(t.dir, 'kb.sqlite'))
  try {
    kb.ingest({
      uri: 'kb://manuals/solver.md', title: 'Solver', sourceTrust: 'local', pageStarts: [0],
      content: '# Solver\n\nUse Crank-Nicolson for unconditional stability.',
    })
    const { defs, registry } = captureTools()
    createKbTools(registry, { store: kb })
    const read = defs.find((d) => d.name === 'prts_kb_read_chunk')!
    const got = (await read.execute({ chunkId: 'kbdoc-missing#c0' }, execFor('s1')).then(
      () => null,
      (e: unknown) => e as Error,
    ))
    assert.ok(got instanceof Error)
    assert.match(String(got.message), /引用已过期/)

    const chunks = kb.chunksForDoc(kb.listDocuments()[0]!.docId)
    const ok = (await read.execute({ chunkId: chunks[0]!.chunkId }, execFor('s1'))) as {
      citation: string; page: string; sourceTrust: string; message: string; tainted: boolean
    }
    assert.equal(ok.page, '1')
    assert.equal(ok.sourceTrust, 'local')
    assert.equal(ok.tainted, false)
    assert.match(ok.message, /Crank-Nicolson/)
    assert.match(ok.message, /\[chars \d+-\d+\]/)
  } finally {
    kb.close()
    t.cleanup()
  }
})

test('KB10 内部文献（owner/local）不触发污点', async () => {
  const t = makeTmp('prts-kb-local-')
  const kb = KbStore.open(join(t.dir, 'kb.sqlite'))
  const authority = Authority.open(join(t.dir, 'core.sqlite'), {
    workspaceRoots: [t.dir], protectedRoots: [],
  })
  try {
    kb.ingest({
      uri: 'kb://internal/handbook.md', title: 'Handbook', sourceTrust: 'local',
      content: '# Handbook\n\nInternal tuning steps.',
    })
    const { defs, registry } = captureTools()
    createKbTools(registry, { store: kb, authority })
    const search = defs.find((d) => d.name === 'prts_kb_search')!
    const out = (await search.execute({ query: 'tuning' }, execFor('s2'))) as { tainted: boolean }
    assert.equal(out.tainted, false)
    assert.equal(authority.isSessionTainted('s2'), false)
  } finally {
    authority.close()
    kb.close()
    t.cleanup()
  }
})
