/**
 * P1-a Tier 3 真瞬态尾巴（`src/runtime/ephemeral-tail.ts` + `assembly.ts` + `start.ts`）测试。
 *
 * 覆盖：
 * - ET1: 分流与预算协同（7 条链按 dropOrder 裁剪；被裁者不进 tail/onDelivered；
 *        ephemeral 链从 decision.messages 剥离并转交 onEphemeralTail；memory/session-recall/tier1 保留；
 *        Manifest 记下 delivery 与 ephemeralChains 且落链/verifyChain/rebuildProjections 一致）；
 * - ET2: llm/stream 注入、重试保留、step/end 与 turn/end / session/disposed 清理、
 *        非 agent-loop 请求零介入、以及 onEphemeralTail 抛错回落持久化；
 * - ET3: 真实 startRuntime + scriptedLlmPlugin 多轮端到端验证：
 *        ① 模型实际收到的请求尾部收到当轮瞬态信号（位于 U_t 之后），历史轮次瞬态信号不重复堆叠；
 *        ② 磁盘 session.v4.jsonl 中 0 条 mood- / proactive- / skill- / intent- / task-reminder- 残留；
 *        ③ PRTS_EPHEMERAL_TAIL=off 时退回旧的持久化追加行为。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { MemoryStore } from '../../src/memory/index.ts'
import { attachAssembly, DEFAULT_EPHEMERAL_CHAINS } from '../../src/runtime/assembly.ts'
import { attachEphemeralTail } from '../../src/runtime/ephemeral-tail.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { buildTier1SnapshotFromMemory } from '../../src/runtime/tier1-snapshot.ts'
import { scriptedLlmPlugin } from '../support/scripted-llm.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'
const prtsYml = fileURLToPath(new URL('../../config/prts.yml', import.meta.url))

type Decision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[] }
type PreStepHandler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

function makePreStepHookCtx() {
  const handlers: PreStepHandler[] = []
  return {
    ctx: {
      on(_name: string, fn: PreStepHandler): () => void {
        handlers.push(fn)
        return () => {
          const i = handlers.indexOf(fn)
          if (i >= 0) handlers.splice(i, 1)
        }
      },
    },
    async dispatch(payload: unknown): Promise<Decision> {
      let i = 0
      const next = (): Promise<unknown> => {
        const h = handlers[i++]
        if (h === undefined) {
          const claimed = (payload as { messages?: unknown[] }).messages ?? []
          return Promise.resolve({ kind: 'enter', messages: [...claimed] })
        }
        return h(payload, next)
      }
      return await next() as Decision
    },
  }
}

function makeChain(prefix: string, text: string): PreStepHandler {
  return async (_payload, next) => {
    const decision = await next() as Decision
    if (decision.kind !== 'enter') return decision
    return {
      ...decision,
      messages: [
        ...decision.messages,
        { id: `${prefix}-msg`, role: 'user', content: [{ type: 'text', text }] },
      ],
    }
  }
}

function makeWaterfallBus() {
  const listeners = new Map<string, Array<(...args: any[]) => any>>()
  const ctx = {
    on(name: string, fn: (...args: any[]) => any): () => void {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {
        const arr = listeners.get(name)
        if (!arr) return
        const i = arr.indexOf(fn)
        if (i >= 0) arr.splice(i, 1)
      }
    },
  }
  const emit = (name: string, ...args: unknown[]): void => {
    for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
  }
  const waterfall = (name: string, arg: unknown, inner: () => unknown): unknown => {
    const list = [...(listeners.get(name) ?? [])]
    const dispatch = (): unknown => {
      const fn = list.shift()
      if (!fn) return inner()
      let called = false
      return fn(arg, () => {
        if (called) throw new Error('next() called multiple times')
        called = true
        return dispatch()
      })
    }
    return dispatch()
  }
  return { ctx, emit, waterfall }
}

test('ET1 分流与预算协同：裁剪后仅保留的 ephemeral 链进 tail，persistent 链留消息，Manifest 完整落链', async () => {
  const t = makeTmp('prts-et1-manifest-')
  const store = MemoryStore.open(t.db('memory.sqlite'))
  try {
    store.assertFact({
      actor: 'owner', subject: '博士', predicate: '规范', object: 'Tier 1 开场冻结不裁剪',
      provenance: 'stated', confirmationBasis: 'owner-stated', pinned: true,
    })

    const hook = makePreStepHookCtx()
    const tailCaptures: Array<{ sessionId: string; messages: readonly unknown[] }> = []
    const deliveredCaptures: Array<{ chains: readonly string[]; sessionId: string }> = []

    // 7 条链各 200 chars = 100 tokens（共 700 tokens）；设 budget=600 -> 仅裁掉最低优先级的 proactive
    const assembly = attachAssembly(hook.ctx as never, {
      buildTier1: () => buildTier1SnapshotFromMemory(store),
      budget: () => ({ maxTokens: 600 }),
      ephemeralChains: DEFAULT_EPHEMERAL_CHAINS,
      onEphemeralTail: (sessionId, messages) => {
        tailCaptures.push({ sessionId, messages })
      },
      onDelivered: (chains, sessionId) => {
        deliveredCaptures.push({ chains, sessionId })
      },
      record: (input) => { store.recordInjection(input) },
    })

    const chainSpecs: Array<[string, string]> = [
      ['mem', 'm'.repeat(200)],
      ['recall', 'r'.repeat(200)],
      ['skill', 's'.repeat(200)],
      ['mood', 'e'.repeat(200)],
      ['intent', 'i'.repeat(200)],
      ['task-reminder', 't'.repeat(200)],
      ['proactive', 'p'.repeat(200)],
    ]
    for (const [prefix, text] of chainSpecs) {
      hook.ctx.on('agent/pre-step', makeChain(prefix, text))
    }

    try {
      const decision = await hook.dispatch({
        agent: { session: { id: 'sess-et1' } },
        turn: 1,
        step: 1,
        messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      })
      assert.equal(decision.kind, 'enter')
      const persistedIds = (decision.kind === 'enter' ? decision.messages : [])
        .map((m) => String((m as { id?: string }).id))

      // 持久化侧保留：u1 + tier1 + mem + recall
      assert.ok(persistedIds.includes('u1'))
      assert.ok(persistedIds.some((id) => id.startsWith('tier1-')))
      assert.ok(persistedIds.includes('mem-msg'))
      assert.ok(persistedIds.includes('recall-msg'))

      // 易失侧：mood / skill / intent / task-reminder 不留在 decision.messages；proactive 被预算裁掉
      for (const id of ['mood-msg', 'skill-msg', 'intent-msg', 'task-reminder-msg', 'proactive-msg']) {
        assert.equal(persistedIds.includes(id), false, `${id} 不应留在持久化 decision.messages`)
      }

      assert.equal(tailCaptures.length, 1)
      const tailIds = tailCaptures[0]!.messages.map((m) => String((m as { id?: string }).id))
      assert.deepEqual(
        [...tailIds].sort(),
        ['intent-msg', 'mood-msg', 'skill-msg', 'task-reminder-msg'].sort(),
      )
      assert.equal(tailIds.includes('proactive-msg'), false, '被预算裁掉的 proactive 不得进入 tail')

      assert.equal(deliveredCaptures.length, 1)
      assert.equal(deliveredCaptures[0]!.chains.includes('proactive'), false, '被裁链不报已投递')
      assert.ok(deliveredCaptures[0]!.chains.includes('intent'), '留下的 ephemeral 链必须触发 onDelivered')

      // Context Manifest 校验 + 重建一致性
      const recs = store.injectionRecords({ sessionId: 'sess-et1' })
      assert.equal(recs.length, 1)
      const manifest = recs[0]!
      assert.deepEqual(manifest.droppedChains, ['proactive'])
      assert.deepEqual(
        [...(manifest.ephemeralChains ?? [])].sort(),
        ['emotion', 'intent', 'skill', 'task-reminder'],
      )
      const entries = manifest.entries ?? []
      assert.equal(entries.find((e) => e.chain === 'memory')?.delivery, 'persistent')
      assert.equal(entries.find((e) => e.chain === 'session-recall')?.delivery, 'persistent')
      assert.equal(entries.find((e) => e.chain === 'emotion')?.delivery, 'ephemeral-tail')
      assert.equal(entries.find((e) => e.chain === 'proactive')?.kept, false)
      assert.equal(entries.find((e) => e.chain === 'proactive')?.dropReason, 'budget')

      assert.equal(store.verifyChain().ok, true)
      store.rebuildProjections()
      assert.equal(store.verifyChain().ok, true)
      const afterRebuild = store.injectionRecords({ sessionId: 'sess-et1' })[0]!
      assert.deepEqual(afterRebuild.ephemeralChains, manifest.ephemeralChains)
    } finally {
      assembly.dispose()
    }
  } finally {
    t.cleanup(store)
  }
})

test('ET2 llm/stream 独立尾块注入、同步重试保留、生命周期清理、非 agent 隔离及抛错回落', async () => {
  const bus = makeWaterfallBus()
  const dispatched: Array<{ sessionId?: string; messages: unknown[] }> = []
  const agentRequests = new WeakSet<object>()
  const llm = {
    stream(options: { sessionId?: string; messages: readonly unknown[] }) {
      return bus.waterfall('llm/stream', options, () => {
        dispatched.push({ sessionId: options.sessionId, messages: [...options.messages] })
        return 'ok-stream'
      })
    },
  }

  const tailCtrl = attachEphemeralTail(bus.ctx, {
    getLlm: () => llm,
    isAgentRequest: (req) => typeof req === 'object' && req !== null && agentRequests.has(req),
  })

  try {
    const tailMsg = { id: 'mood-1', role: 'user', content: [{ type: 'text', text: '[表达基调] 冷静' }] }
    tailCtrl.set('s1', [tailMsg])

    // 1) 非 agent 请求（如标题生成/旁路摘要）即使 sessionId 相同也不得附加尾块
    const nonAgentReq = { sessionId: 's1', messages: [{ id: 'title-u', role: 'user', content: [] }] }
    llm.stream(nonAgentReq)
    assert.equal(dispatched.length, 1)
    assert.deepEqual(dispatched[0]!.messages.map((m) => (m as { id: string }).id), ['title-u'])

    // 2) agent 请求：在 U_t 之后以独立尾块附加，且不修改原请求数组
    const u1 = { id: 'u-1', role: 'user', content: [{ type: 'text', text: '提问 1' }] }
    const agentReq = { sessionId: 's1', messages: Object.freeze([u1]) }
    agentRequests.add(agentReq)
    llm.stream(agentReq)
    assert.equal(dispatched.length, 2)
    assert.deepEqual(dispatched[1]!.messages.map((m) => (m as { id: string }).id), ['u-1', 'mood-1'])
    assert.equal(agentReq.messages.length, 1, '不得变异原请求 messages')

    // 3) 同一步内重试（尚未收到 step/end）仍可拿到同一份尾块
    llm.stream(agentReq)
    assert.equal(dispatched.length, 3)
    assert.deepEqual(dispatched[2]!.messages.map((m) => (m as { id: string }).id), ['u-1', 'mood-1'])

    // 4) step/end 清理后，下一步不带尾块不再收到旧 mood-1
    bus.emit('session/event', { id: 's1' }, { type: 'step/end' })
    assert.equal(tailCtrl.peek('s1').length, 0)
    const u2 = { id: 'u-2', role: 'user', content: [{ type: 'text', text: '提问 2' }] }
    const nextStepReq = { sessionId: 's1', messages: [u1, u2] }
    agentRequests.add(nextStepReq)
    llm.stream(nextStepReq)
    assert.equal(dispatched.length, 4)
    assert.deepEqual(dispatched[3]!.messages.map((m) => (m as { id: string }).id), ['u-1', 'u-2'])

    // 5) turn/end 与 session/disposed 清理覆盖
    tailCtrl.set('s2', [tailMsg])
    bus.emit('session/event', { id: 's2' }, { type: 'turn/end' })
    assert.equal(tailCtrl.peek('s2').length, 0)
    tailCtrl.set('s3', [tailMsg])
    bus.emit('session/disposed', { id: 's3' })
    assert.equal(tailCtrl.peek('s3').length, 0)
  } finally {
    tailCtrl.dispose()
  }

  // 6) onEphemeralTail 抛错兜底：保留进 decision.messages 且 Manifest 记为 persistent
  const hook = makePreStepHookCtx()
  const manifests: Array<Record<string, unknown>> = []
  const assembly = attachAssembly(hook.ctx as never, {
    ephemeralChains: DEFAULT_EPHEMERAL_CHAINS,
    onEphemeralTail: () => { throw new Error('tail queue unavailable') },
    record: (rec) => { manifests.push(rec as unknown as Record<string, unknown>) },
  })
  hook.ctx.on('agent/pre-step', makeChain('mood', 'm'.repeat(40)))
  try {
    const d = await hook.dispatch({
      agent: { session: { id: 's-fallback' } },
      turn: 0,
      step: 0,
      messages: [{ id: 'u-fb' }],
    })
    assert.equal(d.kind, 'enter')
    const ids = (d.kind === 'enter' ? d.messages : []).map((m) => (m as { id?: string }).id)
    assert.ok(ids.includes('mood-msg'), 'onEphemeralTail 抛错时必须回落持久化，不得丢失注入')
    const m = manifests[0] as { ephemeralChains?: string[]; entries?: Array<{ chain: string; delivery?: string }> }
    assert.deepEqual(m.ephemeralChains, [])
    assert.equal(m.entries?.find((e) => e.chain === 'emotion')?.delivery, 'persistent')
  } finally {
    assembly.dispose()
  }
})

function collectSessionJsonl(dataRoot: string): string {
  const sessDir = join(dataRoot, 'dsh-home', 'sessions')
  let out = ''
  if (!existsSync(sessDir)) return out
  for (const rel of readdirSync(sessDir, { recursive: true }) as string[]) {
    const full = join(sessDir, rel)
    try {
      if (full.endsWith('.jsonl')) out += readFileSync(full, 'utf8') + '\n'
    } catch { /* ignore dir */ }
  }
  return out
}

