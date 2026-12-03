/**
 * P2-a / ADR-14 工作台确定性直操内核（owner/mutate + state/patch + [owner-ui] Tier 2 同步回执）测试（OM1–OM3）：
 *
 * - OM1：14 个确定性直操通过命名管道端到端往返：固定 owner actor 落库、返回带 id 的结果、
 *        推送严格单调递增 seq 的 state/patch，并支持断线前置补丁在连上时补发；
 * - OM2：expectedRevision 乐观并发冲突回 conflict；未知 op / 缺参数回带 id 的 bad-request；
 *        awaiting-approval 相位下仍可直操且不破坏待决审批状态机；
 * - OM3：真实 startRuntime 接线验证：owner/mutate 零暴露进模型工具面（negative check），
 *        [owner-ui] 同步回执落入持久化 Tier 2（不被 ephemeral-tail 剥离、写入 session.v4.jsonl、
 *        同轮重试幂等、turn/end 后次轮不再重复）。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { openCoreDb } from '../../src/core/init.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { PersonaStore } from '../../src/persona/index.ts'
import { createSilenceBudget } from '../../src/proactive/index.ts'
import { SkillStore } from '../../src/skills/index.ts'
import { createOwnerMutate } from '../../src/runtime/owner-mutate.ts'
import {
  decodeOwnerRequest,
  encode,
  lineParser,
  ownerTermPipeName,
  pipeConnect,
  type OwnerMutateResultPush,
  type OwnerPush,
  type StatePatchPush,
} from '../../src/runtime/owner-protocol.ts'
import { attachOwnerUiSync, createOwnerUiReceiptQueue } from '../../src/runtime/owner-ui-sync.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { createTerminalServer } from '../../src/runtime/terminal-server.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { waitIdle } from '../../src/cli/chat.ts'
import { scriptedLlmPlugin } from '../support/scripted-llm.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const prtsYml = fileURLToPath(new URL('../../config/prts.yml', import.meta.url))
const tmps: ReturnType<typeof makeTmp>[] = []
const cleanups: Array<() => void | Promise<void>> = []

after(async () => {
  for (const fn of cleanups.reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
  for (const t of tmps) t.cleanup()
})

function setupStores(prefix: string) {
  const t = makeTmp(prefix)
  tmps.push(t)
  mkdirSync(t.dir, { recursive: true })
  const db = openCoreDb(join(t.dir, 'core.sqlite'))
  const ledger = Ledger.fromDb(db)
  const memory = MemoryStore.open(join(t.dir, 'memory.sqlite'))
  const persona = PersonaStore.open(join(t.dir, 'persona.sqlite'))
  const skills = SkillStore.open(join(t.dir, 'skills.sqlite'))
  const silenceBudget = createSilenceBudget()

  cleanups.push(
    () => { try { skills.close() } catch { /* ignore */ } },
    () => { try { persona.close() } catch { /* ignore */ } },
    () => { try { memory.close() } catch { /* ignore */ } },
    () => { try { ledger.close() } catch { /* ignore */ } },
    () => { try { db.close() } catch { /* ignore */ } },
  )

  return { t, ledger, memory, persona, skills, silenceBudget }
}

