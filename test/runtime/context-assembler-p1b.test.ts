/**
 * P1-b 统一上下文装配器（`assembly.ts` + `token-budget.ts` + `tier1-snapshot.ts` + `Context Manifest`）测试。
 *
 * 覆盖：
 * - PB1: resolveTierBudget 对已知/未知窗口扣减 tier0 + tier1 + tier2 并正确夹断；
 * - PB2: attachAssembly 动态计入 Tier 0–2 实际占用，触发 Tier 3 按优先级整链裁剪，memory 保留且不丢 Tier 1；
 * - PB3: Tier 1 会话开场冻结（s1 会话中新增 pinned 不改写 s1 前缀与 tier1Version，新会话 s2 并入新版）；
 * - PB4: 完整 Context Manifest 经 MemoryStore.recordInjection 落链并可经 injectionRecords 读回，verifyChain 与 rebuildProjections 一致；
 * - PB5: 100 轮压测下装配 P95 <= 1000ms（V1-16 延迟基线）。
 */
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { MemoryStore } from '../../src/memory/index.ts'
import { attachAssembly } from '../../src/runtime/assembly.ts'
import { buildTier1SnapshotFromMemory } from '../../src/runtime/tier1-snapshot.ts'
import { resolveTierBudget, resolveTokenBudget } from '../../src/runtime/token-budget.ts'
import { makeTmp } from '../support/tmp.ts'

type Decision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[] }
type Handler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

function makeHookCtx() {
  const handlers: Handler[] = []
  return {
    ctx: {
      on(_name: string, fn: Handler): () => void {
        handlers.push(fn)
        return () => {
          const i = handlers.indexOf(fn)
          if (i >= 0) handlers.splice(i, 1)
        }
      },
    },
    async dispatch(payload: unknown): Promise<Decision> {
      let i = 0
      const next = (): Promise<unknown> => {
        const h = handlers[i++]
        if (h === undefined) {
          const claimed = (payload as { messages?: unknown[] }).messages ?? []
          return Promise.resolve({ kind: 'enter', messages: [...claimed] })
        }
        return h(payload, next)
      }
      return await next() as Decision
    },
  }
}

function chainHandler(prefix: string, text: string): Handler {
  return async (_payload, next) => {
    const decision = await next() as Decision
    if (decision.kind !== 'enter') return decision
    return {
      ...decision,
      messages: [...decision.messages, { id: `${prefix}-msg`, role: 'user', content: [{ type: 'text', text }] }],
    }
  }
}

test('PB1 resolveTierBudget 汇总 Tier 0–2 已用并准确扣减 Tier 3 预算', () => {
  // 128_000 - 8_192 - 2_048 = 117_760；扣除 tier0=1000, tier1=500, tier2=100_000 -> 16_260
  const known = resolveTierBudget({
    contextWindow: 128_000,
    tier0Tokens: 1_000,
    tier1Tokens: 500,
    tier2Tokens: 100_000,
  })
  assert.equal(known.tier0, 1_000)
  assert.equal(known.tier1, 500)
  assert.equal(known.tier2, 100_000)
  assert.equal(known.usedTokens, 101_500)
  assert.equal(known.tier3Budget, 16_260)

  // 未知窗口走 unknownBudgetTokens=4000 再扣 usedTokens
  const unknown = resolveTierBudget({
    contextWindow: null,
    tier0Tokens: 800,
    tier1Tokens: 200,
    tier2Tokens: 1_500,
  })
  assert.equal(unknown.usedTokens, 2_500)
  assert.equal(unknown.tier3Budget, 1_500)

  // 非法负值/NaN 按 0 处理，超限钳位到 0
  const clamped = resolveTierBudget({
    contextWindow: 20_000,
    tier0Tokens: -50,
    tier1Tokens: Number.NaN,
    tier2Tokens: 15_000,
  })
  assert.equal(clamped.usedTokens, 15_000)
  assert.equal(clamped.tier3Budget, 0)
})

