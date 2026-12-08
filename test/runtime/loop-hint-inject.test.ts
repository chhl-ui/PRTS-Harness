/**
 * Wave 2A：防空转提示（含拒权断路与硬拦收尾提示）、权限拒绝识别、以及熔断中止不返回静默空串测试。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runChat } from '../../src/cli/chat.ts'
import { attachLoopHintInjection } from '../../src/runtime/loop-hint-inject.ts'
import { isPermissionOrApprovalDenial } from '../../src/runtime/tool-denial.ts'
import type { LoopHintEvent } from '../../src/runtime/tool-loop-guard.ts'

test('2A-H1 isPermissionOrApprovalDenial 精准识别审批拒权与守卫拒权，不误判普通工具报错', () => {
  assert.equal(
    isPermissionOrApprovalDenial({ isError: true, content: [{ type: 'text', text: 'Error: the user rejected tool "web_fetch"' }] }),
    true,
  )
  assert.equal(
    isPermissionOrApprovalDenial({ isError: true, content: [{ type: 'text', text: 'Error: approval unavailable for tool "web_search"' }] }),
    true,
  )
  assert.equal(
    isPermissionOrApprovalDenial({ isError: true, content: [{ type: 'text', text: 'Error: net denied: host not allowed' }] }),
    true,
  )
  assert.equal(
    isPermissionOrApprovalDenial({ isError: true, content: [{ type: 'text', text: 'Error: LOOP_GUARD_DENIAL_BLOCKED: web_fetch' }] }),
    true,
  )
  // 普通报错或成功返回不得误判为权限拒绝
  assert.equal(
    isPermissionOrApprovalDenial({ isError: true, content: [{ type: 'text', text: 'ModuleNotFoundError: No module named pdfplumber' }] }),
    false,
  )
  assert.equal(
    isPermissionOrApprovalDenial({ isError: false, content: [{ type: 'text', text: 'the user rejected tool' }] }),
    false,
  )
})

test('2A-H2 attachLoopHintInjection 覆盖 consecutive-denials 与硬拦后收尾提示', async () => {
  let nextHint: LoopHintEvent | undefined
  let handler: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const inj = attachLoopHintInjection(
    {
      on(_name, fn) {
        handler = fn
        return () => { handler = undefined }
      },
    },
    { consumeHint: () => { const h = nextHint; nextHint = undefined; return h } },
  )
  try {
    assert.ok(handler !== undefined)
    nextHint = { kind: 'consecutive-denials', sessionId: 's1', tool: 'web_fetch', count: 3 }
    const d1 = await handler(
      { agent: { session: { id: 's1' } } },
      async () => ({ kind: 'enter', messages: [] }),
    ) as { kind: string; messages: Array<{ content: Array<{ text: string }> }> }
    assert.equal(d1.messages.length, 1)
    assert.match(d1.messages[0]!.content[0]!.text, /web_fetch.*权限|拒绝/)
    assert.match(d1.messages[0]!.content[0]!.text, /勿再|严禁|停止/)
    assert.match(d1.messages[0]!.content[0]!.text, /严禁.*记忆猜测|prts_task_block/)

    nextHint = { kind: 'cross-tool-denials', sessionId: 's1', tool: 'web_search/web_fetch', count: 2 }
    const dCross = await handler(
      { agent: { session: { id: 's1' } } },
      async () => ({ kind: 'enter', messages: [] }),
    ) as { kind: string; messages: Array<{ content: Array<{ text: string }> }> }
    assert.equal(dCross.messages.length, 1)
    assert.match(dCross.messages[0]!.content[0]!.text, /web_search\/web_fetch/)
    assert.match(dCross.messages[0]!.content[0]!.text, /绕过网络限制.*训练记忆猜测|prts_task_block/)

    nextHint = { kind: 'identical-repeat', sessionId: 's1', tool: 'pwsh', count: 5 }
    const d2 = await handler(
      { agent: { session: { id: 's1' } } },
      async () => ({ kind: 'enter', messages: [] }),
    ) as { kind: string; messages: Array<{ content: Array<{ text: string }> }> }
    assert.equal(d2.messages.length, 1)
    assert.match(d2.messages[0]!.content[0]!.text, /硬拦截|最终答案|直接/)
  } finally {
    inj.dispose()
  }
})

test('2A-H3 runChat 在 onLoopAbort 静默中止（turnText 为空）时输出非空熔断回执而非空串', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prts-chat-abort-'))
  try {
    const outChunks: string[] = []
    const deltaChunks: string[] = []
    let pendingNotice: string | undefined
    const fakeAgent = {
      status: 'idle',
      session: { id: 'sess-abort-1' },
      followup() {
        // 模拟回合在无可见文本输出下被 onLoopAbort 取消，随后迅速回到 idle
        pendingNotice = '已触发防死循环熔断：工具 pwsh 连续重复同参达 7 次（且连续忽略硬拦截），已自动中止本轮执行'
        this.status = 'idle'
      },
    }
    const fakeCtx = {
      get(name: string) {
        if (name === 'agents') {
          return {
            create: async () => fakeAgent,
            get: () => fakeAgent,
          }
        }
        return undefined
      },
      events: {
        on() { return () => {} },
      },
    }
    async function* lines() {
      yield '请分析文件并给出答案'
    }
    const res = await runChat({
      ctx: fakeCtx as never,
      lines: lines(),
      out: (s) => outChunks.push(s),
      onAssistantDelta: (s) => deltaChunks.push(s),
      cwd: dir,
      dataRoot: dir,
      sessionId: 'sess-abort-1',
      consumeLoopAbortNotice: (sid) => {
        if (sid !== 'sess-abort-1') return undefined
        const n = pendingNotice
        pendingNotice = undefined
        return n
      },
    })
    assert.equal(res.turns, 1)
    assert.notEqual(res.replies[0], '', '熔断中止时绝不得返回静默空串')
    assert.match(res.replies[0]!, /防死循环熔断.*pwsh/)
    assert.match(deltaChunks.join(''), /防死循环熔断.*pwsh/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
