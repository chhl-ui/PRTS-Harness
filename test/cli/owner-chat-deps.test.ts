/**
 * `buildOwnerChatDeps` 的字段契约：入口与测试 rig 共用它，任何字段被静默丢掉
 * 都会在这里红（`memory` 漏接曾只在真实 serve 上表现为「/intent 不可用」）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildOwnerChatDeps } from '../../src/cli/owner-chat-deps.ts'

test('builder：runtime 与 terminal 句柄完整进 ChatDeps', async () => {
  const ctx = { tag: 'ctx' }
  const ledger = { tag: 'ledger' }
  const memory = { tag: 'memory' }
  const persona = { tag: 'persona' }
  const skills = { tag: 'skills' }
  const emotion = { tag: 'emotion' }
  const clock = { tag: 'clock' }
  const authority = { tag: 'authority' }
  const approvalBridge = { tag: 'bridge' }
  const backgroundActors = { tag: 'bg-actors' }
  const cost = { tag: 'cost' }
  const costCap = { capUsd: 5, sinceMs: 1 }
  const draftTaskForSession = (sessionId: string) => ({ sessionId })
  const events: unknown[] = []

  async function* lines(): AsyncGenerator<string> { /* 本用例不消费 */ }
  const term = {
    pushHostOutput: (text: string) => events.push(['host', text]),
    pushModelDelta: (text: string) => events.push(['delta', text]),
    pushTurnEnd: (text: string) => events.push(['turn-end', text]),
    requestApproval: async (info: unknown) => { events.push(['ask', info]); return true },
  }

  const deps = buildOwnerChatDeps({
    app: {
      ctx,
      ledger,
      memory,
      persona,
      skills,
      emotion,
      clock,
      dbPath: 'C:/data/core.sqlite',
      authority,
      approvalBridge,
      backgroundActors,
      cost,
      costCap,
      draftTaskForSession,
    } as never,
    term: term as never,
    out: (text: string) => term.pushHostOutput(text),
    lines: lines(),
    sessionId: 's1',
    workspace: 'C:/ws',
    dataRoot: 'C:/data',
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    onSessionChange: (id) => events.push(['session', id]),
  })

  // 句柄：身份相等，而不是「形状差不多」。
  assert.equal(deps.ctx, ctx)
  assert.equal(deps.ledger, ledger)
  assert.equal(deps.memory, memory)
  assert.equal(deps.persona, persona)
  assert.equal(deps.skills, skills)
  assert.equal(deps.emotion, emotion)
  assert.equal(deps.clock, clock)
  // V1-16：费用句柄与闸门配置必须一起过这一处，否则 `/cost` 报不可用、
  // 而「超限不发」静默失效——两处读两份 env 还会各说各的。
  assert.equal(deps.cost, cost)
  assert.deepEqual(deps.costCap, costCap)
  assert.equal(deps.dbPath, 'C:/data/core.sqlite')
  assert.equal(deps.authority, authority)
  assert.equal(deps.approvalBridge, approvalBridge)
  assert.equal(deps.backgroundActors, backgroundActors)
  assert.equal(deps.draftTaskForSession, draftTaskForSession)
  assert.equal(deps.cwd, 'C:/ws')
  assert.equal(deps.dataRoot, 'C:/data')
  assert.equal(deps.sessionId, 's1')
  assert.deepEqual(deps.dispatch, { workspace: 'C:/ws', provider: 'deepseek-official', model: 'deepseek-chat' })

  // 输出通道：模型文本与宿主回显分流，turn-end 不混进任一条。
  deps.out('宿主回显')
  deps.onAssistantDelta?.('模型增量')
  deps.onTurnEnd?.({ sessionId: 's1', turn: 1, text: '整段', settled: true })
  assert.deepEqual(events, [
    ['host', '宿主回显'],
    ['delta', '模型增量'],
    ['turn-end', '整段'],
  ])

  // 审批与切会话回调都不能在 builder 里被吞掉。
  const asked = { callId: 'call-1', tool: 'write', capabilities: ['fs.write:C:\\x'], reason: 'test' }
  assert.equal(await deps.approvalChannel?.ask(asked), true)
  assert.deepEqual(events.at(-1), ['ask', asked])
  deps.onSessionChange?.('s2')
  assert.deepEqual(events.at(-1), ['session', 's2'])
})

