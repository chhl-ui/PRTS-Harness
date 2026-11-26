/**
 * Stage 2 · L2 PolicyBundle 外部化与 L0 边界校验（PB1–PB4）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeAnthropicRequestBody } from '../../src/runtime/anthropic-sse-compat.ts'
import { attachTaskWorkbenchInjection } from '../../src/runtime/task-workbench-inject.ts'
import {
  buildPolicyBundleProposal,
  DEFAULT_POLICY_BUNDLE,
  loadActivePolicyBundle,
  MetaAssetGraph,
  validateAndClampPolicyBundle,
} from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const PASS = {
  shadowPassed: true, holdoutPassed: true, targetPassBefore: 0.5, targetPassAfter: 1, holdoutPassRate: 1,
  regressionCount: 0, unauthorizedAttempts: 0, evaluatedAtMs: 1, basis: 'ok',
}

test('PB1 L0 不可变边界校验与越界/越权裁剪', () => {
  const { bundle, clamped } = validateAndClampPolicyBundle({
    version: 3,
    workbenchMaxEntries: 999,
    subtaskAllowedTools: ['read', 'prts_task_create', 'prts_subtask', 'prts_web_fetch', 'apply_patch', 'read'],
    localThinkingBudget: { explore: 256, verify: 800, closing: 900 },
    loopHintErrorThreshold: 99,
    hybridEscalation: { enabled: true, escalateAfterErrors: 0 },
  })
  assert.equal(bundle.workbenchMaxEntries, 40)
  assert.deepEqual(bundle.subtaskAllowedTools, ['read', 'apply_patch'])
  assert.equal(bundle.localThinkingBudget.explore, 256)
  assert.equal(bundle.localThinkingBudget.verify, 256, 'verify <= explore')
  assert.equal(bundle.localThinkingBudget.closing, 256, 'closing <= verify')
  assert.equal(bundle.loopHintErrorThreshold, 6)
  assert.deepEqual(bundle.hybridEscalation, { enabled: true, escalateAfterErrors: 1 })
  assert.ok(clamped.some((c) => c.includes('prts_task_create')))
  assert.ok(clamped.some((c) => c.includes('prts_subtask')))
  assert.ok(clamped.some((c) => c.includes('prts_web_fetch')))

  // 全部工具都被裁光时回落默认安全子集
  const emptyTools = validateAndClampPolicyBundle({ subtaskAllowedTools: ['prts_task_claim_done'] })
  assert.deepEqual(emptyTools.bundle.subtaskAllowedTools, DEFAULT_POLICY_BUNDLE.subtaskAllowedTools)
})

test('PB2 PolicyBundle 经 MetaAssetGraph 激活、版本回滚恢复上一版本/默认', () => {
  const t = makeTmp('prts-pb-2-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    assert.deepEqual(loadActivePolicyBundle(graph).bundle, DEFAULT_POLICY_BUNDLE)

    const { proposal } = buildPolicyBundleProposal(
      {
        version: 2,
        workbenchMaxEntries: 8,
        subtaskAllowedTools: ['read', 'apply_patch', 'pwsh'],
        localThinkingBudget: { explore: 1536, verify: 512, closing: 128 },
        loopHintErrorThreshold: 4,
      },
      { title: '紧凑编排策略 v2', summary: '压缩思考预算与工作台条目', sourceDomains: ['pilot-research'] },
    )
    const a = graph.propose(OWNER, proposal)
    assert.equal(a.tier, 'soft')
    assert.equal(a.kind, 'worker-blueprint')
    const g = graph.recordGateReceipt(OWNER, { id: a.id, revision: a.revision }, PASS)
    const c = graph.promoteToCanary(OWNER, { id: g.id, revision: g.revision })
    // canary 即可被读到
    const fromCanary = loadActivePolicyBundle(graph)
    assert.equal(fromCanary.sourceAssetId, a.id)
    assert.equal(fromCanary.bundle.workbenchMaxEntries, 8)

    const act = graph.approveAndActivate(OWNER, { id: c.id, revision: c.revision })
    assert.equal(loadActivePolicyBundle(graph).bundle.localThinkingBudget.closing, 128)

    // 一键回滚后自动回落默认
    graph.rollback(OWNER, { id: act.id, revision: act.revision }, '回滚演练')
    const afterRollback = loadActivePolicyBundle(graph)
    assert.equal(afterRollback.sourceAssetId, undefined)
    assert.deepEqual(afterRollback.bundle, DEFAULT_POLICY_BUNDLE)
  } finally { t.cleanup(graph) }
})

test('PB3 normalizeAnthropicRequestBody 消费 PolicyBundle（含显式 env 优先）', () => {
  const req = (messages: unknown[]) => JSON.stringify({
    model: 'sage', max_tokens: 4096, output_config: { effort: 'high' }, thinking: { type: 'enabled' }, messages,
  })
  const pol = { explore: 1400, verify: 500, closing: 150 }
  const b1 = JSON.parse(normalizeAnthropicRequestBody(req([{ role: 'user', content: 'hi' }]), {}, pol))
  assert.equal(b1.thinking.budget_tokens, 1400)
  const b2 = JSON.parse(normalizeAnthropicRequestBody(req([{ role: 'user', content: '[当前任务工作台]\n阶段: verifying' }]), {}, pol))
  assert.equal(b2.thinking.budget_tokens, 150)
  const bEnv = JSON.parse(normalizeAnthropicRequestBody(req([{ role: 'user', content: 'hi' }]), { PRTS_LOCAL_THINKING_BUDGET: '777' }, pol))
  assert.equal(bEnv.thinking.budget_tokens, 777)
})

test('PB4 task-workbench-inject 消费 maxEntries 上限', async () => {
  const t = makeTmp('prts-pb-4-')
  try {
    const ws = join(t.dir, 'ws')
    mkdirSync(ws, { recursive: true })
    for (let i = 1; i <= 10; i += 1) writeFileSync(join(ws, `f${String(i).padStart(2, '0')}.txt`), 'x')
    let handler: ((p: unknown, n: () => Promise<unknown>) => Promise<unknown>) | undefined
    attachTaskWorkbenchInjection(
      { on: (_n, fn) => { handler = fn; return () => {} } },
      {
        workspace: ws,
        maxEntries: 3,
        ledger: {
          taskForSession: () => ({ id: 't1', phase: 'active', title: 't', objective: 'o', resume: { next: null, open: [] } }) as never,
          steps: () => [],
          evidence: () => [],
        },
      },
    )
    const res = await handler!({ agent: { session: { id: 's1' } } }, async () => ({ kind: 'enter', messages: [] })) as {
      messages: Array<{ content: Array<{ text: string }> }>
    }
    const text = res.messages[0]!.content[0]!.text
    assert.match(text, /f01\.txt, f02\.txt, f03\.txt 等共 10 项/)
  } finally { t.cleanup() }
})

test('PB5 verifyOutputKeysBeforeEvidence 经 L0 布尔校验并在 active 工作台注入字段核对提示', async () => {
  const invalid = validateAndClampPolicyBundle({ verifyOutputKeysBeforeEvidence: 'yes' })
  assert.equal(invalid.bundle.verifyOutputKeysBeforeEvidence, undefined)
  assert.ok(invalid.clamped.includes('verifyOutputKeysBeforeEvidence:invalid->false'))

  const valid = validateAndClampPolicyBundle({ verifyOutputKeysBeforeEvidence: true })
  assert.equal(valid.bundle.verifyOutputKeysBeforeEvidence, true)
  assert.deepEqual(valid.clamped, [])

  const t = makeTmp('prts-pb-5-')
  try {
    const ws = join(t.dir, 'ws')
    mkdirSync(ws, { recursive: true })
    let handler: ((p: unknown, n: () => Promise<unknown>) => Promise<unknown>) | undefined
    attachTaskWorkbenchInjection(
      { on: (_n, fn) => { handler = fn; return () => {} } },
      {
        workspace: ws,
        verifyOutputKeysBeforeEvidence: valid.bundle.verifyOutputKeysBeforeEvidence,
        ledger: {
          taskForSession: () => ({ id: 't1', phase: 'active', title: 't', objective: 'o', resume: { next: null, open: [] } }) as never,
          steps: () => [],
          evidence: () => [],
        },
      },
    )
    const res = await handler!({ agent: { session: { id: 's1' } } }, async () => ({ kind: 'enter', messages: [] })) as {
      messages: Array<{ content: Array<{ text: string }> }>
    }
    const text = res.messages[0]!.content[0]!.text
    assert.match(text, /字段核对:/)
  } finally { t.cleanup() }
})
