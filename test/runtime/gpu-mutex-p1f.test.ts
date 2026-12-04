/**
 * P1-f / ADR-22 本机单卡 GPU 后台容量锁测试（GM1–GM5）：
 *
 * - GM1：前台 llm/stream 无论与 attachEphemeralTail 谁先挂钩，计数严格为 1；
 *        流正常完成、抛错、提前 break 时计数归零；前台忙碌期间 memoryScheduler 不调 generator；
 * - GM2：wake-clock 尊重前台忙判据，acquireBackground 在前台退出后按 FIFO 解锁唤醒且支持 AbortSignal；
 * - GM3：shouldEnableLocalGpuMutex 对云端/本地 profile/localhost URL/localFallback/env 覆盖判定正确；
 * - GM4/GM5：backgroundSlots 默认保持 1，显式 2 时后台可并发但前台仍阻断新准入。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createCostArbiter } from '../../src/cost/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { attachEphemeralTail } from '../../src/runtime/ephemeral-tail.ts'
import {
  attachForegroundGpuLock,
  createLocalGpuMutex,
  resolveLocalGpuBackgroundSlots,
  shouldEnableLocalGpuMutex,
} from '../../src/runtime/gpu-mutex.ts'
import { attachMemoryScheduler } from '../../src/runtime/memory-scheduler.ts'
import { writeLocalFallback, writeProfile } from '../../src/runtime/model-profile.ts'
import { attachWakeClock } from '../../src/runtime/wake-clock.ts'
import { makeTmp } from '../support/tmp.ts'

const tmps: ReturnType<typeof makeTmp>[] = []
const disposers: Array<() => void | Promise<void>> = []

after(async () => {
  for (const fn of disposers) {
    try { await fn() } catch { /* ignore */ }
  }
  for (const t of tmps) t.cleanup()
})

type StreamHook = (options: unknown, next: () => unknown) => unknown
type SessionHook = (...args: unknown[]) => void

function buildStreamPipeline(order: 'tail-first' | 'lock-first', gpuMutex: ReturnType<typeof createLocalGpuMutex>, streamFactory: () => AsyncIterable<unknown>) {
  const streamHooks: StreamHook[] = []
  const sessionEventHooks: SessionHook[] = []
  const sessionDisposedHooks: SessionHook[] = []

  const ctx = {
    on(name: string, fn: (...args: any[]) => any): () => void {
      if (name === 'llm/stream') streamHooks.push(fn as StreamHook)
      else if (name === 'session/event') sessionEventHooks.push(fn as SessionHook)
      else if (name === 'session/disposed') sessionDisposedHooks.push(fn as SessionHook)
      return () => {}
    },
    get(name: string): unknown {
      if (name === 'llm') return llm
      return undefined
    },
  }

  const dispatchStream = (options: unknown): unknown => {
    const run = (idx: number): unknown => {
      if (idx >= streamHooks.length) return streamFactory()
      return streamHooks[idx]!(options, () => run(idx + 1))
    }
    return run(0)
  }

  const llm = {
    stream(options: unknown): unknown {
      return dispatchStream(options)
    },
  }

  let tailCtrl!: ReturnType<typeof attachEphemeralTail>
  let lockCtrl!: ReturnType<typeof attachForegroundGpuLock>
  if (order === 'tail-first') {
    tailCtrl = attachEphemeralTail(ctx, { isAgentRequest: () => true })
    lockCtrl = attachForegroundGpuLock(ctx, gpuMutex, { isAgentRequest: () => true })
  } else {
    lockCtrl = attachForegroundGpuLock(ctx, gpuMutex, { isAgentRequest: () => true })
    tailCtrl = attachEphemeralTail(ctx, { isAgentRequest: () => true })
  }

  return {
    llm,
    tailCtrl,
    lockCtrl,
    emitSessionEnd(sid: string) {
      for (const h of sessionEventHooks) h({ id: sid }, { type: 'turn/end' })
    },
    emitDisposed(sid: string) {
      for (const h of sessionDisposedHooks) h({ id: sid })
    },
  }
}

