/**
 * K3 生产守护入口（src/cli/chat-supervisor.ts）与 chat-serve 控制管道接线测试（Tier 1）。
 * 不触碰生产数据根 C:\prts-data，全部临时目录均在 os.tmpdir() 下创建并清理。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  buildSupervisorConfig,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  DEFAULT_MAX_RESTARTS,
  DEFAULT_RESTART_WINDOW_MS,
  parseSupervisorEnv,
  SUPERVISOR_ENDPOINT_FILE,
} from '../../src/cli/chat-supervisor.ts'
import { connectControl } from '../../src/stop/runtime-control.ts'
import { encode, lineParser, listenPipe, runtimePipeName } from '../../src/supervisor/protocol.ts'

test('CS1 parseSupervisorEnv 与 buildSupervisorConfig：校验必填 env、默认阈值、覆盖与 K5 opt-in', () => {
  assert.throws(() => parseSupervisorEnv({}), /PRTS_DATA_ROOT/)
  assert.throws(
    () => parseSupervisorEnv({ PRTS_DATA_ROOT: 'C:/tmp/d', PRTS_WORKSPACE: 'C:/tmp/w' }),
    /PRTS_CONFIG/,
  )

  const parsed = parseSupervisorEnv({
    PRTS_DATA_ROOT: 'C:/tmp/d',
    PRTS_WORKSPACE: 'C:/tmp/w',
    PRTS_CONFIG: 'C:/tmp/prts.yml',
  })
  assert.equal(parsed.heartbeatMs, DEFAULT_HEARTBEAT_MS)
  assert.equal(parsed.heartbeatTimeoutMs, DEFAULT_HEARTBEAT_TIMEOUT_MS)
  assert.equal(parsed.maxRestarts, DEFAULT_MAX_RESTARTS)
  assert.equal(parsed.restartWindowMs, DEFAULT_RESTART_WINDOW_MS)
  assert.equal(parsed.integrityManifestPath, undefined)

  const cfg = buildSupervisorConfig(parsed, {
    cwd: 'C:/prts-system',
    ownerPipeShortName: 'serve-test',
    nodePath: 'C:/node/node.exe',
  })
  assert.equal(cfg.ownerPipeName, 'serve-test')
  assert.equal(cfg.runtime.command, 'C:/node/node.exe')
  assert.deepEqual(cfg.runtime.args, ['--disable-warning=ExperimentalWarning', 'src/cli/chat-serve.ts'])
  assert.equal(cfg.integrity, undefined)
  assert.equal(SUPERVISOR_ENDPOINT_FILE, 'supervisor.endpoint')

  const custom = parseSupervisorEnv({
    PRTS_DATA_ROOT: 'C:/tmp/d',
    PRTS_WORKSPACE: 'C:/tmp/w',
    PRTS_CONFIG: 'C:/tmp/prts.yml',
    PRTS_HEARTBEAT_MS: '2000',
    PRTS_HEARTBEAT_TIMEOUT_MS: '12000',
    PRTS_SUPERVISOR_MAX_RESTARTS: '5',
    PRTS_SUPERVISOR_WINDOW_MS: '120000',
    PRTS_INTEGRITY_MANIFEST: 'C:/tmp/manifest.json',
    PRTS_INTEGRITY_INSTALL_ROOT: 'C:/prts-system',
  })
  assert.equal(custom.heartbeatMs, 2000)
  assert.equal(custom.heartbeatTimeoutMs, 12000)
  assert.equal(custom.maxRestarts, 5)
  assert.equal(custom.restartWindowMs, 120000)
  const cfgWithIntegrity = buildSupervisorConfig(custom, {
    cwd: 'C:/prts-system',
    ownerPipeShortName: 'serve-k5',
  })
  assert.equal(cfgWithIntegrity.integrity?.manifestPath, 'C:/tmp/manifest.json')
  assert.equal(cfgWithIntegrity.integrity?.installRoot, 'C:/prts-system')
})

test('CS2 源码红线守卫：chat-serve.ts 中 connectControl 必须严格早于 loadApiKey 与 startRuntime，且裸跑跳过', () => {
  const src = readFileSync(join(process.cwd(), 'src', 'cli', 'chat-serve.ts'), 'utf8')
  const idxConnect = src.indexOf('await connectControl(')
  const idxLoadKey = src.indexOf('loadApiKey(')
  const idxStart = src.indexOf('await startRuntime(')
  assert.ok(idxConnect > 0, 'chat-serve.ts 缺少 connectControl 调用')
  assert.ok(idxLoadKey > idxConnect, 'connectControl 必须早于 loadApiKey（防子进程继承控制令牌）')
  assert.ok(idxStart > idxConnect, 'connectControl 必须早于 startRuntime')
  assert.match(src, /process\.env\.PRTS_CONTROL_PIPE\s*\?/, '无 PRTS_CONTROL_PIPE 时必须跳过以兼容裸跑')
  assert.match(src, /control\?\.close\(\)/, 'finally 中必须关闭控制管道连接')
})

test('CS3 connectControl 端到端握手：读即删 env、hello 认证、S2 停机回包', async () => {
  const pipe = runtimePipeName()
  const token = randomBytes(16).toString('hex')
  const listener = listenPipe(pipe)

  const prevPipe = process.env.PRTS_CONTROL_PIPE
  const prevToken = process.env.PRTS_CONTROL_TOKEN
  const prevHb = process.env.PRTS_HEARTBEAT_MS
  process.env.PRTS_CONTROL_PIPE = pipe
  process.env.PRTS_CONTROL_TOKEN = token
  process.env.PRTS_HEARTBEAT_MS = '0'

  const received: unknown[] = []
  let stopCalledWith: string | undefined

  try {
    const serverSide = listener.nextClient()
    const ctl = await connectControl({
      onStop: async (level) => {
        stopCalledWith = level
        return { level, durationMs: 1, stoppedTasks: [], failures: [] }
      },
    })
    // 读即删：子进程绝不可继承
    assert.equal(process.env.PRTS_CONTROL_PIPE, undefined)
    assert.equal(process.env.PRTS_CONTROL_TOKEN, undefined)

    const sock = await serverSide
    const done = new Promise<void>((resolve) => {
      sock.on('data', lineParser((msg) => {
        received.push(msg)
        const m = msg as { type?: string }
        if (m.type === 'hello') {
          sock.write(encode({ type: 'stop', id: 'req-s2', level: 'S2' }))
        } else if (m.type === 'stopped') {
          resolve()
        }
      }, () => {}))
    })

    await done
    assert.equal(stopCalledWith, 'S2')
    const hello = received.find((m) => (m as { type?: string }).type === 'hello') as { pid?: number; token?: string }
    assert.equal(hello.pid, process.pid)
    assert.equal(hello.token, token)
    const stopped = received.find((m) => (m as { type?: string }).type === 'stopped') as { id?: string }
    assert.equal(stopped.id, 'req-s2')

    ctl.close()
    sock.destroy()
  } finally {
    listener.close()
    if (prevPipe === undefined) delete process.env.PRTS_CONTROL_PIPE
    else process.env.PRTS_CONTROL_PIPE = prevPipe
    if (prevToken === undefined) delete process.env.PRTS_CONTROL_TOKEN
    else process.env.PRTS_CONTROL_TOKEN = prevToken
    if (prevHb === undefined) delete process.env.PRTS_HEARTBEAT_MS
    else process.env.PRTS_HEARTBEAT_MS = prevHb
  }
})
