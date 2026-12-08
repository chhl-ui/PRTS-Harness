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

test('2A-1 拒权断路：同工具跨不同 URL 连吃 3 次审批拒绝后，第 4 次在 pre-execute 直接硬拦，第 5 次触发 onLoopAbort；成功执行可清零', async () => {
  const aborted: Array<{ sessionId: string; tool: string; count: number }> = []
  const h = createHarness({
    onLoopAbort: (ev) => {
      const e = ev as { sessionId: string; tool: string; count: number }
      aborted.push({ sessionId: e.sessionId, tool: e.tool, count: e.count })
    },
  })
  try {
    const denyRes = {
      isError: true,
      content: [{ type: 'text', text: 'Error: the user rejected tool "web_fetch"' }],
    }
    // 换 3 个不同 URL 连吃 3 次审批拒绝
    for (let i = 1; i <= 3; i += 1) {
      assert.equal(
        h.hooks.checkPreExecuteLoopBlock('s-deny', 'web_fetch', { url: `https://example.org/p${i}` }),
        undefined,
        `前 ${i} 次被拒前不应提前短路`,
      )
      await h.invokeTool('s-deny', 'web_fetch', { url: `https://example.org/p${i}` }, denyRes)
    }
    const hint = h.hooks.consumeLoopHint('s-deny')
    assert.equal(hint?.kind, 'consecutive-denials', '第 3 次权限拒绝应触发 consecutive-denials 提示')
    assert.equal(hint?.tool, 'web_fetch')

    // 第 4 次：换新 URL，在 pre-execute 阶段即被短路拦截（跳过无意义审批）
    const preBlock4 = h.hooks.checkPreExecuteLoopBlock('s-deny', 'web_fetch', { url: 'https://example.org/p4' })
    assert.ok(preBlock4 !== undefined, '第 4 次 web_fetch 必须在 pre-execute 被拒权断路')
    assert.match(preBlock4, /LOOP_GUARD_DENIAL_BLOCKED/)
    assert.equal(aborted.length, 0)

    // 模拟 pre-execute 短路产生的 tools/result 仍经 observe，第 4 次不中止，第 5 次触发 onLoopAbort
    const r4 = await h.invokeTool('s-deny', 'web_fetch', { url: 'https://example.org/p4' }, denyRes)
    assert.equal(r4.executed, false)
    assert.equal(aborted.length, 0)

    const r5 = await h.invokeTool('s-deny', 'web_fetch', { url: 'https://example.org/p5' }, denyRes)
    assert.equal(r5.executed, false)
    assert.equal(aborted.length, 1, '第 5 次无视拒权断路必须触发 onLoopAbort')
    assert.equal(aborted[0]?.tool, 'web_fetch')

    // 另一会话：先拒 2 次，第 3 次成功执行 → 拒权计数清零，后续再次被拒不会误拦
    await h.invokeTool('s-recover', 'web_fetch', { url: 'https://a.test/1' }, denyRes)
    await h.invokeTool('s-recover', 'web_fetch', { url: 'https://a.test/2' }, denyRes)
    await h.invokeTool('s-recover', 'web_fetch', { url: 'https://a.test/3' }, { isError: false, content: [{ type: 'text', text: 'ok' }] })
    await h.invokeTool('s-recover', 'web_fetch', { url: 'https://a.test/4' }, denyRes)
    assert.equal(
      h.hooks.checkPreExecuteLoopBlock('s-recover', 'web_fetch', { url: 'https://a.test/5' }),
      undefined,
      '成功执行一次后应清零该工具拒权计数',
    )
  } finally {
    h.cleanup()
  }
})

test('2A-2 A-B 乒乓 2-cycle 死循环修复：第 6 步硬拦、第 8 步触发 onLoopAbort（不再卡死在 count=6）', async () => {
  const aborted: Array<{ sessionId: string; tool: string; count: number }> = []
  const h = createHarness({
    onLoopAbort: (ev) => {
      const e = ev as { sessionId: string; tool: string; count: number }
      aborted.push({ sessionId: e.sessionId, tool: e.tool, count: e.count })
    },
  })
  try {
    const a = { url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC2314126/?report=printable' }
    const b = { url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC2314126/?report=reader' }
    // A, B, A, B, A（前 5 步放行）
    const seq = [a, b, a, b, a]
    for (let i = 0; i < seq.length; i += 1) {
      const r = await h.invokeTool('s-pingpong', 'read', seq[i])
      assert.equal(r.executed, true, `第 ${i + 1} 步应放行`)
    }
    // 第 6 步（B）：凑齐 3 轮 A-B 乒乓 → 硬拦截
    const r6 = await h.invokeTool('s-pingpong', 'read', b)
    assert.equal(r6.executed, false, '第 6 步 2-cycle 必须触发硬拦截')
    const r6Text = (r6.result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? ''
    assert.match(r6Text, /LOOP_GUARD_BLOCKED/)
    assert.equal(aborted.length, 0)

    // 第 7 步（A）：仍硬拦，给最后一次改路机会
    const r7 = await h.invokeTool('s-pingpong', 'read', a)
    assert.equal(r7.executed, false)
    assert.equal(aborted.length, 0)

    // 第 8 步（B）：触发 onLoopAbort
    const r8 = await h.invokeTool('s-pingpong', 'read', b)
    assert.equal(r8.executed, false)
    assert.equal(aborted.length, 1, '第 8 步必须触发 onLoopAbort，不得卡死在滑窗上限 6')
  } finally {
    h.cleanup()
  }
})

test('2A-3 跨回合 agent/turn-stopping 复位拒权断路与循环计数', async () => {
  const h = createHarness()
  try {
    const denyRes = {
      isError: true,
      content: [{ type: 'text', text: 'Error: the user rejected tool "web_search"' }],
    }
    for (let i = 1; i <= 3; i += 1) {
      await h.invokeTool('s-turn', 'web_search', { queries: [`q${i}`] }, denyRes)
    }
    assert.ok(h.hooks.checkPreExecuteLoopBlock('s-turn', 'web_search', { queries: ['q4'] }) !== undefined)

    // 回合结束重置
    h.emitTurnStopping('s-turn')
    assert.equal(
      h.hooks.checkPreExecuteLoopBlock('s-turn', 'web_search', { queries: ['q5'] }),
      undefined,
      '新回合开始后上一回合拒权断路计数必须归零',
    )
  } finally {
    h.cleanup()
  }
})
