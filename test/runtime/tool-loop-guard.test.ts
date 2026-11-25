/**
 * 工具循环检测的边界测试。
 *
 * 钉五条：阈值边界（4 次不报、5 次报）、参数不同不报、按会话分桶、
 * 键序不同视为同参、reset 生效。前三条是「不许误报」，最后两条是「不许漏报」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { attachAssembly, DEFAULT_EPHEMERAL_CHAINS } from '../../src/runtime/assembly.ts'
import { attachLoopHintInjection } from '../../src/runtime/loop-hint-inject.ts'
import { ToolLoopGuard, fingerprintArgs } from '../../src/runtime/tool-loop-guard.ts'

const obs = (sessionId: string, toolName: string, args: unknown) => ({ sessionId, toolName, args })

test('L1 连续 5 次同工具同参：第 5 次才 suspect', () => {
  const g = new ToolLoopGuard()
  const verdicts = Array.from({ length: 5 }, () => g.observe(obs('s1', 'read', { path: 'a.ts' })))
  assert.deepEqual(verdicts.slice(0, 4).map((v) => v.kind), ['ok', 'ok', 'ok', 'ok'], '1-4 次是正常重试，不许报')
  assert.equal(verdicts[4]!.kind, 'suspect')
  assert.equal(verdicts[4]!.count, 5)
})

test('L2 4 次相同不报（阈值边界，差一次也不行）', () => {
  const g = new ToolLoopGuard()
  const verdicts = Array.from({ length: 4 }, () => g.observe(obs('s1', 'read', { path: 'a.ts' })))
  assert.ok(verdicts.every((v) => v.kind === 'ok'))
})

test('L3 参数不同时计数重置（交替调用不算循环）', () => {
  const g = new ToolLoopGuard()
  const a = { path: 'a.ts' }
  const b = { path: 'b.ts' }
  const verdicts = [
    g.observe(obs('s1', 'read', a)),
    g.observe(obs('s1', 'read', b)),
    g.observe(obs('s1', 'read', a)),
    g.observe(obs('s1', 'read', b)),
    g.observe(obs('s1', 'read', a)),
  ]
  assert.ok(verdicts.every((v) => v.kind === 'ok'), '交替参数不是循环')
  // 工具名也算指纹的一部分：同名同参但工具不同，不得累加到同一个计数。
  const g2 = new ToolLoopGuard({ threshold: 3 })
  g2.observe(obs('s2', 'read', a))
  g2.observe(obs('s2', 'write', a))
  assert.equal(g2.observe(obs('s2', 'read', a)).kind, 'ok', '中间夹了 write，read 的连续计数被重置')
  g2.observe(obs('s2', 'read', a))
  assert.equal(g2.observe(obs('s2', 'read', a)).kind, 'suspect', 'read 这才连续 3 次')
})

test('L4 按 sessionId 分桶：两个会话各 3 次不合并成 6 次', () => {
  const g = new ToolLoopGuard()
  const args = { path: 'a.ts' }
  const verdicts = [
    ...Array.from({ length: 3 }, () => g.observe(obs('s1', 'read', args))),
    ...Array.from({ length: 3 }, () => g.observe(obs('s2', 'read', args))),
  ]
  assert.ok(verdicts.every((v) => v.kind === 'ok'), '并发子会话的同参重试不得并进同一计数')
})

test('L5 键序不同视为同一参数（模型两次生成的 JSON 键序可以不同）', () => {
  assert.equal(fingerprintArgs({ a: 1, b: 2 }), fingerprintArgs({ b: 2, a: 1 }))
  assert.notEqual(fingerprintArgs({ a: 1 }), fingerprintArgs({ a: 2 }))
  // 数组顺序有语义，不能排序。
  assert.notEqual(fingerprintArgs([1, 2]), fingerprintArgs([2, 1]))

  const g = new ToolLoopGuard({ threshold: 3 })
  g.observe(obs('s1', 'edit', { file: 'a.ts', old: 'x', new: 'y' }))
  g.observe(obs('s1', 'edit', { new: 'y', old: 'x', file: 'a.ts' }))
  assert.equal(g.observe(obs('s1', 'edit', { old: 'x', file: 'a.ts', new: 'y' })).kind, 'suspect', '键序不是新参数')
})

test('L6 reset 清掉指定会话（或全部）的计数', () => {
  const g = new ToolLoopGuard({ threshold: 3 })
  const args = { path: 'a.ts' }
  g.observe(obs('s1', 'read', args))
  g.observe(obs('s1', 'read', args))
  g.reset('s1')
  assert.equal(g.observe(obs('s1', 'read', args)).kind, 'ok', 'reset 后重新从 1 计')
  g.observe(obs('s1', 'read', args))
  assert.equal(g.observe(obs('s1', 'read', args)).kind, 'suspect')
  g.reset()
  assert.equal(g.observe(obs('s1', 'read', args)).kind, 'ok', 'reset() 清全部')
})

test('L7 同参 3 次触发 identical-repeat 软提示（consumeHint 一次消费即清），5 次仍触发 SuspectEvent', () => {
  const suspects: number[] = []
  const g = new ToolLoopGuard({ onSuspect: (e) => suspects.push(e.count) })
  const args = { command: 'python missing.py' }
  assert.equal(g.observe(obs('s1', 'pwsh', args)).kind, 'ok')
  assert.equal(g.consumeHint('s1'), undefined)
  assert.equal(g.observe(obs('s1', 'pwsh', args)).kind, 'ok')
  assert.equal(g.consumeHint('s1'), undefined)

  assert.equal(g.observe(obs('s1', 'pwsh', args)).kind, 'ok')
  const h = g.consumeHint('s1')
  assert.deepEqual(h, { kind: 'identical-repeat', sessionId: 's1', tool: 'pwsh', count: 3 })
  assert.equal(g.consumeHint('s1'), undefined, 'consumeHint 应一次消费即清')

  g.observe(obs('s1', 'pwsh', args))
  assert.equal(g.observe(obs('s1', 'pwsh', args)).kind, 'suspect')
  assert.deepEqual(suspects, [5])
})

test('L8 连续 3 次 isError:true 触发 consecutive-errors 软提示，成功后归零', () => {
  const g = new ToolLoopGuard()
  g.observe({ sessionId: 's1', toolName: 'read', args: { p: 1 }, isError: true })
  g.observe({ sessionId: 's1', toolName: 'pwsh', args: { c: 2 }, isError: true })
  assert.equal(g.consumeHint('s1'), undefined)

  g.observe({ sessionId: 's1', toolName: 'edit', args: { f: 3 }, isError: true })
  const h = g.consumeHint('s1')
  assert.deepEqual(h, { kind: 'consecutive-errors', sessionId: 's1', tool: 'edit', count: 3 })

  // 一次成功调用清零连续报错计数
  g.observe({ sessionId: 's1', toolName: 'read', args: { p: 4 }, isError: false })
  g.observe({ sessionId: 's1', toolName: 'read', args: { p: 5 }, isError: true })
  g.observe({ sessionId: 's1', toolName: 'read', args: { p: 6 }, isError: true })
  assert.equal(g.consumeHint('s1'), undefined, '成功后需重新累计 3 次才触发')
})

test('L9 连续 8 次调用 prts_kb_search（不同参数）触发 same-tool-flood，切工具后归零', () => {
  const g = new ToolLoopGuard()
  for (let i = 1; i <= 7; i += 1) {
    g.observe({ sessionId: 's1', toolName: 'prts_kb_search', args: { query: `q${i}` } })
    assert.equal(g.consumeHint('s1'), undefined)
  }
  g.observe({ sessionId: 's1', toolName: 'prts_kb_search', args: { query: 'q8' } })
  assert.deepEqual(g.consumeHint('s1'), {
    kind: 'same-tool-flood', sessionId: 's1', tool: 'prts_kb_search', count: 8,
  })

  // 切到其他工具后重置
  g.observe({ sessionId: 's1', toolName: 'write', args: { file: 'a.md' } })
  for (let i = 1; i <= 7; i += 1) {
    g.observe({ sessionId: 's1', toolName: 'prts_kb_search', args: { query: `r${i}` } })
  }
  assert.equal(g.consumeHint('s1'), undefined)
})

test('L10 attachLoopHintInjection 消费 hint 并经 attachAssembly 分流到 ephemeral-tail', async () => {
  type Handler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>
  const handlers: Handler[] = []
  const hookCtx = {
    on(_name: string, fn: Handler): () => void {
      handlers.push(fn)
      return () => {}
    },
  }
  const dispatch = async (payload: unknown) => {
    let i = 0
    const next = (): Promise<unknown> => {
      const h = handlers[i++]
      if (h === undefined) {
        return Promise.resolve({ kind: 'enter', messages: [...((payload as { messages?: unknown[] }).messages ?? [])] })
      }
      return h(payload, next)
    }
    return await next() as { kind: string; messages: unknown[] }
  }

  const g = new ToolLoopGuard()
  for (let i = 0; i < 3; i += 1) g.observe(obs('s-lh', 'pwsh', { command: 'bad' }))

  const tails: Array<readonly unknown[]> = []
  const assembly = attachAssembly(hookCtx as never, {
    ephemeralChains: DEFAULT_EPHEMERAL_CHAINS,
    onEphemeralTail: (_sid, msgs) => { tails.push(msgs) },
  })
  const lh = attachLoopHintInjection(hookCtx, { consumeHint: (sid) => g.consumeHint(sid) })

  const d1 = await dispatch({
    agent: { session: { id: 's-lh' } },
    turn: 1,
    step: 0,
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'go' }] }],
  })
  assert.equal(d1.messages.length, 1, 'loop-hint-* 应分流到瞬态尾块')
  assert.equal(tails.length, 1)
  assert.equal(tails[0]!.length, 1)
  const hintMsg = tails[0]![0] as { id: string; content: Array<{ text: string }> }
  assert.ok(hintMsg.id.startsWith('loop-hint-'))
  assert.match(hintMsg.content[0]!.text, /\[防空转提示\]/)

  // 已被消费，第二步不再重复注入
  await dispatch({
    agent: { session: { id: 's-lh' } },
    turn: 1,
    step: 1,
    messages: [{ id: 'u2', role: 'user', content: [{ type: 'text', text: 'next' }] }],
  })
  assert.equal(tails[1]!.length, 0)
  lh.dispose()
  assembly.dispose()
})
