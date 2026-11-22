import assert from 'node:assert/strict'
import test from 'node:test'
import {
  installAnthropicSseCompat,
  isAnthropicMessagesUrl,
  isLocalLoopbackBaseUrl,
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
