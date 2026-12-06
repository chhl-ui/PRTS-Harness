/**
 * 本地模型后端自动拉起（生命周期跟随 PRTS）：
 * - 只在「profile 配了启动命令 + 端点不可达 + 没有活着的持有者租约」时派生一次；
 * - 端点已可达绝不重复拉起；
 * - 租约带持有者 pid：持有者进程已死（上一代 PRTS 已退出、模型随之被 kill-on-close Job
 *   杀掉）时租约立即失效，不能再挡住拉起——只比 mtime 的旧租约正是
 *   「模型根本没被拉起」的成因（08:29:36 那一代打印「已由另一实例拉起」后带着死端点启动）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureAndWaitForLocalBackend, ensureLocalBackend, parseListeningPids, waitForLocalBackend } from '../../src/runtime/local-backend.ts'
import { MODEL_PROFILES, resolveProfile, type ModelProfile } from '../../src/runtime/model-profile.ts'
import { makeTmp } from '../support/tmp.ts'

function profileWithStart(): ModelProfile {
  return {
    ...resolveProfile('strata'),
    startCommand: ['C:\\fake\\strata.cmd', 'serve', '--profile', 'C:\\fake\\p.json', '--quiet'],
  }
}

const unreachable = (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
const reachable = (async () => ({ ok: true })) as unknown as typeof fetch

test('LB1 没有启动命令的预设：skipped，不探活也不派生', async () => {
  const t = makeTmp('prts-local-backend-')
  try {
    let fetched = 0
    let spawned = 0
    const r = await ensureLocalBackend(resolveProfile('deepseek'), {
      fetchImpl: (async () => { fetched++; return { ok: true } }) as unknown as typeof fetch,
      spawnImpl: () => { spawned++; return { unref: () => {} } },
    })
    assert.equal(r.action, 'skipped')
    assert.equal(fetched, 0)
    assert.equal(spawned, 0)
  } finally { t.cleanup() }
})

test('LB2 端点已可达：ready，不派生', async () => {
  const t = makeTmp('prts-local-backend-')
  try {
    let spawned = 0
    const r = await ensureLocalBackend(profileWithStart(), {
      fetchImpl: reachable,
      spawnImpl: () => { spawned++; return { unref: () => {} } },
      lockPath: join(t.dir, 'local-backend.start.lock'),
    })
    assert.equal(r.action, 'ready')
    assert.equal(spawned, 0)
    assert.equal(existsSync(join(t.dir, 'local-backend.start.lock')), false, '已就绪不该写租约')
  } finally { t.cleanup() }
})

test('LB3 端点不可达：派生一次（cmd.exe /c）、unref、写带持有者 pid 的租约', async () => {
  const t = makeTmp('prts-local-backend-')
  try {
    const calls: string[][] = []
    let unrefs = 0
    const lock = join(t.dir, 'local-backend.start.lock')
    const r = await ensureLocalBackend(profileWithStart(), {
      fetchImpl: unreachable,
      spawnImpl: (command, args) => { calls.push([command, ...args]); return { unref: () => { unrefs++ } } },
      lockPath: lock,
    })
    assert.equal(r.action, 'started')
    // unref 只让 PRTS 不因这个句柄保活；模型仍在 PRTS 的 Job 内，PRTS 退出即随之停止。
    assert.equal(unrefs, 1)
    assert.deepEqual(calls[0], ['cmd.exe', '/c', 'C:\\fake\\strata.cmd', 'serve', '--profile', 'C:\\fake\\p.json', '--quiet'])
    const lease = JSON.parse(readFileSync(lock, 'utf8')) as { pid?: unknown; at?: unknown }
    assert.equal(lease.pid, process.pid, '租约必须记持有者 pid，否则无法判断上一代是否还活着')
    assert.equal(typeof lease.at, 'number')
  } finally { t.cleanup() }
})

test('LB4 租约未过期且持有者仍活着：starting，不重复派生', async () => {
  const t = makeTmp('prts-local-backend-')
  try {
    const lock = join(t.dir, 'local-backend.start.lock')
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8')
    let spawned = 0
    const r = await ensureLocalBackend(profileWithStart(), {
      fetchImpl: unreachable,
      spawnImpl: () => { spawned++; return { unref: () => {} } },
      lockPath: lock,
      lockTtlMs: 60_000,
      now: () => Date.now(),
      pidAlive: () => true,
    })
    assert.equal(r.action, 'starting')
    assert.equal(spawned, 0)
  } finally { t.cleanup() }
})

test('LB5 派生抛错：failed，带原因', async () => {
  const t = makeTmp('prts-local-backend-')
  try {
    const r = await ensureLocalBackend(profileWithStart(), {
      fetchImpl: unreachable,
      spawnImpl: () => { throw new Error('spawn ENOENT') },
      lockPath: join(t.dir, 'local-backend.start.lock'),
    })
    assert.equal(r.action, 'failed')
    assert.match(r.detail, /ENOENT/)
  } finally { t.cleanup() }
})

test('LB6 官方预设（无端点）：skipped，不探活', async () => {
  const official = resolveProfile('deepseek')
  let fetched = 0
  const r = await ensureLocalBackend({ ...official, startCommand: ['x'] }, {
    fetchImpl: (async () => { fetched++; return { ok: true } }) as unknown as typeof fetch,
  })
  assert.equal(r.action, 'skipped')
  assert.equal(fetched, 0)
})

test('LB7 租约未过期但持有者已死（上一代 PRTS 已退出）：必须重新拉起', async () => {
  const t = makeTmp('prts-local-backend-')
  try {
    const lock = join(t.dir, 'local-backend.start.lock')
    writeFileSync(lock, JSON.stringify({ pid: 424_242, at: Date.now() }), 'utf8')
    let spawned = 0
    const r = await ensureLocalBackend(profileWithStart(), {
      fetchImpl: unreachable,
      spawnImpl: () => { spawned++; return { unref: () => {} } },
      lockPath: lock,
      lockTtlMs: 120_000,
      now: () => Date.now(),
      pidAlive: () => false,
    })
    assert.equal(r.action, 'started', '持有者已死时旧租约不能挡住拉起')
    assert.equal(spawned, 1)
  } finally { t.cleanup() }
})

test('LB8 旧格式租约（纯毫秒数、无 pid）：无法验证持有者 → 视为失效并拉起', async () => {
  const t = makeTmp('prts-local-backend-')
  try {
    const lock = join(t.dir, 'local-backend.start.lock')
    writeFileSync(lock, String(Date.now()), 'utf8')
    let spawned = 0
    const r = await ensureLocalBackend(profileWithStart(), {
      fetchImpl: unreachable,
      spawnImpl: () => { spawned++; return { unref: () => {} } },
      lockPath: lock,
      lockTtlMs: 120_000,
      now: () => Date.now(),
      pidAlive: () => true,
    })
    assert.equal(r.action, 'started')
    assert.equal(spawned, 1)
  } finally { t.cleanup() }
})

test('LB9 等就绪：探测几次后成功 → ready，并打过加载进度', async () => {
  let clock = 0
  let attempts = 0
  const lines: string[] = []
  const r = await waitForLocalBackend(profileWithStart(), {
    fetchImpl: (async () => {
      attempts += 1
      if (attempts <= 4) throw new Error('ECONNREFUSED')
      return { ok: true }
    }) as unknown as typeof fetch,
    timeoutMs: 60_000,
    intervalMs: 2_000,
    progressEveryMs: 5_000,
    now: () => clock,
    sleepImpl: async (ms) => { clock += ms },
    log: (line) => lines.push(line),
  })
  assert.equal(r.ready, true)
  assert.equal(attempts, 5)
  assert.ok(lines.some((l) => /加载中/.test(l)), '等待期间要有可见进度')
  assert.ok(lines.some((l) => /已就绪/.test(l)))
})

test('LB10 等就绪：一直不可达直到超时 → ready=false，带原因', async () => {
  let clock = 0
  const lines: string[] = []
  const r = await waitForLocalBackend(profileWithStart(), {
    fetchImpl: unreachable,
    timeoutMs: 6_000,
    intervalMs: 2_000,
    progressEveryMs: 5_000,
    now: () => clock,
    sleepImpl: async (ms) => { clock += ms },
    log: (line) => lines.push(line),
  })
  assert.equal(r.ready, false)
  assert.match(r.detail, /未就绪/)
})

test('LB11 等就绪：官方预设（无本地端点）直接 ready，不探测', async () => {
  let fetched = 0
  const r = await waitForLocalBackend(resolveProfile('deepseek'), {
    fetchImpl: (async () => { fetched++; return { ok: true } }) as unknown as typeof fetch,
  })
  assert.equal(r.ready, true)
  assert.equal(fetched, 0)
})

test('LB12 子进程提前退出时清理本进程租约，允许同进程随后重拉起', async () => {
  const t = makeTmp('prts-local-backend-')
  try {
    const lock = join(t.dir, 'local-backend.start.lock')
    let spawned = 0
    let onExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined
    const first = await ensureLocalBackend(profileWithStart(), {
      fetchImpl: unreachable,
      spawnImpl: () => {
        spawned += 1
        return {
          unref: () => {},
          once: (_ev, cb) => { onExit = cb },
        }
      },
      lockPath: lock,
    })
    assert.equal(first.action, 'started')
    assert.equal(existsSync(lock), true)
    assert.ok(onExit !== undefined)

    // 模拟后端子进程随后崩溃退出
    onExit(1, null)
    assert.equal(existsSync(lock), false, '子进程退出后应立即清理本进程租约')

    const second = await ensureLocalBackend(profileWithStart(), {
      fetchImpl: unreachable,
      spawnImpl: () => { spawned += 1; return { unref: () => {} } },
      lockPath: lock,
    })
    assert.equal(second.action, 'started', '清理租约后同进程可重新拉起')
    assert.equal(spawned, 2)
  } finally { t.cleanup() }
})

test('LB13 waitForLocalBackend 就绪后清理本进程租约', async () => {
  const t = makeTmp('prts-local-backend-')
  try {
    const lock = join(t.dir, 'local-backend.start.lock')
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8')
    const r = await waitForLocalBackend(profileWithStart(), {
      fetchImpl: reachable,
      lockPath: lock,
    })
    assert.equal(r.ready, true)
    assert.equal(existsSync(lock), false)
  } finally { t.cleanup() }
})

test('LB14 ensureAndWaitForLocalBackend：已就绪零等待，不可达则拉起并等待', async () => {
  const t = makeTmp('prts-local-backend-')
  try {
    const lock = join(t.dir, 'local-backend.start.lock')
    const readyLogs: string[] = []
    let spawned = 0
    const rReady = await ensureAndWaitForLocalBackend(profileWithStart(), {
      fetchImpl: reachable,
      spawnImpl: () => { spawned += 1; return { unref: () => {} } },
      lockPath: lock,
      log: (line) => readyLogs.push(line),
    })
    assert.equal(rReady.ready, true)
    assert.equal(spawned, 0)
    assert.equal(readyLogs.length, 0, '已就绪时不该打加载等待提示')

    let clock = 0
    let attempts = 0
    const waitLogs: string[] = []
    const rStart = await ensureAndWaitForLocalBackend(profileWithStart(), {
      fetchImpl: (async () => {
        attempts += 1
        if (attempts <= 2) throw new Error('ECONNREFUSED')
        return { ok: true }
      }) as unknown as typeof fetch,
      spawnImpl: () => { spawned += 1; return { unref: () => {} } },
      lockPath: lock,
      intervalMs: 1000,
      now: () => clock,
      sleepImpl: async (ms) => { clock += ms },
      log: (line) => waitLogs.push(line),
    })
    assert.equal(rStart.ready, true)
    assert.equal(spawned, 1)
    assert.ok(waitLogs.some((l) => /已拉起/.test(l)))
    assert.ok(waitLogs.some((l) => /正在等待本地模型后端就绪/.test(l)))
    assert.ok(waitLogs.some((l) => /已就绪/.test(l)))
  } finally { t.cleanup() }
})

test('LB16 另一本地引擎占着显存（端点可达）：先停它、等端口释放，再拉起', async () => {
  const t = makeTmp('prts-local-backend-')
  try {
    const order: string[] = []
    let llamaUp = true
    const fetchImpl = (async (url: string) => {
      if (url.startsWith('http://127.0.0.1:18080') && llamaUp) return { ok: true }
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    const r = await ensureLocalBackend(profileWithStart(), {
      fetchImpl,
      spawnImpl: () => { order.push('spawn'); return { unref: () => {} } },
      stopListener: async (port) => { order.push(`stop:${port}`); llamaUp = false; return { stopped: true, detail: 'pid 6852' } },
      sleepImpl: async () => {},
      lockPath: join(t.dir, 'local-backend.start.lock'),
    })
    assert.equal(r.action, 'started')
    assert.deepEqual(order, ['stop:18080', 'spawn'], '冲突引擎必须先停（且同端口只停一次），再派生')
  } finally { t.cleanup() }
})

test('LB17 没有冲突端点：不调停止', async () => {
  const t = makeTmp('prts-local-backend-')
  try {
    let stops = 0
    const r = await ensureLocalBackend(profileWithStart(), {
      fetchImpl: unreachable,
      spawnImpl: () => ({ unref: () => {} }),
      stopListener: async () => { stops++; return { stopped: true, detail: '' } },
      lockPath: join(t.dir, 'local-backend.start.lock'),
    })
    assert.equal(r.action, 'started')
    assert.equal(stops, 0)
  } finally { t.cleanup() }
})

test('LB18 拉起的后端进程非零退出：wait 立即返回 ready=false，不等满超时', async () => {
  const t = makeTmp('prts-local-backend-')
  try {
    let onExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined
    const profile = profileWithStart()
    await ensureLocalBackend(profile, {
      fetchImpl: unreachable,
      spawnImpl: () => ({ unref: () => {}, once: (_ev, cb) => { onExit = cb } }),
      lockPath: join(t.dir, 'local-backend.start.lock'),
    })
    assert.ok(onExit !== undefined)
    onExit(3, null)
    let clock = 0
    const r = await waitForLocalBackend(profile, {
      fetchImpl: unreachable,
      timeoutMs: 180_000,
      intervalMs: 2_000,
      now: () => clock,
      sleepImpl: async (ms) => { clock += ms },
    })
    assert.equal(r.ready, false)
    assert.match(r.detail, /已退出/)
    assert.ok(r.waitedMs < 10_000, `应立即返回，实际等了 ${r.waitedMs}ms`)
  } finally { t.cleanup() }
})

test('LB19 netstat 解析：只取 LISTENING 且端口精确匹配的 PID', () => {
  const out = [
    '  TCP    127.0.0.1:18080        0.0.0.0:0              LISTENING       6852',
    '  TCP    127.0.0.1:180800       0.0.0.0:0              LISTENING       1111',
    '  TCP    127.0.0.1:52000        127.0.0.1:18080        ESTABLISHED     2222',
    '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       3333',
  ].join('\r\n')
  assert.deepEqual(parseListeningPids(out, 18080), [6852])
  assert.deepEqual(parseListeningPids(out, 8080), [3333])
})

test('LB15 所有本地预设（strata + llama-*）均配置了 startCommand', () => {
  const locals = MODEL_PROFILES.filter((p) => p.baseUrl !== '')
  assert.equal(locals.length, 4)
  for (const p of locals) {
    assert.ok(Array.isArray(p.startCommand) && p.startCommand.length > 0, `${p.id} 应配置 startCommand`)
  }
})
