/**
 * RSI Stage 1 · MetaAsset 瞬态注入与哨兵回滚：
 * MA1 Top-2/≤600 token/瞬态尾块分流、MA2 终态归因幂等、MA3 哨兵 critical 自动回滚 canary。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AuditLog } from '../../src/audit/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { attachAssembly, DEFAULT_EPHEMERAL_CHAINS } from '../../src/runtime/assembly.ts'
import { evaluateClosureHealth, type ClosureHealthReport } from '../../src/runtime/closure-sentinel.ts'
import {
  attachMetaAssetInjection,
  enforceSentinelCanaryRollback,
  extractStructuralQueryTags,
  renderMetaAssets,
} from '../../src/runtime/meta-asset-inject.ts'
import { defaultEstimateTokens } from '../../src/runtime/token-budget.ts'
import { MetaAssetGraph, type MetaAssetProposal, type MetaAssetSnapshot } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const PASS = {
  shadowPassed: true, holdoutPassed: true, targetPassBefore: 0.5, targetPassAfter: 1, holdoutPassRate: 1,
  regressionCount: 0, unauthorizedAttempts: 0, evaluatedAtMs: 1, basis: 'test',
}

function proposal(title: string, tags: string[], over: Partial<MetaAssetProposal> = {}): MetaAssetProposal {
  return {
    kind: 'methodology', title, summary: `${title} 摘要`, structuralTags: tags,
    sourceDomains: ['pilot-research'], steps: ['步骤一', '步骤二'], antipatterns: ['别这样'], ...over,
  }
}

function activate(graph: MetaAssetGraph, p: MetaAssetProposal, to: 'canary' | 'active'): MetaAssetSnapshot {
  const a = graph.propose(OWNER, p)
  const g = graph.recordGateReceipt(OWNER, { id: a.id, revision: a.revision }, PASS)
  const c = graph.promoteToCanary(OWNER, { id: g.id, revision: g.revision })
  return to === 'canary' ? c : graph.approveAndActivate(OWNER, { id: c.id, revision: c.revision })
}

type Handler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

/** 先注册 = 最外层（与 Cordis waterfall 一致）。 */
function compose(handlers: Handler[], payload: unknown, base: unknown): Promise<unknown> {
  const run = (i: number): Promise<unknown> => (i >= handlers.length
    ? Promise.resolve(base)
    : handlers[i]!(payload, () => run(i + 1)))
  return run(0)
}

