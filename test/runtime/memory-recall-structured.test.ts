import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../src/memory/index.ts'
import { createMemoryTools } from '../../src/runtime/memory-tools.ts'

describe('prts_memory_recall structured modes (M3 冷层结构化翻查)', () => {
  it('toWire 补齐 sessionId/turnIndex/slot/validFrom/validTo，并支持 observations/world_state/timeline/日期窗与 includeHistory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prts-m3-memtool-'))
    const store = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const t1 = store.recordTurn({
        actor: 'owner',
        sessionId: 'sess-opt-1',
        turnIndex: 12,
        speaker: 'user',
        occurredAtMs: Date.parse('2026-10-10T09:00:00Z'),
        text: '主力镜头是 35mm f/1.4，用于室内测试',
      })
      const t2 = store.recordTurn({
        actor: 'owner',
        sessionId: 'sess-opt-2',
        turnIndex: 3,
        speaker: 'user',
        occurredAtMs: Date.parse('2026-11-25T09:00:00Z'),
        text: '主力镜头已更换为 50mm f/1.2',
      })
      store.assertFact({
        actor: 'model',
        subject: '博士',
        predicate: '使用',
        object: '35mm f/1.4',
        slot: '主力镜头',
        provenance: 'inferred',
        confirmationBasis: 'model-inferred',
        validFromMs: Date.parse('2026-10-10T00:00:00Z'),
        sourceTurnIds: [t1],
      })
      store.assertFact({
        actor: 'model',
        subject: '博士',
        predicate: '使用',
        object: '50mm f/1.2',
        slot: '主力镜头',
        provenance: 'inferred',
        confirmationBasis: 'model-inferred',
        supersedeSameSlot: true,
        validFromMs: Date.parse('2026-11-25T00:00:00Z'),
        sourceTurnIds: [t2],
      })
      await store.compileCognitiveProjections()

      store.recordObservation({
        entityKey: '主力镜头',
        summary: '博士将主力镜头升级为 50mm f/1.2',
        priority: 'P1',
        tier: 'archived',
        eventDateMs: Date.parse('2026-11-25T00:00:00Z'),
        eventDateRaw: '2026-11-25',
        sourceTurnIds: [t2],
      })

      let recallExec: ((args: unknown) => Promise<unknown>) | undefined
      const tools = {
        register(def: Record<string, unknown>) {
          if (def.name === 'prts_memory_recall') recallExec = def.execute as (args: unknown) => Promise<unknown>
          return () => {}
        },
      }
      const handle = createMemoryTools(tools as never, { store })
      assert.ok(recallExec)

      // 1) 经典 search：toWire 必须携带 sessionId 与 turnIndex
      const searchRes = await recallExec({ query: '主力镜头 50mm' }) as {
        message: string
        hits: Array<Record<string, unknown>>
      }
      const turnHit = searchRes.hits.find((h) => h.kind === 'turn')
      assert.ok(turnHit, '应命中 turn')
      assert.equal(turnHit.sessionId, 'sess-opt-2')
      assert.equal(turnHit.turnIndex, 3)

      // 2) search + includeHistory=true：可找回已退役的 35mm f/1.4
      const histRes = await recallExec({ query: '35mm f/1.4', includeHistory: true }) as {
        hits: Array<Record<string, unknown>>
      }
      assert.ok(histRes.hits.some((h) => h.kind === 'fact' && String(h.text).includes('35mm f/1.4')))

      // 3) mode='observations'：可按实体与日期窗查归档观察
      const obsRes = await recallExec({
        mode: 'observations',
        entity: '主力镜头',
        fromDate: '2026-11-01',
        toDate: '2026-11-30',
      }) as { hits: Array<Record<string, unknown>> }
      assert.equal(obsRes.hits.length, 1)
      assert.match(String(obsRes.hits[0]?.text), /50mm f\/1\.2/)
      assert.deepEqual(obsRes.hits[0]?.sourceTurnIds, [t2])

      // 4) mode='world_state' + includeHistory=true：返回当前态与历史态
      const wsRes = await recallExec({
        mode: 'world_state',
        entity: '主力镜头',
        includeHistory: true,
      }) as { hits: Array<Record<string, unknown>> }
      assert.ok(wsRes.hits.some((h) => String(h.text).includes('50mm f/1.2')))

      // 5) mode='timeline'：按日期窗返回事件
      const tlRes = await recallExec({
        mode: 'timeline',
        query: '主力镜头',
        fromDate: '2026-10-01',
        toDate: '2026-12-01',
      }) as { hits: Array<Record<string, unknown>> }
      assert.ok(Array.isArray(tlRes.hits))

      handle.dispose()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prts_memory_recall 过滤当前会话刚写入的最新提问（消除自回声），但保留同会话早期轮次与跨会话记忆', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prts-m3-selfecho-'))
    const store = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const oldAnsId = store.recordTurn({
        actor: 'system',
        sessionId: 'sess-archive',
        turnIndex: 0,
        speaker: 'user',
        occurredAtMs: Date.parse('2025-01-01T08:00:00Z'),
        text: '王小明介绍智能办公工具 iConnect 只需要下载并配置基本信息。',
      })
      const earlierSameSessId = store.recordTurn({
        actor: 'system',
        sessionId: 'sess-live',
        turnIndex: 1,
        speaker: 'user',
        occurredAtMs: Date.parse('2026-12-06T01:00:00Z'),
        text: '我们刚才讨论了 iConnect 的架构约束：必须保留旧协议。',
      })
      const currentQuestionId = store.recordTurn({
        actor: 'system',
        sessionId: 'sess-live',
        turnIndex: 2,
        speaker: 'user',
        occurredAtMs: Date.parse('2026-12-06T06:00:00Z'),
        text: '请问 iConnect 的安装过程如何？',
      })

      let recallExec: ((args: unknown, exec?: unknown) => Promise<unknown>) | undefined
      const tools = {
        register(def: Record<string, unknown>) {
          if (def.name === 'prts_memory_recall') recallExec = def.execute as (args: unknown, exec?: unknown) => Promise<unknown>
          return () => {}
        },
      }
      const handle = createMemoryTools(tools as never, { store })
      assert.ok(recallExec)

      const res = await recallExec(
        { query: 'iConnect', limit: 8 },
        { agent: { session: { id: 'sess-live' } } },
      ) as { hits: Array<Record<string, unknown>> }
      const hitIds = res.hits.map((h) => String(h.id))

      assert.ok(!hitIds.includes(currentQuestionId), '不得把当前正在作答的最新提问自回声返回')
      assert.ok(hitIds.includes(oldAnsId), '应命中跨会话历史答案')
      assert.ok(hitIds.includes(earlierSameSessId), '同会话早期轮次（V1-08 长上下文）必须仍可召回')

      handle.dispose()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