test('PB2 Tier 0–2 占用动态收紧 Tier 3 预算并保底 memory，Tier 1 不受 Tier 3 裁剪影响也不被 Tier 2 重复计数', async () => {
  const hook = makeHookCtx()
  const records: Array<Record<string, unknown>> = []
  // deriveMessages 返回上一轮（含 tier1-xxx 与两条真实对话，各 200 chars = 100 tokens）
  const history = [
    { id: 'tier1-abc', role: 'user', content: [{ type: 'text', text: 't'.repeat(400) }] },
    { id: 'prev-u1', role: 'user', content: [{ type: 'text', text: 'u'.repeat(200) }] },
    { id: 'prev-a1', role: 'assistant', content: [{ type: 'text', text: 'a'.repeat(200) }] },
  ]
  const assembly = attachAssembly(hook.ctx as never, {
    estimateTier0Tokens: () => 500,
    buildTier1: () => ({
      version: 'v-fixed',
      text: 't'.repeat(400), // 200 tokens
      entries: [{ id: 'fact-pinned-1', version: 'v-fixed', tokens: 200 }],
    }),
    // 窗口 12_000：12_000 - 8_192 - 2_048 = 1_760；
    // 首轮无 history：used = 500 + 200 + 0 = 700 -> tier3Budget = 1_060（600 全部装得下）
    // 次轮含 200 tokens history（tier1-abc 被过滤，不重复计）：used = 500 + 200 + 200 = 900 -> tier3Budget = 860? 设更紧的预算测裁剪
    budget: (stepCtx) => ({
      maxTokens: resolveTokenBudget({
        contextWindow: 11_440, // 11_440 - 10_240 = 1_200 总可用；首轮剩 500，次轮剩 300
        usedTokens: stepCtx.usedTokens,
      }),
    }),
    record: (rec) => { records.push(rec as unknown as Record<string, unknown>) },
  })
  // 三条 Tier 3 链，各 400 chars = 200 tokens（共 600 tokens）：
  // 首轮 budget=500 -> 裁 1 条（proactive 被裁，memory+skill 400 留下）
  // 次轮 budget=300 -> 再裁（memory 200 留下，skill & proactive 均裁）
  hook.ctx.on('agent/pre-step', chainHandler('mem', 'm'.repeat(400)))
  hook.ctx.on('agent/pre-step', chainHandler('skill', 's'.repeat(400)))
  hook.ctx.on('agent/pre-step', chainHandler('proactive', 'p'.repeat(400)))

  try {
    // Turn 1: 空历史
    const d1 = await hook.dispatch({
      agent: { session: { id: 's-dyn', deriveMessages: () => [] } },
      turn: 0,
      step: 0,
      messages: [{ id: 'u1' }],
    })
    assert.equal(d1.kind, 'enter')
    const ids1 = d1.kind === 'enter' ? d1.messages.map((m) => String((m as { id?: string }).id)) : []
    assert.ok(ids1.includes('tier1-v-fixed'), '首轮必须注入 tier1')
    assert.ok(ids1.includes('mem-msg'), 'memory 必须保留')
    assert.ok(ids1.includes('skill-msg'), 'skill 在预算 500 内应保留')
    assert.ok(!ids1.includes('proactive-msg'), 'proactive 应被裁剪')

    // Turn 2: history 有 tier1-abc + 两条普通对话（共 200 tokens）
    const d2 = await hook.dispatch({
      agent: { session: { id: 's-dyn', deriveMessages: () => history } },
      turn: 1,
      step: 0,
      messages: [{ id: 'u2' }],
    })
    const ids2 = d2.kind === 'enter' ? d2.messages.map((m) => String((m as { id?: string }).id)) : []
    assert.ok(!ids2.includes('tier1-v-fixed'), '同会话第二轮不重复追加 tier1')
    assert.ok(ids2.includes('mem-msg'), 'memory 在 300 预算下仍必须保留')
    assert.ok(!ids2.includes('skill-msg'), '历史增长挤占 Tier 3 预算后，skill 也应被裁')

    const r1 = records[0] as { tierTokens?: { tier0: number; tier1: number; tier2: number; tier3: number }; budgetTokens?: number }
    const r2 = records[1] as { tierTokens?: { tier0: number; tier1: number; tier2: number; tier3: number }; budgetTokens?: number }
    assert.deepEqual(r1.tierTokens, { tier0: 500, tier1: 200, tier2: 0, tier3: 400 })
    assert.equal(r1.budgetTokens, 500)
    assert.deepEqual(r2.tierTokens, { tier0: 500, tier1: 200, tier2: 200, tier3: 200 })
    assert.equal(r2.budgetTokens, 300)
  } finally {
    assembly.dispose()
  }
})

