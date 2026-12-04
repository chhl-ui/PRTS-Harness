import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../src/memory/index.ts'
import { createSessionTools } from '../../src/runtime/session-tools.ts'

describe('prts_session_recall window & date filter (M3 长会话邻域回读)', () => {
  it('长会话第 75 轮可通过 aroundTurnIndex/radius 精准展开，目录模式支持 fromDate/toDate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prts-m3-sesstool-'))
    const store = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      for (let i = 0; i < 90; i++) {
        store.recordTurn({
          actor: 'owner',
          sessionId: 'sess-long-90',
          turnIndex: i,
          speaker: i % 2 === 0 ? 'user' : 'assistant',
          occurredAtMs: Date.parse('2026-11-20T10:00:00Z') + i * 60_000,
          text: i === 75 ? '第75轮核心结论：非球面系数 k = -0.812' : `第${i}轮普通记录`,
        })
      }
      store.recordTurn({
        actor: 'owner',
        sessionId: 'sess-oct',
        turnIndex: 0,
        speaker: 'user',
        occurredAtMs: Date.parse('2026-10-05T10:00:00Z'),
        text: '十月份的历史会话',
      })

      let recallExec: ((args: unknown) => Promise<unknown>) | undefined
      const tools = {
        register(def: Record<string, unknown>) {
          if (def.name === 'prts_session_recall') recallExec = def.execute as (args: unknown) => Promise<unknown>
          return () => {}
        },
      }
      const handle = createSessionTools(tools as never, { store })
      assert.ok(recallExec)

      // 1) aroundTurnIndex=75, radius=5 -> 精确返回 70..80 共 11 轮，且包含第 75 轮核心结论
      const winRes = await recallExec({
        sessionId: 'sess-long-90',
        aroundTurnIndex: 75,
        radius: 5,
      }) as {
        sessionId: string
        count: number
        turns: Array<{ turnIndex: number; text: string }>
      }
      assert.equal(winRes.sessionId, 'sess-long-90')
      assert.equal(winRes.count, 11)
      assert.equal(winRes.turns[0]?.turnIndex, 70)
      assert.equal(winRes.turns[winRes.turns.length - 1]?.turnIndex, 80)
      assert.ok(winRes.turns.some((t) => t.turnIndex === 75 && t.text.includes('-0.812')))

      // 2) 目录模式日期过滤：仅保留 2026-11-01 .. 2026-11-30 的会话
      const dirRes = await recallExec({
        fromDate: '2026-11-01',
        toDate: '2026-11-30',
      }) as {
        sessions: Array<{ sessionId: string }>
      }
      assert.deepEqual(dirRes.sessions.map((s) => s.sessionId), ['sess-long-90'])

      handle.dispose()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
