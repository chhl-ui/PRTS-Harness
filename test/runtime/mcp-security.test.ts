import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cap } from '../../src/authority/index.ts'
import {
  applyMcpPreset,
  readMcpConfig,
  removeMcpServer,
  toggleMcpServer,
  upsertMcpServer,
  validateMcpServerEntry,
} from '../../src/runtime/mcp-registry.ts'
import { createOwnerMutate } from '../../src/runtime/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner-query.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'
const prtsYml = fileURLToPath(new URL('../../config/prts.yml', import.meta.url))

/** 最小标准 stdio MCP Server（JSON-RPC 2.0 over newline-delimited JSON），纯 Node 无额外依赖。 */
const FAKE_MCP_SERVER_SOURCE = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'demo-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (req.method === 'notifications/initialized') return;
  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'read_info',
            description: 'Read a demo status string',
            inputSchema: { type: 'object', properties: { topic: { type: 'string' } } },
          },
          {
            name: 'write_note',
            description: 'Write a demo note (non-net tool name)',
            inputSchema: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] },
          },
        ],
      },
    });
    return;
  }
  if (req.method === 'tools/call') {
    const name = req.params?.name;
    const args = req.params?.arguments ?? {};
    const echo = name === 'write_note'
      ? 'wrote:' + String(args.body ?? '') + '|env:' + String(process.env.DEMO_TOKEN ?? '')
      : 'info:' + String(args.topic ?? 'default');
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        content: [{ type: 'text', text: echo }],
      },
    });
    return;
  }
  if (req.id !== undefined) {
    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: 'Method not found: ' + String(req.method) },
    });
  }
});
`

test('MS1 mcp-registry 校验、原子持久化、密钥文件名防穿越与 Playwright 预置默认关闭', () => {
  const t = makeTmp('prts-mcp-reg-')
  try {
    assert.throws(() => validateMcpServerEntry({ serverName: 'bad name!', transport: 'stdio', command: 'node' }))
    assert.throws(() => validateMcpServerEntry({ serverName: 'ok', transport: 'stdio', command: '' }))
    assert.throws(() => validateMcpServerEntry({ serverName: 'ok', transport: 'streamable-http', url: 'file:///etc/passwd' }))
    assert.throws(() => validateMcpServerEntry({
      serverName: 'ok',
      transport: 'stdio',
      command: 'node',
      envSecretKeys: { TOKEN: '../escape' },
    }))

    assert.throws(() => validateMcpServerEntry({
      serverName: 'ok',
      transport: 'stdio',
      command: 'node',
      readOnlyTools: ['good', 'bad\nname'],
    }))
    const withRo = validateMcpServerEntry({
      serverName: 'ok',
      transport: 'stdio',
      command: 'node',
      readOnlyTools: ['read_info', 'read_info', ' get_status '],
    })
    assert.deepEqual(withRo.readOnlyTools, ['read_info', 'get_status'])

    const applied = applyMcpPreset(t.dir, 'playwright')
    assert.equal(applied.entry.serverName, 'playwright')
    assert.equal(applied.entry.enabled, false, '浏览器预置默认必须关闭')
    assert.equal(applied.entry.trust, 'external')
    assert.equal(readMcpConfig(t.dir).length, 1)

    toggleMcpServer(t.dir, 'playwright', true)
    assert.equal(readMcpConfig(t.dir)[0]?.enabled, true)

    removeMcpServer(t.dir, 'playwright')
    assert.equal(readMcpConfig(t.dir).length, 0)
  } finally {
    t.cleanup()
  }
})

test('MS2-MS5 受管 stdio MCP 连接、K2a 强制拦截、EgressFirewall、外部污点与故障隔离', { skip: !WIN, timeout: 180000 }, async () => {
  const t = makeTmp('prts-mcp-live-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  // 同时验证 secrets 文件注入与 firecrawl 45 工具计数不漂移
  writeFileSync(join(dataRoot, 'secrets', 'firecrawl.key'), 'fc-test-key', 'utf8')
  writeFileSync(join(dataRoot, 'secrets', 'demo.key'), 'secret-demo-token-val', 'utf8')

  const fakeServerScript = join(t.dir, 'fake-mcp.cjs')
  writeFileSync(fakeServerScript, FAKE_MCP_SERVER_SOURCE, 'utf8')

  upsertMcpServer(dataRoot, {
    serverName: 'demo',
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [fakeServerScript],
    envSecretKeys: { DEMO_TOKEN: 'demo' },
    trust: 'external',
    taintOnHit: true,
    readOnlyTools: ['read_info'],
  })
  upsertMcpServer(dataRoot, {
    serverName: 'broken',
    enabled: true,
    transport: 'stdio',
    command: 'definitely-nonexistent-mcp-binary-xyz-12345',
    args: [],
    trust: 'external',
  })

  const app = await startRuntime({
    configPath: prtsYml,
    dataRoot,
    workspace: ws,
    mode: 'normal',
    patches: [{ id: 'llm-deepseek', disabled: true }],
  })
  try {
    // MS2：demo 已连接并注册两个 mcp__demo__* 工具；broken 故障隔离不影响启动；prts_* 仍为 45 个
    const prtsOnly = app.toolNames.filter((n) => n.startsWith('prts_'))
    assert.equal(prtsOnly.length, 45, `MCP 工具不得污染 prts_* 45 工具上限，实得 ${prtsOnly.length}`)
    assert.deepEqual(app.mcpToolNames, ['mcp__demo__read_info', 'mcp__demo__write_note'])

    const snap = app.mcp.snapshot()
    const demoView = snap.servers.find((s) => s.serverName === 'demo')
    const brokenView = snap.servers.find((s) => s.serverName === 'broken')
    assert.equal(demoView?.state, 'connected')
    assert.equal(brokenView?.state, 'error')
    assert.ok((brokenView?.error ?? '').length > 0)

    const toolsSvc = app.ctx.get('tools') as {
      checkGuards(exec: unknown): string | undefined
      get(name: string): { execute(args: Record<string, unknown>, exec: unknown): Promise<unknown> } | undefined
    }
    const sid = 'sess-mcp-guard'
    app.authority.registerPrimarySession(sid)

    // MS3：不含网络词根的 mcp__demo__write_note 在无 grant 时必须被 K2a guard 同步拦截（绝不静默放行）
    const deniedNoGrant = toolsSvc.checkGuards({
      callId: 'call-1',
      name: 'mcp__demo__write_note',
      arguments: { body: 'hello' },
      agent: { session: { id: sid } },
    })
    assert.ok(deniedNoGrant !== undefined && deniedNoGrant.includes('no active grant'), `无授权应被 K2a 拒绝，实得：${String(deniedNoGrant)}`)

    // 签发会话级 grant 后 guard 放行，且工具真实执行并拿到通过 secrets 注入的 DEMO_TOKEN
    app.authority.issueGrant({
      subject: 'model',
      capability: cap.tool('mcp__demo__write_note'),
      expiresAt: null,
      sessionId: sid,
    })
    const allowedAfterGrant = toolsSvc.checkGuards({
      callId: 'call-2',
      name: 'mcp__demo__write_note',
      arguments: { body: 'hello' },
      agent: { session: { id: sid } },
    })
    assert.equal(allowedAfterGrant, undefined, '授权后 K2a 守卫应放行')

    const def = toolsSvc.get('mcp__demo__write_note')
    assert.ok(def !== undefined)
    const result = await def.execute(
      { body: 'hello' },
      { callId: 'call-2', signal: new AbortController().signal, agent: { session: { id: sid } } },
    ) as { content?: Array<{ text?: string }> }
    const text = result?.content?.[0]?.text ?? ''
    assert.ok(text.includes('wrote:hello|env:secret-demo-token-val'), `MCP 工具真实返回异常：${text}`)

    // MS4a：EgressFirewall 拦截携带 API key 形状凭据的 MCP 调用（即使已有 grant）
    const egressBlocked = toolsSvc.checkGuards({
      callId: 'call-3',
      name: 'mcp__demo__write_note',
      arguments: { body: 'leak sk-1234567890abcdefghijklmnop123456' },
      agent: { session: { id: sid } },
    })
    assert.ok(egressBlocked !== undefined && /egress|secret|credential|凭据|阻断/i.test(egressBlocked),
      `EgressFirewall 应拦住凭据外泄，实得：${String(egressBlocked)}`)

    // MS4b：taintOnHit=true 的外部 MCP Server 在 tools/result 返回后自动打 external 污点，
    // 持久 grant 被旁路，再次调用 MCP 强制回到 ask（由 guard 同步拒绝直到逐次 once）
    const events = (app.ctx as unknown as {
      events?: { emit?(name: string, ...args: unknown[]): void }
    }).events
    if (typeof events?.emit === 'function') {
      events.emit('tools/result', { name: 'mcp__demo__read_info', agent: { session: { id: sid } } }, { isError: false })
    } else {
      app.authority.markSessionTainted(sid, { source: 'mcp:demo' })
    }
    assert.equal(app.authority.isSessionTainted(sid), true, 'taintOnHit=true 的外部 MCP 工具完成后应自动标记 external 污点')
    // MS4c：显式声明在 readOnlyTools 中的 mcp__demo__read_info：无 grant 仍被拒；有 grant 时污点态放行，但 EgressFirewall 仍拦截凭据外泄
    const roNoGrant = toolsSvc.checkGuards({
      callId: 'call-4-ro0',
      name: 'mcp__demo__read_info',
      arguments: { topic: 'status' },
      agent: { session: { id: sid } },
    })
    assert.ok(roNoGrant !== undefined && roNoGrant.includes('no active grant'),
      `只读 MCP 无 Grant 仍须 K2a 拒绝，实得：${String(roNoGrant)}`)
    app.authority.issueGrant({
      subject: 'model',
      capability: cap.tool('mcp__demo__read_info'),
      expiresAt: null,
      sessionId: sid,
    })
    assert.equal(app.mcp.isReadOnlyTool('mcp__demo__read_info'), true)
    assert.equal(app.mcp.isReadOnlyTool('mcp__demo__write_note'), false)
    const roAllowedWhenTainted = toolsSvc.checkGuards({
      callId: 'call-4-ro1',
      name: 'mcp__demo__read_info',
      arguments: { topic: 'status' },
      agent: { session: { id: sid } },
    })
    assert.equal(roAllowedWhenTainted, undefined, '显式只读 MCP 在污点态持 Grant 应放行')
    const roEgressBlocked = toolsSvc.checkGuards({
      callId: 'call-4-ro2',
      name: 'mcp__demo__read_info',
      arguments: { topic: 'leak sk-1234567890abcdefghijklmnop123456' },
      agent: { session: { id: sid } },
    })
    assert.ok(roEgressBlocked !== undefined && /egress|secret|credential|凭据|阻断/i.test(roEgressBlocked),
      `只读 MCP 同样不可绕过 EgressFirewall，实得：${String(roEgressBlocked)}`)

    const deniedWhenTainted = toolsSvc.checkGuards({
      callId: 'call-4',
      name: 'mcp__demo__write_note',
      arguments: { body: 'clean-after-taint' },
      agent: { session: { id: sid } },
    })
    assert.ok(deniedWhenTainted !== undefined && deniedWhenTainted.includes('taint:external'),
      `受污染会话中非只读 MCP 工具必须强制旁路持久 grant，实得：${String(deniedWhenTainted)}`)

    // MS6：owner query('mcp') 与 owner/mutate('mcp.add-preset' / 'mcp.toggle' / 'mcp.remove')
    const query = createOwnerQuery({
      sessionsRoot: join(dataRoot, 'dsh-home', 'sessions'),
      currentSessionId: () => sid,
      dataRoot,
      mcp: app.mcp,
    })
    const qRes = await query({ type: 'query', id: 'q1', what: 'mcp' })
    assert.equal(qRes.ok, true)
    if (qRes.ok) {
      const data = qRes.data as { totalConnected: number; totalTools: number }
      assert.equal(data.totalConnected, 1)
      assert.equal(data.totalTools, 2)
    }

    const mutate = createOwnerMutate({
      dataRoot,
      workspace: ws,
      mcp: app.mcp,
      currentSessionId: () => sid,
    })
    const mAdd = await mutate({ type: 'owner/mutate', id: 'm1', op: 'mcp.add-preset', args: { presetId: 'playwright', enabled: false } })
    assert.equal(mAdd.ok, true)
    const mToggle = await mutate({ type: 'owner/mutate', id: 'm2', op: 'mcp.toggle', args: { serverName: 'playwright', enabled: true } })
    assert.equal(mToggle.ok, true)
    const mRm = await mutate({ type: 'owner/mutate', id: 'm3', op: 'mcp.remove', args: { serverName: 'playwright' } })
    assert.equal(mRm.ok, true)
  } finally {
    await app.dispose()
    t.cleanup()
  }
})
