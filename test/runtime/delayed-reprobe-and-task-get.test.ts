/**
 * Phase 3A / 3B：本地模型延迟重探活 + n_ctx 同步 + 巩固探活失效重置 + prts_task_get 无任务优雅返回测试。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Authority } from '../../src/authority/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { createOllamaProbe } from '../../src/runtime/memory-scheduler.ts'
import { attachDelayedModelReprobe, type ModelBackendStatus } from '../../src/runtime/model-probe.ts'
import { createStepAllocator, createTaskTools } from '../../src/runtime/task-tools.ts'

test('3A-1 attachDelayedModelReprobe：冷启动 ECONNREFUSED 后在后端上线时自动回调 onReady 并停止轮询', async () => {
  let calls = 0
  let readyStatus: ModelBackendStatus | undefined
  const initialStatus: ModelBackendStatus = {
    baseUrl: 'http://127.0.0.1:18080/v1',
    url: 'http://127.0.0.1:18080/v1/models',
    ok: false,
    skipped: false,
    detail: 'ECONNREFUSED',
  }

  const handle = attachDelayedModelReprobe({
    initialStatus,
    intervalMs: 15,
    maxDurationMs: 2000,
    probe: async () => {
      calls += 1
      if (calls < 3) return initialStatus
      return {
        baseUrl: 'http://127.0.0.1:18080/v1',
        url: 'http://127.0.0.1:18080/v1/models',
        ok: true,
        skipped: false,
        detail: 'HTTP 200',
        maxContext: 131_072,
      }
    },
    onReady: (st) => {
      readyStatus = st
    },
  })

  try {
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(calls, 3, '就绪后必须停止轮询，不再空转')
    assert.equal(readyStatus?.ok, true)
    assert.equal(readyStatus?.maxContext, 131_072)
    assert.equal(handle.status().ok, true)
  } finally {
    handle.dispose()
  }
})

test('3A-2 attachDelayedModelReprobe：初始已就绪或官方跳过时不启动轮询', async () => {
  let calls = 0
  const h1 = attachDelayedModelReprobe({
    initialStatus: { ok: true, skipped: false, detail: 'HTTP 200', maxContext: 131_072 },
    intervalMs: 10,
    probe: async () => { calls += 1; return { ok: true, skipped: false, detail: 'HTTP 200' } },
    onReady: () => { calls += 100 },
  })
  const h2 = attachDelayedModelReprobe({
    initialStatus: { ok: true, skipped: true, detail: '官方端点：不探测' },
    intervalMs: 10,
    probe: async () => { calls += 1; return { ok: true, skipped: true, detail: 'skip' } },
    onReady: () => { calls += 100 },
  })
  try {
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(calls, 0)
  } finally {
    h1.dispose()
    h2.dispose()
  }
})

test('3A-3 createOllamaProbe.invalidate() 立即清除失败负缓存，后端恢复后立即可达', async () => {
  let online = false
  let fetchCount = 0
  const probe = createOllamaProbe({
    baseUrl: 'http://127.0.0.1:18080/v1',
    path: '/models',
    cacheMs: 60_000,
    fetchImpl: (async () => {
      fetchCount += 1
      if (!online) throw new Error('ECONNREFUSED')
      return new Response('{}', { status: 200 })
    }) as typeof fetch,
  })
  assert.equal(await probe(), false)
  assert.equal(fetchCount, 1)
  online = true
  // 还在负缓存期内不重查，invalidate 后立即重查并返回 true
  probe.invalidate()
  assert.equal(await probe(), true)
  assert.equal(fetchCount, 2)
})

test('3B-1 prts_task_get 无绑定任务且省略 taskId 时返回结构化 active:false/task:null，显式越界 taskId 仍拒', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prts-p3b-tget-'))
  const dbPath = join(dir, 'core.sqlite')
  const ledger = Ledger.open(dbPath)
  const authority = Authority.open(dbPath, { workspaceRoots: [dir], protectedRoots: [] })
  const defs = new Map<string, { execute(args: unknown, exec: unknown): Promise<unknown> }>()
  const tools = createTaskTools(
    {
      register(def: unknown) {
        const d = def as { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
        defs.set(d.name, d)
        return () => { defs.delete(d.name) }
      },
    },
    { ledger, allocator: createStepAllocator(ledger), workspace: dir, authority },
  )
  try {
    const getTool = defs.get('prts_task_get')!
    const exec = { callId: 'c1', agent: { session: { id: 'sess-chat-only' } } }
    const res = await getTool.execute({}, exec) as { active?: boolean; task?: unknown; message?: string }
    assert.equal(res.active, false)
    assert.equal(res.task, null)
    assert.match(res.message ?? '', /没有绑定/)

    // 显式传别的任务 id 仍然拒绝
    await assert.rejects(
      () => getTool.execute({ taskId: 'task-not-mine' }, exec),
      /不属于本会话|不存在/,
    )
  } finally {
    tools.dispose()
    authority.close()
    ledger.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
