import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MemoryStore } from '../../src/memory/index.ts'
import { attachMemoryInjection } from '../../src/runtime/memory-inject.ts'

describe('memory-inject reinforce & auto-propose-pin (M1 认知回路)', () => {
  it('同会话注入事实仅强化 1 次，跨 3 次强化后高置信推断事实自动 proposed_pin=1（绝不越权 pinned=1）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prts-m1-reinf-'))
    const dbPath = join(dir, 'memory.sqlite')
    const store = MemoryStore.open(dbPath)
    try {
      const factId = store.assertFact({
        actor: 'model',
        subject: '博士',
        predicate: '使用',
        object: 'OpticStudio 26.0.1.27 光学仿真平台',
        slot: '光学仿真平台',
        provenance: 'inferred',
        confirmationBasis: 'model-inferred',
        confidence: 0.9,
      })

      type Handler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>
      let preStepHandler: Handler | undefined
      const hookCtx = {
        on(name: string, fn: Handler) {
          if (name === 'agent/pre-step') preStepHandler = fn
          return () => { preStepHandler = undefined }
        },
      }

      const handle = attachMemoryInjection(hookCtx as never, {
        store,
        factQuota: 2,
      })

      const invoke = async (sessionId: string, turn: number) => {
        assert.ok(preStepHandler)
        await preStepHandler(
          {
            agent: { session: { id: sessionId } },
            turn,
            step: 0,
            messages: [{ role: 'user', content: [{ type: 'text', text: 'OpticStudio 光学仿真平台参数是多少' }] }],
          },
          async () => ({ kind: 'enter', messages: [] }),
        )
      }

      // 同一会话内连续两轮触发：只强化 1 次
      await invoke('sess-1', 0)
      await invoke('sess-1', 1)
      let db = new DatabaseSync(dbPath, { readOnly: true })
      let row = db.prepare('SELECT access_count, pinned, proposed_pin FROM mem_facts WHERE fact_id = ?').get(factId) as {
        access_count: number; pinned: number; proposed_pin: number
      }
      db.close()
      assert.equal(row.access_count, 1, '同会话只应强化 1 次')
      assert.equal(row.proposed_pin, 0)
      assert.equal(row.pinned, 0)

      // 跨第 2、第 3 个独立会话再次命中：access_count 达到 3，自动 proposed_pin = 1 但 pinned 仍为 0
      await invoke('sess-2', 0)
      await invoke('sess-3', 0)
      db = new DatabaseSync(dbPath, { readOnly: true })
      row = db.prepare('SELECT access_count, pinned, proposed_pin FROM mem_facts WHERE fact_id = ?').get(factId) as {
        access_count: number; pinned: number; proposed_pin: number
      }
      db.close()
      assert.equal(row.access_count, 3)
      assert.equal(row.proposed_pin, 1, '跨 3 次强化后应自动提出 proposed_pin=1')
      assert.equal(row.pinned, 0, '严禁越权自动置 pinned=1')

      handle.dispose()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
