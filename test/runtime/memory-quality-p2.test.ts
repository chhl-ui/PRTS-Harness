/**
 * Phase 2B / 2C / 2D：Timeline 防串味、认知摘要跨轮去重、多步助手回复清洗与事实抽取提示测试。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EmotionStore } from '../../src/emotion/index.ts'
import { buildFactPrompt, MemoryStore, parseFacts } from '../../src/memory/index.ts'
import { DisposeRegistry } from '../../src/runtime/boot/disposables.ts'
import { attachMemoryTurnCapture, finalizeAssistantTurnText } from '../../src/runtime/boot/memory-runtime.ts'
import { evaluateClosureHealth } from '../../src/runtime/closure-sentinel.ts'
import { createMemoryRecallSignal } from '../../src/runtime/emotion-memory.ts'
import { attachMemoryInjection } from '../../src/runtime/memory-inject.ts'

function openTempMemory(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const store = MemoryStore.open(join(dir, 'memory.sqlite'))
  return {
    dir,
    store,
    cleanup() {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('2B-1 queryTimeline 2 字兜底不凭单个泛词（测试/功能/需求/具体）乱拉无关历史', () => {
  const { store, cleanup } = openTempMemory('prts-p2b-tl-')
  try {
    // 11/06 历史不相关记录：含“测试”“功能”“具体”等泛词
    store.recordTurn({
      actor: 'system',
      sessionId: 's-old-h1',
      turnIndex: 0,
      speaker: 'user',
      text: '2026-11-06 H1 跑完了，基础功能测试已通过。',
      occurredAtMs: 1_793_923_200_000,
    })
    store.recordTurn({
      actor: 'system',
      sessionId: 's-old-cave',
      turnIndex: 0,
      speaker: 'user',
      text: '2026-11-07 看了西班牙洞穴壁画新闻，具体细节很有意思。',
      occurredAtMs: 1_794_009_600_000,
    })
    store.compileTimeline({ nowMs: 1_796_200_000_000 })

    for (const q of [
      '先看 C:\\zemax 里有什么',
      '对插件做全功能测试',
      '先评估具体需求再决定',
    ]) {
      const evs = store.queryTimeline({ text: q, limit: 6 })
      assert.equal(
        evs.length,
        0,
        `查询 ${JSON.stringify(q)} 不应靠泛 2 字词误匹配历史时间线，实际命中: ${evs.map((e) => e.eventSummary).join(' | ')}`,
      )
    }
  } finally {
    cleanup()
  }
})

test('2B-2 [认知记忆摘要] 跨轮去重不重复刷屏，且排除当前会话自身的 timeline 事件', async () => {
  const { store, cleanup } = openTempMemory('prts-p2b-cog-')
  try {
    // 造一条跨会话 timeline 与一条同会话 timeline
    store.recordTurn({
      actor: 'system',
      sessionId: 's-past-opt',
      turnIndex: 0,
      speaker: 'user',
      text: '2026-11-20 我们在华山医院做了核磁共振扫描。',
      occurredAtMs: 1_795_100_000_000,
    })
    store.recordTurn({
      actor: 'system',
      sessionId: 's-cur',
      turnIndex: 0,
      speaker: 'user',
      text: '2026-12-02 今天刚去华山医院拿了核磁共振报告。',
      occurredAtMs: 1_796_200_000_000,
    })
    store.compileTimeline({ nowMs: 1_796_210_000_000 })

    let handler: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    const inj = attachMemoryInjection(
      {
        on(name, fn) {
          if (name === 'agent/pre-step') handler = fn
          return () => {}
        },
      },
      {
        store,
        includeCognitiveContext: true,
        limit: 5,
      },
    )
    try {
      const fire = (turn: number, text: string) =>
        handler!(
          {
            agent: { session: { id: 's-cur' } },
            messages: [{ id: `m-${turn}`, role: 'user', content: [{ type: 'text', text }] }],
            turn,
            step: 0,
          },
          async () => ({ kind: 'enter', messages: [{ id: 'base', role: 'user', content: [{ type: 'text', text }] }] }),
        ) as Promise<{ messages: Array<{ content: Array<{ text: string }> }> }>

      const r1 = await fire(1, '华山医院核磁共振后续怎么样？')
      assert.equal(r1.messages.length, 2, '第 1 轮应注入跨会话时间线')
      const txt1 = r1.messages[1]!.content[0]!.text
      assert.ok(txt1.includes('[认知记忆摘要]'))
      assert.ok(txt1.includes('核磁共振扫描'), '应包含历史会话 s-past-opt 的记录')
      assert.equal(txt1.includes('今天刚去华山医院拿了核磁共振报告'), false, '不应把当前会话刚说的话重复注入进认知摘要')

      // 第 2 轮同主题再问：同一条 timeline/认知项不应再次刷屏注入
      const r2 = await fire(2, '再确认一下华山医院核磁共振的情况')
      const txt2 = r2.messages.length > 1 ? r2.messages[1]!.content[0]!.text : ''
      assert.equal(txt2.includes('核磁共振扫描'), false, '同一会话内已注入过的认知条目第 2 轮不应重复刷屏')
    } finally {
      inj.dispose()
    }
  } finally {
    cleanup()
  }
})

test('2B-3 createMemoryRecallSignal 过滤格式控制类短指令，不写“想起旧事：用一句话回答”', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prts-p2b-emo-'))
  const emotion = EmotionStore.open(join(dir, 'emotion.sqlite'))
  try {
    const onHits = createMemoryRecallSignal({ emotion })
    onHits(
      [
        { id: 'fact-noise-1', kind: 'fact', text: '博士 偏好 用一句话回答', score: 1, sessionId: 's1' } as never,
        { id: 'fact-noise-2', kind: 'fact', text: '博士 偏好 一个字', score: 1, sessionId: 's1' } as never,
        { id: 'fact-noise-3', kind: 'fact', text: '博士 偏好 只读，不要修改任何文件', score: 1, sessionId: 's1' } as never,
      ],
      { sessionId: 's2', nowMs: 1_796_200_000_000 },
    )
    assert.equal(emotion.get(), undefined, '输出格式控制类噪声规则不应触发想起旧事情绪')

    onHits(
      [{ id: 'fact-real-1', kind: 'fact', text: '博士 使用 OpticStudio 进行光学系统公差分析', score: 1, sessionId: 's1' } as never],
      { sessionId: 's2', nowMs: 1_796_200_100_000 },
    )
    assert.equal(emotion.get()?.label, '想起', '真实长期事实仍应正常触发想起情绪')
  } finally {
    emotion.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('2C 多步助手回复入库清洗：最后一步有实质正文时丢弃前导碎念，否则双换行分段', async () => {
  assert.equal(
    finalizeAssistantTurnText([
      '先看看镜头库结构：',
      '路径转义问题，写脚本测试：',
      '已验证全部 12 个模块，其中连接、镜头加载、优化器与公差分析均已通过，结果保存在 C:\\prts-workspace\\report.md。',
    ]),
    '已验证全部 12 个模块，其中连接、镜头加载、优化器与公差分析均已通过，结果保存在 C:\\prts-workspace\\report.md。',
  )

  assert.equal(
    finalizeAssistantTurnText([
      '第一步发现目录存在。',
      '第二步确认测试通过。',
      '完成。',
    ]),
    '第一步发现目录存在。\n\n第二步确认测试通过。\n\n完成。',
  )

  // 集成验证 attachMemoryTurnCapture 通过 start 帧分槽
  const { store, cleanup } = openTempMemory('prts-p2c-cap-')
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const disposables = new DisposeRegistry()
  try {
    attachMemoryTurnCapture({
      memory: store,
      events: {
        on(name, fn) {
          const list = listeners.get(name) ?? []
          list.push(fn)
          listeners.set(name, list)
          return () => {}
        },
      },
      silenceBudget: { recordOwnerActivity() {} } as never,
      isSyntheticMemorySession: () => false,
      disposables,
    })
    const emit = (name: string, payload: unknown) => {
      for (const fn of listeners.get(name) ?? []) fn(payload)
    }
    const agent = { session: { id: 's-multi' } }
    emit('agent/assistant-stream', { agent, frame: { type: 'start' } })
    emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: '先看目录：' } } })
    emit('agent/assistant-stream', { agent, frame: { type: 'start' } })
    emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: '再跑测试：' } } })
    emit('agent/assistant-stream', { agent, frame: { type: 'start' } })
    emit('agent/assistant-stream', {
      agent,
      frame: {
        type: 'chunk',
        chunk: { type: 'text-delta', text: '所有功能测试均已通过，详见工作区报告文件 C:\\prts-workspace\\summary.md。' },
      },
    })
    emit('agent/turn-stopping', { agent, turn: 1 })

    const turns = store.recentTurns({ limit: 5 })
    assert.equal(turns.length, 1)
    assert.equal(
      turns[0]!.text,
      '所有功能测试均已通过，详见工作区报告文件 C:\\prts-workspace\\summary.md。',
    )
  } finally {
    await disposables.dispose()
    cleanup()
  }
})

test('2D buildFactPrompt 涵盖工具链/目录路径/架构决策且 parseFacts 正常解析', () => {
  const prompt = buildFactPrompt([{ index: 0, speaker: 'user', text: '我用 Blender 做三维建模，数据目录在 D:\\datasets' }])
  assert.match(prompt, /工具链|专业软件|目录路径/)
  assert.match(prompt, /不要抽取单次排错|临时报错/)
  const parsed = parseFacts(
    JSON.stringify([
      { subject: '博士', predicate: '使用', object: 'Blender', slot: '建模软件', source_index: 0 },
    ]),
  )
  assert.equal(parsed.facts.length, 1)
  assert.equal(parsed.facts[0]?.slot, '建模软件')

  // 文档文件路径（如 .pdf 教材）不得写入软件/工具链槽位，保留事实但清空 slot 防止污染世界模型
  const pdfMisclassified = parseFacts(
    JSON.stringify([
      {
        subject: '博士',
        predicate: '学习',
        object: 'C:\\Users\\Administrator\\Desktop\\zemax文件夹\\Zemax书籍\\应用光学（第三版）张以谟.pdf',
        slot: '光学设计软件',
        source_index: 0,
      },
      {
        subject: '博士',
        predicate: '使用',
        object: 'OpticStudio 26.0.1.27',
        slot: '光学设计软件',
        source_index: 1,
      },
    ]),
  )
  assert.equal(pdfMisclassified.facts.length, 2)
  assert.equal(pdfMisclassified.facts[0]?.slot, '', 'PDF 文件路径不得占据「光学设计软件」槽位')
  assert.equal(pdfMisclassified.facts[1]?.slot, '光学设计软件', '真实软件名正常保留槽位')
})

test('2B-4 compileTimeline 长中文句兜底不按 8 字硬切出残词实体键', () => {
  const { store, cleanup } = openTempMemory('prts-p2b-cjk-anchor-')
  try {
    store.recordTurn({
      actor: 'system',
      sessionId: 's-cjk-long',
      turnIndex: 0,
      speaker: 'user',
      text: '你用镜头库里的一个镜头测试zemax插件的全部功能',
      occurredAtMs: 1_796_221_259_598,
    })
    store.compileTimeline({ nowMs: 1_796_221_300_000 })
    const evs = store.queryTimeline({ text: '镜头库 镜头测试', limit: 10 })
    const keys = evs.map((e) => e.entityKey)
    assert.ok(keys.includes('镜头库'), `期望抽出自然短语「镜头库」，实际: ${JSON.stringify(keys)}`)
    assert.equal(keys.includes('你用镜头库里的一'), false, '不应出现 8 字硬切残词')
    assert.equal(keys.includes('个镜头测试'), false, '不应出现 8 字硬切残词')
  } finally {
    cleanup()
  }
})

test('2D-2 MemoryStore.forget 支持清理 compact-* 前缀的压缩摘要', () => {
  const { store, cleanup } = openTempMemory('prts-p2d-forget-compact-')
  try {
    const id = store.putSummary({
      summaryId: 'compact-test-001',
      subjectKind: 'compaction',
      subjectId: 's-compact',
      text: 'Let me run it:',
      sourceTurnIds: [],
    })
    const plan = store.planForget([id])
    assert.deepEqual(plan.summaries, [id])
    const res = store.forget([id], 'owner')
    assert.equal(res.ok, true)
    assert.equal(store.countSummaries(), 0)
    assert.equal(store.verifyChain().ok, true)
  } finally {
    cleanup()
  }
})

test('2D-3 工程类多值槽（软件/目录/工具链）共存不覆盖、不触发世界模型高频震荡误报', () => {
  const { store, cleanup } = openTempMemory('prts-p2d-ws-additive-')
  try {
    const baseMs = 1_796_220_000_000
    for (const [i, val] of ['Zemax', 'ZOS-API', 'OpticStudio 26.0.1.27'].entries()) {
      store.assertFact({
        actor: 'system',
        subject: '博士',
        predicate: '使用',
        slot: '光学设计软件',
        object: val,
        provenance: 'inferred',
        confirmationBasis: 'model-inferred',
        validFromMs: baseMs + i * 1000,
      })
    }
    for (const [i, dir] of ['C:\\prts-workspace\\zemax_control\\', 'C:\\Users\\Administrator\\Desktop\\zemax文件夹'].entries()) {
      store.assertFact({
        actor: 'system',
        subject: '博士',
        predicate: '拥有',
        slot: '实验数据目录',
        object: dir,
        provenance: 'inferred',
        confirmationBasis: 'model-inferred',
        validFromMs: baseMs + i * 1000,
      })
    }
    store.compileWorldModel({ nowMs: baseMs + 10_000 })
    const active = store.listWorldStates({ includeRetired: false })
    const sw = active.filter((s) => s.slotKey === '光学设计软件')
    const dirs = active.filter((s) => s.slotKey === '实验数据目录')
    assert.equal(sw.length, 3, '软件类槽应多值共存而非互相退役')
    assert.equal(dirs.length, 2, '目录类槽应多值共存而非互相退役')

    const report = evaluateClosureHealth({
      now: () => baseMs + 20_000,
      worldStates: () => store.listWorldStates({ includeRetired: true }),
    })
    assert.equal(
      report.alerts.some((a) => a.metric === 'world-model-conflict'),
      false,
      `工程多值槽不应触发世界模型震荡告警，实际: ${JSON.stringify(report.alerts)}`,
    )
  } finally {
    cleanup()
  }
})