async function runMultiTurnLive(ephemeralEnv: 'default' | 'off') {
  const t = makeTmp(`prts-et3-${ephemeralEnv}-`)
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  const priorEphemeral = process.env.PRTS_EPHEMERAL_TAIL
  if (ephemeralEnv === 'off') process.env.PRTS_EPHEMERAL_TAIL = 'off'
  else delete process.env.PRTS_EPHEMERAL_TAIL

  const captured: Array<Array<{ id?: string; role?: string; text: string }>> = []
  let app: Awaited<ReturnType<typeof startRuntime>> | undefined
  try {
    app = await startRuntime({
      configPath: prtsYml,
      dataRoot,
      workspace: ws,
      mode: 'normal',
      patches: [{ id: 'llm-deepseek', disabled: true }],
    })
    assert.ok(app.memory && app.emotion && app.skills)

    // 预置三类易失信号与两类持久信号：
    // 1) emotion: 每轮都会产出 mood-xxx
    app.emotion.update(
      { kind: 'owner' },
      {
        label: '专注',
        valence: 0.45,
        arousal: 0.6,
        reason: 'P1-a 多轮端到端验证',
      },
    )
    // 2) skill (active): 第 1 轮匹配「镜头校准」触发 skill-xxx
    const skId = app.skills.propose(
      { kind: 'owner' },
      {
        title: '镜头校准双步复核',
        trigger: '镜头校准 参数 检查',
        steps: ['先核对焦距标定文件', '再记录温度漂移'],
      },
    )
    const skEval = app.skills.evaluate(
      { kind: 'owner' },
      { id: skId, revision: 1 },
      { verdict: 'adopt', basis: 'P1-a 测试基线经验' },
    )
    app.skills.adopt({ kind: 'owner' }, { id: skEval.id, revision: skEval.revision })
    // 3) proactive fact: 第 1 轮匹配「光学望远镜」触发 proactive-xxx
    app.memory.assertFact({
      actor: 'owner',
      subject: '博士',
      predicate: '偏好',
      object: '光学望远镜 70mm 口径',
      provenance: 'stated',
      confirmationBasis: 'owner-stated',
    })
    // 4) 跨会话记忆 turn: 触发 mem-xxx（持久）与 recall-xxx（首轮开场，持久）
    app.memory.recordTurn({
      actor: 'system',
      sessionId: 'prev-session-p1a',
      turnIndex: 0,
      speaker: 'user',
      text: '上次我们在光学望远镜校准时确认了焦距 420mm 基准值',
      occurredAtMs: Date.now() - 3_600_000,
    })

    const ctx = app.ctx as Context
    const llm = (ctx as unknown as {
      get(n: string): { registerAdapter(p: string[], a: unknown): void }
    }).get('llm')
    const orig = llm.registerAdapter.bind(llm)
    llm.registerAdapter = (
      providers: string[],
      adapter: {
        prepareCall(...a: string[]): Promise<{
          model: unknown
          stream(o: { messages?: Array<{ id?: string; role?: string; content?: unknown }> }): unknown
        }>
      },
    ) => {
      const pc = adapter.prepareCall.bind(adapter)
      adapter.prepareCall = async (...args: string[]) => {
        const call = await pc(...args)
        const os = call.stream.bind(call)
        call.stream = (opts: { messages?: Array<{ id?: string; role?: string; content?: unknown }> }) => {
          captured.push((opts.messages ?? []).map((m) => ({
            id: m.id,
            role: m.role,
            text: JSON.stringify(m.content),
          })))
          return os(opts)
        }
        return call
      }
      return orig(providers, adapter)
    }

    scriptedLlmPlugin([
      { text: '第 1 轮已收到镜头校准与光学望远镜参数。' },
      { text: '第 2 轮已确认基准检查项。' },
      { text: '第 3 轮已记录最终状态。' },
    ]).apply(ctx)

    const agents = (ctx as unknown as {
      get(n: string): {
        create(o: unknown): Promise<{
          agent: { followup(m: unknown): Promise<void>; whenIdle(): Promise<void> }
          dispose(): Promise<void>
        }>
      }
    }).get('agents')

    const sid = `p1a-live-${randomUUID().slice(0, 8)}`
    const h = await agents.create({
      sessionId: sid,
      meta: { cwd: ws },
      agentOptions: { provider: 'deepseek-official', model: 'fake-1' },
    })
    try {
      const prompts = [
        '请帮我检查光学望远镜的镜头校准参数是否需要复核',
        '第二轮继续：确认一下当前焦距测试记录是否完整',
        '第三轮收尾：总结当前检查点状态即可',
      ]
      for (const prompt of prompts) {
        await h.agent.followup({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } })
        await h.agent.whenIdle()
        await new Promise((r) => setTimeout(r, 150))
      }
    } finally {
      await h.dispose()
    }

    const manifests = app.memory.injectionRecords({ sessionId: sid, limit: 20 })
      .filter((r) => r.chain === 'assembly')
      .reverse()
    await app.dispose()
    app = undefined
    const jsonl = collectSessionJsonl(dataRoot)
    return { captured, manifests, jsonl, cleanup: () => t.cleanup() }
  } catch (error) {
    await app?.dispose()
    t.cleanup()
    throw error
  } finally {
    if (priorEphemeral === undefined) delete process.env.PRTS_EPHEMERAL_TAIL
    else process.env.PRTS_EPHEMERAL_TAIL = priorEphemeral
  }
}

