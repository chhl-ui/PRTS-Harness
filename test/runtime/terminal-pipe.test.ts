/**
 * 所有者通道（P2）端到端回归：协议往返、审批态状态机、单客户端、断开、宿主回显。
 *
 * 组装方式**刻意与 src/cli/chat-serve.ts 一致**：createTerminalServer → startRuntime →
 * runChat，deps 里 out 接 host 通道、onAssistantDelta 接 delta 通道、
 * approvalChannel 接 requestApproval。任何一个环节只在入口接、测试里没接，
 * 这里就会红。
 *
 * E10（Low 完整性进程连不上真实产品管道）不在这里——它要求沙箱模块与相应特权，
 * 放在 test/e10/gate.mjs 由 `npm run verify:e10` 单独跑。**验收判据是该脚本的
 * exit 0，不是本文件全绿。**
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startRuntime } from '../../src/runtime/start.ts'
import { runChat, describeOpenTasks } from '../../src/cli/chat.ts'
import { buildOwnerChatDeps } from '../../src/cli/owner-chat-deps.ts'
import { createTerminalServer, attachToolFeed, serveBanner } from '../../src/runtime/terminal-server.ts'
import { createOwnerQuery } from '../../src/runtime/owner-query.ts'
import { ownerTermPipeName, pipeConnect, lineParser, encode, queryErrorPush } from '../../src/runtime/owner-protocol.ts'
import type { OwnerPush, QueryRequest, QueryResultPush } from '../../src/runtime/owner-protocol.ts'
import type { QueryAgentRegistry } from '../../src/runtime/owner-query.ts'
import { scriptedLlmPlugin } from '../support/scripted-llm.ts'
import { prtsYml, PATCHES } from '../support/composition.ts'
import type { ScriptedStep } from '../support/scripted-llm.ts'
import { makeTmp } from '../support/tmp.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Socket } from 'node:net'

// prtsYml / PATCHES 来自 test/support/composition.ts，与 e3-approval.test.ts 共用——
// 「审批在管道入口下依然可达」依赖两边组装参数逐项相同，这只能靠共用常量保证。

interface Rig {
  pipeName: string
  term: ReturnType<typeof createTerminalServer>
  app: Awaited<ReturnType<typeof startRuntime>>
  done: Promise<{ turns: number }>
  close(): Promise<void>
}

/** 与 chat-serve.ts 同构的组装。 */
async function rig(dataRoot: string, ws: string, script: ScriptedStep[]): Promise<Rig> {
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const pipeName = ownerTermPipeName()
  // 与 chat-serve 同构：处理器在 runtime 就绪之前一律回 unavailable，而不是回 error——
  // 客户端把无 id 的 error 判成「服务端不支持 query」并永久停用。
  let handleQuery: ((req: QueryRequest) => Promise<QueryResultPush>) | undefined
  const term = createTerminalServer(pipeName, {
    onQuery: (req) => handleQuery === undefined
      ? Promise.resolve(queryErrorPush(req.id, req.what, 'unavailable', '运行时尚未就绪'))
      : handleQuery(req),
  })
  const app = await startRuntime({
    configPath: prtsYml,
    dataRoot,
    workspace: ws,
    mode: 'normal',
    patches: PATCHES,
  })
  scriptedLlmPlugin(script).apply(app.ctx as Context)
  // 与 chat-serve 同构：处理器在 runtime 起来后绑定。当前会话可变（`/switch` `/new`），
  // 所以传取值函数而不是字符串。
  const currentSessionId = { value: 'pipe-test-session' }
  handleQuery = createOwnerQuery({
    ledger: app.ledger,
    memory: app.memory,
    sessionsRoot: join(dataRoot, 'dsh-home', 'sessions'),
    agents: app.ctx.get('agents') as QueryAgentRegistry | undefined,
    currentSessionId: () => currentSessionId.value,
    sandboxModeFor: app.sandboxModeFor,
    dataRoot,
    kb: app.kb,
    cost: app.cost,
    costCap: app.costCap,
  })
  // 与 chat-serve.ts 同构：工具活动推送经 attachToolFeed 上通道。
  const detachFeed = attachToolFeed(app.ctx, term)

  const hint = describeOpenTasks(app.ledger)
  if (hint !== '') term.pushHostOutput(hint + '\n')

  // 与改造后的 chat-serve 同构：先 accept 再跑 runChat（服务端等客户端，而不是先建流）。
  const done = (async () => {
    const lines = await term.accept()
    if (lines === undefined) return { turns: 0, replies: [] as string[] }
    return runChat(buildOwnerChatDeps({
      app,
      term,
      // 与 chat-serve 同构：宿主回显显式接管道。
      out: (text) => term.pushHostOutput(text),
      lines,
      sessionId: currentSessionId.value,
      workspace: ws,
      dataRoot,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      onSessionChange: (id) => { currentSessionId.value = id },
    }))
  })()

  return {
    pipeName,
    term,
    app,
    done,
    async close() {
      detachFeed()
      term.close()
      await done.catch(() => ({ turns: 0 }))
      await app.dispose()
    },
  }
}

