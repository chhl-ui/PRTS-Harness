/**
 * Phase 1C：本地推理模型压缩（Compaction）护栏单元测试。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  attachCompactionGuard,
  validateCompactionSummary,
} from '../../src/runtime/compaction-guard.ts'

async function collect(iter: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = []
  for await (const c of iter) out.push(c)
  return out
}

async function* streamOf(chunks: readonly unknown[]): AsyncGenerator<unknown> {
  for (const c of chunks) yield c
}

test('1C-1 purpose=compaction 走本地路由时剥离 tools/toolChoice 并追加禁工具约束；非 compaction 不受影响', async () => {
  type Handler = (opts: unknown, next: () => unknown) => unknown
  let handler: Handler | undefined
  const seenOptions: Array<Record<string, unknown>> = []

  const fakeLlm = {
    stream(opts: unknown) {
      const rec = opts as Record<string, unknown>
      if (handler !== undefined) {
        return handler(rec, () => {
          seenOptions.push(rec)
          return streamOf([
            {
              type: 'text-delta',
              index: 0,
              text: '## 当前目标\n完成 C:\\zemax 下 OpticStudio 插件初始化与系统生命周期封装。\n## 已完成进展\n已核实全部 DLL 依赖路径并补齐关闭句柄的幂等保护，相关单元测试全部通过。\n## 下一步\n执行端到端集成验收并整理结果报告。',
            },
            { type: 'finish', reason: { kind: 'stop' } },
          ])
        })
      }
      seenOptions.push(rec)
      return streamOf([{ type: 'finish', reason: { kind: 'stop' } }])
    },
  }

  const guard = attachCompactionGuard(
    {
      on(name, fn) {
        if (name === 'llm/stream') handler = fn
        return () => {}
      },
      get: (k) => (k === 'llm' ? fakeLlm : undefined),
    },
    { isLocalRequest: (opts) => (opts as { provider?: string }).provider === 'local-provider' },
  )

  try {
    // 1. 本地 compaction：应剥离 tools & toolChoice，保留 toolHistory，并强制关闭 reasoningEffort（即使原请求带 high）
    const compactOpts = {
      provider: 'local-provider',
      model: 'sage-a1.5-q8',
      purpose: 'compaction',
      reasoningEffort: 'high',
      tools: [{ name: 'pwsh' }, { name: 'write' }],
      toolChoice: 'auto',
      toolHistory: ['pwsh'],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'ans 1' }] },
        { role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
        Object.freeze({ role: 'user', content: Object.freeze([{ type: 'text', text: 'Summarize this conversation.' }]) }),
      ],
    }
    const chunks = await collect(fakeLlm.stream(compactOpts) as AsyncIterable<unknown>)
    assert.equal(seenOptions.length, 1)
    assert.equal(seenOptions[0]!.tools, undefined, '本地 compaction 必须剥离 tools')
    assert.equal(seenOptions[0]!.toolChoice, undefined, '本地 compaction 必须剥离 toolChoice')
    assert.equal(seenOptions[0]!.reasoningEffort, 'off', '本地 compaction 默认关闭高深度思考')
    assert.deepEqual(seenOptions[0]!.toolHistory, ['pwsh'], '应保留 toolHistory 供历史消息序列化')
    const msgs = seenOptions[0]!.messages as Array<{ content: Array<{ text: string }> }>
    const lastText = msgs[msgs.length - 1]!.content.map((b) => b.text).join('\n')
    assert.match(lastText, /无可用工具|严禁尝试调用任何工具/)
    const lastFinish = chunks[chunks.length - 1] as { type: string; reason: { kind: string } }
    assert.equal(lastFinish.reason.kind, 'stop')

    // 2. 云端 compaction：保留 tools（避免破坏云端 prefix cache）
    const cloudOpts = { ...compactOpts, provider: 'deepseek-cloud' }
    await collect(fakeLlm.stream(cloudOpts) as AsyncIterable<unknown>)
    assert.equal(seenOptions.length, 2)
    assert.equal((seenOptions[1]!.tools as unknown[]).length, 2, '云端 compaction 保留 tools')

    // 3. 普通对话（非 compaction）：完全透传，tools 不被移除
    const chatOpts = { ...compactOpts, purpose: 'chat' }
    await collect(fakeLlm.stream(chatOpts) as AsyncIterable<unknown>)
    assert.equal(seenOptions.length, 3)
    assert.equal((seenOptions[2]!.tools as unknown[]).length, 2, '非 compaction 请求不受影响')
  } finally {
    guard.dispose()
  }
})

test('1C-2 质量门禁：拦截 reasoning + tool-call 或 1 句话工具前导语，转为 error finish chunk', async () => {
  type Handler = (opts: unknown, next: () => unknown) => unknown
  let handler: Handler | undefined
  let nextStream: unknown[] = []

  const fakeLlm = {
    stream(opts: unknown) {
      return handler!(opts, () => streamOf(nextStream))
    },
  }
  const guard = attachCompactionGuard(
    {
      on(name, fn) {
        if (name === 'llm/stream') handler = fn
        return () => {}
      },
      get: (k) => (k === 'llm' ? fakeLlm : undefined),
    },
    { isLocalRequest: () => true },
  )

  const baseOpts = {
    provider: 'local',
    model: 'sage',
    purpose: 'compaction',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '1' }] },
      { role: 'assistant', content: [{ type: 'text', text: '2' }] },
      { role: 'user', content: [{ type: 'text', text: '3' }] },
      { role: 'user', content: [{ type: 'text', text: 'Summarize' }] },
    ],
  }

  try {
    // 场景 A：仅 reasoning + tool-call-delta
    nextStream = [
      { type: 'reasoning-delta', index: 0, text: 'I should run a command first' },
      { type: 'tool-call-delta', index: 1, id: 'c1', name: 'pwsh', argumentsDelta: '{"command":"ls"}' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
    const outA = await collect(fakeLlm.stream(baseOpts) as AsyncIterable<unknown>)
    const finA = outA[outA.length - 1] as { type: string; reason: { kind: string; failure?: { code?: string } } }
    assert.equal(finA.type, 'finish')
    assert.equal(finA.reason.kind, 'error')
    assert.equal(finA.reason.failure?.code, 'COMPACTION_DEGENERATE_SUMMARY')

    // 场景 B：昨晚真实踩坑的 1 句话工具前导语 ("Let me run it:")
    nextStream = [
      { type: 'text-delta', index: 0, text: 'The last error was version missing. Let me run it:' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    const outB = await collect(fakeLlm.stream(baseOpts) as AsyncIterable<unknown>)
    const finB = outB[outB.length - 1] as { type: string; reason: { kind: string; failure?: { code?: string } } }
    assert.equal(finB.reason.kind, 'error')
    assert.equal(finB.reason.failure?.code, 'COMPACTION_DEGENERATE_SUMMARY')

    // 场景 C：中文工具前导语（昨晚另一条真实踩坑）
    nextStream = [
      { type: 'text-delta', index: 0, text: '`IZOSAPI_Application` 没有 `Version` 属性，用反射获取：' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    const outC = await collect(fakeLlm.stream(baseOpts) as AsyncIterable<unknown>)
    const finC = outC[outC.length - 1] as { type: string; reason: { kind: string; failure?: { code?: string } } }
    assert.equal(finC.reason.kind, 'error')
    assert.equal(finC.reason.failure?.code, 'COMPACTION_DEGENERATE_SUMMARY')

    // 场景 D：正常多段结构化摘要（≥ 80 字，无工具调用）→ 放行
    const goodSummary = [
      '## 当前目标',
      '完成 C:\\zemax 下 Zemax OpticStudio 插件连接、版本探测与光学系统生命周期验证。',
      '## 已完成进展',
      '- 已通过 pythonnet 成功加载 ZOSAPI_Interfaces.dll 并建立独立模式连接；',
      '- 已验证系统创建、保存与关闭接口，修正了重复关闭句柄导致的异常。',
      '## 下一步',
      '- 运行端到端全功能测试套件并输出测试报告。',
    ].join('\n')
    nextStream = [
      { type: 'text-delta', index: 0, text: goodSummary },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    const outD = await collect(fakeLlm.stream(baseOpts) as AsyncIterable<unknown>)
    const finD = outD[outD.length - 1] as { type: string; reason: { kind: string } }
    assert.equal(finD.reason.kind, 'stop')
  } finally {
    guard.dispose()
  }
})

test('1C-3 validateCompactionSummary 边界检查', () => {
  assert.equal(validateCompactionSummary('', { hasToolCall: false, messageCount: 6 }).ok, false)
  assert.equal(validateCompactionSummary('太短了', { hasToolCall: false, messageCount: 6 }).ok, false)
  assert.equal(
    validateCompactionSummary('这是一段很长但伴随工具调用的文本'.repeat(10), { hasToolCall: true, messageCount: 6 }).ok,
    false,
  )
  // 极短会话（<4条消息）且无工具前导语允许较短摘要
  assert.equal(
    validateCompactionSummary('用户询问了 Zemax 安装路径并确认位于 C:\\Program Files\\OpticStudio。', { hasToolCall: false, messageCount: 2 }).ok,
    true,
  )
  // 本地剥离 tools 后模型仍以纯文本吐出 <tool_call><function=...> 原始标签：即使 >= 80 字也必须拒写
  const rawXmlToolCall = [
    '第三章内容很长。让我直接跳转到章节末尾，了解完整结构。',
    '',
    '<tool_call>',
    '<function=pwsh>',
    '<parameter=command>& "C:\\Python314\\python.exe" -c "print(1234567890)"</parameter>',
    '</function>',
    '</tool_call>',
  ].join('\n')
  assert.equal(
    validateCompactionSummary(rawXmlToolCall, { hasToolCall: false, messageCount: 6 }).ok,
    false,
    '纯文本形式的 <tool_call>/<function=...> 必须被质量闸门拦截',
  )
})