test('GM1: 前台流式与 ephemeral-tail 任一注册顺序均不双重加锁，流期间阻止后台巩固调用 generator', async () => {
  const t = makeTmp('prts-p1f-gm1-')
  tmps.push(t)
  const store = MemoryStore.open(join(t.dir, 'memory.sqlite'))
  disposers.push(() => store.close())
  store.recordTurn({
    actor: 'system',
    sessionId: 's-gm1',
    turnIndex: 0,
    speaker: 'user',
    text: '我今天用 Qwen3-Next 跑了一个长测试，包含大量日志',
  })

  for (const order of ['tail-first', 'lock-first'] as const) {
    const gpuMutex = createLocalGpuMutex({ enabled: true })
    let releaseChunk!: () => void
    const chunkBarrier = new Promise<void>((r) => { releaseChunk = r })
    let streamAbortedEarly = false

    const pipe = buildStreamPipeline(order, gpuMutex, () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'text-delta', text: 'first' }
        if (!streamAbortedEarly) await chunkBarrier
        yield { type: 'text-delta', text: 'second' }
      },
    }))
    pipe.tailCtrl.set('s-gm1', [{ role: 'user', content: '[mood] 平稳' }])

    let genCalls = 0
    const arbiter = createCostArbiter()
    const scheduler = attachMemoryScheduler({
      store,
      gpuMutex,
      arbiter,
      factsLimit: 10,
      idleMs: 10_000,
      generator: async () => {
        genCalls += 1
        return { model: 'fake-model', generate: async () => '[]' }
      },
    })

    // 1. 启动前台流，并在读到第 1 个 chunk 时停住
    const iterable = pipe.llm.stream({ sessionId: 's-gm1', messages: [{ role: 'user', content: 'hi' }] }) as AsyncIterable<unknown>
    const iter = iterable[Symbol.asyncIterator]()
    const first = await iter.next()
    assert.equal(first.done, false)
    assert.equal(gpuMutex.stats().foregroundActive, 1, `${order}: 前台计数必须严格为 1（不可与 ephemeral-tail 叠加）`)
    assert.equal(gpuMutex.isForegroundBusy(), true)

    // 2. 前台流活跃期间触发后台记忆巩固：必须让路（不调 generator），记 gpuDeferred
    await scheduler.runOnce()
    assert.equal(genCalls, 0, `${order}: 前台忙碌期间绝不可启动后台事实抽取 generator`)
    assert.ok(scheduler.stats().gpuDeferred >= 1)

    // 3. 释放第 2 个 chunk 并完成流：计数自动归零，后续巩固恢复正常执行
    releaseChunk()
    const second = await iter.next()
    assert.equal(second.done, false)
    const end = await iter.next()
    assert.equal(end.done, true)
    assert.equal(gpuMutex.stats().foregroundActive, 0, `${order}: 流完成后计数必须归零`)

    await scheduler.runOnce()
    assert.equal(genCalls, 1, `${order}: 前台空闲后后台巩固应正常获得 GPU 许可并调用 generator`)

    // 4. 提前 break 与流异常也必须释放计数
    streamAbortedEarly = true
    const breakIter = (pipe.llm.stream({ sessionId: 's-gm1', messages: [] }) as AsyncIterable<unknown>)[Symbol.asyncIterator]()
    await breakIter.next()
    assert.equal(gpuMutex.stats().foregroundActive, 1)
    await breakIter.return?.()
    assert.equal(gpuMutex.stats().foregroundActive, 0, '提前 return 必须释放前台锁')

    // 5. 孤儿流未迭代完，session turn/end 兜底也必须释放锁
    const leakPipe = buildStreamPipeline(order, gpuMutex, () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'text-delta', text: 'x' }
        await new Promise(() => {})
      },
    }))
    const leakIter = (leakPipe.llm.stream({ sessionId: 's-leak', messages: [] }) as AsyncIterable<unknown>)[Symbol.asyncIterator]()
    await leakIter.next()
    assert.equal(gpuMutex.stats().foregroundActive, 1)
    leakPipe.emitSessionEnd('s-leak')
    assert.equal(gpuMutex.stats().foregroundActive, 0, 'turn/end 兜底必须清理残留前台锁')

    await scheduler.dispose()
    pipe.tailCtrl.dispose()
    pipe.lockCtrl.dispose()
    leakPipe.tailCtrl.dispose()
    leakPipe.lockCtrl.dispose()
  }
})

