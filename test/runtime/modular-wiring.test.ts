/**
 * 运行时接线模块单测：验证从 `start.ts` 拆出的 `authority-wiring.ts` 与 `ledger-wiring.ts`
 * 在无需启动完整 DSH runtime 的情况下可独立验证核心不变量：
 * 1. `attachAuthorityGuard`：K2a 守卫强制点、read-only 沙箱档位拒写/跳过审批、E3 ask 暂存进 approvalBridge；
 * 2. `attachLedgerHooks`：账本工具排除（T1）、stepNo 单点分配与 begin/end 配对（T2）、
 *    active 相位门（T3）、sandbox 拒绝补写 K4 `tool.denied`、D5 回合边界 usage 计费。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Authority } from '../../src/authority/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { createStepAllocator } from '../../src/runtime/task-tools.ts'
import { attachAuthorityGuard, resolveSandboxMode } from '../../src/runtime/authority-wiring.ts'
import { attachLedgerHooks } from '../../src/runtime/ledger-wiring.ts'
import { makeTmp } from '../support/tmp.ts'

test('MW1 attachAuthorityGuard：read-only 档位下 fs.write 被守卫直接拒绝，且 pre-execute 不发审批', async () => {
  const t = makeTmp('prts-mw1-')
  const dbPath = join(t.dir, 'core.sqlite')
  const ws = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  initCoreDb(dbPath)
  const authority = Authority.open(dbPath, {
    workspaceRoots: [ws],
    protectedRoots: [dataRoot],
  })
  try {
    let registeredGuard: ((exec: unknown) => string | undefined) | undefined
    let preExecuteHandler: ((exec: unknown, next: () => unknown) => Promise<unknown>) | undefined
    let currentMode = 'read-only'

    const fakeCtx = {
      sandboxPolicy: {
        resolve: () => ({ mode: currentMode }),
      },
      on(name: string, fn: (exec: unknown, next: () => unknown) => Promise<unknown>): () => void {
        if (name === 'tools/pre-execute') preExecuteHandler = fn
        return () => { preExecuteHandler = undefined }
      },
    }
    const fakeTools = {
      guard(fn: (exec: unknown) => string | undefined): () => void {
        registeredGuard = fn
        return () => { registeredGuard = undefined }
      },
    }

    assert.equal(resolveSandboxMode(fakeCtx, { id: 's1' }), 'read-only')
    const wired = attachAuthorityGuard(fakeCtx, fakeTools, authority)
    try {
      const writeExec = {
        callId: 'c-1',
        name: 'write',
        arguments: { file_path: join(ws, 'a.txt'), content: 'x' },
        agent: { session: { id: 's1' } },
      }
      // 1. read-only 下 pre-execute 跳过 ask，直接调 next()
      let nextCalled = false
      await preExecuteHandler!(writeExec, () => { nextCalled = true; return 'next-ok' })
      assert.equal(nextCalled, true, 'read-only 下写操作在 pre-execute 不应发审批')
      assert.equal(wired.approvalBridge.take('c-1'), undefined)

      // 2. read-only 下同步守卫直接拒绝
      const guardReason = registeredGuard!(writeExec)
      assert.match(String(guardReason), /read-only/, 'read-only 档下同步守卫必须拒写')

      // 3. 切到 workspace-write 后，越界写触发 E3 ask 并暂存 capabilities
      currentMode = 'workspace-write'
      const outsideExec = {
        callId: 'c-2',
        name: 'write',
        arguments: { file_path: join(t.dir, 'outside.txt'), content: 'x' },
        agent: { session: { id: 's1' } },
      }
      const askDecision = await preExecuteHandler!(outsideExec, () => 'next-ok') as { kind?: string }
      assert.equal(askDecision?.kind, 'ask', '工作区外写应触发 E3 ask')
      const pending = wired.approvalBridge.take('c-2')
      assert.ok(pending !== undefined, 'approvalBridge 应暂存待审批 capabilities')
      assert.equal(pending.tool, 'write')
    } finally {
      wired.dispose()
    }
  } finally {
    authority.close()
    t.cleanup()
  }
})

test('MW2 attachLedgerHooks：账本工具排除、active 相位自动记 step、回合边界 usage 计费', async () => {
  const t = makeTmp('prts-mw2-')
  const dbPath = join(t.dir, 'core.sqlite')
  initCoreDb(dbPath)
  const ledger = Ledger.open(dbPath)
  const authority = Authority.open(dbPath, {
    workspaceRoots: [t.dir],
    protectedRoots: [join(t.dir, 'data')],
  })
  try {
    const owner = { kind: 'owner' } as const
    const created = ledger.create(owner, { title: 'T', objective: 'O', acceptance: { kind: 'owner-confirm' } })
    const active = ledger.activate(owner, { id: created.id, revision: created.revision })
    ledger.bindSession(owner, { id: active.id, revision: active.revision }, 's-mw2')

    let executeHandler: ((exec: unknown, next: () => unknown) => Promise<unknown>) | undefined
    const eventHandlers = new Map<string, (...args: unknown[]) => void>()

    const fakeCtx = {
      on(name: string, fn: (exec: unknown, next: () => unknown) => Promise<unknown>): () => void {
        if (name === 'tools/execute') executeHandler = fn
        return () => { executeHandler = undefined }
      },
    }
    const fakeEvents = {
      on(name: string, fn: (...args: unknown[]) => void): () => void {
        eventHandlers.set(name, fn)
        return () => { eventHandlers.delete(name) }
      },
    }

    const allocator = createStepAllocator(ledger)
    const hooks = attachLedgerHooks({
      ctx: fakeCtx,
      events: fakeEvents,
      ledger,
      stepAllocator: allocator,
      authority,
      costPrice: { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0, cacheWritePerM: 0 },
    })
    try {
      // 1. 账本工具自身调用不记 step
      await executeHandler!(
        { callId: 'c-ledger', name: 'prts_task_list', agent: { session: { id: 's-mw2' } } },
        () => 'ok',
      )
      assert.equal(ledger.steps(active.id).length, 0, '账本工具自身调用不得自动记 step')

      // 2. 普通工具调用：execute 记 started，result 收口为 succeeded
      await executeHandler!(
        { callId: 'c-glob', name: 'glob', agent: { session: { id: 's-mw2' } } },
        () => 'ok',
      )
      assert.equal(ledger.steps(active.id).length, 1)
      assert.equal(ledger.steps(active.id)[0]?.status, 'started')

      eventHandlers.get('tools/result')?.(
        { callId: 'c-glob', name: 'glob', arguments: {}, agent: { session: { id: 's-mw2' } } },
        { isError: false },
      )
      assert.equal(ledger.steps(active.id)[0]?.status, 'succeeded')

      // 3. 回合边界 usage 计费
      eventHandlers.get('agent/inbox/claimed')?.({ agent: { session: { id: 's-mw2' } } })
      eventHandlers.get('agent/assistant-stream')?.({
        agent: { session: { id: 's-mw2' } },
        frame: {
          type: 'chunk',
          chunk: {
            type: 'usage',
            usage: { inputTokens: 1_000_000, outputTokens: 500_000 },
          },
        },
      })
      eventHandlers.get('agent/turn-stopping')?.({ agent: { session: { id: 's-mw2' } } })

      const snap = ledger.get(active.id)
      assert.equal(snap.usage.rounds, 1)
      assert.equal(snap.usage.costUsd, 2)
    } finally {
      hooks.dispose()
    }
  } finally {
    authority.close()
    ledger.close()
    t.cleanup()
  }
})
