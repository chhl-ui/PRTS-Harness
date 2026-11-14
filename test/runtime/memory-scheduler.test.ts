/**
 * 后台巩固调度（P1-3）。
 *
 * 钉住的行为：runOnce 一轮一个预算单位；生成器缺席只跳过模型阶段、规则照跑；
 * turn-stopping 事件经 idle 去抖后触发运行；dispose 停表、停跑、不抛错。
 * 全部在真实 MemoryStore 上跑——巩固写库的效果要能看到，不 mock 存储。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore, type TextGenerator } from '../../src/memory/index.ts'
import { attachMemoryScheduler, createOllamaProbe } from '../../src/runtime/memory-scheduler.ts'
import { makeTmp } from '../support/tmp.ts'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function fakeEvents(): { events: { on(n: string, f: (p: unknown) => void): () => void }; fire(p?: unknown): void; count(): number } {
  const fns: Array<(p: unknown) => void> = []
  return {
    events: {
      on(name: string, fn: (p: unknown) => void): () => void {
        if (name === 'agent/turn-stopping') fns.push(fn)
        return () => { const i = fns.indexOf(fn); if (i >= 0) fns.splice(i, 1) }
      },
    },
    fire(p?: unknown) { for (const f of [...fns]) f(p) },
    count: () => fns.length,
  }
}

const factGen = (): TextGenerator => ({
  model: 'fake',
  async generate() {
    return JSON.stringify([{ subject: '博士', predicate: '饮品偏好', object: '美式', source_index: 0 }])
  },
})

test('SCH1 runOnce：规则巩固出实体，生成器在场时抽取事实', async () => {
  const t = makeTmp('prts-sch1-'); const store = MemoryStore.open(t.db())
  try {
    store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: 'Sony A7C2 到货了' })
    const sch = attachMemoryScheduler({ store, generator: async () => factGen(), idleMs: 60_000 })
    try {
      await sch.runOnce()
      const st = sch.stats()
      assert.equal(st.runs, 1)
      assert.ok(st.rulesTurns >= 1, `规则巩固应处理 turn：${JSON.stringify(st)}`)
      assert.ok(st.factsAdded >= 1, `事实抽取应写库：${JSON.stringify(st)}`)
      assert.equal(st.modelSkips, 0)
      assert.ok(store.consolidationCursor() > 0, '规则游标应前进')
    } finally { sch.dispose() }
  } finally { t.cleanup(store) }
})

test('SCH2 生成器缺席：只跑规则巩固，modelSkips 计数', async () => {
  const t = makeTmp('prts-sch2-'); const store = MemoryStore.open(t.db())
  try {
    store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: 'Godox V1 闪光灯' })
    const sch = attachMemoryScheduler({ store, generator: async () => undefined, idleMs: 60_000 })
    try {
      await sch.runOnce()
      const st = sch.stats()
      assert.ok(st.rulesTurns >= 1, '规则巩固不受模型缺席影响')
      assert.equal(st.factsTurns, 0)
      assert.equal(st.modelSkips, 1, '探活/生成器缺席要计数而不是报错')
      assert.equal(st.lastError, null)
    } finally { sch.dispose() }
  } finally { t.cleanup(store) }
})

test('SCH3 turn-stopping 触发：idle 去抖后自动跑一轮', async () => {
  const t = makeTmp('prts-sch3-'); const store = MemoryStore.open(t.db())
  try {
    store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: 'Tamron 35-150 镜头' })
    const fake = fakeEvents()
    const sch = attachMemoryScheduler({ store, events: fake.events, idleMs: 30 })
    try {
      await sleep(150) // 启动 kick 先跑完
      const kickRuns = sch.stats().runs
      fake.fire()
      await sleep(150)
      const st = sch.stats()
      assert.ok(st.runs > kickRuns, `回合后的 idle 窗口应触发新一轮：kick=${kickRuns} now=${JSON.stringify(st)}`)
      assert.ok(st.rulesTurns >= 1)
    } finally { sch.dispose() }
    assert.equal(fake.count(), 0, 'dispose 应注销事件订阅')
  } finally { t.cleanup(store) }
})

test('SCH4 抽取抛错只记 lastError，不抛出、不影响后续轮次', async () => {
  const t = makeTmp('prts-sch4-'); const store = MemoryStore.open(t.db())
  try {
    store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: '一些内容 Profoto B10' })
    const bad: TextGenerator = { model: 'bad', async generate() { throw new Error('ollama down') } }
    const sch = attachMemoryScheduler({ store, generator: async () => bad, idleMs: 60_000 })
    try {
      await sch.runOnce() // 不抛
      const st = sch.stats()
      assert.ok(st.lastError !== null, '模型层失败要留痕')
      assert.match(st.lastError!, /ollama down|consolidateFacts/i)
      assert.ok(st.rulesTurns >= 1, '模型层失败不影响规则巩固成果')
      // 下一轮还能再跑
      await sch.runOnce()
    } finally { sch.dispose() }
  } finally { t.cleanup(store) }
})

test('SCH5 Ollama 探活：不可达端口返回 false 且结果进缓存', async () => {
  let calls = 0
  const probe = createOllamaProbe({
    baseUrl: 'http://127.0.0.1:1', // 不可能有服务的端口
    timeoutMs: 500,
    fetchImpl: (async () => { calls++; throw new Error('ECONNREFUSED') }) as unknown as typeof fetch,
  })
  assert.equal(await probe(), false)
  assert.equal(await probe(), false)
  assert.equal(calls, 1, '缓存期内不重复探测')
})

test('SCH6 嵌入阶段：embedder 在场时给 turn/fact 补向量并计数', async () => {
  const t = makeTmp('prts-sch6-'); const store = MemoryStore.open(t.db())
  try {
    const tid = store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: '实验室搬到 C 楼 203 室' })
    const fakeEmbedder = async () => ({ model: 'fake-embed', embed: async (ts: string[]) => ts.map(() => [0.5, 0.5, 0, 0]) })
    const sch = attachMemoryScheduler({ store, embedder: fakeEmbedder, idleMs: 60_000 })
    try {
      await sch.runOnce()
      const st = sch.stats()
      assert.ok(st.embedded >= 1, `应补成至少 1 条向量：${JSON.stringify(st)}`)
      const vs = store.vectorStats()
      assert.ok(vs.some(v => v.ownerKind === 'turn' && v.model === 'fake-embed'), `turn 向量应入库：${JSON.stringify(vs)}`)
      // 幂等：第二轮没有待补项。
      await sch.runOnce()
      assert.ok(sch.stats().embedded === st.embedded, '第二轮不应重复嵌入')
      void tid
    } finally { sch.dispose() }
  } finally { t.cleanup(store) }
})

test('SCH7 embedder 抛错：嵌入阶段记失败但不拖垮规则巩固', async () => {
  const t = makeTmp('prts-sch7-'); const store = MemoryStore.open(t.db())
  try {
    store.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: '实体巩固探针甲' })
    const broken = async () => { throw new Error('embed boom') }
    const sch = attachMemoryScheduler({ store, embedder: broken, idleMs: 60_000 })
    try {
      await sch.runOnce()
      const st = sch.stats()
      assert.equal(st.embedFailed, 1)
      assert.ok(st.rulesTurns >= 1, '嵌入失败不得拖垮规则巩固')
      assert.equal(st.lastError, null, '阶段内捕获，不算整轮失败')
    } finally { sch.dispose() }
  } finally { t.cleanup(store) }
})

/**
 * SCH9：`dispose()` 必须等**在飞的那一轮**收口，否则装配层「先 dispose 再关库」的
 * 顺序仍然会撞上 close 之后的库访问——真机 `/exit` 后那两行
 * `memory scheduler run failed: database is not open` 就是这个竞态。
 */