test('GM2: acquireBackground 在前台退出后按顺序恢复，wake-clock 尊重前台忙闸门与 AbortSignal', async () => {
  const gpuMutex = createLocalGpuMutex({ enabled: true, backgroundSlots: 1 })
  const fgRel = gpuMutex.acquireForeground('fg-turn')
  assert.equal(gpuMutex.isForegroundBusy(), true)

  // wake-clock 在前台忙碌期间通过 canSpend 跳过
  let clockDelivered = 0
  const clock = attachWakeClock({
    collectDue: () => [{ kind: 'intent', refId: 'i1', text: '到点提醒' }],
    deliver: async () => {
      const rel = await gpuMutex.acquireBackground('wake')
      try { clockDelivered += 1; return 'c-gm2' } finally { rel() }
    },
    onFired: () => {},
    canSpend: () => !gpuMutex.isForegroundBusy(),
    minGapMs: 0,
    dailyCap: 5,
    silentLimit: 0,
  })

  const skippedTick = await clock.tick()
  assert.equal(skippedTick.length, 0)
  assert.equal(clock.stats().skipped, 1)

  // AbortSignal 可取消等待中的 acquireBackground
  const ac = new AbortController()
  const abortedWait = gpuMutex.acquireBackground('job-abort', ac.signal)
  ac.abort(new Error('cancelled-wait'))
  await assert.rejects(abortedWait, /cancelled-wait/)

  // 正常排队的后台请求在前台释放后被逐一唤醒（且互斥串行）
  const events: string[] = []
  const bg1Promise = gpuMutex.acquireBackground('bg1').then((rel) => {
    events.push('bg1-start')
    return rel
  })
  const bg2Promise = gpuMutex.acquireBackground('bg2').then((rel) => {
    events.push('bg2-start')
    rel()
  })
  assert.equal(gpuMutex.stats().backgroundQueued, 2)

  fgRel()
  const bg1Rel = await bg1Promise
  await Promise.resolve()
  // bg1 未释放前，bg2 不得抢先执行
  assert.deepEqual(events, ['bg1-start'])
  bg1Rel()
  await bg2Promise
  assert.deepEqual(events, ['bg1-start', 'bg2-start'])

  const activeTick = await clock.tick()
  assert.equal(activeTick.length, 1)
  assert.equal(clockDelivered, 1)
  clock.stop()
})

test('GM3: shouldEnableLocalGpuMutex 自动检测云端/本地 profile/localhost/降级配置与环境变量覆盖', () => {
  const t = makeTmp('prts-p1f-gm3-')
  tmps.push(t)
  const dataDir = join(t.dir, 'data')
  mkdirSync(dataDir, { recursive: true })

  // 默认云端无 local 配置 → false
  assert.equal(shouldEnableLocalGpuMutex(dataDir, {}), false)
  // localhost URL → true
  assert.equal(shouldEnableLocalGpuMutex(dataDir, { DEEPSEEK_BASE_URL: 'http://127.0.0.1:8080' }), true)
  // localFallback 开启 → true
  writeLocalFallback(dataDir, { enabled: true, targetProfile: 'strata', enforceGpuMutex: true })
  assert.equal(shouldEnableLocalGpuMutex(dataDir, {}), true)
  writeLocalFallback(dataDir, { enabled: false })
  assert.equal(shouldEnableLocalGpuMutex(dataDir, {}), false)

  // 写入本地 profile → true
  writeProfile(dataDir, 'llama-sage-q4')
  assert.equal(shouldEnableLocalGpuMutex(dataDir, {}), true)
  // PRTS_GPU_MUTEX=off 显式关闭，即使本机 profile 也听从显式配置
  assert.equal(shouldEnableLocalGpuMutex(dataDir, { PRTS_GPU_MUTEX: 'off' }), false)

  writeProfile(dataDir, 'deepseek')
  assert.equal(shouldEnableLocalGpuMutex(dataDir, {}), false)
  assert.equal(shouldEnableLocalGpuMutex(dataDir, { PRTS_GPU_MUTEX: 'on' }), true)
})

