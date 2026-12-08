/**
 * P3 认知编译器生产运行时接线端到端回归（CRW1—CRW4）。
 *
 * 验证四条生产链路：
 * - CRW1：`attachMemoryScheduler({ compileCognitive: true })` 编译三投影并为 `policy_rule`/`world_state` 补齐向量，且投影编译失败不阻断嵌入阶段；
 * - CRW2：`attachMemoryInjection` 在启用认知配额与 `[认知记忆摘要]` 后能召回零字面重叠偏好轮、注入紧凑摘要、严格服从 `budget.maxTokens`，且当 `hits` 为空时仍保留 `[认知记忆摘要]`；
 * - CRW3：`createMemoryTools`（`prts_memory_recall`）透传认知配额后可召回零字面重叠偏好与跨会话时间线源轮；
 * - CRW4：`src/runtime/start.ts` 正确接通 `compileCognitive`、`trustedOnly: true`、`includeCognitiveContext` 与认知检索配额。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryStore, type TextGenerator } from '../../src/memory/index.ts'
import { attachMemoryScheduler } from '../../src/runtime/memory-scheduler.ts'
import { attachMemoryInjection } from '../../src/runtime/memory-inject.ts'
import { createMemoryTools } from '../../src/runtime/memory-tools.ts'
import type { ToolRegistry } from '../../src/runtime/task-tools.ts'
import { makeTmp } from '../support/tmp.ts'

type PreStepHandler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

function fakeHookCtx(): {
  ctx: { on(name: string, fn: PreStepHandler): () => void }
  fire: PreStepHandler
} {
  let handler: PreStepHandler | undefined
  return {
    ctx: {
      on(name: string, fn: PreStepHandler): () => void {
        if (name === 'agent/pre-step') handler = fn
        return () => { handler = undefined }
      },
    },
    fire: (payload, next) => {
      if (handler === undefined) throw new Error('未注册 agent/pre-step')
      return handler(payload, next)
    },
  }
}

interface CapturedTool {
  name: string
  execute: (args: unknown, exec?: unknown) => Promise<unknown>
}

function fakeTools(): { registry: ToolRegistry; get(name: string): CapturedTool } {
  const defs = new Map<string, CapturedTool>()
  return {
    registry: {
      register(d: unknown): () => void {
        const def = d as CapturedTool
        defs.set(def.name, def)
        return () => { defs.delete(def.name) }
      },
    } as unknown as ToolRegistry,
    get(name: string): CapturedTool {
      const found = defs.get(name)
      if (found === undefined) throw new Error(`工具未注册：${name}`)
      return found
    },
  }
}

test('CRW1 memory-scheduler 启用 compileCognitive 后编译三投影并补齐 policy_rule/world_state 向量', async () => {
  const t = makeTmp('prts-crw1-')
  const store = MemoryStore.open(t.db())
  try {
    const turnId = store.recordTurn({
      actor: 'system',
      sessionId: 's-crw1',
      turnIndex: 0,
      speaker: 'user',
      text: 'I prefer stand-up comedy storytelling like John Mulaney and switched to dark roast coffee.',
      occurredAtMs: 1_700_000_000_000,
    })
    store.assertFact({
      actor: 'system',
      subject: '博士',
      predicate: '常喝咖啡',
      object: '深烘黑咖啡',
      slot: '咖啡偏好',
      provenance: 'inferred',
      confirmationBasis: 'model-inferred',
      validFromMs: 1_700_000_000_000,
      sourceTurnIds: [turnId],
    })
    const gen: TextGenerator = {
      model: 'mock-gen',
      async generate() {
        return '[]'
      },
    }
    const emb = {
      model: 'mock-bge-m3',
      async embed(texts: string[]): Promise<number[][]> {
        return texts.map((s) => (/stand-up|深烘黑咖啡|咖啡/.test(s) ? [1, 0, 0, 0] : [0, 1, 0, 0]))
      },
    }
    const sch = attachMemoryScheduler({
      store,
      generator: async () => gen,
      embedder: async () => emb,
      compileCognitive: true,
      idleMs: 60_000,
    })
    try {
      await sch.runOnce()
      assert.ok(store.listPolicyRules({ limit: 20 }).length >= 1, 'PolicyMem rule must be compiled')
      assert.ok(store.listWorldStates({ limit: 20 }).length >= 1, 'WorldModel state must be compiled')
      assert.ok(store.queryTimeline({ text: 'John Mulaney', limit: 10 }).length >= 1, 'Timeline must be compiled')
      const vecKinds = new Set(store.vectorStats().map((v) => v.ownerKind))
      assert.ok(vecKinds.has('policy_rule'), 'embedPending must vectorize policy_rule when compileCognitive=true')
      assert.ok(vecKinds.has('world_state'), 'embedPending must vectorize world_state when compileCognitive=true')
    } finally {
      await sch.dispose()
    }

    // 编译抛错不得阻断 embedPending
    const logs: string[] = []
    const brokenCompileStore = new Proxy(store, {
      get(target, prop) {
        if (prop === 'compileCognitiveProjections') {
          return async () => { throw new Error('compile boom') }
        }
        const v = Reflect.get(target, prop) as unknown
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v
      },
    }) as MemoryStore
    store.recordTurn({
      actor: 'system',
      sessionId: 's-crw1-2',
      turnIndex: 0,
      speaker: 'user',
      text: 'Second turn waiting for embedding after compile failure.',
      occurredAtMs: 1_700_010_000_000,
    })
    const schErr = attachMemoryScheduler({
      store: brokenCompileStore,
      embedder: async () => emb,
      compileCognitive: true,
      rulesMaxTurns: 0,
      factsLimit: 0,
      idleMs: 60_000,
      log: (m) => logs.push(m),
    })
    try {
      await schErr.runOnce()
      assert.ok(logs.some((l) => l.includes('cognitive projection compile failed')))
      assert.ok(schErr.stats().embedded >= 1, 'embedPending must still run when cognitive compile throws')
    } finally {
      await schErr.dispose()
    }
  } finally {
    t.cleanup(store)
  }
})

test('CRW2 memory-inject 接通认知配额与 [认知记忆摘要]、遵守预算且在 hits 为空时仍保留摘要', async () => {
  const t = makeTmp('prts-crw2-')
  const store = MemoryStore.open(t.db())
  try {
    const prefTurn = store.recordTurn({
      actor: 'system',
      sessionId: 's-crw2-hist',
      turnIndex: 0,
      speaker: 'user',
      text: 'I prefer stand-up comedy specials with great storytelling like John Mulaney.',
      occurredAtMs: 1_700_000_000_000,
    })
    store.assertFact({
      actor: 'system',
      subject: '博士',
      predicate: '常用相机',
      object: 'Sony A7R IV',
      slot: '相机型号',
      provenance: 'inferred',
      confirmationBasis: 'model-inferred',
      validFromMs: 1_700_050_000_000,
      sourceTurnIds: [prefTurn],
    })
    await store.compileCognitiveProjections({ nowMs: 1_700_100_000_000 })

    const emb = {
      model: 'mock-bge-m3',
      async embed(texts: string[]): Promise<number[][]> {
        return texts.map((s) => {
          if (/stand-up|comedy|mulaney|show or movie tonight/i.test(s)) return [1, 0, 0, 0]
          if (/Sony A7R IV|相机型号|photography gear/i.test(s)) return [0, 1, 0, 0]
          return [0, 0, 1, 0]
        })
      },
    }
    await store.embedPending({ embedder: emb, kinds: ['policy_rule', 'world_state'], limit: 50 })

    // 1. 零字面重叠查询：经 policy-expand 召回源 turn，并附带 [认知记忆摘要]，总预算不超过 maxTokens
    const hook1 = fakeHookCtx()
    const inj1 = attachMemoryInjection(hook1.ctx, {
      store,
      embedder: async () => emb,
      policyQuota: 4,
      timelineQuota: 4,
      worldStateQuota: 4,
      policyMinSim: 0.5,
      worldStateMinSim: 0.52,
      includeCognitiveContext: true,
      budget: { maxTokens: 450, estimateTokens: (s) => Math.ceil(s.length / 2) },
    })
    try {
      const res1 = (await hook1.fire(
        {
          agent: { session: { id: 'sess-new-1' } },
          messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'Can you recommend a show or movie tonight?' }], source: { kind: 'user' } }],
          turn: 1,
          step: 0,
        },
        async () => ({ kind: 'enter', messages: [{ id: 'sys', role: 'user', content: [{ type: 'text', text: 'q' }] }] }),
      )) as { kind: string; messages: Array<{ content: Array<{ text: string }> }> }

      assert.equal(res1.messages.length, 2, 'cognitive-enabled injection must append memory message')
      const injectedText = res1.messages[1]!.content[0]!.text
      assert.ok(injectedText.includes('[认知记忆摘要]'), 'must include compact cognitive summary header')
      assert.ok(/stand-up comedy/i.test(injectedText), 'must include semantic PolicyMem rule / source turn')
      assert.ok(Math.ceil(injectedText.length / 2) <= 450, `injected tokens ${Math.ceil(injectedText.length / 2)} exceeded budget 450`)
    } finally {
      inj1.dispose()
    }

    // 2. 同会话滤除 turn 命中导致 hits 为空，只要认知摘要非空仍应注入
    const hook2 = fakeHookCtx()
    const inj2 = attachMemoryInjection(hook2.ctx, {
      store,
      embedder: async () => emb,
      policyQuota: 4,
      timelineQuota: 4,
      worldStateQuota: 4,
      policyMinSim: 0.5,
      worldStateMinSim: 0.52,
      includeCognitiveContext: true,
      limit: 5,
    })
    try {
      const res2 = (await hook2.fire(
        {
          agent: { session: { id: 's-crw2-hist' } },
          messages: [{ id: 'm2', role: 'user', content: [{ type: 'text', text: 'Can you recommend a show or movie tonight?' }], source: { kind: 'user' } }],
          turn: 1,
          step: 0,
        },
        async () => ({ kind: 'enter', messages: [{ id: 'sys', role: 'user', content: [{ type: 'text', text: 'q' }] }] }),
      )) as { kind: string; messages: Array<{ content: Array<{ text: string }> }> }

      assert.equal(res2.messages.length, 2, 'must still inject [认知记忆摘要] even when filtered turn hits are empty')
      const textOnlyCog = res2.messages[1]!.content[0]!.text
      assert.ok(textOnlyCog.includes('[认知记忆摘要]'))
      assert.ok(textOnlyCog.includes('偏好规则'))
    } finally {
      inj2.dispose()
    }
  } finally {
    t.cleanup(store)
  }
})

test('CRW3 createMemoryTools 透传认知配额，prts_memory_recall 召回零重叠偏好与跨会话时间线', async () => {
  const t = makeTmp('prts-crw3-')
  const store = MemoryStore.open(t.db())
  try {
    const tPref = store.recordTurn({
      actor: 'system',
      sessionId: 's-crw3-pref',
      turnIndex: 0,
      speaker: 'user',
      text: 'For relaxing evenings I prefer classic noir detective novels by Raymond Chandler.',
      occurredAtMs: 1_700_000_000_000,
    })
    const tTl1 = store.recordTurn({
      actor: 'system',
      sessionId: 's-crw3-tl1',
      turnIndex: 0,
      speaker: 'user',
      text: 'Visited "Nordstrom" on 2023-05-01 for running shoes.',
      occurredAtMs: 1_682_899_200_000,
    })
    const tTl2 = store.recordTurn({
      actor: 'system',
      sessionId: 's-crw3-tl2',
      turnIndex: 0,
      speaker: 'user',
      text: 'Went back to "Nordstrom" on 2023-06-15 to return an umbrella.',
      occurredAtMs: 1_686_787_200_000,
    })
    await store.compileCognitiveProjections({ nowMs: 1_700_200_000_000 })

    const emb = {
      model: 'mock-bge-m3',
      async embed(texts: string[]): Promise<number[][]> {
        return texts.map((s) => (/noir detective|Chandler|what book should I read/i.test(s) ? [1, 0, 0, 0] : [0, 0, 1, 0]))
      },
    }
    await store.embedPending({ embedder: emb, kinds: ['policy_rule'], limit: 50 })

    const reg = fakeTools()
    createMemoryTools(reg.registry, {
      store,
      embedder: async () => emb,
      policyQuota: 4,
      timelineQuota: 4,
      worldStateQuota: 4,
      policyMinSim: 0.5,
      worldStateMinSim: 0.52,
    })
    const recall = reg.get('prts_memory_recall')

    const prefOut = (await recall.execute({ query: 'what book should I read before bed', limit: 8 })) as {
      hits: Array<{ id: string }>
    }
    assert.ok(prefOut.hits.some((h) => h.id === tPref), 'prts_memory_recall must surface zero-overlap preference via policy-expand')

    const tlOut = (await recall.execute({ query: 'Nordstrom return umbrella date', limit: 8 })) as {
      hits: Array<{ id: string }>
    }
    const tlIds = new Set(tlOut.hits.map((h) => h.id))
    assert.ok(tlIds.has(tTl1) && tlIds.has(tTl2), 'prts_memory_recall must expand cross-session Nordstrom timeline events')
  } finally {
    t.cleanup(store)
  }
})

test('CRW4 start.ts 生产接线锚点守卫：trustedOnly Tier1、认知配额、摘要注入与后台编译', () => {
  const bootDir = join(import.meta.dirname, '..', '..', 'src', 'runtime', 'boot')
  const startSrc = [
    readFileSync(join(import.meta.dirname, '..', '..', 'src', 'runtime', 'start.ts'), 'utf8'),
    readFileSync(join(bootDir, 'memory-runtime.ts'), 'utf8'),
    readFileSync(join(bootDir, 'context-assembly.ts'), 'utf8'),
    readFileSync(join(bootDir, 'compaction-and-injectors.ts'), 'utf8'),
  ].join('\n')
  assert.match(startSrc, /buildTier1SnapshotFromMemory\(\s*memory\s*,\s*\{[\s\S]*includeInferred:\s*true[\s\S]*includeObservations:\s*true[\s\S]*\}\s*\)/)
  assert.match(startSrc, /obsQuota:\s*3/)
  assert.match(startSrc, /PRTS_COGNITIVE_COMPILE\s*!==\s*'off'/)
  assert.match(startSrc, /PRTS_COGNITIVE_RECALL\s*!==\s*'off'/)
  assert.match(startSrc, /compileCognitive:\s*retrieval\.cognitiveCompile|compileCognitive:\s*cognitiveCompile/)
  assert.match(startSrc, /includeCognitiveContext:\s*true/)
  assert.match(startSrc, /policyQuota:\s*4/)
  assert.match(startSrc, /timelineQuota:\s*4/)
  assert.match(startSrc, /worldStateQuota:\s*4/)
})