/**
 * 本地 REPL 形态：没有远端终端。这里断言的「缺省」是有意的——
 * 补上 onAssistantDelta 会让增量绕过 out；补上 approvalChannel 会把
 * 本地 `[y/N]` 交互审批顶掉（chat.ts 只在通道缺省时才走交互分支）。
 */
test('builder：本地形态不接远端通道，out 与 onIdle 直接透传', async () => {
  const writes: string[] = []
  const idle: string[] = []
  const ledger = { tag: 'ledger' }
  const memory = { tag: 'memory' }
  async function* lines(): AsyncGenerator<string> { /* 本用例不消费 */ }

  const deps = buildOwnerChatDeps({
    app: { ctx: {}, ledger, memory, dbPath: 'C:/data/core.sqlite' } as never,
    out: (text) => writes.push(text),
    lines: lines(),
    sessionId: 's1',
    workspace: 'C:/ws',
    dataRoot: 'C:/data',
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    onIdle: () => idle.push('idle'),
  })

  assert.equal(deps.approvalChannel, undefined, '本地必须保留 [y/N] 交互审批')
  assert.equal(deps.onAssistantDelta, undefined, '本地增量走 out，不设远端分流口')
  assert.equal(deps.onTurnEnd, undefined)
  assert.equal(deps.ledger, ledger)
  assert.equal(deps.memory, memory, '本地接入与远端同一处组装，memory 不能漏')
  assert.deepEqual(deps.dispatch, { workspace: 'C:/ws', provider: 'deepseek-official', model: 'deepseek-chat' })

  deps.out('回显')
  deps.onIdle?.()
  assert.deepEqual(writes, ['回显'])
  assert.deepEqual(idle, ['idle'])
})

test('builder：onSessionEnd 原样透传（T1-a 自动蒸馏钩子）', () => {
  const fn = async (): Promise<void> => {}
  const deps = buildOwnerChatDeps({
    app: { ctx: {} as never, ledger: {} as never, dbPath: 'C:/data/core.sqlite' },
    out: () => {},
    lines: (async function* (): AsyncGenerator<string> { /* 空 */ })(),
    workspace: 'C:/ws',
    dataRoot: 'C:/data',
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    onSessionEnd: fn,
  })
  assert.equal(deps.onSessionEnd, fn)
})

test('builder：提供 app.distillSessionCards 时自动组装 onSessionRollover（远端与本地同源）', async () => {
  const distilled: string[] = []
  const writes: string[] = []
  const deps = buildOwnerChatDeps({
    app: {
      ctx: {} as never,
      ledger: {} as never,
      dbPath: 'C:/data/core.sqlite',
      distillSessionCards: async (sid: string) => {
        distilled.push(sid)
        return { sessionId: sid, turns: 4, preferencesAdded: 1, statesAdded: 2, skipped: 0, dropped: 0 }
      },
    },
    out: (text) => writes.push(text),
    lines: (async function* (): AsyncGenerator<string> { /* 空 */ })(),
    workspace: 'C:/ws',
    dataRoot: 'C:/data',
    provider: 'deepseek-official',
    model: 'deepseek-chat',
  })
  assert.equal(typeof deps.onSessionRollover, 'function', '应自动接线 onSessionRollover')
  await deps.onSessionRollover?.('sess-old-1')
  assert.deepEqual(distilled, ['sess-old-1'])
  assert.match(writes.join(''), /偏好 \+1.*状态 \+2/)
})
