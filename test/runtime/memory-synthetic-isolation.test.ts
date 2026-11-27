/**
 * 合成会话（subtask-* / prts-clock-* / 后台作业 / 探索子分支）记忆隔离 TDD 测试。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryStore } from '../../src/memory/index.ts'
import { attachMemoryInjection } from '../../src/runtime/memory-inject.ts'
import { attachSessionRecall } from '../../src/runtime/session-recall.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'

const prtsYml = fileURLToPath(new URL('../../config/prts.yml', import.meta.url))
const OWNER = { kind: 'owner' } as const

function makeHookRig() {
  let preStep: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const ctx = {
    on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) {
      if (name === 'agent/pre-step') preStep = fn
      return () => { preStep = undefined }
    },
  }
  return {
    ctx,
    async runPreStep(sessionId: string, text: string, turn = 0, step = 0) {
      assert.ok(preStep !== undefined, 'pre-step hook must be registered')
      return preStep(
        {
          agent: { session: { id: sessionId } },
          turn,
          step,
          messages: [{ role: 'user', content: [{ type: 'text', text }] }],
        },
        async () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text }] }] }),
      ) as Promise<{ kind: string; messages: Array<{ id?: string; content?: Array<{ text?: string }> }> }>
    },
  }
}

test('T4: startRuntime 过滤合成会话写入 mem_turns 与沉默预算，保留真实博士对话', async () => {
  const t = makeTmp('prts-mem-iso-rt-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  let app: Awaited<ReturnType<typeof startRuntime>> | undefined
  try {
    app = await startRuntime({
      configPath: prtsYml,
      dataRoot,
      workspace: ws,
      mode: 'normal',
      patches: [{ id: 'llm-deepseek', disabled: true }],
    })
    assert.ok(app.memory !== undefined)

    // 通过 authority 注册一个非标准命名的子会话（不以 subtask-/prts-clock- 开头），验证基于注册表同样拦截
    app.authority.registerPrimarySession('owner-s1')
    app.authority.registerSessionRoots('worker-unprefixed-1', [join(ws, 'worker-dir')], 'owner-s1')

    const events = (app.ctx as unknown as {
      events?: { emit(name: string, ...args: unknown[]): void }
    }).events
    assert.ok(events !== undefined, 'events service must exist')

    const emitTurn = (sessionId: string, userText: string, assistantText: string, turn = 1) => {
      events.emit('agent/inbox/claimed', {
        agent: { session: { id: sessionId } },
        message: { content: [{ type: 'text', text: userText }] },
        turn,
      })
      events.emit('agent/assistant-stream', {
        agent: { session: { id: sessionId } },
        frame: { type: 'chunk', chunk: { type: 'text-delta', text: assistantText } },
      })
      events.emit('agent/turn-stopping', {
        agent: { session: { id: sessionId } },
        turn,
      })
    }

    // 先记一次未应答主动开口，验证合成会话不重置 unanswered，真实博士会话才重置
    app.silenceBudget.recordFired({ channel: 'proactive-recall' })
    assert.equal(app.silenceBudget.snapshot().unanswered, 1)

    emitTurn('subtask-exp-1-b1', '分支侦察独有密语 SUBTASK_TOKEN_XYZ', '分支回复 SUBTASK_REPLY_XYZ', 1)
    emitTurn('prts-clock-wake-1', '离屏时钟唤醒 CLOCK_TOKEN_XYZ', '时钟输出 CLOCK_REPLY_XYZ', 1)
    emitTurn('worker-unprefixed-1', '子代理工作 WORKER_TOKEN_XYZ', '子代理回复 WORKER_REPLY_XYZ', 1)

    // 上述合成会话不得刷新沉默预算，也不得写入 mem_turns
    assert.equal(app.silenceBudget.snapshot().unanswered, 1)
    assert.equal(app.memory.turnsForSession('subtask-exp-1-b1').length, 0)
    assert.equal(app.memory.turnsForSession('prts-clock-wake-1').length, 0)
    assert.equal(app.memory.turnsForSession('worker-unprefixed-1').length, 0)

    // 真实博士主会话必须正常写盘并刷新沉默预算（unanswered 清零）
    emitTurn('owner-s1', '博士真实提问 OWNER_REAL_QUERY', '助手真实回复 OWNER_REAL_REPLY', 1)
    assert.equal(app.silenceBudget.snapshot().unanswered, 0)
    const ownerTurns = app.memory.turnsForSession('owner-s1')
    assert.equal(ownerTurns.length, 2)
    assert.equal(ownerTurns[0]?.text, '博士真实提问 OWNER_REAL_QUERY')
    assert.equal(ownerTurns[1]?.text, '助手真实回复 OWNER_REAL_REPLY')
  } finally {
    await app?.dispose()
    t.cleanup()
  }
})

test('T5: memoryInjection 与 sessionRecall/recentTurns 查询侧防御性排除历史合成会话残留', async () => {
  const t = makeTmp('prts-mem-iso-q-')
  const memory = MemoryStore.open(t.db('memory.sqlite'))
  try {
    const nowMs = Date.now()
    memory.recordTurn({
      actor: 'system',
      sessionId: 'subtask-old-1',
      turnIndex: 0,
      speaker: 'user',
      text: '量子光栅 alpha991 内部侦察噪声',
      occurredAtMs: nowMs - 10_000,
    })
    memory.recordTurn({
      actor: 'system',
      sessionId: 'prts-clock-old-1',
      turnIndex: 0,
      speaker: 'assistant',
      text: '量子光栅 alpha991 离屏提醒噪声',
      occurredAtMs: nowMs - 5_000,
    })
    memory.recordTurn({
      actor: 'system',
      sessionId: 'owner-prev-1',
      turnIndex: 0,
      speaker: 'user',
      text: '量子光栅 alpha991 真实实验参数结论',
      occurredAtMs: nowMs - 20_000,
    })

    // 1) recentTurns 默认保持向后兼容（未传 excludeSyntheticSessions 时可见）；传 true 时必须屏蔽合成会话
    assert.equal(memory.recentTurns({ limit: 10 }).length, 3)
    const filteredRecent = memory.recentTurns({ limit: 10, excludeSyntheticSessions: true })
    assert.equal(filteredRecent.length, 1)
    assert.equal(filteredRecent[0]?.sessionId, 'owner-prev-1')

    // 2) attachSessionRecall 只带回真实对话
    const recallRig = makeHookRig()
    const recall = attachSessionRecall(recallRig.ctx, { store: memory, maxTurns: 5 })
    const recallText = recall.runOnce('owner-new-1')
    assert.ok(recallText.includes('真实实验参数结论'))
    assert.equal(recallText.includes('内部侦察噪声'), false)
    assert.equal(recallText.includes('离屏提醒噪声'), false)
    recall.dispose()

    // 3) attachMemoryInjection 只注入真实对话，过滤库中残留合成会话
    const injRig = makeHookRig()
    const inj = attachMemoryInjection(injRig.ctx, { store: memory, limit: 5 })
    const res = await injRig.runPreStep('owner-new-2', '帮我查一下 量子光栅 alpha991 的情况')
    const joined = res.messages
      .slice(1)
      .flatMap((m) => m.content ?? [])
      .map((b) => b.text ?? '')
      .join('\n')
    assert.ok(joined.includes('真实实验参数结论'), `expected real owner turn injected, got:\n${joined}`)
    assert.equal(joined.includes('内部侦察噪声'), false, 'subtask-* turn must be filtered out')
    assert.equal(joined.includes('离屏提醒噪声'), false, 'prts-clock-* turn must be filtered out')
    inj.dispose()

    // sanity: unused OWNER import avoidance
    assert.equal(OWNER.kind, 'owner')
  } finally {
    t.cleanup(memory)
  }
})
