/**
 * Phase 1A：主会话工具死循环两级硬熔断 + 滑动窗口防回跳 + pwsh 非零退出错误识别测试。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Authority } from '../../src/authority/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { attachLedgerHooks } from '../../src/runtime/ledger-wiring.ts'
import { createStepAllocator } from '../../src/runtime/task-tools.ts'
import { ToolLoopGuard } from '../../src/runtime/tool-loop-guard.ts'

function createHarness(opts: {
  onLoopSuspected?: (e: unknown) => void
  onLoopAbort?: (e: unknown) => void
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'prts-loop-hardstop-'))
  const dbPath = join(dir, 'core.sqlite')
  const ledger = Ledger.open(dbPath)
  const authority = Authority.open(dbPath, { workspaceRoots: [dir], protectedRoots: [] })
  const stepAllocator = createStepAllocator(ledger)

  const execHooks: Array<(exec: unknown, next: () => unknown) => unknown> = []
  const resultListeners: Array<(exec: unknown, result: unknown) => void> = []
  const turnStoppingListeners: Array<(payload: unknown) => void> = []

  const hooks = attachLedgerHooks({
    ctx: {
      on(name, fn) {
        if (name === 'tools/execute') execHooks.push(fn)
        return () => {}
      },
    },
    events: {
      on(name, fn) {
        if (name === 'tools/result') resultListeners.push(fn as (exec: unknown, result: unknown) => void)
        if (name === 'agent/turn-stopping') turnStoppingListeners.push(fn as (payload: unknown) => void)
        return () => {}
      },
    },
    ledger,
    stepAllocator,
    authority,
    costPrice: { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 },
    ...(opts.onLoopSuspected === undefined ? {} : { onLoopSuspected: opts.onLoopSuspected as never }),
    ...(opts.onLoopAbort === undefined ? {} : { onLoopAbort: opts.onLoopAbort as never }),
  })

  let bodyCalls = 0
  let callSeq = 0

  async function invokeTool(
    sessionId: string,
    name: string,
    args: unknown,
    bodyResult: unknown = { isError: false, content: [{ type: 'text', text: 'ok' }] },
  ): Promise<{ result: unknown; executed: boolean }> {
    callSeq += 1
    const exec = {
      callId: `call-${callSeq}`,
      name,
      arguments: args,
      agent: { session: { id: sessionId } },
    }
    let executed = false
    const runBody = async () => {
      executed = true
      bodyCalls += 1
      return bodyResult
    }
    let idx = 0
    const next = async (): Promise<unknown> => {
      const h = execHooks[idx++]
      if (h === undefined) return runBody()
      return await h(exec, next)
    }
    const result = await next()
    for (const fn of resultListeners) fn(exec, result)
    return { result, executed }
  }

  function cleanup() {
    hooks.dispose()
    authority.close()
    ledger.close()
    rmSync(dir, { recursive: true, force: true })
  }

  return {
    hooks,
    authority,
    invokeTool,
    emitTurnStopping: (sessionId: string) => {
      for (const fn of turnStoppingListeners) fn({ agent: { session: { id: sessionId } } })
    },
    getBodyCalls: () => bodyCalls,
    cleanup,
  }
}

test('1A-1 防回跳：write(A) x4 -> write(B) x1 -> write(A) 滑窗立刻硬拦，返回 isError:true 且不执行工具体', async () => {
  const h = createHarness()
  try {
    const a = { path: 'system.py', content: 'print(1)' }
    const b = { path: 'test_close.py', content: 'print(2)' }
    for (let i = 0; i < 4; i += 1) {
      const r = await h.invokeTool('s1', 'write', a)
      assert.equal(r.executed, true, `第 ${i + 1} 次 write(A) 应放行`)
    }
    const rb = await h.invokeTool('s1', 'write', b)
    assert.equal(rb.executed, true, '中间 write(B) 应放行')

    // 第 5 次 write(A)：中间夹了一次 write(B)，滑动窗口仍应立即硬拦
    const blocked = await h.invokeTool('s1', 'write', a)
    assert.equal(blocked.executed, false, '第 5 次 write(A) 必须被硬拦截，不得再次写盘')
    const res = blocked.result as { isError?: boolean; content?: Array<{ text?: string }> }
    assert.equal(res.isError, true)
    assert.match(res.content?.[0]?.text ?? '', /LOOP_GUARD_BLOCKED/)
    assert.equal(h.getBodyCalls(), 5, '仅前 4 次 A + 1 次 B 真正执行')
  } finally {
    h.cleanup()
  }
})

test('1A-2 超限止损：无视 LOOP_GUARD_BLOCKED 再连续调用同参 2 次后触发 onLoopAbort 并写审计', async () => {
  const aborted: Array<{ sessionId: string; tool: string; count: number }> = []
  const h = createHarness({
    onLoopAbort: (ev) => {
      const e = ev as { sessionId: string; tool: string; count: number }
      aborted.push({ sessionId: e.sessionId, tool: e.tool, count: e.count })
    },
  })
  try {
    const a = { path: 'system.py', content: 'same' }
    // 第 1..4 次放行
    for (let i = 0; i < 4; i += 1) {
      const r = await h.invokeTool('s-main', 'write', a)
      assert.equal(r.executed, true)
    }
    // 第 5 次：第 1 次硬拦（不中止）
    const r5 = await h.invokeTool('s-main', 'write', a)
    assert.equal(r5.executed, false)
    assert.equal(aborted.length, 0, '第 5 次先给硬错误反馈，暂不中止整轮')

    // 第 6 次：无视硬拦再调第 1 次（仍硬拦，不中止）
    const r6 = await h.invokeTool('s-main', 'write', a)
    assert.equal(r6.executed, false)
    assert.equal(aborted.length, 0, '第 6 次为第二次硬拦，仍给最后一次换路机会')

    // 第 7 次：无视硬拦再调第 2 次 → 触发超限止损
    const r7 = await h.invokeTool('s-main', 'write', a)
    assert.equal(r7.executed, false)
    assert.equal(aborted.length, 1, '第 7 次必须触发 onLoopAbort')
    assert.equal(aborted[0]?.sessionId, 's-main')
    assert.equal(aborted[0]?.tool, 'write')
    assert.ok((aborted[0]?.count ?? 0) >= 7)

    const auditRows = h.authority.auditLog.query({ kinds: ['tool.loop.suspected'], limit: 20 })
    assert.ok(auditRows.length >= 1, '必须写入 tool.loop.suspected 审计事件')
    assert.equal(h.getBodyCalls(), 4, '第 5-7 次均不得真正执行工具体')
  } finally {
    h.cleanup()
  }
})

test('1A-3 合理重试不误伤：同参调用 3 次均放行不硬拦', async () => {
  const h = createHarness()
  try {
    const args = { command: 'pytest -q' }
    for (let i = 0; i < 3; i += 1) {
      const r = await h.invokeTool('s-retry', 'pwsh', args)
      assert.equal(r.executed, true, `第 ${i + 1} 次合理重试不应被拦`)
      assert.equal((r.result as { isError?: boolean }).isError, false)
    }
    // 第 3 次后仍应产出软提示
    const hint = h.hooks.consumeLoopHint('s-retry')
    assert.equal(hint?.kind, 'identical-repeat')
    assert.equal(hint?.count, 3)
  } finally {
    h.cleanup()
  }
})

test('1A-4 pwsh 非零退出码（isError:false 但末尾 [exit code: 1]）计入连续错误并触发软提示', async () => {
  const h = createHarness()
  try {
    for (let i = 1; i <= 3; i += 1) {
      await h.invokeTool(
        's-pwsh',
        'pwsh',
        { command: `bad-cmd-${i}` },
        { isError: false, content: [{ type: 'text', text: '[exit code: 1]' }] },
      )
    }
    const hint = h.hooks.consumeLoopHint('s-pwsh')
    assert.equal(hint?.kind, 'consecutive-errors')
    assert.equal(hint?.count, 3)
  } finally {
    h.cleanup()
  }
})

test('1A-5 ToolLoopGuard.shouldBlock / shouldAbort 单元契约与 reset 清理', () => {
  const g = new ToolLoopGuard()
  const a = { path: 'x.py' }
  for (let i = 0; i < 4; i += 1) {
    assert.equal(g.shouldBlock('s1', 'write', a).blocked, false)
    g.observe({ sessionId: 's1', toolName: 'write', args: a })
  }
  const b5 = g.shouldBlock('s1', 'write', a)
  assert.equal(b5.blocked, true)
  assert.equal(b5.abort, false)
  g.observe({ sessionId: 's1', toolName: 'write', args: a, isError: true })

  g.observe({ sessionId: 's1', toolName: 'write', args: a, isError: true })
  const b7 = g.shouldBlock('s1', 'write', a)
  assert.equal(b7.blocked, true)
  assert.equal(b7.abort, true)
  g.observe({ sessionId: 's1', toolName: 'write', args: a, isError: true })
  assert.equal(g.shouldAbort('s1'), true)

  g.reset('s1')
  assert.equal(g.shouldBlock('s1', 'write', a).blocked, false)
  assert.equal(g.shouldAbort('s1'), false)
})

test('1A-6 正常改代码→跑测试迭代不被误杀，但无改动空转仍触发硬拦', async () => {
  const h = createHarness()
  try {
    const runTests = { command: 'python test_gen.py' }
    // 迭代 6 轮：每轮先跑测试，再 edit 修错 → 第 5、6 次跑同一条测试命令不得被误杀
    for (let i = 1; i <= 6; i += 1) {
      const rTest = await h.invokeTool('s-dev', 'pwsh', runTests)
      assert.equal(rTest.executed, true, `第 ${i} 轮改码后重跑测试应放行`)
      if (i < 6) {
        const rEdit = await h.invokeTool('s-dev', 'edit', { file_path: 'excel_gen.py', old_string: `v${i}`, new_string: `v${i + 1}` })
        assert.equal(rEdit.executed, true)
      }
    }

    // 同一会话若停止改文件、原样空转连跑 5 次相同 pwsh → 第 5 次必须硬拦
    const spinCmd = { command: 'python stuck.py' }
    for (let i = 1; i <= 4; i += 1) {
      const r = await h.invokeTool('s-dev', 'pwsh', spinCmd)
      assert.equal(r.executed, true)
    }
    const rBlocked = await h.invokeTool('s-dev', 'pwsh', spinCmd)
    assert.equal(rBlocked.executed, false, '无文件改动连续第 5 次相同 pwsh 必须硬拦截')
  } finally {
    h.cleanup()
  }
})