interface Client {
  socket: Socket
  pushes: OwnerPush[]
  send(msg: unknown): void
  waitFor(pred: (p: OwnerPush) => boolean, ms?: number): Promise<OwnerPush>
  end(): void
}

async function connect(pipeName: string): Promise<Client> {
  const socket = await pipeConnect(pipeName)
  const pushes: OwnerPush[] = []
  const waiters: { pred: (p: OwnerPush) => boolean; resolve: (p: OwnerPush) => void }[] = []
  socket.on('data', lineParser((msg) => {
    const push = msg as OwnerPush
    pushes.push(push)
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].pred(push)) {
        const w = waiters.splice(i, 1)[0]
        w.resolve(push)
      }
    }
  }, () => {}))
  return {
    socket,
    pushes,
    send: (msg) => { socket.write(encode(msg)) },
    waitFor(pred, ms = 8000) {
      const hit = pushes.find(pred)
      if (hit !== undefined) return Promise.resolve(hit)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待推送超时')), ms)
        waiters.push({
          pred,
          resolve: (p) => { clearTimeout(timer); resolve(p) },
        })
      })
    },
    end: () => { socket.destroy() },
  }
}

test('⑦ 管道名随机且格式固定，两次生成不同', () => {
  const a = ownerTermPipeName()
  const b = ownerTermPipeName()
  assert.notEqual(a, b)
  for (const n of [a, b]) {
    assert.match(n, /^\\\\\.\\pipe\\prts-term-[0-9a-f]{32}$/)
  }
})

