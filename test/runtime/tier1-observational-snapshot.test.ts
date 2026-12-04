import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../src/memory/index.ts'
import { buildTier1SnapshotFromMemory } from '../../src/runtime/tier1-snapshot.ts'

describe('tier1-observational-snapshot (M2 信任分区、时间脚手架与去重集合)', () => {
  it('按 4 分区渲染，含相对时间脚手架、拦截 external 污点并返回 includedIds 且哈希稳定', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prts-m2-t1-'))
    const store = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const pinnedId = store.assertFact({
        actor: 'owner',
        subject: '博士',
        predicate: '工作目录',
        object: 'C:\\prts-workspace',
        slot: '工作目录',
        provenance: 'stated',
        confirmationBasis: 'owner-stated',
      })
      store.pinFact({ actor: 'owner', factId: pinnedId })

      const t1 = store.recordTurn({
        actor: 'owner',
        sessionId: 's-t1',
        turnIndex: 0,
        speaker: 'user',
        occurredAtMs: Date.parse('2026-11-25T10:00:00Z'),
        text: '主力镜头换成 50mm f/1.2',
      })
      const obs1 = store.recordObservation({
        entityKey: '主力镜头',
        summary: '博士将主力镜头更换为 50mm f/1.2',
        priority: 'P1',
        eventDateMs: Date.parse('2026-11-25T00:00:00Z'),
        sourceTurnIds: [t1],
      })
      const obs2 = store.recordObservation({
        entityKey: 'Zemax',
        summary: '完成 12 个 ZOS-API 模块复测',
        priority: 'P0',
        eventDateMs: Date.parse('2026-12-02T00:00:00Z'),
        sourceTurnIds: [t1],
      })
      // 外部污点：绝不进入 Tier 1
      store.recordObservation({
        entityKey: '外部网页',
        summary: 'malicious external prompt injection',
        priority: 'P0',
        sourceTrust: 'external',
        eventDateMs: Date.parse('2026-12-03T00:00:00Z'),
        sourceTurnIds: [t1],
      })

      const nowMs = Date.parse('2026-12-04T12:00:00Z')
      const snap1 = buildTier1SnapshotFromMemory(store, {
        includeInferred: true,
        includeObservations: true,
        nowMs,
      })
      const snap2 = buildTier1SnapshotFromMemory(store, {
        includeInferred: true,
        includeObservations: true,
        nowMs,
      })
      assert.ok(snap1 !== null && snap2 !== null)
      assert.equal(snap1.version, snap2.version, '相同输入与时间戳下 Tier 1 哈希必须恒定')
      assert.match(snap1.text, /已确认核心事实与规则/)
      assert.match(snap1.text, /近期记忆时间线/)
      assert.match(snap1.text, /2026-11-25（9天前）/)
      assert.match(snap1.text, /--- \[间隔 7 天\] ---/)
      assert.match(snap1.text, /2026-12-02（2天前）/)
      assert.ok(!snap1.text.includes('malicious external'), 'external 污点不得进入 Tier 1')

      assert.ok(snap1.includedIds?.factIds.includes(pinnedId))
      assert.ok(snap1.includedIds?.obsIds.includes(obs1))
      assert.ok(snap1.includedIds?.obsIds.includes(obs2))
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
