import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyLocalStepPhase,
  installAnthropicSseCompat,
  isAnthropicMessagesUrl,
  isLocalLoopbackBaseUrl,
  normalizeAnthropicRequestBody,
  normalizeAnthropicSseLine,
  normalizeAnthropicSseStream,
} from '../../src/runtime/anthropic-sse-compat.ts'

test('ASC1 normalizeAnthropicSseLine 为缺失 input 的 tool_use 块头补齐空对象，其余行原样不变', () => {
  const missingInput = 'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call_1","name":"read"}}'
  const normalized = normalizeAnthropicSseLine(missingInput)
  assert.ok(normalized.startsWith('data: '))
  assert.deepEqual(JSON.parse(normalized.slice(6)), {
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'tool_use', id: 'call_1', name: 'read', input: {} },
  })

  const alreadyHasInput = 'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call_2","name":"read","input":{"a":1}}}'
  assert.equal(normalizeAnthropicSseLine(alreadyHasInput), alreadyHasInput)

  const textBlock = 'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}'
  assert.equal(normalizeAnthropicSseLine(textBlock), textBlock)

  const thinkingBlock = 'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}'
  assert.equal(normalizeAnthropicSseLine(thinkingBlock), thinkingBlock)

  const badJson = 'data: {"type":"content_block_start","content_block":{"type":"tool_use"'
  assert.equal(normalizeAnthropicSseLine(badJson), badJson)

  const eventLine = 'event: content_block_start'
  assert.equal(normalizeAnthropicSseLine(eventLine), eventLine)
  assert.equal(normalizeAnthropicSseLine(''), '')
})

test('ASC2 normalizeAnthropicSseStream 跨 chunk 边界与多字节 UTF-8 不断裂且不丢尾部', async () => {
  const payload =
    'event: content_block_start\r\n'
    + 'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"中文测试"}}\r\n'
    + '\r\n'
    + 'event: content_block_start\n'
    + 'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"read"}}\n'
    + '\n'
    + 'data: {"type":"message_stop"}'

  const bytes = new TextEncoder().encode(payload)
  // Cut into 3-byte chunks to split both multi-byte Chinese UTF-8 characters and \r\n boundaries.
  const chunks: Uint8Array[] = []
  for (let i = 0; i < bytes.length; i += 3) {
    chunks.push(bytes.subarray(i, i + 3))
  }

  const src = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c)
      controller.close()
    },
  })

  const outText = await new Response(normalizeAnthropicSseStream(src)).text()
  const expected =
    'event: content_block_start\r\n'
    + 'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"中文测试"}}\r\n'
    + '\r\n'
    + 'event: content_block_start\n'
    + 'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"read","input":{}}}\n'
    + '\n'
    + 'data: {"type":"message_stop"}'
  assert.equal(outText, expected)
})

