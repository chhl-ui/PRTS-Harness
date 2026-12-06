/**
 * P2-d / ADR-15 / E4 入境污点单调传染与 Capability × Taint 交叉能力矩阵测试（TM1–TM3）：
 *
 * - TM1: minTrust 单调偏序 + Capability × Taint 交叉矩阵：
 *        污点状态下工作区内读写/计算放行；三类跨边界动作（net 出境、区外写删/设备、高权变更/执行）
 *        强制旁路持久 Grant 与 PRTS_NET_ALLOW 白名单升为 ask；once 仅放行当次 callId；
 * - TM2: clearSessionTaint 仅 owner 可调（model 抛 FORBIDDEN）+ owner/mutate taint.clear 闭环
 *        推 domain='security' state/patch 与 [owner-ui] 回执并恢复原有 Grant/白名单；
 * - TM3: attachAuthorityGuard 污点态高权 tool:* 审批阻断，未污点会话与只读检索零回归。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  Authority,
  AuthorityError,
  cap,
  classifyTaintCrossBoundary,
  isHighPrivilegeMutationTool,
  minTrust,
} from '../../src/authority/index.ts'
import { attachAuthorityGuard } from '../../src/runtime/authority-wiring.ts'
import { createOwnerMutate } from '../../src/runtime/owner-mutate.ts'
import { makeTmp } from '../support/tmp.ts'

test('TM1 minTrust 单调防洗白与 Capability × Taint 交叉能力矩阵', () => {
  const t = makeTmp('prts-tm1-')
  const ws = join(t.dir, 'ws')
  const outside = join(t.dir, 'outside')
  const data = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(outside, { recursive: true })
  mkdirSync(data, { recursive: true })

  assert.equal(minTrust('owner', 'local', 'external'), 'external')
  assert.equal(minTrust('owner', 'local'), 'local')
  assert.equal(minTrust('owner'), 'owner')
  assert.equal(minTrust(), 'local')

  assert.equal(classifyTaintCrossBoundary('net', 'api.deepseek.com', false), 'net-egress')
  assert.equal(classifyTaintCrossBoundary('fs.write', join(ws, 'calc.py'), true), null)
  assert.equal(classifyTaintCrossBoundary('fs.write', join(outside, 'x.txt'), false), 'outside-workspace-or-device')
  assert.equal(classifyTaintCrossBoundary('tool', 'prts_skill_adopt', false), 'high-privilege-mutation')
  assert.equal(classifyTaintCrossBoundary('tool', 'prts_memory_recall', false), null)

  const auth = Authority.open(t.db(), {
    workspaceRoots: [ws],
    protectedRoots: [data],
    netAllowHosts: ['api.deepseek.com', 'api.firecrawl.dev'],
  })
  try {
    auth.registerPrimarySession('s-taint')
    // 预签发多种持久 Grant
    auth.issueGrant({ subject: 'model', capability: cap.fsWrite(outside), expiresAt: null })
    auth.issueGrant({ subject: 'model', capability: cap.net('docs.example.com'), expiresAt: null })
    auth.issueGrant({ subject: 'model', capability: cap.tool('prts_skill_adopt'), expiresAt: null })
    auth.issueGrant({ subject: 'model', capability: cap.execShell(), expiresAt: null })

    // 未污点前全放行
    assert.equal(auth.decide({ sessionId: 's-taint', callId: 'c0', tool: 'prts_web_fetch', capabilities: [cap.net('api.firecrawl.dev')] }).kind, 'allow')
    assert.equal(auth.decide({ sessionId: 's-taint', callId: 'c0b', tool: 'write', capabilities: [cap.fsWrite(join(outside, 'a.txt'))] }).kind, 'allow')
    assert.equal(auth.decide({ sessionId: 's-taint', callId: 'c0c', tool: 'prts_skill_adopt', capabilities: [cap.tool('prts_skill_adopt')] }).kind, 'allow')

    // 标定来自外部的污点
    auth.markSessionTainted('s-taint', { source: 'web-fetch:evil.example', note: 'untrusted webpage' })
    assert.equal(auth.isSessionTainted('s-taint'), true)

    // 科研工作区内常规读写仍放行，不中断工作
    assert.equal(auth.decide({ sessionId: 's-taint', callId: 'c1', tool: 'read', capabilities: [cap.fsRead(join(ws, 'data.csv'))] }).kind, 'allow')
    assert.equal(auth.decide({ sessionId: 's-taint', callId: 'c2', tool: 'write', capabilities: [cap.fsWrite(join(ws, 'solver.py'))] }).kind, 'allow')

    // ① 出境网络（白名单 + 持久 Grant 都必须旁路升级为 ask）
    const dNetAllow = auth.decide({ sessionId: 's-taint', callId: 'c3', tool: 'prts_web_fetch', capabilities: [cap.net('api.firecrawl.dev')] })
    assert.equal(dNetAllow.kind, 'ask')
    if (dNetAllow.kind === 'ask') assert.ok(dNetAllow.reason.includes('[taint:external]'))

    const dNetGrant = auth.decide({ sessionId: 's-taint', callId: 'c4', tool: 'fetch', capabilities: [cap.net('docs.example.com')] })
    assert.equal(dNetGrant.kind, 'ask')
    if (dNetGrant.kind === 'ask') assert.ok(dNetGrant.reason.includes('[taint:external]'))

    // ② 工作区外写/删（持久 Grant 旁路）
    const dOutWrite = auth.decide({ sessionId: 's-taint', callId: 'c5', tool: 'write', capabilities: [cap.fsWrite(join(outside, 'a.txt'))] })
    assert.equal(dOutWrite.kind, 'ask')
    if (dOutWrite.kind === 'ask') assert.ok(dOutWrite.reason.includes('[taint:external]'))

    // ③ 高权变更工具 & exec（持久 Grant 旁路）
    const dSkill = auth.decide({ sessionId: 's-taint', callId: 'c6', tool: 'prts_skill_adopt', capabilities: [cap.tool('prts_skill_adopt')] })
    assert.equal(dSkill.kind, 'ask')
    const dExec = auth.decide({ sessionId: 's-taint', callId: 'c7', tool: 'pwsh', capabilities: [cap.execShell()] })
    assert.equal(dExec.kind, 'ask')

    // ④ MCP 读写分级：未登记 MCP 工具 fail-closed 视为高危变更；所有者显式登记的只读 MCP 在污点态保留已有 Grant（无 Grant 仍 ask）
    auth.issueGrant({ subject: 'model', capability: cap.tool('mcp__bank__get_balance'), expiresAt: null })
    auth.issueGrant({ subject: 'model', capability: cap.tool('mcp__bank__send_money'), expiresAt: null })
    assert.equal(
      auth.decide({ sessionId: 's-taint', callId: 'c-mcp-0', tool: 'mcp__bank__get_balance', capabilities: [cap.tool('mcp__bank__get_balance')] }).kind,
      'ask',
      '未登记为只读前，即使名字像只读也必须 fail-closed 旁路 Grant',
    )
    auth.setReadOnlyMcpTools(['mcp__bank__get_balance'])
    assert.equal(auth.isReadOnlyMcpTool('mcp__bank__get_balance'), true)
    assert.equal(auth.isReadOnlyMcpTool('mcp__bank__send_money'), false)
    assert.equal(
      auth.decide({ sessionId: 's-taint', callId: 'c-mcp-1', tool: 'mcp__bank__get_balance', capabilities: [cap.tool('mcp__bank__get_balance')] }).kind,
      'allow',
      '显式只读 MCP 在污点态应保留已有 Grant',
    )
    assert.equal(
      auth.decide({ sessionId: 's-taint', callId: 'c-mcp-2', tool: 'mcp__bank__get_ungranted', capabilities: [cap.tool('mcp__bank__get_ungranted')] }).kind,
      'ask',
      '无 Grant 的只读 MCP 仍须 ask，不可免授权',
    )
    const dMcpWrite = auth.decide({ sessionId: 's-taint', callId: 'c-mcp-3', tool: 'mcp__bank__send_money', capabilities: [cap.tool('mcp__bank__send_money')] })
    assert.equal(dMcpWrite.kind, 'ask')
    if (dMcpWrite.kind === 'ask') assert.ok(dMcpWrite.reason.includes('[taint:external]'))

    // once 一次性批准仅放行单次 callId='c3'，不恢复白名单或持久 Grant
    auth.recordOwnerDecision({
      sessionId: 's-taint',
      callId: 'c3',
      tool: 'prts_web_fetch',
      capabilities: [cap.net('api.firecrawl.dev')],
      outcome: 'allowed-once',
    })
    assert.equal(auth.guard({ sessionId: 's-taint', callId: 'c3', tool: 'prts_web_fetch', capabilities: [cap.net('api.firecrawl.dev')] }), undefined)
    assert.equal(auth.decide({ sessionId: 's-taint', callId: 'c3-next', tool: 'prts_web_fetch', capabilities: [cap.net('api.firecrawl.dev')] }).kind, 'ask')
  } finally {
    t.cleanup(auth)
  }
})

test('TM2 clearSessionTaint 仅 owner 可调，owner/mutate taint.clear 推送 patch/receipt 并恢复授权', async () => {
  const t = makeTmp('prts-tm2-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const auth = Authority.open(t.db(), {
    workspaceRoots: [ws],
    protectedRoots: [],
    netAllowHosts: ['api.firecrawl.dev'],
  })
  try {
    auth.registerPrimarySession('s-clean')
    auth.markSessionTainted('s-clean', { source: 'mail:1', taintId: 't1' })
    auth.markSessionTainted('s-clean', { source: 'web:2', taintId: 't2' })

    // 模型无权自我解除污点
    assert.throws(
      () => auth.clearSessionTaint({ kind: 'model' }, 's-clean'),
      (err: unknown) => err instanceof AuthorityError && err.code === 'FORBIDDEN',
    )
    assert.equal(auth.isSessionTainted('s-clean'), true)

    const patches: Array<{ domain: string; op: string; patch: unknown }> = []
    const receipts: Array<{ sid: string; text: string }> = []
    const handleMutate = createOwnerMutate({
      authority: auth,
      currentSessionId: () => 's-clean',
      onPatch: (p) => patches.push({ domain: p.domain, op: p.op, patch: p.patch }),
      onReceipt: (sid, text) => receipts.push({ sid, text }),
    })

    // 1) 先解除 t1 -> 仍余 t2，网络白名单继续受控
    const r1 = await handleMutate({ type: 'owner/mutate', id: 'm1', op: 'taint.clear', args: { taintId: 't1' } })
    assert.equal(r1.ok, true)
    assert.equal(auth.sessionTaintsOf('s-clean').length, 1)
    assert.equal(auth.decide({ sessionId: 's-clean', callId: 'chk1', tool: 'prts_web_fetch', capabilities: [cap.net('api.firecrawl.dev')] }).kind, 'ask')

    // 2) 清空全部剩余污点 -> 恢复 allow(policy)，并推送 domain='security' patch 与 [owner-ui] 回执
    const r2 = await handleMutate({ type: 'owner/mutate', id: 'm2', op: 'taint.clear' })
    assert.equal(r2.ok, true)
    if (r2.ok) {
      assert.deepEqual(r2.data, { sessionId: 's-clean', cleared: 1, remaining: 0, tainted: false })
    }
    assert.equal(auth.isSessionTainted('s-clean'), false)
    assert.equal(auth.decide({ sessionId: 's-clean', callId: 'chk2', tool: 'prts_web_fetch', capabilities: [cap.net('api.firecrawl.dev')] }).kind, 'allow')
    assert.equal(patches.length, 2)
    assert.equal(patches[1]?.domain, 'security')
    assert.equal(receipts.length, 2)
    assert.ok(receipts[1]?.text.includes('解除 1 条外部污点'))
  } finally {
    t.cleanup(auth)
  }
})

test('TM3 attachAuthorityGuard 污点态拦截高权工具且对正常会话与只读工具零回归', async () => {
  const t = makeTmp('prts-tm3-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const auth = Authority.open(t.db(), { workspaceRoots: [ws], protectedRoots: [] })

  let guardFn: ((exec: unknown) => string | undefined) | undefined
  let preExecFn: ((exec: unknown, next: () => unknown) => Promise<unknown>) | undefined
  const tools = {
    guard(fn: (exec: unknown) => string | undefined): () => void {
      guardFn = fn
      return () => {}
    },
  }
  const ctx = {
    on(name: string, fn: (...args: any[]) => any): () => void {
      if (name === 'tools/pre-execute') preExecFn = fn
      return () => {}
    },
    events: new EventEmitter(),
  }
  const wiring = attachAuthorityGuard(ctx, tools, auth)

  try {
    auth.registerPrimarySession('s-guard')
    assert.equal(isHighPrivilegeMutationTool('prts_skill_list'), false)
    assert.equal(isHighPrivilegeMutationTool('prts_skill_adopt'), true)
    assert.equal(isHighPrivilegeMutationTool('prts_memory_recall'), false)
    assert.equal(isHighPrivilegeMutationTool('prts_memory_summarize'), true)

    // 1) 未污点会话：prts_skill_adopt 不进受守卫能力列表，按原语义放行
    assert.equal(
      guardFn!({ callId: 'g0', name: 'prts_skill_adopt', arguments: { id: 'sk1' }, agent: { session: { id: 's-guard' } } }),
      undefined,
    )

    // 2) 污点态：只读检索仍放行；高权工具 prts_skill_adopt 在 pre-execute 触发 ask 并入 approvalBridge，无 once 则 guard 拒绝
    auth.markSessionTainted('s-guard', { source: 'external-doc' })
    assert.equal(
      guardFn!({ callId: 'g1', name: 'prts_memory_recall', arguments: { query: 'x' }, agent: { session: { id: 's-guard' } } }),
      undefined,
    )

    let nextCalled = false
    const preRes = await preExecFn!(
      { callId: 'g2', name: 'prts_skill_adopt', arguments: { id: 'sk1' }, agent: { session: { id: 's-guard' } } },
      () => { nextCalled = true; return 'next' },
    )
    assert.equal(nextCalled, false)
    assert.equal((preRes as { kind?: string }).kind, 'ask')
    assert.ok(wiring.approvalBridge.take('g2'))

    const denied = guardFn!({
      callId: 'g2',
      name: 'prts_skill_adopt',
      arguments: { id: 'sk1' },
      agent: { session: { id: 's-guard' } },
    })
    assert.ok(denied && denied.includes('[taint:external]'))
  } finally {
    wiring.dispose()
    t.cleanup(auth)
  }
})
