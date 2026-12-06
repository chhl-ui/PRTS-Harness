/**
 * 无向量记忆 P2-A：双人格 `persona_scope` 关系隔离回归测试（PS1–PS6）。
 *
 * 契约：
 * - 共享事实/世界状态/原则（mem_facts 等）双向共享；
 * - 关系观察（mem_observations.persona_scope）按频道隔离：
 *   - prts 频道可见 ['shared', 'prts']
 *   - priestess 频道可见 ['shared', 'priestess']
 *   - 未绑定/未知预设可见 ['shared']
 *   - 调用方不传 personaScopes 时保持全量向后兼容（保 479 题检索门禁逐位不变）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  MemoryStore,
  resolvePersonaScope,
  runReflector,
  visiblePersonaScopes,
} from '../../src/memory/index.ts'
import { buildTier1SnapshotFromMemory } from '../../src/runtime/tier1-snapshot.ts'
import { attachMemoryInjection } from '../../src/runtime/memory-inject.ts'
import { createMemoryTools } from '../../src/runtime/memory-tools.ts'
import { makeTmp } from '../support/tmp.ts'

test('PS1 resolvePersonaScope 与 visiblePersonaScopes 映射规则', () => {
  assert.equal(resolvePersonaScope('prts'), 'prts')
  assert.equal(resolvePersonaScope('PRTS'), 'prts')
  assert.equal(resolvePersonaScope('priestess'), 'priestess')
  assert.equal(resolvePersonaScope('Priestess'), 'priestess')
  assert.equal(resolvePersonaScope('shared'), 'shared')
  assert.equal(resolvePersonaScope(undefined), 'shared')
  assert.equal(resolvePersonaScope('unknown-preset'), 'shared')

  assert.deepEqual(visiblePersonaScopes('prts'), ['shared', 'prts'])
  assert.deepEqual(visiblePersonaScopes('priestess'), ['shared', 'priestess'])
  assert.deepEqual(visiblePersonaScopes('shared'), ['shared'])
  assert.deepEqual(visiblePersonaScopes(undefined), ['shared'])
})

test('PS2 MemoryStore 观察读写与 search(obsQuota) 按 personaScopes 双向隔离', () => {
  const tmp = makeTmp('prts-ps2')
  const store = MemoryStore.open(join(tmp.dir, 'memory.sqlite'))
  try {
    store.recordObservation({
      entityKey: '共事约定',
      summary: '通用约束：所有实验日志统一放 benchmark 目录',
      priority: 'P1',
      personaScope: 'shared',
      sourceTurnIds: [],
    })
    store.recordObservation({
      entityKey: '关系备注',
      summary: 'PRTS 战术台专属：汇报保持冷峻三段式',
      priority: 'P1',
      personaScope: 'prts',
      sourceTurnIds: [],
    })
    store.recordObservation({
      entityKey: '关系备注',
      summary: '普瑞赛斯专属：深夜聊起方舟旧日观测站',
      priority: 'P1',
      personaScope: 'priestess',
      sourceTurnIds: [],
    })

    // 1) listHotObservations 按 personaScopes 过滤
    const prtsHot = store.listHotObservations({ personaScopes: visiblePersonaScopes('prts') })
    assert.equal(prtsHot.length, 2)
    assert.ok(prtsHot.some((o) => o.personaScope === 'shared'))
    assert.ok(prtsHot.some((o) => o.personaScope === 'prts'))
    assert.ok(!prtsHot.some((o) => o.personaScope === 'priestess'), 'prts 不得看到 priestess 观察')

    const priestessHot = store.listHotObservations({ personaScopes: visiblePersonaScopes('priestess') })
    assert.equal(priestessHot.length, 2)
    assert.ok(priestessHot.some((o) => o.personaScope === 'shared'))
    assert.ok(priestessHot.some((o) => o.personaScope === 'priestess'))
    assert.ok(!priestessHot.some((o) => o.personaScope === 'prts'), 'priestess 不得看到 prts 观察')

    // 2) searchObservations 按 personaScopes 过滤
    const prtsSearch = store.searchObservations({
      text: '专属 关系备注',
      personaScopes: visiblePersonaScopes('prts'),
    })
    assert.equal(prtsSearch.length, 1)
    assert.equal(prtsSearch[0]!.personaScope, 'prts')

    const priestessSearch = store.searchObservations({
      text: '专属 关系备注',
      personaScopes: visiblePersonaScopes('priestess'),
    })
    assert.equal(priestessSearch.length, 1)
    assert.equal(priestessSearch[0]!.personaScope, 'priestess')

    // 3) search(obsQuota) 归档观察隔离 + 不传 personaScopes 全量兼容
    const archivedPrts = store.recordObservation({
      entityKey: '历史归档',
      summary: '归档信号：PRTS 内部巡检暗号 ALPHA',
      tier: 'archived',
      personaScope: 'prts',
      sourceTurnIds: [],
    })
    const archivedPriestess = store.recordObservation({
      entityKey: '历史归档',
      summary: '归档信号：普瑞赛斯私密约定 OMEGA',
      tier: 'archived',
      personaScope: 'priestess',
      sourceTurnIds: [],
    })
    assert.ok(archivedPrts && archivedPriestess)

    const hitsPrts = store.search({
      text: '归档信号',
      obsQuota: 5,
      personaScopes: visiblePersonaScopes('prts'),
    })
    const obsHitsPrts = hitsPrts.filter((h) => h.kind === 'observation')
    assert.equal(obsHitsPrts.length, 1)
    assert.match(obsHitsPrts[0]!.text, /ALPHA/)

    const hitsAll = store.search({ text: '归档信号', obsQuota: 5 })
    const obsHitsAll = hitsAll.filter((h) => h.kind === 'observation')
    assert.equal(obsHitsAll.length, 2, '未传 personaScopes 时保持向后兼容全量检索')
  } finally {
    store.close()
    tmp.cleanup()
  }
})

test('PS3 consolidateFacts 按来源会话 resolveSessionPersonaScope 写入对应 persona_scope', async () => {
  const tmp = makeTmp('prts-ps3')
  const store = MemoryStore.open(join(tmp.dir, 'memory.sqlite'))
  try {
    store.recordTurn({
      actor: 'system',
      sessionId: 'sess-priestess-1',
      turnIndex: 1,
      speaker: 'user',
      text: '普瑞赛斯，以后深夜聊天我们用轻松一点的语气。',
      occurredAtMs: Date.now(),
    })

    const res = await store.consolidateFacts({
      generator: {
        model: 'mock',
        generate: async () => JSON.stringify({
          facts: [],
          preferences: [],
          observations: [
            {
              entity: '对话氛围',
              summary: '博士希望深夜聊天时保持轻松语气',
              priority: 'P1',
              eventDate: null,
              sourceIndex: 0,
            },
          ],
        }),
      },
      resolveSessionPersonaScope: (sid) => (sid.includes('priestess') ? 'priestess' : 'prts'),
    })
    assert.equal(res.turns, 1)

    const priestessObs = store.listHotObservations({ personaScopes: ['priestess'] })
    assert.equal(priestessObs.length, 1)
    assert.equal(priestessObs[0]!.personaScope, 'priestess')

    const prtsVisible = store.listHotObservations({ personaScopes: visiblePersonaScopes('prts') })
    assert.equal(prtsVisible.length, 0, 'priestess 会话抽出的观察不得泄漏给 prts')
  } finally {
    store.close()
    tmp.cleanup()
  }
})

test('PS4 Reflector 按 personaScope 分桶合并，禁止跨人格合并串台', async () => {
  const tmp = makeTmp('prts-ps4')
  const store = MemoryStore.open(join(tmp.dir, 'memory.sqlite'))
  try {
    // 同一 entityKey 下：prts 有 2 条，priestess 有 2 条
    store.recordObservation({ entityKey: '称呼习惯', summary: 'PRTS 称呼记录 1：严格称博士', personaScope: 'prts', priority: 'P1', sourceTurnIds: [] })
    store.recordObservation({ entityKey: '称呼习惯', summary: 'PRTS 称呼记录 2：战报开头带编号', personaScope: 'prts', priority: 'P1', sourceTurnIds: [] })
    store.recordObservation({ entityKey: '称呼习惯', summary: '普瑞赛斯记录 1：偶尔用亲昵称呼', personaScope: 'priestess', priority: 'P1', sourceTurnIds: [] })
    store.recordObservation({ entityKey: '称呼习惯', summary: '普瑞赛斯记录 2：不带战报编号', personaScope: 'priestess', priority: 'P1', sourceTurnIds: [] })

    const res = await runReflector(store, {
      maxTokens: 1000,
      maxActiveCount: 1,
      generator: {
        model: 'mock',
        generate: async (prompt) => {
          // 确认每次合并 prompt 不会同时把两者的文本混在一个候选组里
          assert.ok(
            !(prompt.includes('PRTS 称呼记录 1') && prompt.includes('普瑞赛斯记录 1')),
            '同一次 Reflector 合并组不得混入不同 persona_scope 的观察',
          )
          const summary = prompt.includes('PRTS 称呼记录')
            ? 'PRTS 汇总：严格称博士且带战报编号'
            : '普瑞赛斯汇总：亲昵称呼不带编号'
          return JSON.stringify({ merged: [{ entity: '称呼习惯', summary, priority: 'P1', eventDate: null }] })
        },
      },
    })
    assert.equal(res.triggered, true)
    assert.equal(res.mergedGroups, 2)

    const prtsRows = store.listHotObservations({ personaScopes: ['prts'] })
    const priestessRows = store.listHotObservations({ personaScopes: ['priestess'] })
    assert.equal(prtsRows.length, 1)
    assert.equal(priestessRows.length, 1)
    assert.match(prtsRows[0]!.summary, /PRTS 汇总/)
    assert.match(priestessRows[0]!.summary, /普瑞赛斯汇总/)
  } finally {
    store.close()
    tmp.cleanup()
  }
})

test('PS5 Tier 1 冻结快照按 personaScope 隔离观察，共享 pinned 事实双向可见', () => {
  const tmp = makeTmp('prts-ps5')
  const store = MemoryStore.open(join(tmp.dir, 'memory.sqlite'))
  try {
    const fid = store.assertFact({
      actor: 'owner',
      subject: '博士',
      predicate: '常用软件',
      object: 'Zemax',
      slot: 'optics-tool',
      provenance: 'stated',
      confirmationBasis: 'owner-stated',
    })
    store.pinFact({ actor: 'owner', factId: fid })
    store.recordObservation({ entityKey: '共享动态', summary: '正在整理光学文档', personaScope: 'shared', priority: 'P1', sourceTurnIds: [] })
    store.recordObservation({ entityKey: '战术台', summary: 'PRTS 专属巡检备忘', personaScope: 'prts', priority: 'P1', sourceTurnIds: [] })
    store.recordObservation({ entityKey: '私语', summary: '普瑞赛斯专属夜晚约定', personaScope: 'priestess', priority: 'P1', sourceTurnIds: [] })

    const snapPrts = buildTier1SnapshotFromMemory(store, { includeObservations: true, personaScope: 'prts' })
    assert.ok(snapPrts !== null)
    assert.match(snapPrts.text, /Zemax/)
    assert.match(snapPrts.text, /正在整理光学文档/)
    assert.match(snapPrts.text, /PRTS 专属巡检备忘/)
    assert.doesNotMatch(snapPrts.text, /普瑞赛斯专属夜晚约定/)

    const snapPriestess = buildTier1SnapshotFromMemory(store, { includeObservations: true, personaScope: 'priestess' })
    assert.ok(snapPriestess !== null)
    assert.match(snapPriestess.text, /Zemax/)
    assert.match(snapPriestess.text, /正在整理光学文档/)
    assert.match(snapPriestess.text, /普瑞赛斯专属夜晚约定/)
    assert.doesNotMatch(snapPriestess.text, /PRTS 专属巡检备忘/)
  } finally {
    store.close()
    tmp.cleanup()
  }
})

test('PS6 Tier 3 memory-inject 与 prts_memory_recall 按会话人格自动隔离观察', async () => {
  const tmp = makeTmp('prts-ps6')
  const store = MemoryStore.open(join(tmp.dir, 'memory.sqlite'))
  try {
    store.recordObservation({
      entityKey: '星图约定',
      summary: '星图信号：PRTS 专属校准坐标',
      tier: 'archived',
      personaScope: 'prts',
      sourceTurnIds: [],
    })
    store.recordObservation({
      entityKey: '星图约定',
      summary: '星图信号：普瑞赛斯专属观星纪念',
      tier: 'archived',
      personaScope: 'priestess',
      sourceTurnIds: [],
    })

    const personaMap = new Map<string, 'prts' | 'priestess'>([
      ['sess-prts', 'prts'],
      ['sess-priestess', 'priestess'],
    ])

    // 1) prts_memory_recall (mode='observations')
    const registered = new Map<string, (args: unknown, exec?: unknown) => Promise<unknown>>()
    const tools = createMemoryTools(
      {
        register(def: Record<string, unknown>) {
          registered.set(String(def.name), def.execute as (args: unknown, exec?: unknown) => Promise<unknown>)
          return () => { registered.delete(String(def.name)) }
        },
      },
      {
        store,
        personaScopeForSession: (sid) => personaMap.get(sid),
      },
    )
    const recall = registered.get('prts_memory_recall')!
    const rPrts = await recall(
      { query: '星图信号', mode: 'observations' },
      { agent: { session: { id: 'sess-prts' } } },
    ) as { message: string }
    assert.match(rPrts.message, /PRTS 专属校准坐标/)
    assert.doesNotMatch(rPrts.message, /普瑞赛斯专属观星纪念/)

    const rPriestess = await recall(
      { query: '星图信号', mode: 'observations' },
      { agent: { session: { id: 'sess-priestess' } } },
    ) as { message: string }
    assert.match(rPriestess.message, /普瑞赛斯专属观星纪念/)
    assert.doesNotMatch(rPriestess.message, /PRTS 专属校准坐标/)
    tools.dispose()

    // 2) attachMemoryInject (obsQuota > 0)
    let hookFn: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    const inj = attachMemoryInjection(
      {
        on(_name, fn) {
          hookFn = fn
          return () => { hookFn = undefined }
        },
      },
      {
        store,
        obsQuota: 3,
        personaScopeForSession: (sid) => personaMap.get(sid),
      },
    )
    const runPreStep = async (sid: string): Promise<string> => {
      const res = await hookFn!(
        {
          agent: { session: { id: sid } },
          messages: [{ role: 'user', content: '帮我回想一下星图信号的相关记录' }],
          turn: 1,
          step: 0,
        },
        async () => ({ kind: 'enter', messages: [] }),
      ) as { kind: string; messages: Array<{ content?: unknown }> }
      return JSON.stringify(res.messages)
    }
    const outPrts = await runPreStep('sess-prts')
    assert.match(outPrts, /PRTS 专属校准坐标/)
    assert.doesNotMatch(outPrts, /普瑞赛斯专属观星纪念/)

    const outPriestess = await runPreStep('sess-priestess')
    assert.match(outPriestess, /普瑞赛斯专属观星纪念/)
    assert.doesNotMatch(outPriestess, /PRTS 专属校准坐标/)
    inj.dispose()
  } finally {
    store.close()
    tmp.cleanup()
  }
})