test('PB3 Tier 1 会话开场冻结：同会话中新增 pinned 不改写 Tier 1，新会话才并入新版', async () => {
  const t = makeTmp('prts-p1b-freeze-')
  const store = MemoryStore.open(t.db('memory.sqlite'))
  try {
    store.assertFact({
      actor: 'owner', subject: '博士', predicate: '工作流', object: '先核对磁盘真值再下结论',
      provenance: 'stated', confirmationBasis: 'owner-stated', slot: '核对', pinned: true,
    })

    let snapshotBuildCalls = 0
    const hook = makeHookCtx()
    const assembly = attachAssembly(hook.ctx as never, {
      buildTier1: () => {
        snapshotBuildCalls += 1
        return buildTier1SnapshotFromMemory(store)
      },
    })
    try {
      // s1 Turn 1：注入 Tier 1 v1
      const s1t1 = await hook.dispatch({ agent: { session: { id: 's1' } }, turn: 0, step: 0, messages: [{ id: 'u1' }] })
      const v1 = assembly.tier1VersionFor('s1')
      assert.ok(typeof v1 === 'string' && v1.length === 16)
      assert.equal(snapshotBuildCalls, 1)
      const msgs1 = s1t1.kind === 'enter' ? s1t1.messages : []
      assert.equal(msgs1.filter((m) => String((m as { id?: string }).id).startsWith('tier1-')).length, 1)

      // 会话期间新增了一条 pinned 事实
      store.assertFact({
        actor: 'owner', subject: '博士', predicate: '规范', object: '所有新列经迁移函数幂等追加',
        provenance: 'stated', confirmationBasis: 'owner-stated', slot: '迁移', pinned: true,
      })

      // s1 Turn 2：前缀冻结，不得重算或重注 Tier 1
      const s1t2 = await hook.dispatch({ agent: { session: { id: 's1' } }, turn: 1, step: 0, messages: [{ id: 'u2' }] })
      assert.equal(assembly.tier1VersionFor('s1'), v1, '同会话 tier1Version 必须保持不变')
      assert.equal(snapshotBuildCalls, 1, '同会话第二轮不得重新构建 Tier 1 快照')
      const msgs2 = s1t2.kind === 'enter' ? s1t2.messages : []
      assert.equal(msgs2.filter((m) => String((m as { id?: string }).id).startsWith('tier1-')).length, 0)

      // s2 Turn 1：新会话开场，合并新版 pinned 事实
      const s2t1 = await hook.dispatch({ agent: { session: { id: 's2' } }, turn: 0, step: 0, messages: [{ id: 'u3' }] })
      const v2 = assembly.tier1VersionFor('s2')
      assert.equal(snapshotBuildCalls, 2)
      assert.notEqual(v2, v1, '新会话应并入新增 pinned 事实并生成新的 tier1Version')
      const s2Tier1Text = (s2t1.kind === 'enter' ? s2t1.messages : [])
        .map((m) => ((m as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? ''))
        .join('\n')
      assert.match(s2Tier1Text, /所有新列经迁移函数幂等追加/)
    } finally {
      assembly.dispose()
    }
  } finally {
    t.cleanup(store)
  }
})

test('PB4 完整 Context Manifest 落链与读回（含 entries / tierTokens / tier1Version / cacheReadTokens）且可重建', async () => {
  const t = makeTmp('prts-p1b-manifest-')
  const store = MemoryStore.open(t.db('memory.sqlite'))
  try {
    const f1 = store.assertFact({
      actor: 'owner', subject: '博士', predicate: '实验原则', object: '禁止吞掉硬件报错',
      provenance: 'stated', confirmationBasis: 'owner-stated', pinned: true,
    })

    const hook = makeHookCtx()
    const assembly = attachAssembly(hook.ctx as never, {
      estimateTier0Tokens: () => 250,
      buildTier1: () => buildTier1SnapshotFromMemory(store),
      budget: () => ({ maxTokens: 120 }), // mem(100) 留下，proactive(100) 被裁
      lastCacheReadTokens: (sid) => (sid === 'sess-manifest' ? 4096 : undefined),
      record: (input) => { store.recordInjection(input) },
    })
    hook.ctx.on('agent/pre-step', chainHandler('mem', 'm'.repeat(200)))
    hook.ctx.on('agent/pre-step', chainHandler('proactive', 'p'.repeat(200)))

    try {
      await hook.dispatch({
        agent: { session: { id: 'sess-manifest' } },
        turn: 0,
        step: 0,
        messages: [{ id: 'u1' }],
      })

      assert.equal(store.verifyChain().ok, true)
      store.rebuildProjections()
      assert.equal(store.verifyChain().ok, true)

      const recs = store.injectionRecords({ sessionId: 'sess-manifest' })
      assert.equal(recs.length, 1)
      const manifest = recs[0]!
      assert.equal(manifest.chain, 'assembly')
      assert.equal(manifest.budgetTokens, 120)
      assert.equal(manifest.cacheReadTokens, 4096)
      assert.ok(typeof manifest.tier1Version === 'string' && manifest.tier1Version.length === 16)
      assert.deepEqual(manifest.droppedChains, ['proactive'])
      assert.equal(manifest.tierTokens?.tier0, 250)
      assert.ok((manifest.tierTokens?.tier1 ?? 0) > 0)
      assert.equal(manifest.tierTokens?.tier2, 0)
      assert.equal(manifest.tierTokens?.tier3, 100)

      const entryIds = (manifest.entries ?? []).map((e) => e.id)
      assert.ok(entryIds.includes('tier0-system'))
      assert.ok(entryIds.includes(f1))
      assert.ok(entryIds.includes('mem-msg'))
      const droppedEntry = (manifest.entries ?? []).find((e) => e.id === 'proactive-msg')
      assert.equal(droppedEntry?.kept, false)
      assert.equal(droppedEntry?.dropReason, 'budget')
      assert.equal(JSON.stringify(manifest).includes('禁止吞掉硬件报错'), false, 'Manifest 只存元数据，不落记忆正文')
    } finally {
      assembly.dispose()
    }
  } finally {
    t.cleanup(store)
  }
})

test('PB5 装配延时门禁：含 pinned 事实 + 主题 + 七链裁剪 100 轮 P95 <= 1000ms（实际微秒/毫秒级）', async () => {
  const t = makeTmp('prts-p1b-perf-')
  const store = MemoryStore.open(t.db('memory.sqlite'))
  try {
    for (let i = 0; i < 10; i++) {
      store.assertFact({
        actor: 'owner', subject: '博士', predicate: `规则${i}`, object: `规则正文-${i}`,
        provenance: 'stated', confirmationBasis: 'owner-stated', pinned: true,
      })
    }

    const hook = makeHookCtx()
    const assembly = attachAssembly(hook.ctx as never, {
      estimateTier0Tokens: () => 400,
      buildTier1: () => buildTier1SnapshotFromMemory(store),
      budget: (stepCtx) => ({
        maxTokens: resolveTokenBudget({ contextWindow: 131_072, usedTokens: stepCtx.usedTokens }),
      }),
      record: (input) => { store.recordInjection(input) },
    })
    for (const prefix of ['mem', 'skill', 'intent', 'mood', 'recall', 'task-reminder', 'proactive']) {
      hook.ctx.on('agent/pre-step', chainHandler(prefix, prefix.repeat(60)))
    }

    const latenciesMs: number[] = []
    try {
      for (let i = 0; i < 100; i++) {
        const start = performance.now()
        await hook.dispatch({
          agent: { session: { id: `perf-${i % 10}` } },
          turn: i,
          step: 0,
          messages: [{ id: `u-${i}` }],
        })
        latenciesMs.push(performance.now() - start)
      }
      latenciesMs.sort((a, b) => a - b)
      const p95 = latenciesMs[Math.floor(latenciesMs.length * 0.95)]!
      assert.ok(p95 <= 1000, `P95 装配延时 ${p95.toFixed(2)}ms 超过 1000ms 门槛`)
    } finally {
      assembly.dispose()
    }
  } finally {
    t.cleanup(store)
  }
})