test('ASC3 installAnthropicSseCompat 仅拦截本地回环 SSE 并支持重叠安装的引用计数卸载', async () => {
  assert.equal(isLocalLoopbackBaseUrl(undefined), false)
  assert.equal(isLocalLoopbackBaseUrl(''), false)
  assert.equal(isLocalLoopbackBaseUrl('https://api.deepseek.com/anthropic'), false)
  assert.equal(isLocalLoopbackBaseUrl('http://127.0.0.1:18080'), true)
  assert.equal(isLocalLoopbackBaseUrl('http://localhost:8080/v1'), true)
  assert.equal(isLocalLoopbackBaseUrl('http://[::1]:18080'), true)

  assert.equal(isAnthropicMessagesUrl('http://127.0.0.1:18080/v1/messages', 'http://127.0.0.1:18080'), true)
  assert.equal(isAnthropicMessagesUrl('http://127.0.0.1:18080/v1/messages', 'http://127.0.0.1:18080/v1'), true)
  assert.equal(isAnthropicMessagesUrl('http://127.0.0.1:18080/v1/chat/completions', 'http://127.0.0.1:18080'), false)

  const rawSse = 'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"x","name":"read"}}\n\n'
  const origFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/models')) {
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(rawSse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    })
  }

  const fakeTarget: { fetch: typeof fetch } = { fetch: origFetch }

  // Remote URL -> no-op, fetch untouched
  const noop = installAnthropicSseCompat('https://api.deepseek.com/anthropic', { fetchTarget: fakeTarget })
  assert.equal(fakeTarget.fetch, origFetch)
  noop()

  // Overlapping installs on two local endpoints
  const dispose1 = installAnthropicSseCompat('http://127.0.0.1:18080', { fetchTarget: fakeTarget })
  assert.notEqual(fakeTarget.fetch, origFetch)
  const dispose2 = installAnthropicSseCompat('http://127.0.0.1:8080/v1', { fetchTarget: fakeTarget })

  // Non-SSE JSON untouched
  const jsonRes = await fakeTarget.fetch('http://127.0.0.1:18080/models')
  assert.equal(await jsonRes.text(), JSON.stringify({ data: [] }))

  // Remote endpoint not matched -> raw untouched
  const remoteRes = await fakeTarget.fetch('https://api.deepseek.com/anthropic/v1/messages')
  assert.equal(await remoteRes.text(), rawSse)

  // First local SSE intercepted
  const sseRes1 = await fakeTarget.fetch('http://127.0.0.1:18080/v1/messages')
  const sseBody1 = await sseRes1.text()
  assert.deepEqual(JSON.parse(sseBody1.trim().slice(6)), {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'tool_use', id: 'x', name: 'read', input: {} },
  })

  // Dispose first (idempotent); second still active
  dispose1()
  dispose1()
  assert.notEqual(fakeTarget.fetch, origFetch)

  const sseRes2 = await fakeTarget.fetch('http://127.0.0.1:8080/v1/messages')
  const sseBody2 = await sseRes2.text()
  assert.equal(JSON.parse(sseBody2.trim().slice(6)).content_block.input !== undefined, true)

  // Dispose second -> original restored
  dispose2()
  assert.equal(fakeTarget.fetch, origFetch)
})

test('ASC4 normalizeAnthropicRequestBody 按 effort 补齐 thinking.budget_tokens 并安全 clamp', () => {
  const makeReq = (effort: string, maxTokens = 16384) => JSON.stringify({
    model: 'sage-a1.5-q4',
    max_tokens: maxTokens,
    thinking: { type: 'enabled' },
    output_config: { effort },
    messages: [],
  })

  assert.equal(JSON.parse(normalizeAnthropicRequestBody(makeReq('low'), {})).thinking.budget_tokens, 384)
  assert.equal(JSON.parse(normalizeAnthropicRequestBody(makeReq('high'), {})).thinking.budget_tokens, 1024)
  assert.equal(JSON.parse(normalizeAnthropicRequestBody(makeReq('max'), {})).thinking.budget_tokens, 3072)

  // max_tokens 较小时 clamp 保留至少 256 给回答/工具调用
  assert.equal(JSON.parse(normalizeAnthropicRequestBody(makeReq('max', 1024), {})).thinking.budget_tokens, 768)
  assert.equal(JSON.parse(normalizeAnthropicRequestBody(makeReq('high', 256), {})).thinking.budget_tokens, 128)

  // 环境变量覆盖与关闭
  assert.equal(
    JSON.parse(normalizeAnthropicRequestBody(makeReq('high'), { PRTS_LOCAL_THINKING_BUDGET: '900' })).thinking.budget_tokens,
    900,
  )
  assert.equal(
    JSON.parse(normalizeAnthropicRequestBody(makeReq('high'), { PRTS_LOCAL_THINKING_BUDGET: 'off' })).thinking.budget_tokens,
    undefined,
  )

  // 已有 budget_tokens 或非 JSON 原样保留
  const preset = JSON.stringify({ thinking: { type: 'enabled', budget_tokens: 777 }, output_config: { effort: 'low' } })
  assert.equal(JSON.parse(normalizeAnthropicRequestBody(preset, {})).thinking.budget_tokens, 777)
  assert.equal(normalizeAnthropicRequestBody('{not-json', {}), '{not-json')
})