test('GM4: backgroundSlots=2 允许两个后台租约并发，前台仍阻断新后台且释放后按 FIFO 补位', async () => {
  const flush = async (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
  const gpuMutex = createLocalGpuMutex({ enabled: true, backgroundSlots: 2 })
  assert.equal(gpuMutex.stats().backgroundSlots, 2)
  assert.equal(gpuMutex.stats().backgroundActiveCount, 0)
  assert.equal(gpuMutex.stats().backgroundActive, false)

  const bg1Rel = await gpuMutex.acquireBackground('bg1')
  const bg2Rel = await gpuMutex.acquireBackground('bg2')
  assert.equal(gpuMutex.stats().backgroundActiveCount, 2)
  assert.equal(gpuMutex.stats().backgroundActive, true)

  let bg3Started = false
  const bg3Promise = gpuMutex.acquireBackground('bg3').then((rel) => {
    bg3Started = true
    return rel
  })
  await flush()
  assert.equal(bg3Started, false, '两个槽位占满时第三后台必须排队')
  assert.equal(gpuMutex.stats().backgroundQueued, 1)

  bg1Rel()
  const bg3Rel = await bg3Promise
  assert.equal(bg3Started, true, '释放一个槽位后 FIFO 等待者应补位')
  assert.equal(gpuMutex.stats().backgroundActiveCount, 2)
  assert.equal(gpuMutex.stats().backgroundQueued, 0)

  const fgRel = gpuMutex.acquireForeground('fg-turn')
  bg2Rel()
  await flush()
  assert.equal(gpuMutex.stats().backgroundActiveCount, 1, '前台不抢占已持槽后台，但释放应正常计数')

  let bg4Started = false
  const bg4Promise = gpuMutex.acquireBackground('bg4').then((rel) => {
    bg4Started = true
    return rel
  })
  await flush()
  assert.equal(bg4Started, false, '前台忙碌时即使后台槽位空闲也不得新准入')
  assert.equal(gpuMutex.stats().backgroundQueued, 1)

  fgRel()
  const bg4Rel = await bg4Promise
  assert.equal(bg4Started, true, '前台释放后等待者应按 FIFO 补上空闲槽位')
  assert.equal(gpuMutex.stats().backgroundActiveCount, 2)

  bg3Rel()
  bg4Rel()
  assert.equal(gpuMutex.stats().backgroundActiveCount, 0)
  assert.equal(gpuMutex.stats().backgroundActive, false)
})

test('GM5: tryAcquireBackground 按 backgroundSlots 占槽，resolveLocalGpuBackgroundSlots 默认 1 且最大钳到 2', () => {
  const gpuMutex = createLocalGpuMutex({ enabled: true, backgroundSlots: 2 })
  const r1 = gpuMutex.tryAcquireBackground('try1')
  const r2 = gpuMutex.tryAcquireBackground('try2')
  const r3 = gpuMutex.tryAcquireBackground('try3')
  assert.notEqual(r1, null)
  assert.notEqual(r2, null)
  assert.equal(r3, null, '超出显式槽位的尝试式获取必须立即让调度器延后')
  assert.equal(gpuMutex.stats().backgroundActiveCount, 2)
  assert.equal(gpuMutex.stats().backgroundDeferred, 1)
  r1?.()
  const r4 = gpuMutex.tryAcquireBackground('try4')
  assert.notEqual(r4, null, '释放一个槽位后尝试式获取应能补位')
  r2?.()
  r4?.()

  assert.equal(resolveLocalGpuBackgroundSlots({}), 1)
  assert.equal(resolveLocalGpuBackgroundSlots({ PRTS_GPU_BACKGROUND_SLOTS: '1' }), 1)
  assert.equal(resolveLocalGpuBackgroundSlots({ PRTS_GPU_BACKGROUND_SLOTS: '2' }), 2)
  assert.equal(resolveLocalGpuBackgroundSlots({ PRTS_GPU_BACKGROUND_SLOTS: ' 2 ' }), 2)
  assert.equal(resolveLocalGpuBackgroundSlots({ PRTS_GPU_BACKGROUND_SLOTS: '3' }), 2, '超出本地实测上限必须钳到 2')
  assert.equal(resolveLocalGpuBackgroundSlots({ PRTS_GPU_BACKGROUND_SLOTS: '0' }), 1, '0 不是关闭后台的合法语义，回落默认 1')
  assert.equal(resolveLocalGpuBackgroundSlots({ PRTS_GPU_BACKGROUND_SLOTS: '-1' }), 1)
  assert.equal(resolveLocalGpuBackgroundSlots({ PRTS_GPU_BACKGROUND_SLOTS: 'abc' }), 1)
  assert.equal(resolveLocalGpuBackgroundSlots({ PRTS_GPU_BACKGROUND_SLOTS: '1.5' }), 1)

  const defaulted = createLocalGpuMutex({ enabled: true })
  assert.equal(defaulted.stats().backgroundSlots, 1, '本地单卡默认严格 1 后台槽位')
})

test('GM6: 回合级前台锁封堵工具调用步间的后台插队且不死锁派生 worker，memoryScheduler 遇新回合批边界让路', async () => {
  const t = makeTmp('prts-p1f-gm6-')
  tmps.push(t)
  const store = MemoryStore.open(join(t.dir, 'memory.sqlite'))
  disposers.push(() => store.close())
  for (let i = 0; i < 4; i++) {
    store.recordTurn({
      actor: 'system',
      sessionId: 's-gm6-hist',
      turnIndex: i,
      speaker: 'user',
      text: `历史记录第 ${i} 条：测试批次让路机制`,
    })
  }

  const gpuMutex = createLocalGpuMutex({ enabled: true, backgroundSlots: 1 })
  const eventMap = new Map<string, Array<(p: unknown) => void>>()
  const events = {
    on(name: string, fn: (p: unknown) => void): () => void {
      const list = eventMap.get(name) ?? []
      list.push(fn)
      eventMap.set(name, list)
      return () => {
        const cur = eventMap.get(name)
        if (!cur) return
        const idx = cur.indexOf(fn)
        if (idx >= 0) cur.splice(idx, 1)
      }
    },
    emit(name: string, payload: unknown) {
      for (const fn of [...(eventMap.get(name) ?? [])]) fn(payload)
    },
  }

  const pipe = buildStreamPipeline('lock-first', gpuMutex, () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: 'text-delta', text: 'step1' }
    },
  }))
  // 重新以带 events 的锁测试回合级前台占用
  pipe.lockCtrl.dispose()
  const turnLock = attachForegroundGpuLock(
    {
      on: (name, fn) => {
        if (name === 'session/event' || name === 'session/disposed') return () => {}
        return () => {}
      },
    },
    gpuMutex,
    { events },
  )

  // 1. 前台回合开始（agent/inbox/claimed），即使当前未在 llm/stream（工具执行空隙）
  events.emit('agent/inbox/claimed', { agent: { session: { id: 's-fg-1' } } })
  assert.equal(gpuMutex.stats().foregroundTurnActive, 1)
  assert.equal(gpuMutex.isForegroundTurnBusy(), true)
  assert.equal(gpuMutex.isForegroundBusy(), false, '工具执行空隙流计数应为 0')

  // 环境常驻后台（tryAcquireBackground）在步间空隙必须被拦截
  assert.equal(gpuMutex.tryAcquireBackground('memory-scheduler'), null, '工具调用步间空隙绝不允许常驻后台插队')

  // 前台派生 worker（acquireBackground）在父流暂停时可正常拿到单后台槽位，绝不死锁
  const workerRel = await gpuMutex.acquireBackground('fanout-child')
  assert.equal(gpuMutex.stats().backgroundActiveCount, 1)
  workerRel()
  assert.equal(gpuMutex.stats().backgroundActiveCount, 0)

  // 2. 回合结束后释放回合锁，常驻后台恢复可准入
  events.emit('agent/turn-stopping', { agent: { session: { id: 's-fg-1' } } })
  assert.equal(gpuMutex.stats().foregroundTurnActive, 0)
  assert.equal(gpuMutex.isForegroundTurnBusy(), false)
  const bgPermit = gpuMutex.tryAcquireBackground('memory-scheduler')
  assert.notEqual(bgPermit, null)
  bgPermit?.()

  // 3. memoryScheduler 正在分批抽取（batchSize=1, limit=4），第 1 批进行中前台发来新回合：
  //    必须在第 1 批结束后批边界中止让路，绝不继续跑完 4 批占死 GPU。
  let batchCalls = 0
  const sch = attachMemoryScheduler({
    store,
    events,
    gpuMutex,
    factsLimit: 4,
    factsBatch: 1,
    idleMs: 60_000,
    generator: async () => ({
      model: 'fake',
      async generate() {
        batchCalls += 1
        if (batchCalls === 1) {
          events.emit('agent/inbox/claimed', { agent: { session: { id: 's-fg-2' } } })
        }
        return '[]'
      },
    }),
  })
  await sch.runOnce()
  assert.equal(batchCalls, 1, '前台新回合到来后 memoryScheduler 必须在批边界协作让路，不得继续后续批次')
  assert.ok(sch.stats().gpuDeferred >= 1)

  events.emit('agent/turn-stopping', { agent: { session: { id: 's-fg-2' } } })
  await sch.dispose()
  turnLock.dispose()
  pipe.tailCtrl.dispose()
})