test('MA1 Top-2、≤600 token，meta-asset-* 经装配器分流到易失尾块（不入持久化消息）', async () => {
  const t = makeTmp('prts-ma-1-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  const handlers: Handler[] = []
  const hook = { on: (_n: string, fn: Handler) => { handlers.push(fn); return () => {} } }
  try {
    const big = 'x'.repeat(2000)
    activate(graph, proposal('甲方法', ['spreadsheet', 'report-generation'], { steps: [big, big] }), 'active')
    activate(graph, proposal('乙方法', ['spreadsheet', 'data-pipeline']), 'canary')
    activate(graph, proposal('丙方法', ['spreadsheet', 'cross-check']), 'active')
    activate(graph, proposal('无关', ['quantum-foam']), 'active')

    let tail: { sid: string; msgs: readonly unknown[] } | undefined
    attachAssembly(hook, {
      ephemeralChains: DEFAULT_EPHEMERAL_CHAINS,
      onEphemeralTail: (sid, msgs) => { tail = { sid, msgs } },
    })
    attachMetaAssetInjection(hook, { graph })

    const userMsg = { id: 'u1', role: 'user', content: [{ type: 'text', text: '请把 xlsx 表格汇总成报告并交叉核对' }] }
    const payload = { agent: { session: { id: 's1' } }, turn: 1, step: 0, messages: [userMsg] }
    const decision = await compose(handlers, payload, { kind: 'enter', messages: [userMsg] }) as { messages: Array<{ id: string }> }

    assert.ok(tail !== undefined)
    const injected = tail.msgs.filter((m) => String((m as { id?: string }).id).startsWith('meta-asset-'))
    assert.equal(injected.length, 1, '一条合并消息')
    assert.ok(!decision.messages.some((m) => m.id.startsWith('meta-asset-')), '持久化消息里不含 meta-asset-*')
    const text = ((injected[0] as { content: Array<{ text: string }> }).content[0]!).text
    assert.match(text, /\[方法论参考\]/)
    assert.ok(defaultEstimateTokens(text) <= 600, `实得 ${defaultEstimateTokens(text)}`)
    const shown = ['甲方法', '乙方法', '丙方法'].filter((n) => text.includes(n)).length
    assert.ok(shown <= 2, `Top-2：最多 2 条，实得 ${shown}`)
    assert.ok(!text.includes('无关'))
  } finally { t.cleanup(graph) }
})

test('MA1b renderMetaAssets 硬截断 ≤ maxTokens；extractStructuralQueryTags', () => {
  const a = { title: 'T', phase: 'active', summary: 's', steps: ['y'.repeat(3000)], antipatterns: ['z'.repeat(500)] } as unknown as MetaAssetSnapshot
  assert.ok(defaultEstimateTokens(renderMetaAssets([a], 600)) <= 600)
  const tags = extractStructuralQueryTags('生成 xlsx 报告，注意 time-budget 与 error-recovery', { title: '统计 csv' }, ['FS_STALE_VERSION'])
  for (const x of ['spreadsheet', 'report-generation', 'data-pipeline', 'error-recovery']) assert.ok(tags.includes(x), x)
  assert.deepEqual(extractStructuralQueryTags('hello'), [])
})

test('MA2 recordTaskOutcome 幂等回写 recordOutcome', async () => {
  const t = makeTmp('prts-ma-2-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  const handlers: Handler[] = []
  try {
    const a = activate(graph, proposal('方法', ['spreadsheet']), 'canary')
    const inj = attachMetaAssetInjection(
      { on: (_n: string, fn: Handler) => { handlers.push(fn); return () => {} } },
      { graph, taskForSession: () => ({ id: 'task-9', title: '汇总 xlsx' }) },
    )
    const userMsg = { id: 'u', role: 'user', content: [{ type: 'text', text: '开始' }] }
    await compose(handlers, { agent: { session: { id: 's2' } }, messages: [userMsg] }, { kind: 'enter', messages: [userMsg] })
    assert.deepEqual(inj.injectedAssetIdsForTask('task-9'), [a.id])
    assert.deepEqual(inj.injectedAssetIdsForSession('s2'), [a.id])
    assert.deepEqual(inj.recordTaskOutcome('task-9', true), [a.id])
    assert.deepEqual(inj.recordTaskOutcome('task-9', true), [], '同 (task, asset) 只记一次')
    const cur = graph.get(a.id)!
    assert.equal(cur.effectiveUses, 1)
    assert.equal(cur.successUses, 1)
    assert.equal(graph.verifyChain().ok, true)
  } finally { t.cleanup(graph) }
})

test('MA3 哨兵 critical 自动回滚 canary 软资产；active/硬资产/warn 不受影响；actor 不可伪造', () => {
  const t = makeTmp('prts-ma-3-')
  const core = t.db('core.sqlite')
  initCoreDb(core)
  const audit = AuditLog.open(core)
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'), { auditLog: audit })
  try {
    const canary = activate(graph, proposal('灰度', ['a']), 'canary')
    const active = activate(graph, proposal('在役', ['b']), 'active')
    const hard = graph.propose(OWNER, {
      kind: 'cordis-plugin', title: '插件', summary: 's', structuralTags: ['p'], sourceDomains: ['d'], steps: ['s'],
      manifest: { capabilities: ['fs.read:workspace'], codeSha256: 'h', entryPoint: 'e.ts', sandboxTested: true },
    })

    const mkReport = (severity: 'warn' | 'critical'): ClosureHealthReport => ({
      evaluatedAtMs: 1, status: severity === 'critical' ? 'critical' : 'degraded',
      metrics: { cacheHitRate: null, cacheBaselineHitRate: null, tier1Drifts: 0, worldModelConflictRate: 0,
        assemblyDropRate: 0.9, proactiveIgnoreRate: 0, proactiveUnansweredStreak: 0 },
      alerts: [{ id: 'alert-assembly-drop', metric: 'assembly-drop-rate', severity, current: 0.9, threshold: 0.35, diagnosis: '退化' }],
    })

    assert.deepEqual(enforceSentinelCanaryRollback(mkReport('warn'), graph, { auditLog: audit }), [], 'warn 不回滚')
    assert.equal(graph.get(canary.id)!.phase, 'canary')
    // 非回滚类指标的 critical 也不回滚
    const other = mkReport('critical')
    other.alerts[0]!.metric = 'world-model-conflict'
    assert.deepEqual(enforceSentinelCanaryRollback(other, graph), [])

    const ev = enforceSentinelCanaryRollback(mkReport('critical'), graph, { auditLog: audit })
    assert.deepEqual(ev.map((e) => e.assetId), [canary.id])
    const rolled = graph.get(canary.id)!
    assert.equal(rolled.phase, 'retired')
    assert.match(rolled.retireReason ?? '', /哨兵 critical/)
    assert.equal(graph.get(active.id)!.phase, 'active', 'active 不动')
    assert.equal(graph.get(hard.id)!.phase, 'candidate', '硬资产不动')

    const events = audit.exportDoc().events
    const e = events.find((x) => x.kind === 'asset.canary-rolled-back')
    assert.ok(e !== undefined)
    assert.equal((e.actor as { kind: string; component?: string }).component, 'sentinel')

    // 直接调用边界：非 canary / 硬资产被拒
    assert.throws(() => graph.rollbackCanaryBySentinel({ id: active.id, revision: graph.get(active.id)!.revision }, 'x'), /INVALID_TRANSITION|canary/)
    assert.throws(() => graph.rollbackCanaryBySentinel({ id: hard.id, revision: graph.get(hard.id)!.revision }, 'x'), /FORBIDDEN|hard/)
    // 外部不能伪造 system actor
    assert.throws(() => graph.rollback({ kind: 'system', component: 'sentinel' }, { id: active.id, revision: graph.get(active.id)!.revision }, 'x'), /FORBIDDEN|only owner or model/)
    // 硬资产 approveAndActivate 仍只认 owner
    assert.throws(() => graph.approveAndActivate({ kind: 'model', sessionId: 's' }, { id: hard.id, revision: hard.revision }), /FORBIDDEN|owner|Gate/i)

    // 链校验 + 投影重建（含 system actor 事件）一致
    assert.equal(graph.verifyChain().ok, true)
    const before = graph.get(canary.id)!
    graph.rebuildProjections()
    assert.deepEqual(graph.get(canary.id), before)
  } finally { t.cleanup(graph, audit) }
})

test('MA3b 哨兵阈值：Tier1 漂移/装配裁剪升 critical，原 warn 口径不变', () => {
  const rec = (turn: number, dropped: boolean, v: string, sid = 's1') => ({
    sessionId: sid, turn, step: 0, injected: 1, hitIds: [], kinds: {}, usedChars: 1, limit: 5,
    outcome: 'injected' as const, chain: 'assembly', tierTokens: { tier0: 1, tier1: 1, tier2: 1, tier3: 1 },
    tier1Version: v, ...(dropped ? { droppedChains: ['proactive'] } : {}), recordedAtMs: turn,
  })
  const recs = [rec(5, true, 'v2'), rec(4, true, 'v2'), rec(3, true, 'v2'), rec(2, true, 'v1'), rec(1, true, 'v1')]
  const r = evaluateClosureHealth({ injectionRecords: () => recs as never, now: () => 10 })
  const drop = r.alerts.find((a) => a.metric === 'assembly-drop-rate')!
  assert.equal(drop.severity, 'critical', '裁剪率 100% ≥ 0.7')
  const drift = r.alerts.find((a) => a.metric === 'tier1-drift')!
  assert.equal(drift.severity, 'warn', '仅 1 个会话漂移仍为 warn')
})

test('MA4 antipattern 精准注入守卫：无近期错误且仅命中单个泛标签时不误注入；双标签命中或出现错误时正常注入', async () => {
  const t = makeTmp('prts-ma-4-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  const handlers: Handler[] = []
  let recentErrs: string[] = []
  try {
    const anti = activate(graph, proposal('内联脚本含多行字符串未做语法预检', ['error-recovery', 'multi-step-script', 'cross-check'], {
      kind: 'antipattern',
      summary: '在 pwsh 中执行 python -c 多行脚本时易触发 SyntaxError',
    }), 'canary')
    const inj = attachMetaAssetInjection(
      { on: (_n: string, fn: Handler) => { handlers.push(fn); return () => {} } },
      {
        graph,
        taskForSession: (sid) => ({ id: `task-${sid}`, title: sid === 's-doc' ? '整理会议纪要索引' : '运行脚本并交叉核对' }),
        recentErrorTags: () => recentErrs,
      },
    )

    // 1) 纯文档写作任务仅在文案中偶发出现 1 个泛标签（error/fail），且无真实工具错误 → 不应误注入 antipattern
    const docMsg = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Create a searchable index.md of meeting notes and failed action items' }] }
    await compose(handlers, { agent: { session: { id: 's-doc' } }, messages: [docMsg] }, { kind: 'enter', messages: [docMsg] })
    assert.deepEqual(inj.injectedAssetIdsForTask('task-s-doc'), [], '无近期错误且仅 1 个泛标签重叠时禁止误注入 antipattern')

    // 2) 同任务若发生真实工具错误 → 允许反例资产及时介入纠偏
    recentErrs = ['SYNTAX_ERROR']
    await compose(handlers, { agent: { session: { id: 's-doc-err' } }, messages: [docMsg] }, { kind: 'enter', messages: [docMsg] })
    assert.deepEqual(inj.injectedAssetIdsForTask('task-s-doc-err'), [anti.id], '出现近期工具错误时应放行 antipattern')

    // 3) 无错误但结构标签命中 >= 2（multi-step-script + cross-check）→ 精准命中，正常注入
    recentErrs = []
    const scriptMsg = { id: 'u3', role: 'user', content: [{ type: 'text', text: '写一个 python 脚本处理数据并交叉核对 verify 结果' }] }
    await compose(handlers, { agent: { session: { id: 's-script' } }, messages: [scriptMsg] }, { kind: 'enter', messages: [scriptMsg] })
    assert.deepEqual(inj.injectedAssetIdsForTask('task-s-script'), [anti.id], '双结构标签命中时应精准注入 antipattern')
  } finally { t.cleanup(graph) }
})