async function waitFor<T>(predicate: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = predicate()
    if (v !== undefined) return v
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

test('OM1: 全量 14 种 owner/mutate 直操通过命名管道落库并推单调 state/patch（含断线重连补发）', async () => {
  const s = setupStores('prts-p2a-om1-')
  const tDraft = s.ledger.create(OWNER, {
    title: '研究任务A', objective: '覆盖完整生命周期', acceptance: { kind: 'owner-confirm' },
  })
  const tBlockedPre = s.ledger.create(OWNER, {
    title: '阻塞任务B', objective: '验证解阻', acceptance: { kind: 'owner-confirm' },
  })
  const tBlockedAct = s.ledger.activate(OWNER, { id: tBlockedPre.id, revision: tBlockedPre.revision })
  const tBlocked = s.ledger.blockForApproval(tBlockedAct.id, { code: 'approval-required', message: 'need owner' })

  const tAcceptPre = s.ledger.activate(OWNER, {
    id: s.ledger.create(OWNER, { title: '待验收C', objective: 'ok', acceptance: { kind: 'owner-confirm' } }).id,
    revision: 1,
  })
  const tAccept = s.ledger.claimDone(OWNER, { id: tAcceptPre.id, revision: tAcceptPre.revision })

  const tRejectPre = s.ledger.activate(OWNER, {
    id: s.ledger.create(OWNER, { title: '待驳回D', objective: 'retry', acceptance: { kind: 'owner-confirm' } }).id,
    revision: 1,
  })
  const tReject = s.ledger.claimDone(OWNER, { id: tRejectPre.id, revision: tRejectPre.revision })

  const factId = s.memory.assertFact({
    actor: 'owner',
    subject: '博士',
    predicate: '常用语言',
    object: 'TypeScript',
    provenance: 'stated',
    confirmationBasis: 'owner-stated',
  })

  s.persona.define(OWNER, { preset: 'prts', core: 'PRTS', style: '精确' })
  s.persona.define(OWNER, { preset: 'priestess', core: '普瑞赛斯', style: '温和' })
  s.persona.switchTo(OWNER, 'prts')

  const skillId = s.skills.propose(OWNER, {
    title: '结构化复核清单',
    trigger: '提交前',
    steps: ['核对单位', '跑回归'],
    pitfalls: ['漏掉边界用例'],
  })
  s.skills.evaluate(OWNER, { id: skillId, revision: 1 }, { verdict: 'adopt', basis: 'verified' })

  let curSession = 'sess-panel-1'
  const receipts: Array<{ sid: string; text: string }> = []
  let term!: ReturnType<typeof createTerminalServer>

  const mutateHandler = createOwnerMutate({
    ledger: s.ledger,
    memory: s.memory,
    persona: s.persona,
    skills: s.skills,
    silenceBudget: s.silenceBudget,
    currentSessionId: () => curSession,
    onPatch: (p) => term.pushStatePatch(p),
    onReceipt: (sid, r) => receipts.push({ sid, text: r }),
  })

  const pipeName = ownerTermPipeName()
  term = createTerminalServer(pipeName, { onMutate: mutateHandler })
  cleanups.push(() => term.close())

  // 断线期间产生一次直操变更：连上客户端时必须自动补发 state/patch
  const preRes = await mutateHandler({
    type: 'owner/mutate',
    id: 'm-offline-1',
    op: 'silence.focus',
    args: { active: true },
  })
  assert.equal(preRes.ok, true)

  const socket = await pipeConnect(pipeName)
  cleanups.push(() => { socket.destroy() })
  const received: OwnerPush[] = []
  socket.on('data', lineParser((msg) => received.push(msg as OwnerPush), () => {}))

  // 确认断线补发的 seq=1 state/patch 已送达
  const bufferedPatch = await waitFor(
    () => received.find((m): m is StatePatchPush => m.type === 'state/patch' && m.seq === 1),
  )
  assert.equal(bufferedPatch.domain, 'silence')
  assert.equal(bufferedPatch.op, 'silence.focus')

  const sendMutate = async (id: string, op: string, args?: Record<string, unknown>) => {
    const req = { type: 'owner/mutate' as const, id, op, ...(args === undefined ? {} : { args }) }
    assert.ok(decodeOwnerRequest(req) !== null)
    socket.write(encode(req as never))
    const res = await waitFor(
      () => received.find((m): m is OwnerMutateResultPush => m.type === 'owner/mutate.result' && m.id === id),
    )
    return res
  }

  const ops: Array<[string, string, Record<string, unknown>]> = [
    ['m1', 'task.activate', { taskId: tDraft.id }],
    ['m2', 'task.bind', { taskId: tDraft.id }],
    ['m3', 'task.pause', { taskId: tDraft.id }],
    ['m4', 'task.resume', { taskId: tDraft.id }],
    ['m5', 'task.cancel', { taskId: tDraft.id }],
    ['m6', 'task.unblock', { taskId: tBlocked.id }],
    ['m7', 'task.accept', { taskId: tAccept.id }],
    ['m8', 'task.reject', { taskId: tReject.id, reason: '补充单位检验' }],
    ['m9', 'memory.pin', { factId, reason: '核心栈' }],
    ['m10', 'memory.unpin', { factId }],
    ['m11', 'silence.focus', { active: false }],
    ['m12', 'persona.switch', { preset: 'priestess' }],
    ['m13', 'skill.adopt', { skillId }],
    ['m14', 'skill.retire', { skillId, reason: '演练回退' }],
  ]

  for (const [id, op, args] of ops) {
    const r = await sendMutate(id, op, args)
    assert.equal(r.ok, true, `${op} 必须成功，实得: ${JSON.stringify(r)}`)
  }

  // 确认所有 15 个变更都有严格单调递增 seq (1..15) 的 state/patch 推出
  await waitFor(() => received.filter((m) => m.type === 'state/patch').length >= 15 ? true : undefined)
  const patches = received.filter((m): m is StatePatchPush => m.type === 'state/patch')
  assert.deepEqual(patches.map((p) => p.seq), Array.from({ length: 15 }, (_, i) => i + 1))

  // 校验库层真实终态
  assert.equal(s.ledger.get(tDraft.id)!.phase, 'cancelled')
  assert.equal(s.ledger.get(tBlocked.id)!.phase, 'active')
  assert.equal(s.ledger.get(tAccept.id)!.phase, 'done')
  assert.equal(s.ledger.get(tReject.id)!.phase, 'active')
  assert.equal(s.ledger.get(tReject.id)!.lastRejection, '补充单位检验')
  assert.equal(s.memory.listPinnedFacts().some((f) => f.factId === factId), false)
  assert.equal(s.silenceBudget.snapshot().focusSilent, false)
  assert.equal(s.persona.activePreset(), 'priestess')
  assert.equal(s.skills.get(skillId)!.phase, 'retired')
  assert.equal(receipts.length, 15)
  assert.ok(receipts.every((r) => r.sid === curSession && r.text.length > 0))
})

test('OM2: expectedRevision 冲突、未知 op 带 id 报错、以及 awaiting-approval 期旁路直操不扰审批', async () => {
  const s = setupStores('prts-p2a-om2-')
  const task = s.ledger.create(OWNER, {
    title: '并发检验任务', objective: '检验乐观锁', acceptance: { kind: 'owner-confirm' },
  })

  const mutateHandler = createOwnerMutate({
    ledger: s.ledger,
    silenceBudget: s.silenceBudget,
    currentSessionId: () => 'sess-om2',
  })

  const pipeName = ownerTermPipeName()
  const term = createTerminalServer(pipeName, { onMutate: mutateHandler })
  cleanups.push(() => term.close())

  const socket = await pipeConnect(pipeName)
  cleanups.push(() => { socket.destroy() })
  const received: OwnerPush[] = []
  socket.on('data', lineParser((msg) => received.push(msg as OwnerPush), () => {}))

  // 1. expectedRevision 不符 -> conflict
  socket.write(encode({
    type: 'owner/mutate', id: 'c1', op: 'task.activate', args: { taskId: task.id, expectedRevision: 99 },
  } as never))
  const c1 = await waitFor(
    () => received.find((m): m is OwnerMutateResultPush => m.type === 'owner/mutate.result' && m.id === 'c1'),
  )
  assert.equal(c1.ok, false)
  if (!c1.ok) assert.equal(c1.error.code, 'conflict')

  // 2. 未知 op -> 必须返回带 id 的 owner/mutate.result(bad-request)，而非无 id error
  socket.write(encode({ type: 'owner/mutate', id: 'bad1', op: 'unknown.magic' } as never))
  const bad1 = await waitFor(
    () => received.find((m): m is OwnerMutateResultPush => m.type === 'owner/mutate.result' && m.id === 'bad1'),
  )
  assert.equal(bad1.ok, false)
  if (!bad1.ok) assert.equal(bad1.error.code, 'bad-request')
  assert.equal(received.some((m) => m.type === 'error'), false, '未知 op 不得降级成无 id error')

  // 3. awaiting-approval 相位旁路执行 owner/mutate，不扰动待决审批
  const approvalPromise = term.requestApproval({
    callId: 'call-om2',
    tool: 'write',
    capabilities: ['fs.write:C:/tmp/a.txt'],
    reason: 'confirm write',
  })
  await waitFor(() => received.find((m) => m.type === 'approval.request'))

  socket.write(encode({
    type: 'owner/mutate', id: 'bypass-1', op: 'silence.focus', args: { active: true },
  } as never))
  const bypassRes = await waitFor(
    () => received.find((m): m is OwnerMutateResultPush => m.type === 'owner/mutate.result' && m.id === 'bypass-1'),
  )
  assert.equal(bypassRes.ok, true)
  assert.equal(s.silenceBudget.snapshot().focusSilent, true)

  // 再结算审批：仍应按原 callId 正常通过
  socket.write(encode({ type: 'approval.answer', callId: 'call-om2', allow: true } as never))
  const allowed = await approvalPromise
  assert.equal(allowed, true)
})

test('OM3: Tier 2 [owner-ui] 同步回执同轮幂等+次轮清空，真实 startRuntime 零工具暴露且持久化进历史', async () => {
  // 1. 单元测试 ownerUiSync：同轮 step 0/1 重试保留同一回执，turn/end 后下一轮清零
  const q = createOwnerUiReceiptQueue()
  const preStepHooks: Array<(p: unknown, next: () => Promise<unknown>) => Promise<unknown>> = []
  const sessionEvents: Array<(s: unknown, e: unknown) => void> = []
  const fakeCtx = {
    on(name: string, fn: (...args: any[]) => any): () => void {
      if (name === 'agent/pre-step') preStepHooks.push(fn)
      else if (name === 'session/event') sessionEvents.push(fn)
      return () => {}
    },
  }
  const sync = attachOwnerUiSync(fakeCtx, q)
  cleanups.push(() => sync.dispose())

  q.enqueue('s-unit', '任务已激活')
  const runHook = async (turn: number) => preStepHooks[0]!(
    { agent: { session: { id: 's-unit' } }, turn },
    async () => ({ kind: 'enter', messages: [{ id: 'u', role: 'user', content: 'hi' }] }),
  ) as Promise<{ messages: Array<{ id: string; content: Array<{ text: string }> }> }>

  const step0 = await runHook(1)
  const step0Retry = await runHook(1)
  assert.equal(step0.messages.length, 2)
  assert.ok(step0.messages[1]!.id.startsWith('owner-ui-'))
  assert.ok(step0.messages[1]!.content[0]!.text.includes('[owner-ui]'))
  assert.ok(step0.messages[1]!.content[0]!.text.includes('任务已激活'))
  assert.equal(step0Retry.messages.length, 2, '同轮同步重入必须幂等看到同一条同步回执')

  // 同轮后续 step（工具执行后的 step 2/3）不得重复追加已落盘的 [owner-ui]
  const runHookStep = async (turn: number, step: number) => preStepHooks[0]!(
    { agent: { session: { id: 's-unit' } }, turn, step },
    async () => ({ kind: 'enter', messages: [{ id: 'u', role: 'user', content: 'hi' }] }),
  ) as Promise<{ messages: Array<{ id: string; content: Array<{ text: string }> }> }>
  const step2 = await runHookStep(1, 2)
  const step3 = await runHookStep(1, 3)
  assert.equal(step2.messages.length, 1, '同轮 step 2 不得重复注入 step 1 已落盘的回执')
  assert.equal(step3.messages.length, 1, '同轮 step 3 不得重复注入回执')

  // 队列重复入队相同回执应去重（防止 onRouteNotice + owner/mutate 写两行）
  q.enqueue('s-unit', '路由已热切至本地')
  q.enqueue('s-unit', '路由已热切至本地')
  const step4 = await runHookStep(1, 4)
  assert.equal(step4.messages.length, 2, '同轮中途新产生的回执应在下一步及时注入')
  const matches = step4.messages[1]!.content[0]!.text.match(/路由已热切至本地/g) ?? []
  assert.equal(matches.length, 1, '完全相同的待注入回执必须去重，不得出现两行')

  for (const h of sessionEvents) h({ id: 's-unit' }, { type: 'turn/end' })
  const nextTurn = await runHook(2)
  assert.equal(nextTurn.messages.length, 1, 'turn/end 后次轮不得重复注入已消耗回执')

  // 2. 真实 startRuntime 端到端验证：工具面绝不暴露 owner/mutate，回执进入模型历史且不被 ephemeralTail 剥离
  const t = makeTmp('prts-p2a-om3-')
  tmps.push(t)
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  const app = await startRuntime({
    configPath: prtsYml,
    dataRoot,
    workspace: ws,
    mode: 'normal',
    patches: [{ id: 'llm-deepseek', disabled: true }],
  })
  cleanups.push(() => app.dispose())

  assert.equal(
    app.toolNames.some((n) => /mutate|owner_ui|silence|focus/i.test(n)),
    false,
    `模型工具面绝不得出现控制面板直操工具: ${JSON.stringify(app.toolNames)}`,
  )

  const capturedStreams: Array<readonly unknown[]> = []
  ;(app.ctx as unknown as {
    on(name: string, fn: (options: unknown, next: () => unknown) => unknown, opt?: { global?: boolean }): () => void
  }).on(
    'llm/stream',
    (options: unknown, next: () => unknown) => {
      const msgs = (options as { messages?: unknown[] })?.messages
      if (Array.isArray(msgs)) capturedStreams.push([...msgs])
      return next()
    },
    { global: true },
  )
  scriptedLlmPlugin([
    { text: '已按新专注静默状态继续。' },
    { text: '第二轮常规响应。' },
  ]).apply(app.ctx as Context)

  const sid = 'sess-real-om3'
  const mutate = createOwnerMutate({
    ledger: app.ledger,
    memory: app.memory,
    persona: app.persona,
    skills: app.skills,
    silenceBudget: app.silenceBudget,
    currentSessionId: () => sid,
    onReceipt: (sId, r) => app.ownerUiReceipts.enqueue(sId, r),
  })
  const mRes = await mutate({
    type: 'owner/mutate',
    id: 'real-m1',
    op: 'silence.focus',
    args: { active: true },
  })
  assert.equal(mRes.ok, true)

  const agents = (app.ctx as Context).get('agents') as unknown as {
    create(o: unknown): Promise<{
      agent: { status: string; followup(m: unknown): void }
      dispose(): Promise<void>
    }>
  }
  app.authority.registerPrimarySession(sid)
  const handle = await agents.create({
    sessionId: sid,
    meta: { cwd: ws },
    agentOptions: { provider: 'deepseek-official', model: 'fake-1' },
  })
  cleanups.push(() => handle.dispose())

  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '现在开始第一轮' }], source: { kind: 'user' } }))
  assert.equal(await waitIdle(handle.agent, 15_000), true)

  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '接着开始第二轮' }], source: { kind: 'user' } }))
  assert.equal(await waitIdle(handle.agent, 15_000), true)

  assert.equal(capturedStreams.length, 2)
  const textOfMsg = (m: unknown): string => JSON.stringify((m as { content?: unknown })?.content ?? m)
  const countUiMsgs = (msgs: readonly unknown[]): number => msgs.filter((m) => textOfMsg(m).includes('[owner-ui]')).length
  assert.equal(countUiMsgs(capturedStreams[0]!), 1, '第 1 轮 outgoing LLM 请求必须收到 1 条 [owner-ui] 回执（不被 ephemeralTail 移走）')
  assert.equal(countUiMsgs(capturedStreams[1]!), 1, '第 2 轮仅保留历史中的那 1 条 [owner-ui]，不得重复追加第二条')

  // 验证回执落盘进 session.v4.jsonl Tier 2 持久化历史
  const sessRoot = join(dataRoot, 'dsh-home', 'sessions')
  assert.equal(existsSync(sessRoot), true)
  let jsonl = ''
  for (const f of readdirSync(sessRoot, { recursive: true }) as string[]) {
    const p = join(sessRoot, f)
    if (p.endsWith('.jsonl') && p.includes(sid)) jsonl += readFileSync(p, 'utf8')
  }
  assert.ok(jsonl.includes('[owner-ui]'), '[owner-ui] 回执应随 Tier 2 持久化进入 session.v4.jsonl')
})
