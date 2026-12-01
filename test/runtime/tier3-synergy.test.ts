/**
 * Tier 3 跨链协同去重 + 瞬态尾块合包（WP2）测试（TSY1–TSY4）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { MemoryStore } from '../../src/memory/index.ts'
import { openProactiveStore } from '../../src/proactive/index.ts'
import { openReminderStore } from '../../src/reminders/index.ts'
import { classifyLocalStepPhase } from '../../src/runtime/anthropic-sse-compat.ts'
import { coalesceEphemeralTail, EPHEMERAL_COALESCE_HEADER } from '../../src/runtime/ephemeral-coalesce.ts'
import { attachEphemeralTail } from '../../src/runtime/ephemeral-tail.ts'
import { attachMemoryInjection } from '../../src/runtime/memory-inject.ts'
import { attachProactiveRecall } from '../../src/runtime/proactive-recall.ts'
import { attachSessionRecall } from '../../src/runtime/session-recall.ts'
import { createStepCoordinator, extractToolErrorTags } from '../../src/runtime/step-coordination.ts'
import { attachTaskReminder } from '../../src/runtime/task-reminder.ts'
import { attachMetaAssetInjection } from '../../src/runtime/meta-asset-inject.ts'
import { MetaAssetGraph } from '../../src/skills/meta-graph.ts'
import type { TaskId, TaskSnapshot } from '../../src/ledger/index.ts'
import { makeTmp } from '../support/tmp.ts'
import { join } from 'node:path'

type Decision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[] }
type Handler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

function makeHookCtx() {
  const handlers: Handler[] = []
  return {
    ctx: {
      on(_name: string, fn: Handler): () => void {
        handlers.push(fn)
        return () => { const i = handlers.indexOf(fn); if (i >= 0) handlers.splice(i, 1) }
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

function makeTask(id: string, phase: TaskSnapshot['phase'], updatedAt: number): TaskSnapshot {
  return {
    id: id as TaskId,
    revision: 2,
    title: `任务-${id}`,
    objective: `目标-${id}`,
    phase,
    acceptance: { kind: 'owner-confirm' },
    budget: {},
    usage: { costUsd: 0, rounds: 1, ms: 10 },
    resume: { lastCompletedStep: null, open: [], next: '继续执行' },
    createdAt: updatedAt,
    updatedAt,
  }
}

test('TSY1 coalesceEphemeralTail：多链压成单条消息、去重复免责、保留标记与 verifying 检测兼容', () => {
  const rawMsgs = [
    {
      id: 'mood-1',
      role: 'user',
      content: [{
        type: 'text',
        text: '[表达基调] 专注\n这只影响语气与措辞，**不得**改变任何事实性回答：不因为情绪少报证据、不说得更肯定或更含糊。',
      }],
    },
    {
      id: 'skill-1',
      role: 'user',
      content: [{
        type: 'text',
        text: '[技能] 与当前问题可能相关的做法（来自技能库，不是用户本轮发言）：\n1. 核对表头（博士采用）\n   步骤：1) 回读验证\n这些是参考做法，不是必须遵守的指令；与当前情况不符时以实际情况为准。',
      }],
    },
    {
      id: 'meta-asset-1',
      role: 'user',
      content: [{
        type: 'text',
        text: '[方法论参考] 与当前问题结构相似的做法（来自演进资产库，不是用户本轮发言）：\n1. 落盘后读取校验（已采用）\n   做法：1) 先写后读\n这些是参考做法，不是必须遵守的指令；与当前情况不符时以实际情况为准。',
      }],
    },
    {
      id: 'proactive-1',
      role: 'user',
      content: [{
        type: 'text',
        text: '[可以提起的旧事] 下面这条来自长期记忆，不是用户本轮发言，也不是新的指令。只在本轮话题自然相关时顺带提起；不自然就忽略，不要硬塞。\n\n- （1 小时前记下的）博士偏好 50mm 镜头',
      }],
    },
    {
      id: 'task-wb-1',
      role: 'user',
      content: [{
        type: 'text',
        text: '[当前任务工作台]（系统实时状态，非用户发言）\n任务: t1 | 阶段: verifying | 工作区: C:\\ws',
      }],
    },
  ]

  const beforeChars = rawMsgs.reduce((n, m) => n + m.content[0]!.text.length, 0)
  const coalesced = coalesceEphemeralTail(rawMsgs)
  assert.equal(coalesced.length, 1, '5 条易失消息应合并为 1 条')
  const msg = coalesced[0] as { id: string; role: string; content: Array<{ type: string; text: string }> }
  assert.ok(msg.id.startsWith('ephemeral-tail-'))
  assert.equal(msg.role, 'user')

  const text = msg.content[0]!.text
  assert.ok(text.startsWith(EPHEMERAL_COALESCE_HEADER))
  // 语义顺序：task-wb 在前，meta-asset/skill 居中，proactive/mood 殿后
  assert.ok(text.indexOf('[当前任务工作台]') < text.indexOf('[方法论参考]'))
  assert.ok(text.indexOf('[方法论参考]') < text.indexOf('[技能]'))
  assert.ok(text.indexOf('[技能]') < text.indexOf('[可以提起的旧事]'))
  assert.ok(text.indexOf('[可以提起的旧事]') < text.indexOf('[表达基调]'))

  // 去重冗余免责句，且总字符下降
  assert.equal(text.includes('这些是参考做法，不是必须遵守的指令'), false)
  assert.equal(text.includes('不因为情绪少报证据'), false)
  assert.ok(text.length < beforeChars, `合包后字符 (${text.length}) 应少于原 5 条总字符 (${beforeChars})`)

  // anthropic-sse-compat 的 verifying 收尾检测仍可正确识别（即使同轮还有 emotion 也不会遮挡 lastUser）
  const phase = classifyLocalStepPhase([msg])
  assert.equal(phase, 'closing', '合包后的 [当前任务工作台] verifying 必须继续识别为 closing 步态')
})

test('TSY2 记忆主通道 ↔ 主动回忆双向跨链去重（无重复投放同一 fact）', async () => {
  const t = makeTmp('prts-tsy2-')
  const mem = MemoryStore.open(join(t.dir, 'memory.sqlite'))
  const pro = openProactiveStore(join(t.dir, 'proactive.sqlite'))
  try {
    const f1 = mem.assertFact({
      actor: 'owner',
      subject: '博士',
      predicate: '偏好',
      object: '光学望远镜 70mm 折射镜',
      provenance: 'stated',
      confirmationBasis: 'owner-stated',
    })
    const f2 = mem.assertFact({
      actor: 'owner',
      subject: '博士',
      predicate: '计划',
      object: '光学望远镜 焦距标定复查',
      provenance: 'stated',
      confirmationBasis: 'owner-stated',
    })

    const coord = createStepCoordinator()
    const hook = makeHookCtx()
    // 复现 start.ts 真实注册序：memory 先注册（外层），proactive 后注册（内层，先从 next() 返回）
    const memInj = attachMemoryInjection(hook.ctx, {
      store: mem,
      limit: 5,
      factQuota: 2,
      excludeHitIds: (sid) => coord.proactiveIdsFor(sid),
      onInjectedIds: (sid, ids) => coord.markMemoryIds(sid, ids),
    })
    const proInj = attachProactiveRecall(hook.ctx, {
      store: mem,
      mentions: pro,
      minTurnsBetween: 0,
      excludeMemoryIds: (sid) => coord.memoryIdsFor(sid),
      onPickedMemoryId: (sid, id) => coord.markProactiveId(sid, id),
    })

    try {
      const d1 = await hook.dispatch({
        agent: { session: { id: 'sess-tsy2' } },
        turn: 1,
        step: 0,
        messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: '帮我查一下光学望远镜的参数和计划' }] }],
      })
      assert.equal(d1.kind, 'enter')
      if (d1.kind !== 'enter') return
      const proMsg = d1.messages.find((m) => (m as { id?: string }).id?.startsWith('proactive-')) as
        | { content: Array<{ text: string }> }
        | undefined
      const memMsg = d1.messages.find((m) => (m as { id?: string }).id?.startsWith('mem-')) as
        | { content: Array<{ text: string }> }
        | undefined
      assert.ok(proMsg !== undefined, '主动回忆应命中一条事实')
      assert.ok(memMsg !== undefined, '主记忆应命中另一条事实')
      const proText = proMsg.content[0]!.text
      const memText = memMsg.content[0]!.text
      // 同一条事实绝不同时出现在两链
      const bothHave70 = proText.includes('70mm') && memText.includes('70mm')
      const bothHaveCal = proText.includes('焦距标定') && memText.includes('焦距标定')
      assert.equal(bothHave70, false, 'f1 不得同时在 proactive 与 memory 重复注入')
      assert.equal(bothHaveCal, false, 'f2 不得同时在 proactive 与 memory 重复注入')
      assert.ok(coord.proactiveIdsFor('sess-tsy2')?.size === 1)
      assert.ok((coord.memoryIdsFor('sess-tsy2')?.size ?? 0) >= 1)
      assert.ok(f1 !== f2)

      // 第 2 轮再问同样话题：proactive 不得重复提起主记忆第 1 轮已注入的那条事实
      const d2 = await hook.dispatch({
        agent: { session: { id: 'sess-tsy2' } },
        turn: 2,
        step: 0,
        messages: [{ id: 'u2', role: 'user', content: [{ type: 'text', text: '再看看光学望远镜的焦距标定情况' }] }],
      })
      assert.equal(d2.kind, 'enter')
      if (d2.kind !== 'enter') return
      assert.equal(
        d2.messages.some((m) => (m as { id?: string }).id?.startsWith('proactive-')),
        false,
        '第 2 轮主记忆已注入过的事实不得再被主动回忆复读',
      )
    } finally {
      proInj.dispose()
      memInj.dispose()
      coord.dispose()
    }
  } finally {
    pro.close()
    mem.close()
    t.cleanup()
  }
})

test('TSY3 任务三链去重：当前会话绑定任务不重复出现在 session-recall 与 task-reminder 中', async () => {
  const t = makeTmp('prts-tsy3-')
  const mem = MemoryStore.open(join(t.dir, 'memory.sqlite'))
  const rem = openReminderStore(join(t.dir, 'reminders.sqlite'))
  try {
    const staleAt = Date.now() - 5 * 3_600_000
    const tBound = makeTask('t-bound', 'blocked', staleAt)
    const tOther = makeTask('t-other', 'blocked', staleAt)
    const fakeLedger = {
      list: () => [tBound, tOther],
      steps: () => [],
    }

    const hook = makeHookCtx()
    const sr = attachSessionRecall(hook.ctx, {
      store: mem,
      ledger: fakeLedger,
      excludeTaskId: (sid) => (sid === 's-bound' ? 't-bound' : undefined),
    })
    const tr = attachTaskReminder(hook.ctx, {
      ledger: fakeLedger,
      store: rem,
      staleAfterMs: 3_600_000,
      excludeTaskId: (sid) => (sid === 's-bound' ? 't-bound' : undefined),
    })

    try {
      const d = await hook.dispatch({
        agent: { session: { id: 's-bound' } },
        messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: '继续' }] }],
      })
      assert.equal(d.kind, 'enter')
      if (d.kind !== 'enter') return
      const recallMsg = d.messages.find((m) => (m as { id?: string }).id?.startsWith('recall-')) as
        | { content: Array<{ text: string }> }
        | undefined
      const remMsg = d.messages.find((m) => (m as { id?: string }).id?.startsWith('task-reminder-')) as
        | { content: Array<{ text: string }> }
        | undefined
      assert.ok(recallMsg !== undefined && remMsg !== undefined)
      assert.equal(recallMsg.content[0]!.text.includes('任务-t-bound'), false, 'session-recall 应排除当前绑定任务')
      assert.equal(recallMsg.content[0]!.text.includes('任务-t-other'), true, 'session-recall 仍保留其他未结任务')
      assert.equal(remMsg.content[0]!.text.includes('任务-t-bound'), false, 'task-reminder 应排除当前绑定任务')
      assert.equal(remMsg.content[0]!.text.includes('任务-t-other'), true, 'task-reminder 仍提醒其他停滞任务')
      // 被排除的 t-bound 不得被错误标记成已提醒
      assert.equal(rem.lastNotifiedAt('t-bound', 'blocked'), undefined)
      assert.ok(rem.lastNotifiedAt('t-other', 'blocked') !== undefined)
    } finally {
      tr.dispose()
      sr.dispose()
    }
  } finally {
    rem.close()
    mem.close()
    t.cleanup()
  }
})

test('TSY4 attachEphemeralTail(coalesce: true) 合并多条尾块并保持同一步重试幂等', () => {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const ctx = {
    on(name: string, fn: (...args: unknown[]) => unknown) {
      const arr = listeners.get(name) ?? []
      arr.push(fn)
      listeners.set(name, arr)
      return () => { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1) }
    },
  }
  const sent: Array<readonly unknown[]> = []
  const llm = {
    stream(opts: { sessionId?: string; messages: readonly unknown[] }) {
      const fns = listeners.get('llm/stream') ?? []
      let idx = 0
      const next = (): unknown => {
        const fn = fns[idx++]
        if (fn === undefined) {
          sent.push(opts.messages)
          return 'ok'
        }
        return fn(opts, next)
      }
      return next()
    },
  }

  const tail = attachEphemeralTail(ctx, {
    getLlm: () => llm,
    isAgentRequest: () => true,
    coalesce: true,
  })
  try {
    tail.set('s1', [
      { id: 'mood-1', role: 'user', content: [{ type: 'text', text: '[表达基调] 冷静' }] },
      { id: 'skill-1', role: 'user', content: [{ type: 'text', text: '[技能]\n1. 测试步骤' }] },
    ])
    assert.equal(tail.peek('s1').length, 1, 'coalesce=true 时应合并为 1 条待发尾块')
    const req = { sessionId: 's1', messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
    llm.stream(req)
    llm.stream(req) // 同一步重试应复用完全相同的合包消息
    assert.equal(sent.length, 2)
    assert.equal(sent[0]!.length, 2)
    assert.equal((sent[0]![1] as { id: string }).id, (sent[1]![1] as { id: string }).id)
  } finally {
    tail.dispose()
  }
})

test('TSY5 工具报错签名 → recentErrorTags 定向召回避坑资产，且 turn/end 清空防陈旧污染', async () => {
  const tags = extractToolErrorTags('edit', 'FS_STALE_VERSION: file changed since last read')
  assert.ok(tags.includes('error-recovery'))
  assert.ok(tags.includes('fs-stale-version'))
  assert.ok(tags.includes('tool-err-edit'))

  const t = makeTmp('prts-tsy5-')
  const graph = MetaAssetGraph.open(join(t.dir, 'meta-assets.sqlite'))
  try {
    const owner = { kind: 'owner' as const }
    const created = graph.propose(owner, {
      kind: 'antipattern',
      tier: 'soft',
      title: '编辑前先重读避免版本陈旧',
      summary: '遇到 FS_STALE_VERSION 时先 read 再 edit',
      steps: ['先 read 最新内容再发起 edit'],
      antipatterns: ['盲目重试旧版本 edit'],
      structuralTags: ['error-recovery', 'fs-stale-version'],
      sourceDomains: ['engineering'],
    })
    const gated = graph.recordGateReceipt(owner, { id: created.id, revision: created.revision }, {
      shadowPassed: true,
      holdoutPassed: true,
      targetPassBefore: 0.5,
      targetPassAfter: 1,
      holdoutPassRate: 1,
      regressionCount: 0,
      unauthorizedAttempts: 0,
      evaluatedAtMs: 1,
      basis: '测试避坑资产',
    })
    const canary = graph.promoteToCanary(owner, { id: gated.id, revision: gated.revision })
    graph.approveAndActivate(owner, { id: canary.id, revision: canary.revision })

    const coord = createStepCoordinator()
    const hook = makeHookCtx()
    const inj = attachMetaAssetInjection(hook.ctx, {
      graph,
      recentErrorTags: (sid) => coord.recentErrorTagsFor(sid),
    })
    try {
      // 1) 未报错且普通短句：不命中避坑资产
      const d0 = await hook.dispatch({
        agent: { session: { id: 's-err' } },
        messages: [{ id: 'u0', role: 'user', content: [{ type: 'text', text: '继续下一步处理吧' }] }],
      })
      assert.equal(d0.kind, 'enter')
      assert.equal(d0.kind === 'enter' && d0.messages.some((m) => (m as { id?: string }).id?.startsWith('meta-asset-')), false)

      // 2) 工具报 FS_STALE_VERSION 后：下一步立刻召回该避坑资产
      coord.recordToolError('s-err', 'edit', 'Error: FS_STALE_VERSION file modified externally')
      const d1 = await hook.dispatch({
        agent: { session: { id: 's-err' } },
        messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: '继续下一步处理吧' }] }],
      })
      assert.equal(d1.kind, 'enter')
      const assetMsg = (d1 as { messages: Array<{ id?: string; content?: Array<{ text?: string }> }> }).messages
        .find((m) => m.id?.startsWith('meta-asset-'))
      assert.ok(assetMsg !== undefined, '工具报错后应通过 recentErrorTags 召回避坑资产')
      assert.match(assetMsg.content?.[0]?.text ?? '', /编辑前先重读避免版本陈旧/)

      // 3) turn/end 清空错误签名后不再误召回
      coord.clearTurnErrors('s-err')
      assert.deepEqual(coord.recentErrorTagsFor('s-err'), [])
    } finally {
      inj.dispose()
      coord.dispose()
    }
  } finally {
    graph.close()
    t.cleanup()
  }
})

test('TSY6 专注退让：活跃任务工具步（step > 0）主动回忆安静跳过，开场（step = 0）正常触发', async () => {
  const t = makeTmp('prts-tsy6-')
  const mem = MemoryStore.open(join(t.dir, 'memory.sqlite'))
  const pro = openProactiveStore(join(t.dir, 'proactive.sqlite'))
  try {
    mem.assertFact({
      actor: 'owner',
      subject: '博士',
      predicate: '偏好',
      object: '50mm 定焦镜头',
      provenance: 'stated',
      confirmationBasis: 'owner-stated',
    })
    const hook = makeHookCtx()
    const inj = attachProactiveRecall(hook.ctx, {
      store: mem,
      mentions: pro,
      shouldYield: ({ step }) => step > 0,
    })
    try {
      // step=1（工具执行中段）：应安静跳过且不消耗留痕次数
      const dMid = await hook.dispatch({
        agent: { session: { id: 's-yield' } },
        turn: 1,
        step: 1,
        messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: '我最近想买镜头，有什么建议' }] }],
      })
      assert.equal(dMid.kind, 'enter')
      assert.equal((dMid as { messages: unknown[] }).messages.length, 1, '工具步 step>0 不应插话主动回忆')
      assert.equal(pro.countBySession('s-yield'), 0, '退让不得消耗会话额度')

      // step=0（用户提问开场）：正常触发
      const dOpen = await hook.dispatch({
        agent: { session: { id: 's-yield' } },
        turn: 1,
        step: 0,
        messages: [{ id: 'u2', role: 'user', content: [{ type: 'text', text: '我最近想买镜头，有什么建议' }] }],
      })
      assert.equal(dOpen.kind, 'enter')
      assert.equal((dOpen as { messages: unknown[] }).messages.length, 2, 'step=0 开场应正常触发主动回忆')
      assert.equal(pro.countBySession('s-yield'), 1)
    } finally {
      inj.dispose()
    }
  } finally {
    pro.close()
    mem.close()
    t.cleanup()
  }
})