test('ASC5 installAnthropicSseCompat 仅改写本地回环 /v1/messages 请求体', async () => {
  const seenBodies: Array<{ url: string; body: string }> = []
  const origFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    seenBodies.push({ url, body: String(init?.body ?? '') })
    return new Response('data: {"type":"message_stop"}\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }
  const fakeTarget: { fetch: typeof fetch } = { fetch: origFetch }
  const dispose = installAnthropicSseCompat('http://127.0.0.1:18080', { fetchTarget: fakeTarget })
  try {
    const payload = JSON.stringify({
      model: 'sage-a1.5-q4',
      max_tokens: 4096,
      thinking: { type: 'enabled' },
      output_config: { effort: 'high' },
    })
    await fakeTarget.fetch('http://127.0.0.1:18080/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
      body: payload,
    })
    await fakeTarget.fetch('https://api.deepseek.com/anthropic/v1/messages', {
      method: 'POST',
      body: payload,
    })
    assert.equal(JSON.parse(seenBodies[0]!.body).thinking.budget_tokens, 1024)
    assert.equal(seenBodies[1]!.body, payload)
  } finally {
    dispose()
  }
})

test('ASC6 classifyLocalStepPhase 与 normalizeAnthropicRequestBody 按步态自适应收紧 thinking budget', () => {
  const wrapReq = (messages: unknown[]) => JSON.stringify({
    model: 'sage-a1.5-q4',
    max_tokens: 16384,
    thinking: { type: 'enabled' },
    output_config: { effort: 'high' },
    messages,
  })

  // 1) verifying 工作台 -> closing (192)
  const verifyingMsgs = [
    { role: 'user', content: [{ type: 'text', text: '[当前任务工作台]\n任务: t1 | 阶段: verifying | 工作区: C:\\ws' }] },
  ]
  assert.equal(classifyLocalStepPhase(verifyingMsgs), 'closing')
  assert.equal(JSON.parse(normalizeAnthropicRequestBody(wrapReq(verifyingMsgs), {})).thinking.budget_tokens, 192)

  // 2) prts_task_claim_done 成功 -> closing (192)
  const claimDoneMsgs = [
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'c1', name: 'prts_task_claim_done', input: {} }],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'c1', is_error: false, content: 'ok' }],
    },
  ]
  assert.equal(classifyLocalStepPhase(claimDoneMsgs), 'closing')
  assert.equal(JSON.parse(normalizeAnthropicRequestBody(wrapReq(claimDoneMsgs), {})).thinking.budget_tokens, 192)

  // 3) prts_task_add_evidence 成功 -> evidence-ready (384)
  const evOkMsgs = [
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'e1', name: 'prts_task_add_evidence', input: {} }],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'e1', is_error: false, content: 'ok' }],
    },
  ]
  assert.equal(classifyLocalStepPhase(evOkMsgs), 'evidence-ready')
  assert.equal(JSON.parse(normalizeAnthropicRequestBody(wrapReq(evOkMsgs), {})).thinking.budget_tokens, 384)

  // 4) prts_task_add_evidence 报错 -> default (1024)
  const evErrMsgs = [
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'e2', name: 'prts_task_add_evidence', input: {} }],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'e2', is_error: true, content: 'err' }],
    },
  ]
  assert.equal(classifyLocalStepPhase(evErrMsgs), 'default')
  assert.equal(JSON.parse(normalizeAnthropicRequestBody(wrapReq(evErrMsgs), {})).thinking.budget_tokens, 1024)

  // 5) >=4 轮无错 tool_result -> follow-up (640)；末轮有 is_error -> default (1024)
  const fourTurnMsgs = [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x1', is_error: false, content: 'ok' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x2', is_error: false, content: 'ok' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x3', is_error: false, content: 'ok' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'x4', name: 'pwsh', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x4', is_error: false, content: 'ok' }] },
  ]
  assert.equal(classifyLocalStepPhase(fourTurnMsgs), 'follow-up')
  assert.equal(JSON.parse(normalizeAnthropicRequestBody(wrapReq(fourTurnMsgs), {})).thinking.budget_tokens, 640)

  const fourTurnErrMsgs = [
    ...fourTurnMsgs.slice(0, 4),
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x4', is_error: true, content: 'boom' }] },
  ]
  assert.equal(classifyLocalStepPhase(fourTurnErrMsgs), 'default')
  assert.equal(JSON.parse(normalizeAnthropicRequestBody(wrapReq(fourTurnErrMsgs), {})).thinking.budget_tokens, 1024)

  // 6) 显式环境变量覆盖优先于自适应收紧
  assert.equal(
    JSON.parse(normalizeAnthropicRequestBody(wrapReq(claimDoneMsgs), { PRTS_LOCAL_THINKING_BUDGET: '900' })).thinking.budget_tokens,
    900,
  )
})