test('① 协议往返：prompt → delta 完整到达且无重复 + turn-end', { timeout: 180000 }, async () => {
  const t = makeTmp('pipe-roundtrip-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const r = await rig(dataRoot, ws, [{ text: '收到，开始处理。' }])
  const c = await connect(r.pipeName)
  try {
    c.send({ type: 'prompt', text: '你好' })
    await c.waitFor((p) => p.type === 'status')
    await c.waitFor((p) => p.type === 'event' && p.kind === 'turn-end')
    const text = c.pushes
      .filter((p): p is Extract<OwnerPush, { type: 'event' }> => p.type === 'event' && p.kind === 'delta')
      .map((p) => p.text)
      .join('')
    assert.equal(text, '收到，开始处理。', `delta 拼接应等于整段回复，实际 ${JSON.stringify(text)}`)
  } finally {
    c.end()
    await r.close()
    t.cleanup()
  }
})

test('⑥ 宿主回显走 host 通道，且不产生新回合', { timeout: 180000 }, async () => {
  const t = makeTmp('pipe-host-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const r = await rig(dataRoot, ws, [{ text: '不该被调用' }])
  const c = await connect(r.pipeName)
  try {
    c.send({ type: 'prompt', text: '/tasks' })
    const host = await c.waitFor((p) => p.type === 'event' && p.kind === 'host')
    assert.match((host as { text: string }).text, /账本|任务|还没有/, '宿主回显应说明任务列表')
    // 宿主命令不触发模型回合：不应出现 delta
    await new Promise((res) => setTimeout(res, 300))
    const deltas = c.pushes.filter((p) => p.type === 'event' && p.kind === 'delta')
    assert.equal(deltas.length, 0, '/tasks 被当成了提示词发给模型（出现 delta）')
  } finally {
    c.end()
    await r.close()
    t.cleanup()
  }
})

test('⑥b 宿主记忆命令在所有者通道可用：/intent list 不报未配置', { timeout: 180000 }, async () => {
  const t = makeTmp('pipe-intent-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const r = await rig(dataRoot, ws, [])
  const c = await connect(r.pipeName)
  try {
    c.send({ type: 'prompt', text: '/intent list' })
    const host = await c.waitFor((p) => p.type === 'event' && p.kind === 'host'
      && (String(p.text).includes('意图') || String(p.text).includes('未配置记忆库'))) as { text: string }
    assert.doesNotMatch(host.text, /未配置记忆库/, '所有者通道应把 memory 句柄接进 ChatDeps')
    assert.match(host.text, /没有未触发的意图|意图/, '宿主应正常回显意图列表')
  } finally {
    c.end()
    await r.close()
    t.cleanup()
  }
})

test('③ 单客户端：第二个连接收到 busy 并被断开', { timeout: 180000 }, async () => {
  const t = makeTmp('pipe-busy-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const r = await rig(dataRoot, ws, [{ text: 'ok' }])
  const name = r.pipeName
  const first = await connect(name)
  await first.waitFor((p) => p.type === 'status')
  try {
    const second = await connect(name)
    const err = await second.waitFor((p) => p.type === 'error')
    assert.equal((err as { code: string }).code, 'busy')
  } finally {
    first.end()
    await r.close()
    t.cleanup()
  }
})

test('④a 空闲态断开：runChat 5s 内退出', { timeout: 180000 }, async () => {
  const t = makeTmp('pipe-eof-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const r = await rig(dataRoot, ws, [{ text: 'ok' }])
  const c = await connect(r.pipeName)
  await c.waitFor((p) => p.type === 'status')
  c.end()
  const started = Date.now()
  await r.done
  const elapsed = Date.now() - started
  assert.ok(elapsed < 5000, `空闲断开后 ${elapsed}ms 才退出，期望 5s 内`)
  await r.close()
  t.cleanup()
})

test('② 审批态：无 pending 的应答被拒；错 callId 被拒；正确 callId 才结算', { timeout: 180000 }, async () => {
  const t = makeTmp('pipe-approval-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const r = await rig(dataRoot, ws, [{ text: 'ok' }])
  const c = await connect(r.pipeName)
  try {
    await c.waitFor((p) => p.type === 'status')
    // (a) 没有待审批时发 answer → stale-approval
    c.send({ type: 'approval.answer', callId: 'nope', allow: true })
    const e1 = await c.waitFor((p) => p.type === 'error')
    assert.equal((e1 as { code: string }).code, 'stale-approval')

    // (c) 有 pending 但 callId 不符 → stale-approval，且不结算
    const asked = r.term.requestApproval({
      callId: 'call-1', tool: 'write', capabilities: ['fs.write:C:\\outside'], reason: 'test',
    })
    await c.waitFor((p) => p.type === 'approval.request')
    c.send({ type: 'approval.answer', callId: 'call-0', allow: true })
    await c.waitFor((p) => p.type === 'error' && p.code === 'stale-approval')
    // 此时仍未结算：再发正确答案才 resolve
    c.send({ type: 'approval.answer', callId: 'call-1', allow: true })
    assert.equal(await asked, true, '匹配 callId 的 allow:true 应结算为允许')

    // (b) 审批期内发 prompt 不入队
    const pending2 = r.term.requestApproval({
      callId: 'call-2', tool: 'edit', capabilities: ['fs.write:C:\\outside'], reason: 'test2',
    })
    await c.waitFor((p) => p.type === 'approval.request' && p.callId === 'call-2')
    c.send({ type: 'prompt', text: '这行不该入队' })
    await c.waitFor((p) => p.type === 'error' && p.code === 'bad-request')
    c.send({ type: 'approval.answer', callId: 'call-2', allow: false })
    assert.equal(await pending2, false)
  } finally {
    c.end()
    await r.close()
    t.cleanup()
  }
})

test('② 真实链路：模型调工作区外 write → pre-execute ask → 管道审批 → 工具执行', { timeout: 180000 }, async () => {
  // 与上面那条注入式用例的分工：那条验状态机边界（无 pending / 错 callId / 审批期 prompt），
  // 这条验端到端——审批请求是模型的动作真的触发的，不是测试塞进去的。
  // 没有这条，「管道里的审批」只能证明我们能自己把消息喂给自己。
  const t = makeTmp('pipe-e2e-approval-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const outside = join(t.dir, 'outside')
  mkdirSync(outside, { recursive: true })
  const target = join(outside, 'approved.txt')

  const r = await rig(dataRoot, ws, [
    { toolCalls: [{ name: 'write', arguments: { file_path: target, content: 'p2-payload' } }] },
    { text: 'done' },
  ])
  const c = await connect(r.pipeName)
  try {
    await c.waitFor((p) => p.type === 'status')
    c.send({ type: 'prompt', text: 'write it' })

    const req = await c.waitFor((p) => p.type === 'approval.request')
    assert.equal((req as { tool: string }).tool, 'write', '审批请求应来自模型发起的 write')
    assert.equal(existsSync(target), false, '审批还没应答，文件不该已经落盘')

    c.send({ type: 'approval.answer', callId: (req as { callId: string }).callId, allow: true })
    await c.waitFor((p) => p.type === 'event' && p.kind === 'turn-end')

    assert.equal(existsSync(target), true, '已批准但文件未落盘——审批结果没走到 guard')
    assert.equal(readFileSync(target, 'utf8'), 'p2-payload', '落盘内容不符')
  } finally {
    c.end()
    await r.close()
    t.cleanup()
  }
})

test('⑨ 工具活动推送：call/result 成对到达，detail 带截断参数', { timeout: 180000 }, async () => {
  const t = makeTmp('pipe-toolfeed-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const target = join(ws, 'feed.txt')
  const r = await rig(dataRoot, ws, [
    { toolCalls: [{ name: 'write', arguments: { file_path: target, content: 'feed' } }] },
    { text: 'done' },
  ])
  const c = await connect(r.pipeName)
  try {
    await c.waitFor((p) => p.type === 'status')
    c.send({ type: 'prompt', text: 'write it' })
    const call = await c.waitFor((p) => p.type === 'tool' && p.phase === 'call')
    assert.equal((call as { name: string }).name, 'write')
    assert.match((call as { detail: string }).detail, /feed\.txt/, 'call detail 应含截断后的参数')
    const result = await c.waitFor((p) => p.type === 'tool' && p.phase === 'result')
    assert.equal((result as { name: string }).name, 'write')
    assert.notEqual((result as { isError?: boolean }).isError, true, '工作区内写不该标 isError')
    // call/result 的 callId 必须能对上——UI 靠它把两行粘成一条活动记录
    assert.equal((result as { callId: string }).callId, (call as { callId: string }).callId)
  } finally {
    c.end()
    await r.close()
    t.cleanup()
  }
})

// 同时是 chat:serve「断开后仍能连上第二次」的验收证据：serve 的 accept 循环与此处同构，
// 断开只结束本代、回到 accept 等下一个客户端——改这条用例即等于改对 chat-serve 行为的断言。
test('⑧ 断开重连：同一 runtime 下第二个客户端继续对话，agent 复用', { timeout: 180000 }, async () => {
  const t = makeTmp('pipe-reconnect-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const pipeName = ownerTermPipeName()
  const term = createTerminalServer(pipeName)
  const app = await startRuntime({
    configPath: prtsYml,
    dataRoot,
    workspace: ws,
    mode: 'normal',
    patches: PATCHES,
  })
  scriptedLlmPlugin([{ text: '第一轮回复' }, { text: '第二轮回复' }]).apply(app.ctx as Context)
  const detachFeed = attachToolFeed(app.ctx, term)

  // 与 chat-serve 的 accept 循环同构：断开只结束本代，回到 accept 等下一个客户端。
  const serve = (async (): Promise<number> => {
    let turns = 0
    for (;;) {
      const lines = await term.accept()
      if (lines === undefined) return turns
      const r = await runChat({
        ctx: app.ctx,
        lines,
        out: (text) => term.pushHostOutput(text),
        cwd: ws,
        dataRoot,
        sessionId: 'e2e-reconnect',
        ledger: app.ledger,
        authority: app.authority,
        approvalBridge: app.approvalBridge,
        draftTaskForSession: app.draftTaskForSession,
        onAssistantDelta: (text) => term.pushModelDelta(text),
        approvalChannel: { ask: (info) => term.requestApproval(info) },
        onTurnEnd: (info) => term.pushTurnEnd(info.text ?? ''),
      })
      turns += r.turns
      term.endSession()
    }
  })()

  try {
    const c1 = await connect(pipeName)
    await c1.waitFor((p) => p.type === 'status')
    c1.send({ type: 'prompt', text: '你好' })
    await c1.waitFor((p) => p.type === 'event' && p.kind === 'turn-end')
    c1.end()

    // 服务端处理断开是异步的：忙时重试，直到拿到 status。
    let c2: Client | undefined
    const started = Date.now()
    while (c2 === undefined) {
      const c = await connect(pipeName)
      const first = await Promise.race([
        c.waitFor((p) => p.type === 'status' || p.type === 'error', 2000).catch(() => undefined),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2000)),
      ])
      if (first !== undefined && first.type === 'status') {
        c2 = c
        break
      }
      c.end()
      if (Date.now() - started > 8000) throw new Error('重连超时：服务端没有回到可接受状态')
      await new Promise((resolve) => setTimeout(resolve, 100))
    }

    c2.send({ type: 'prompt', text: '再来' })
    await c2.waitFor((p) => p.type === 'event' && p.kind === 'turn-end')
    const deltas = c2.pushes
      .filter((p): p is Extract<OwnerPush, { type: 'event' }> => p.type === 'event' && p.kind === 'delta')
      .map((p) => p.text)
      .join('')
    assert.equal(deltas, '第二轮回复', `重连后应拿到第二轮回复，实际 ${JSON.stringify(deltas)}`)
    const live = (app.ctx.get('agents') as { list(): unknown[] }).list()
    assert.equal(live.length, 1, '重连必须复用同一 agent，而不是新建')
    c2.end()
  } finally {
    detachFeed()
    term.close()
    await serve.catch(() => 0)
    await app.dispose()
    t.cleanup()
  }
})

test('⑩ 只读查询：tasks / sessions / intents / sandbox 的形状与当前会话绑定', { timeout: 180000 }, async () => {
  const t = makeTmp('pipe-query-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const r = await rig(dataRoot, ws, [{ text: '收到。' }])
  const c = await connect(r.pipeName)
  try {
    await c.waitFor((p) => p.type === 'status')
    // 先聊一轮：agent 建好之后 sandbox 才解析得到档位（查询本身不建 agent）。
    c.send({ type: 'prompt', text: '你好' })
    await c.waitFor((p) => p.type === 'event' && p.kind === 'turn-end')

    c.send({ type: 'query', id: 'q-tasks', what: 'tasks' })
    const tasks = await c.waitFor((p) => p.type === 'query.result' && p.id === 'q-tasks') as unknown as
      { ok: boolean; data: { currentSessionId: string; boundTaskId: string | null; tasks: unknown[] } }
    assert.equal(tasks.ok, true, 'tasks 查询应成功')
    assert.equal(tasks.data.currentSessionId, 'pipe-test-session')
    assert.equal(tasks.data.boundTaskId, null, '未绑定任务时 boundTaskId 应为 null')
    assert.ok(Array.isArray(tasks.data.tasks), 'tasks 应是数组（空账本也给 []）')

    c.send({ type: 'query', id: 'q-sessions', what: 'sessions' })
    const sessions = await c.waitFor((p) => p.type === 'query.result' && p.id === 'q-sessions') as unknown as
      { ok: boolean; data: { currentSessionId: string; sessions: Array<{ sessionId: string; live: boolean }> } }
    assert.equal(sessions.data.currentSessionId, 'pipe-test-session')
    assert.ok(
      sessions.data.sessions.some((s) => s.sessionId === 'pipe-test-session' && s.live),
      '当前会话应作为 live 会话出现在表里',
    )

    c.send({ type: 'query', id: 'q-intents', what: 'intents' })
    const intents = await c.waitFor((p) => p.type === 'query.result' && p.id === 'q-intents') as unknown as
      { ok: boolean; data: { intents: unknown[] } }
    assert.equal(intents.ok, true)
    assert.ok(Array.isArray(intents.data.intents))

    c.send({ type: 'query', id: 'q-sandbox', what: 'sandbox' })
    const sandbox = await c.waitFor((p) => p.type === 'query.result' && p.id === 'q-sandbox') as unknown as
      { ok: boolean; data: { mode: string | null } }
    assert.equal(sandbox.ok, true)
    // 拿不到档位时必须是 null 而不是缺字段——客户端要能区分「没有档位」与「响应残缺」。
    assert.ok('mode' in sandbox.data, 'sandbox 响应必须带 mode 字段（无档位时为 null）')
  } finally {
    c.end()
    await r.close()
    t.cleanup()
  }
})

test('⑪ 查询的拒绝路径与相位：未知 what / memory 缺 query / 审批期可查且不推 status', { timeout: 180000 }, async () => {
  const t = makeTmp('pipe-query-neg-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  const r = await rig(dataRoot, ws, [{ text: 'ok' }])
  const c = await connect(r.pipeName)
  try {
    await c.waitFor((p) => p.type === 'status')

    // 未知 what：回 query.result 且带 id。回无 id 的 error 会让客户端判成
    // 「服务端不支持 query」并在本次连接内永久停用——字段写错不该放大成链路不可用。
    c.send({ type: 'query', id: 'q-bad', what: 'nope' })
    const bad = await c.waitFor((p) => p.type === 'query.result' && p.id === 'q-bad') as unknown as
      { ok: boolean; error: { code: string } }
    assert.equal(bad.ok, false)
    assert.equal(bad.error.code, 'bad-request')

    c.send({ type: 'query', id: 'q-mem', what: 'memory' })
    const mem = await c.waitFor((p) => p.type === 'query.result' && p.id === 'q-mem') as unknown as
      { ok: boolean; error: { code: string } }
    assert.equal(mem.error.code, 'bad-request', 'what=memory 缺 args.query 应回 bad-request')

    // 审批期可查：查询走旁路，不经过 runChat 的输入迭代器。
    const asked = r.term.requestApproval({
      callId: 'call-q', tool: 'write', capabilities: ['fs.write:C:\\outside'], reason: 'query-during-approval',
    })
    await c.waitFor((p) => p.type === 'approval.request' && p.callId === 'call-q')
    // 基线在进入审批态之后采：requestApproval 自己会推一条 status，算进去会误判。
    const statusBefore = c.pushes.filter((p) => p.type === 'status').length
    c.send({ type: 'query', id: 'q-during', what: 'tasks' })
    const during = await c.waitFor((p) => p.type === 'query.result' && p.id === 'q-during') as unknown as { ok: boolean }
    assert.equal(during.ok, true, '审批期也必须能查询')

    await new Promise((res) => setTimeout(res, 200))
    assert.equal(
      c.pushes.filter((p) => p.type === 'status').length,
      statusBefore,
      '查询不该推 status',
    )
    c.send({ type: 'status' })
    await new Promise((res) => setTimeout(res, 200))
    const statuses = c.pushes.filter((p) => p.type === 'status')
    assert.equal(
      (statuses[statuses.length - 1] as unknown as { phase: string }).phase,
      'awaiting-approval',
      '查询不该改变相位',
    )

    c.send({ type: 'approval.answer', callId: 'call-q', allow: false })
    assert.equal(await asked, false)
  } finally {
    c.end()
    await r.close()
    t.cleanup()
  }
})

// 横幅是「服务端语义」的文案，必须与本文件的 accept 循环（⑦/⑧ 验的行为）同源。
// 旧文案「断开后服务退出」曾把排查引向「重连必然 ENOENT」的错误结论（2026-11-14
// 实测：同一 endpoint 连两次都拿到 /tasks 响应）。
test('⑫ 启动横幅文案与 accept 循环语义一致', () => {
  const line = serveBanner('\\\\.\\pipe\\prts-term-0123456789abcdef0123456789abcdef')
  assert.match(line, /同一时刻/, `横幅应说明「同一时刻只接受一个客户端」，实际 ${JSON.stringify(line)}`)
  assert.match(line, /继续等下一个/, `横幅应说明断开后服务端继续 accept，实际 ${JSON.stringify(line)}`)
  assert.ok(line.includes('prts-term-0123456789abcdef'), '横幅应带上真实管道名')
  assert.ok(
    !line.includes('断开后服务退出'),
    '横幅不得声称断开后服务退出——实测断开只结束本代，服务继续 accept 下一个客户端',
  )
})

// 入口调用点覆盖不到（chat-serve.ts 是顶层执行脚本，import 就会起服务/退进程），
// 这里只做源码文本守卫：保证入口用的是 serveBanner，不把文案再写回字面量。
// 这不是行为覆盖——真跑一遍 chat:serve 的核对见交付报告里的 file:line。
test('⑫b 入口文本守卫：chat-serve.ts 经 console.error(serveBanner(pipeName)) 打横幅', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../../src/cli/chat-serve.ts', import.meta.url)),
    'utf8',
  )
  assert.match(
    source,
    /console\.error\(serveBanner\(pipeName\)\)/,
    'chat-serve.ts 应把横幅交给 serveBanner，避免文案与行为再次分叉',
  )
  assert.ok(
    !source.includes('断开后服务退出'),
    'chat-serve.ts 里不应残留旧文案字面量',
  )
})

test('⑫c 入口接线守卫：两个入口的 runChat 都走共享 builder（memory 不再漏接）', () => {
  for (const entry of ['chat-serve.ts', 'chat-main.ts']) {
    const source = readFileSync(
      fileURLToPath(new URL(`../../src/cli/${entry}`, import.meta.url)),
      'utf8',
    )
    assert.match(
      source,
      /runChat\(\s*buildOwnerChatDeps\(/,
      `${entry} 的 runChat 应走 buildOwnerChatDeps，避免两个入口的 deps 再次分叉`,
    )
  }
})
