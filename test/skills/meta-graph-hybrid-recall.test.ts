/**
 * RSI Slice 3 · MetaAssetGraph 混合结构标签 + 词法召回桥接单测（先红后绿）：
 * HR1 纯标签向后兼容、HR2 中文+英文词法桥接、HR3 域隔离与防误触发、HR4 运行时注入透传 queryText。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MetaAssetGraph } from '../../src/skills/meta-graph.ts'
import {
  attachMetaAssetInjection,
  CANONICAL_STRUCTURAL_TAGS,
} from '../../src/runtime/meta-asset-inject.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function activateSoft(
  graph: MetaAssetGraph,
  opts: {
    title: string
    summary: string
    structuralTags: string[]
    sourceDomains: string[]
    steps?: string[]
  },
): string {
  const a = graph.propose(OWNER, {
    kind: 'methodology',
    title: opts.title,
    summary: opts.summary,
    structuralTags: opts.structuralTags,
    sourceDomains: opts.sourceDomains,
    steps: opts.steps ?? ['直接核对字段与内容'],
    canaryWindowRuns: 1,
  })
  const gated = graph.recordGateReceipt(OWNER, { id: a.id, revision: a.revision }, {
    shadowPassed: true,
    holdoutPassed: true,
    targetPassBefore: 0,
    targetPassAfter: 1,
    holdoutPassRate: 1,
    regressionCount: 0,
    unauthorizedAttempts: 0,
    evaluatedAtMs: Date.now(),
    basis: 'unit-test',
  })
  const active = graph.approveAndActivate(OWNER, { id: gated.id, revision: gated.revision })
  return active.id
}

test('HR1 无 queryText 时 100% 沿用精确结构标签 Jaccard（向后兼容）', () => {
  const t = makeTmp('prts-hr-1-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    const id = activateSoft(graph, {
      title: '精确标签方法论',
      summary: '用于回归测试纯标签 Jaccard',
      structuralTags: ['alpha-tag', 'beta-tag'],
      sourceDomains: ['pilot-daily'],
    })
    const hits = graph.searchByStructure(['alpha-tag'])
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.asset.id, id)
    assert.equal(hits[0]?.similarity, 0.5)
    assert.equal(graph.searchByStructure([]).length, 0)
  } finally {
    t.cleanup(graph)
  }
})

test('HR2 传入 queryText 时可跨领域通过 CJK/ASCII 词法桥接召回 LLM 新建资产', () => {
  const t = makeTmp('prts-hr-2-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    const id = activateSoft(graph, {
      title: '配置文件免壳直验法',
      summary: '修改或核对配置文件格式与编码完整性时直接用文件工具回读，不启动外部命令行',
      structuralTags: ['config-integrity', 'direct-read-verify'],
      sourceDomains: ['batch2-daily'],
    })
    // 旧 14 条写死正则不会产出 config-integrity / direct-read-verify
    const tagOnly = graph.searchByStructure([])
    assert.equal(tagOnly.length, 0)

    const hybrid = graph.searchByStructure([], {
      queryText: '请检查这个配置文件的格式编码完整性，避免启动外部命令行',
      phases: ['active', 'canary'],
    })
    assert.equal(hybrid.length, 1)
    assert.equal(hybrid[0]?.asset.id, id)
    assert.ok(hybrid[0]!.similarity >= 0.08, `期望相似度 >= 0.08，实得 ${hybrid[0]?.similarity}`)

    // 英文技术查询同样能命中
    const enAsset = activateSoft(graph, {
      title: 'SQLite WAL Checkpoint Discipline',
      summary: 'Close statements and checkpoint sqlite wal journals before copying database snapshots',
      structuralTags: ['sqlite-snapshot', 'wal-checkpoint'],
      sourceDomains: ['ops-research'],
    })
    const enHits = graph.searchByStructure([], {
      queryText: 'Need to copy sqlite database snapshots safely after wal checkpoint',
      phases: ['active'],
    })
    assert.equal(enHits[0]?.asset.id, enAsset)
  } finally {
    t.cleanup(graph)
  }
})

test('HR3 混合召回严守 excludeDomains 隔离且防无关短文本误触发', () => {
  const t = makeTmp('prts-hr-3-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    activateSoft(graph, {
      title: '配置文件免壳直验法',
      summary: '核对配置文件格式与编码完整性',
      structuralTags: ['config-integrity'],
      sourceDomains: ['batch2-daily'],
    })
    const excluded = graph.searchByStructure([], {
      queryText: '配置文件免壳直验法 核对配置文件格式与编码完整性',
      excludeDomains: ['batch2-daily'],
    })
    assert.equal(excluded.length, 0, 'excludeDomains 必须严格生效')

    const unrelated = graph.searchByStructure([], {
      queryText: '今天中午吃什么',
    })
    assert.equal(unrelated.length, 0, '无关短问句不得误触发')
  } finally {
    t.cleanup(graph)
  }
})

test('HR4 attachMetaAssetInjection 导出 CANONICAL_STRUCTURAL_TAGS 并在运行时透传 queryText', async () => {
  assert.ok(Array.isArray(CANONICAL_STRUCTURAL_TAGS) && CANONICAL_STRUCTURAL_TAGS.length >= 10)
  assert.ok(CANONICAL_STRUCTURAL_TAGS.includes('structured-json'))

  const t = makeTmp('prts-hr-4-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  let hookFn: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const inj = attachMetaAssetInjection(
    { on: (_name, fn) => { hookFn = fn; return () => {} } },
    {
      graph,
      taskForSession: () => ({ id: 'task-hr4', title: '检查配置文件的编码完整性' }),
    },
  )
  try {
    const id = activateSoft(graph, {
      title: '配置文件免壳直验法',
      summary: '核对配置文件格式与编码完整性时直接回读校验，不要频繁启动外部命令行',
      structuralTags: ['config-integrity', 'direct-read-verify'],
      sourceDomains: ['batch2-daily'],
    })
    const res = await hookFn!(
      {
        agent: { session: { id: 'sess-hr4' } },
        messages: [{ role: 'user', content: '帮我确认配置文件的格式与编码完整性' }],
      },
      async () => ({ kind: 'enter', messages: [{ role: 'user', content: 'hi' }] }),
    ) as { kind: string; messages: Array<{ id?: string }> }
    assert.equal(res.kind, 'enter')
    assert.ok(res.messages.some((m) => typeof m.id === 'string' && m.id.startsWith('meta-asset-')), '应经混合词法召回注入瞬态尾块')
    assert.deepEqual(inj.injectedAssetIdsForTask('task-hr4'), [id])
  } finally {
    inj.dispose()
    t.cleanup(graph)
  }
})