test('SCH9 dispose 等在飞的一轮：不提前返回、关库后不再报 run failed', async () => {
  const t = makeTmp('prts-sch9-'); const real = MemoryStore.open(t.db())
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  let blocked = false
  // 代理只拦一次 consolidateFacts：把在飞的一轮卡在 gate 上，模拟慢巩固。
  const store = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'consolidateFacts' && !blocked) {
        blocked = true
        return async () => { await gate; return { turns: 0, added: 0, stop: 'idle' as const } }
      }
      const v = Reflect.get(target, prop, receiver) as unknown
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v
    },
  }) as MemoryStore
  const logs: string[] = []
  const sch = attachMemoryScheduler({
    store, rulesMaxTurns: 0, factsLimit: 1, idleMs: 60_000,
    generator: async () => factGen(),
    log: (m) => logs.push(m),
  })
  try {
    const run = sch.runOnce()
    // 让 run 进入 consolidateFacts（等 gate）。
    while (!blocked) await sleep(1)
    const disposing = Promise.resolve(sch.dispose())
    const first = await Promise.race([
      disposing.then(() => 'settled' as const),
      sleep(50).then(() => 'running' as const),
    ])
    assert.equal(first, 'running', 'dispose 在在飞的一轮结束前就返回了——关库顺序仍会竞态')
    release()
    await disposing
    await run
    assert.equal(sch.stats().running, false)
    assert.deepEqual(logs.filter((l) => l.includes('run failed')), [], 'dispose 之后不得再打 run failed')
  } finally { real.close() }
})
