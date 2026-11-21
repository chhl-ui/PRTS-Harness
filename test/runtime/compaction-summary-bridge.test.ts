/**
 * 压缩摘要宿主桥（`docs/design-unbounded-context-2026-11-14.md` §5.2 第 3 条）：
 * DSH 触发上下文压缩写出 `compaction/summary` 会话事件时，宿主自动把摘要写入
 * `mem_summaries`（`subjectKind = 'compaction'`），并关联当前会话的 `sourceTurnIds`；
 * 检索开启 `summaryQuota` 命中该摘要时，经 `summary-expand` 回表带出原始 turn。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore } from '../../src/memory/index.ts'
import { attachCompactionSummaryBridge } from '../../src/runtime/compaction-summary-bridge.ts'
import { makeTmp } from '../support/tmp.ts'

type SessionEventListener = (session: unknown, event: unknown) => void

function fakeSessionCtx(): {
  ctx: { on(name: string, fn: SessionEventListener): () => void }
  emit(session: unknown, event: unknown): void
} {
  let listener: SessionEventListener | undefined
  return {
    ctx: {
      on(name: string, fn: SessionEventListener): () => void {
        if (name === 'session/event') listener = fn
        return () => { listener = undefined }
      },
    },
    emit(session: unknown, event: unknown): void {
      listener?.(session, event)
    },
  }
}

test('CSB1 收到 compaction/summary 事件：摘要落 mem_summaries 且带 sourceTurnIds，检索可经 summary-expand 回表原文', () => {
  const t = makeTmp('prts-csb1-')
  const store = MemoryStore.open(t.db('memory.sqlite'))
  try {
    const t1 = store.recordTurn({
      actor: 'system', sessionId: 'sess-compact-1', turnIndex: 0, speaker: 'user',
      text: '开头约束：代号 ALPHA-7391，通道走备用管。',
    })
    const t2 = store.recordTurn({
      actor: 'system', sessionId: 'sess-compact-1', turnIndex: 1, speaker: 'assistant',
      text: '已记录代号 ALPHA-7391 与备用管约束。',
    })

    const compactedSessions: string[] = []
    const bus = fakeSessionCtx()
    const bridge = attachCompactionSummaryBridge(bus.ctx, {
      store,
      onCompacted: (sid) => compactedSessions.push(sid),
    })
    try {
      bus.emit(
        { id: 'sess-compact-1' },
        {
          type: 'compaction/summary',
          seq: 12,
          data: {
            compactionId: 'cmp-001',
            summary: [
              { type: 'text', text: '早期阶段确定了核心运行参数与应急通信回退机制。' },
            ],
            shadowedRange: { start: 1, end: 10 },
            shadowedSeqs: [1, 2],
          },
        },
      )

      assert.equal(store.countSummaries(), 1, 'compaction/summary 应写入一条摘要')
      assert.deepEqual(compactedSessions, ['sess-compact-1'], '应通知 onCompacted 打开同会话记忆回填')

      // 搜索摘要里的词（原文里没有「应急通信回退机制」），通过 summary-expand 回表捞出原始 turn（含 ALPHA-7391）
      const hits = store.search({
        text: '应急通信回退机制',
        limit: 5,
        summaryQuota: 2,
      })
      const expandedTurns = hits.filter((h) => h.kind === 'turn' && h.recallPath === 'summary-expand')
      assert.equal(expandedTurns.length, 2, '命中压缩摘要后应回表展开关联的 2 条原始 turn')
      assert.deepEqual(expandedTurns.map((h) => h.id).sort(), [t1, t2].sort())
    } finally {
      bridge.dispose()
    }
  } finally {
    t.cleanup(store)
  }
})

test('CSB2 非 compaction/summary 事件、空摘要或无 sessionId 一律忽略，同 compactionId 幂等覆盖', () => {
  const t = makeTmp('prts-csb2-')
  const store = MemoryStore.open(t.db('memory.sqlite'))
  try {
    const bus = fakeSessionCtx()
    const bridge = attachCompactionSummaryBridge(bus.ctx, { store })
    try {
      bus.emit({ id: 's1' }, { type: 'assistant/message', data: { summary: [{ type: 'text', text: '无关事件' }] } })
      bus.emit({ id: 's1' }, { type: 'compaction/summary', data: { compactionId: 'c1', summary: [{ type: 'text', text: '   ' }] } })
      bus.emit({}, { type: 'compaction/summary', data: { compactionId: 'c1', summary: [{ type: 'text', text: '缺会话 id' }] } })
      assert.equal(store.countSummaries(), 0, '无关事件、空白摘要、缺 sessionId 均不得落库')

      // 同一 compactionId 二次到达幂等覆盖，不重复增行
      bus.emit({ id: 's1' }, { type: 'compaction/summary', data: { compactionId: 'c1', summary: [{ type: 'text', text: '第一版摘要' }] } })
      bus.emit({ id: 's1' }, { type: 'compaction/summary', data: { compactionId: 'c1', summary: [{ type: 'text', text: '第二版摘要' }] } })
      assert.equal(store.countSummaries(), 1, '同 compactionId 应幂等覆盖')
    } finally {
      bridge.dispose()
    }
  } finally {
    t.cleanup(store)
  }
})