test('ET3 真实 startRuntime 多轮端到端：易失尾块在 U_t 后不入历史且 session.v4.jsonl 零残留', { skip: !WIN, timeout: 180000 }, async () => {
  const onRun = await runMultiTurnLive('default')
  try {
    assert.equal(onRun.captured.length, 3, '应发出 3 轮模型请求')

    for (let i = 0; i < 3; i++) {
      const msgs = onRun.captured[i]!
      const tailIndices = msgs
        .map((m, idx) => (m.id?.startsWith('ephemeral-tail-') ? idx : -1))
        .filter((idx) => idx >= 0)
      assert.equal(tailIndices.length, 1, `第 ${i + 1} 轮请求应恰好只有 1 条当轮合包 ephemeral-tail-（不随历史堆叠），实得 ${tailIndices.length}`)

      const userPromptMarker = i === 0 ? '光学望远镜的镜头校准' : (i === 1 ? '第二轮继续' : '第三轮收尾')
      const userIdx = msgs.findIndex((m) => m.text.includes(userPromptMarker))
      assert.ok(userIdx >= 0, `第 ${i + 1} 轮应含当轮 user 提问`)
      assert.ok(tailIndices[0]! > userIdx, `第 ${i + 1} 轮 ephemeral-tail- 必须位于干净 U_t 之后`)
      assert.equal(msgs[tailIndices[0]!]!.text.includes('[表达基调]'), true, `第 ${i + 1} 轮尾块应含 [表达基调]`)
    }

    // 第 1 轮合包尾块含 [技能] 与 [可以提起的旧事]，第 2/3 轮历史不再残留前轮 skill / proactive
    assert.equal(onRun.captured[0]!.some((m) => m.id?.startsWith('ephemeral-tail-') && m.text.includes('[技能]')), true, '第 1 轮尾块应含 [技能]')
    assert.equal(onRun.captured[0]!.some((m) => m.id?.startsWith('ephemeral-tail-') && m.text.includes('[可以提起的旧事]')), true, '第 1 轮尾块应含 [可以提起的旧事]')
    assert.equal(onRun.captured[1]!.some((m) => m.text.includes('[技能]')), false, '第 2 轮不得残留第 1 轮 [技能]')
    assert.equal(onRun.captured[1]!.some((m) => m.text.includes('[可以提起的旧事]')), false, '第 2 轮不得残留第 1 轮 [可以提起的旧事]')
    assert.equal(onRun.captured[2]!.some((m) => m.text.includes('[技能]')), false, '第 3 轮不得残留第 1 轮 [技能]')

    // 持久记忆 mem- 仍按原有去重逻辑进历史回放
    assert.equal(onRun.captured[0]!.some((m) => m.id?.startsWith('mem-')), true, '第 1 轮 mem- 应进上下文')
    assert.equal(onRun.captured[2]!.some((m) => m.id?.startsWith('mem-')), true, 'mem- 作为持久化证据在后续轮仍留在历史里')

    // 磁盘 session.v4.jsonl 零瞬态信号残留
    for (const prefix of ['"ephemeral-tail-', '"mood-', '"proactive-', '"skill-', '"intent-', '"task-reminder-']) {
      assert.equal(onRun.jsonl.includes(prefix), false, `session.v4.jsonl 不得残留 ${prefix}`)
    }
    assert.equal(onRun.jsonl.includes('[表达基调]'), false, 'session.v4.jsonl 不得写入表达基调正文')
    assert.equal(onRun.jsonl.includes('[技能经验]'), false, 'session.v4.jsonl 不得写入技能注入正文')
    assert.equal(onRun.jsonl.includes('[可以提起的旧事]'), false, 'session.v4.jsonl 不得写入主动回忆正文')
    assert.equal(onRun.jsonl.includes('光学望远镜的镜头校准'), true, '干净用户对话应正常落盘')
    assert.equal(onRun.jsonl.includes('"mem-'), true, '持久化的 mem- 应正常落盘')

    // Context Manifest 记录验证
    assert.equal(onRun.manifests.length, 3)
    assert.ok(onRun.manifests[0]!.ephemeralChains?.includes('emotion'))
    assert.ok(onRun.manifests[0]!.ephemeralChains?.includes('skill'))
    assert.ok(onRun.manifests[0]!.ephemeralChains?.includes('proactive'))
  } finally {
    onRun.cleanup()
  }

  // PRTS_EPHEMERAL_TAIL=off 回落校验：mood- 随历史堆叠且落盘进 session.v4.jsonl
  const offRun = await runMultiTurnLive('off')
  try {
    assert.equal(offRun.captured.length, 3)
    const turn3Moods = offRun.captured[2]!.filter((m) => m.id?.startsWith('mood-')).length
    assert.equal(turn3Moods, 3, `PRTS_EPHEMERAL_TAIL=off 第 3 轮应沿用旧持久化追加行为（3 条 mood-），实得 ${turn3Moods}`)
    assert.equal(offRun.jsonl.includes('"mood-'), true, '关闭开关时 mood- 应照旧落盘')
  } finally {
    offRun.cleanup()
  }
})
