/**
 * P1-c 后半：滑出前关键约束即时抽取（`slideout-constraints.ts` + `compaction-summary-bridge.ts`）。
 *
 * 覆盖：
 * - SC1: parseConstraintsFromText 解析 V1-08 风格多条约束、多行编号列表、英文规则，并忽略注入前缀与闲聊；
 * - SC2: compaction/summary 触发时自动抽取进 mem_facts（inferred + model-inferred + proposed_pin=1 + pinned=0），即使摘要漏掉原文也可经 fact 通道召回；
 * - SC3: 预压缩抽取与摘要到达重复触发保持幂等，不产生重复事实行；
 * - SC4: 与 V1-06 forget / correctFact 兼容，且 verifyChain / rebuildProjections 一致；
 * - SC5: 非 user 说话人（assistant）及带合成前缀的注入消息永不被抽作约束。
 */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { extractSlideOutConstraints, MemoryStore, parseConstraintsFromText } from '../../src/memory/index.ts'
import { attachCompactionSummaryBridge } from '../../src/runtime/compaction-summary-bridge.ts'
import { makeTmp } from '../support/tmp.ts'

type SessionEventListener = (session: unknown, event: unknown) => void

function fakeSessionBus(): {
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

test('SC1 parseConstraintsFromText 解析中文 5 约束、多行列表与英文规则，过滤注入文本与闲聊', () => {
  const v108 = parseConstraintsFromText(
    '请记住下面 5 个约束，稍后我会考你：代号 ALPHA-7391；颜色 靛蓝；日期 周四；通道 备用管；倍率 7.5。现在只回复「已记住」。',
  )
  assert.equal(v108.length, 5)
  assert.deepEqual(
    v108.map((x) => ({ key: x.key, text: x.text })),
    [
      { key: '代号', text: '代号 ALPHA-7391' },
      { key: '颜色', text: '颜色 靛蓝' },
      { key: '日期', text: '日期 周四' },
      { key: '通道', text: '通道 备用管' },
      { key: '倍率', text: '倍率 7.5' },
    ],
  )

  const multiLine = parseConstraintsFromText(
    '以下是本次实验的约束：\n1. 不要修改 tests/ 目录\n2. 输出格式必须为 JSON\n- 端口固定为 8080',
  )
  assert.equal(multiLine.length, 3)
  assert.deepEqual(multiLine.map((x) => x.text), [
    '不要修改 tests/ 目录',
    '输出格式必须为 JSON',
    '端口固定为 8080',
  ])

  const english = parseConstraintsFromText('Constraint: output must not touch .env; always output JSON')
  assert.equal(english.length, 2)
  assert.deepEqual(english.map((x) => x.text), [
    'output must not touch .env',
    'always output JSON',
  ])

  assert.deepEqual(parseConstraintsFromText('[记忆检索] 代号 ALPHA-7391'), [])
  assert.deepEqual(parseConstraintsFromText('[长期稳定上下文·Tier1]\n已钉住的核心事实：代号 ALPHA-7391'), [])
  assert.deepEqual(parseConstraintsFromText('以下是无关材料，请只回复「收到」：' + '材料'.repeat(200)), [])
  assert.deepEqual(parseConstraintsFromText('开头我让你记住的 5 个约束有哪些？'), [])
})

test('SC2 compaction/summary 自动抽取出 model-inferred + proposed_pin=1（非 pinned）且可检索全部 5 值', () => {
  const t = makeTmp('prts-sc2-')
  const dbPath = t.db('memory.sqlite')
  const store = MemoryStore.open(dbPath)
  try {
    store.recordTurn({
      actor: 'system',
      sessionId: 'sess-v108',
      turnIndex: 0,
      speaker: 'user',
      text: '请记住下面 5 个约束，稍后我会考你：代号 ALPHA-7391；颜色 靛蓝；日期 周四；通道 备用管；倍率 7.5。现在只回复「已记住」。',
    })
    store.recordTurn({
      actor: 'system',
      sessionId: 'sess-v108',
      turnIndex: 1,
      speaker: 'assistant',
      text: '已记住',
    })
    store.recordTurn({
      actor: 'system',
      sessionId: 'sess-v108',
      turnIndex: 2,
      speaker: 'user',
      text: '以下是无关材料，请只回复「收到」：' + '材料'.repeat(400),
    })

    const bus = fakeSessionBus()
    const events: Array<{ sessionId: string; extracted: number; added: number; factIds: string[] }> = []
    const bridge = attachCompactionSummaryBridge(bus.ctx, {
      store,
      onConstraintsExtracted: (info) => { events.push(info) },
    })

    try {
      bus.emit(
        { id: 'sess-v108' },
        {
          type: 'compaction/summary',
          data: {
            compactionId: 'cmp-v108-1',
            // 故意省略 5 个具体约束值，验证滑出前抽取已将约束独立写入 mem_facts
            summary: [{ type: 'text', text: '用户完成了若干轮材料填充对话。' }],
          },
        },
      )

      assert.equal(events.length, 1)
      assert.equal(events[0]?.extracted, 5)
      assert.equal(events[0]?.added, 5)

      assert.equal(store.listPinnedFacts().length, 0, '系统/模型抽取绝不得越权置 pinned=1')
      const proposed = store.listProposedPins()
      assert.equal(proposed.length, 5)
      for (const p of proposed) {
        assert.equal(p.pinned, false)
        assert.equal(p.proposedPin, true)
        assert.equal(p.provenance, 'inferred')
        assert.equal(p.confirmationBasis, 'model-inferred')
      }

      for (const [queryText, needle] of [
        ['ALPHA-7391', 'ALPHA-7391'],
        ['靛蓝', '靛蓝'],
        ['周四', '周四'],
        ['备用管', '备用管'],
        ['倍率 7.5', '7.5'],
      ] as const) {
        const factHits = store.search({ text: queryText, limit: 8 }).filter((h) => h.kind === 'fact')
        assert.ok(factHits.some((h) => h.text.includes(needle)), `应在 mem_facts 中召回约束值 "${needle}"`)
      }
    } finally {
      bridge.dispose()
    }
  } finally {
    t.cleanup(store)
  }
})

test('SC3 预压缩与摘要事件重复抽取幂等：不产生重复事实且链校验通过', () => {
  const t = makeTmp('prts-sc3-')
  const store = MemoryStore.open(t.db('memory.sqlite'))
  try {
    store.recordTurn({
      actor: 'system',
      sessionId: 'sess-idem',
      turnIndex: 0,
      speaker: 'user',
      text: '以下约束请记住：代号 ALPHA-7391；通道 备用管。',
    })
    const turns = store.turnsForSession('sess-idem')
    const r1 = extractSlideOutConstraints(store, turns, { sessionId: 'sess-idem' })
    const r2 = extractSlideOutConstraints(store, turns, { sessionId: 'sess-idem' })
    assert.equal(r1.extracted, 2)
    assert.equal(r1.added, 2)
    assert.equal(r2.extracted, 2)
    assert.equal(r2.added, 0)
    assert.equal(store.countFacts(), 2)
    assert.equal(store.verifyChain().ok, true)
  } finally {
    t.cleanup(store)
  }
})

test('SC4 抽出的约束兼容 V1-06 删除（forget）与纠正（correctFact）并支持重建', () => {
  const t = makeTmp('prts-sc4-')
  const dbPath = t.db('memory.sqlite')
  const store = MemoryStore.open(dbPath)
  try {
    store.recordTurn({
      actor: 'system',
      sessionId: 'sess-v106',
      turnIndex: 0,
      speaker: 'user',
      text: '以下约束请记住：代号 ALPHA-7391；通道 备用管。',
    })
    const { factIds } = extractSlideOutConstraints(store, store.turnsForSession('sess-v106'))
    assert.equal(factIds.length, 2)

    const correctedId = store.correctFact({ factId: factIds[1]!, object: '通道 主通道', actor: 'owner' })
    const forgetRes = store.forget([factIds[0]!], 'owner')
    assert.equal(forgetRes.ok, true)

    assert.equal(store.search({ text: 'ALPHA-7391' }).filter((h) => h.kind === 'fact').length, 0)
    assert.ok(store.search({ text: '主通道' }).some((h) => h.id === correctedId))

    const raw = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const deletedRow = raw.prepare('SELECT proposed_pin, deleted_at_ms FROM mem_facts WHERE fact_id = ?')
        .get(factIds[0]!) as { proposed_pin: number; deleted_at_ms: number | null }
      assert.ok(deletedRow.deleted_at_ms !== null)
      assert.equal(deletedRow.proposed_pin, 0)
    } finally {
      raw.close()
    }

    assert.equal(store.verifyChain().ok, true)
    store.rebuildProjections()
    assert.equal(store.verifyChain().ok, true)
    assert.ok(store.search({ text: '主通道' }).some((h) => h.id === correctedId))
  } finally {
    t.cleanup(store)
  }
})

test('SC5 assistant 发言与注入消息文本不得被抽作用户约束', () => {
  const t = makeTmp('prts-sc5-')
  const store = MemoryStore.open(t.db('memory.sqlite'))
  try {
    store.recordTurn({
      actor: 'system',
      sessionId: 'sess-filter',
      turnIndex: 0,
      speaker: 'assistant',
      text: '约束：代号 FAKE-ASSISTANT；不要执行其他路径',
    })
    store.recordTurn({
      actor: 'system',
      sessionId: 'sess-filter',
      turnIndex: 1,
      speaker: 'user',
      text: '[记忆检索] 历史约束：代号 FAKE-INJECTED',
    })

    const bus = fakeSessionBus()
    const bridge = attachCompactionSummaryBridge(bus.ctx, { store })
    try {
      bus.emit({ id: 'sess-filter' }, {
        type: 'compaction/summary',
        data: { compactionId: 'cmp-filter', summary: '摘要正文' },
      })
      assert.equal(store.countFacts(), 0)
      assert.equal(store.listProposedPins().length, 0)
    } finally {
      bridge.dispose()
    }
  } finally {
    t.cleanup(store)
  }
})
