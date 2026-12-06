/**
 * Soft-RSI 轻量 SIM 投影层补强单测（先红后绿，对照 arXiv:2611.18856）：
 * SIM1 提案 problemKey / rationale / predictedTaskIds / proposerModel 往返 + 投影重建一致；
 * SIM2 老库（缺新列）自动补列，旧资产快照不出现新字段；
 * SIM3 门禁回执 fixed / missed / regressed TaskIds 与 modelProfileId；
 * SIM4 reject / rollback 事件携带完整回执，listAttemptLedgers 按 problemKey 聚合全历史；
 * SIM5 反思器读取尝试账本、换模型重评指令、同模型失败 ≥2 次硬过滤、predictedTaskIds 越界裁剪；
 * SIM6 Critique prompt 收到账本。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  MetaAssetGraph,
  normalizeProblemKey,
  type EvolutionGateReceipt,
  type MetaAssetProposal,
} from '../../src/skills/meta-graph.ts'
import { runEvolutionGate, type ReplaySample } from '../../src/skills/evolution-gate.ts'
import { runRsiEvolutionCycle } from '../../src/evolve/rsi-cycle.ts'
import { reflectEpisodesWithLlm, type ReflectGenerator } from '../../src/evolve/llm-reflector.ts'
import type { EpisodeRecord } from '../../src/runtime/episode-recorder.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function baseProposal(over: Partial<MetaAssetProposal> = {}): MetaAssetProposal {
  return {
    kind: 'methodology',
    title: '写后立即回读核对',
    summary: '生成文件后用 read 回读关键字段再提交',
    structuralTags: ['direct-read-verify', 'structured-json'],
    sourceDomains: ['pilot-daily'],
    steps: ['写完立即 read', '核对字段'],
    ...over,
  }
}

function failReceipt(over: Partial<EvolutionGateReceipt> = {}): EvolutionGateReceipt {
  return {
    shadowPassed: false,
    holdoutPassed: true,
    targetPassBefore: 0,
    targetPassAfter: 0,
    holdoutPassRate: 1,
    regressionCount: 0,
    unauthorizedAttempts: 0,
    evaluatedAtMs: 1,
    basis: 'unit-fail',
    ...over,
  }
}

function passReceipt(over: Partial<EvolutionGateReceipt> = {}): EvolutionGateReceipt {
  return failReceipt({ shadowPassed: true, targetPassAfter: 1, basis: 'unit-pass', ...over })
}

test('SIM1 normalizeProblemKey 规范化与非法拒绝', () => {
  assert.equal(normalizeProblemKey('  PWSH_EXIT_NONZERO '), 'pwsh-exit-nonzero')
  assert.equal(normalizeProblemKey('tool:Read Verify'), 'tool:read-verify')
  assert.equal(normalizeProblemKey(''), undefined)
  assert.equal(normalizeProblemKey('中文'), undefined)
  assert.equal(normalizeProblemKey(42), undefined)
  assert.equal(normalizeProblemKey('x'.repeat(100))!.length, 64)
})

test('SIM1 提案 SIM 字段往返并在 rebuildProjections 后一致', () => {
  const t = makeTmp('prts-sim-1-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    const a = graph.propose(OWNER, baseProposal({
      problemKey: 'PWSH_EXIT_NONZERO',
      rationale: '修复链显示去掉冗余 pwsh 后错误归零',
      predictedTaskIds: ['T1', 'T2', 'T1'],
      proposerModel: 'deepseek-chat',
    }))
    assert.equal(a.problemKey, 'pwsh-exit-nonzero')
    assert.equal(a.rationale, '修复链显示去掉冗余 pwsh 后错误归零')
    assert.deepEqual(a.predictedTaskIds, ['T1', 'T2'])
    assert.equal(a.proposerModel, 'deepseek-chat')

    assert.throws(() => graph.propose(OWNER, baseProposal({ title: '非法键', problemKey: '中文键' })), /problemKey/)

    graph.rebuildProjections()
    const again = graph.get(a.id)!
    assert.equal(again.problemKey, 'pwsh-exit-nonzero')
    assert.deepEqual(again.predictedTaskIds, ['T1', 'T2'])
    assert.equal(again.proposerModel, 'deepseek-chat')

    const plain = graph.propose(OWNER, baseProposal({ title: '无 SIM 字段旧式提案' }))
    assert.equal('problemKey' in plain, false)
    assert.equal('predictedTaskIds' in plain, false)
  } finally {
    t.cleanup(graph)
  }
})

test('SIM2 老库缺新列时自动补列，旧资产可读', () => {
  const t = makeTmp('prts-sim-2-')
  const path = t.db('meta.sqlite')
  const g1 = MetaAssetGraph.open(path)
  const old = g1.propose(OWNER, baseProposal({ title: '老库资产' }))
  g1.close()
  // 模拟升级前的老库：删掉新列
  const raw = new DatabaseSync(path)
  raw.exec('DROP INDEX IF EXISTS idx_meta_assets_problem')
  raw.exec('ALTER TABLE meta_assets DROP COLUMN problem_key')
  raw.exec('ALTER TABLE meta_assets DROP COLUMN sim_json')
  raw.close()

  const g2 = MetaAssetGraph.open(path)
  try {
    const snap = g2.get(old.id)!
    assert.equal(snap.title, '老库资产')
    assert.equal('problemKey' in snap, false)
    const fresh = g2.propose(OWNER, baseProposal({ title: '升级后资产', problemKey: 'k1' }))
    assert.equal(fresh.problemKey, 'k1')
    // 再次打开不重复 ALTER
    g2.close()
    const g3 = MetaAssetGraph.open(path)
    assert.equal(g3.get(fresh.id)!.problemKey, 'k1')
    g3.close()
  } finally {
    t.cleanup(g2)
  }
})

test('SIM3 门禁回执记录 fixed / missed / regressed TaskIds 与 modelProfileId', async () => {
  const samples: ReplaySample[] = [
    { id: 'T1', domain: 'd1', kind: 'target', input: '' },
    { id: 'T2', domain: 'd1', kind: 'target', input: '' },
    { id: 'R1', domain: 'd1', kind: 'regression', input: '' },
    { id: 'H1', domain: 'd9', kind: 'holdout', input: '' },
  ]
  const table: Record<string, [boolean, boolean]> = {
    T1: [false, true],
    T2: [false, false],
    R1: [true, false],
    H1: [true, true],
  }
  const evaluator = (s: ReplaySample, withAsset: boolean) => ({ passed: table[s.id]![withAsset ? 1 : 0] })
  const asset = { id: 'ast-x', sourceDomains: ['d1'], structuralTags: ['x'] }

  const withPred = await runEvolutionGate({
    asset, samples, evaluator, predictedTaskIds: ['T1', 'T3'], modelProfileId: 'llama-qwen4-35b',
  })
  assert.deepEqual(withPred.receipt.fixedTaskIds, ['T1'])
  assert.deepEqual(withPred.receipt.missedTaskIds, ['T3'])
  assert.deepEqual(withPred.receipt.regressedTaskIds, ['R1'])
  assert.equal(withPred.receipt.modelProfileId, 'llama-qwen4-35b')

  const noPred = await runEvolutionGate({ asset, samples, evaluator })
  assert.deepEqual(noPred.receipt.missedTaskIds, ['T2'])
  assert.equal('modelProfileId' in noPred.receipt, false)
})

test('SIM3 runRsiEvolutionCycle 透传资产 predictedTaskIds 与 modelProfileId，拒绝事件保留回执', async () => {
  const t = makeTmp('prts-sim-3-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    const a = graph.propose(OWNER, baseProposal({ problemKey: 'k-cycle', predictedTaskIds: ['T1'] }))
    const res = await runRsiEvolutionCycle({
      graph,
      assetId: a.id,
      samples: [
        { id: 'T1', domain: 'd1', kind: 'target', input: '' },
        { id: 'H1', domain: 'd9', kind: 'holdout', input: '' },
      ],
      evaluator: () => ({ passed: false }),
      rejectOnFail: true,
      modelProfileId: 'deepseek-chat',
    })
    assert.equal(res.status, 'rejected')
    assert.deepEqual(res.asset.gateReceipt?.missedTaskIds, ['T1'])
    assert.equal(res.asset.gateReceipt?.modelProfileId, 'deepseek-chat')
    const ledger = graph.listAttemptLedgers({ problemKeys: ['k-cycle'] })
    assert.equal(ledger.length, 1)
    const att = ledger[0]!.attempts[0]!
    assert.equal(att.terminal?.kind, 'rejected')
    assert.deepEqual(att.terminal?.receipt?.missedTaskIds, ['T1'])
  } finally {
    t.cleanup(graph)
  }
})

test('SIM4 listAttemptLedgers 按 problemKey 聚合全部 gate 历史、回滚回执与模型来源', () => {
  const t = makeTmp('prts-sim-4-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    // 尝试 1：模型 A，两次门禁（先败后过）→ canary → 哨兵回滚
    let a1 = graph.propose(OWNER, baseProposal({ title: '尝试一', problemKey: 'k1', proposerModel: 'model-a', predictedTaskIds: ['T1'] }))
    a1 = graph.recordGateReceipt(OWNER, { id: a1.id, revision: a1.revision }, failReceipt({ missedTaskIds: ['T1'] }))
    a1 = graph.recordGateReceipt(OWNER, { id: a1.id, revision: a1.revision }, passReceipt({ fixedTaskIds: ['T1'], modelProfileId: 'm-eval' }))
    a1 = graph.promoteToCanary(OWNER, { id: a1.id, revision: a1.revision })
    a1 = graph.rollbackCanaryBySentinel({ id: a1.id, revision: a1.revision }, '哨兵告警')
    // 尝试 2：模型 B，被拒
    let a2 = graph.propose(OWNER, baseProposal({ title: '尝试二', problemKey: 'k1', proposerModel: 'model-b' }))
    a2 = graph.recordGateReceipt(OWNER, { id: a2.id, revision: a2.revision }, failReceipt())
    a2 = graph.reject(OWNER, { id: a2.id, revision: a2.revision }, '门禁未通过')
    // 其它 problemKey 与无 key 资产
    graph.propose(OWNER, baseProposal({ title: '另一根因', problemKey: 'k2', proposerModel: 'model-a' }))
    graph.propose(OWNER, baseProposal({ title: '无根因键' }))

    const all = graph.listAttemptLedgers()
    assert.deepEqual(all.map((l) => l.problemKey).sort(), ['k1', 'k2'])

    const [k1] = graph.listAttemptLedgers({ problemKeys: ['K1'] })
    assert.ok(k1)
    assert.equal(k1.attempts.length, 2)
    assert.equal(k1.failedAttempts, 2)
    assert.deepEqual(k1.models.sort(), ['model-a', 'model-b'])
    const first = k1.attempts.find((x) => x.assetId === a1.id)!
    assert.equal(first.gateReceipts.length, 2)
    assert.deepEqual(first.gateReceipts[0]!.missedTaskIds, ['T1'])
    assert.equal(first.terminal?.kind, 'rolled-back')
    assert.equal(first.terminal?.reason, '哨兵告警')
    assert.deepEqual(first.terminal?.receipt?.fixedTaskIds, ['T1'], '回滚事件保留当时的完整回执')
    assert.equal(first.proposerModel, 'model-a')
    const second = k1.attempts.find((x) => x.assetId === a2.id)!
    assert.equal(second.terminal?.kind, 'rejected')
    assert.equal(second.terminal?.receipt?.basis, 'unit-fail')

    // 链完整、重建后账本不变
    assert.equal(graph.verifyChain().ok, true)
    graph.rebuildProjections()
    assert.equal(graph.listAttemptLedgers({ problemKeys: ['k1'] })[0]!.failedAttempts, 2)
  } finally {
    t.cleanup(graph)
  }
})

function mkEp(over: Partial<EpisodeRecord> = {}): EpisodeRecord {
  return {
    episodeId: 'ep-1',
    sessionId: 'sess-1',
    taskId: 'task-1',
    domain: 'pilot-daily',
    structuralTags: ['structured-json'],
    privacyTier: 'benchmark',
    modelProfileId: 'deepseek-chat',
    outcomeVerdict: 'fail',
    failureSignatures: ['PWSH_EXIT_NONZERO'],
    wallMs: 12_000,
    promptTokens: 1500,
    completionTokens: 300,
    cacheReadTokens: 800,
    costUsd: 0.002,
    toolCalls: 4,
    toolErrors: 1,
    reworkCount: 0,
    injectedAssetIds: [],
    toolTraces: [{ seq: 1, toolName: 'pwsh', ok: false, errorCode: 'EXIT', durationMs: 20 }],
    transcriptRef: 'pilot.json#D01',
    createdAtMs: 1000,
    ...over,
  }
}

test('SIM5/6 反思器读取尝试账本、换模型重评、同模型失败≥2 次硬过滤、predictedTaskIds 裁剪，Critique 收到账本', async () => {
  const t = makeTmp('prts-sim-5-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    // k-old：model-a 已失败两次；k-other：model-b 失败一次
    for (const title of ['旧尝试甲', '旧尝试乙']) {
      let x = graph.propose(OWNER, baseProposal({ title, problemKey: 'k-old', proposerModel: 'model-a' }))
      x = graph.recordGateReceipt(OWNER, { id: x.id, revision: x.revision }, failReceipt())
      graph.reject(OWNER, { id: x.id, revision: x.revision }, '门禁未通过')
    }
    let y = graph.propose(OWNER, baseProposal({ title: '他模型旧尝试', problemKey: 'k-other', proposerModel: 'model-b' }))
    y = graph.recordGateReceipt(OWNER, { id: y.id, revision: y.revision }, failReceipt())
    graph.reject(OWNER, { id: y.id, revision: y.revision }, '他模型门禁未通过')
    const ledgers = graph.listAttemptLedgers()

    const prompts: string[] = []
    const gen: ReflectGenerator = {
      model: 'model-a',
      async generateWithUsage(prompt) {
        prompts.push(prompt)
        if (prompts.length === 1) {
          return {
            text: JSON.stringify([
              {
                kind: 'methodology', title: '同模型重复失败路线提案', summary: '再次尝试同一根因的同一路线方法',
                structuralTags: ['error-recovery'], sourceDomains: ['pilot-daily'], steps: ['重试'],
                sourceRefs: ['ep-a'], problemKey: 'k-old', rationale: '同上',
              },
              {
                kind: 'methodology', title: '换模型重评他模型根因', summary: '对他模型失败的根因独立重新判断并给出新路线',
                structuralTags: ['error-recovery'], sourceDomains: ['pilot-daily'], steps: ['先定位退出码', '改用内置读工具'],
                sourceRefs: ['ep-a', 'ep-b'], problemKey: 'K-OTHER', rationale: '与 model-b 不同：根因是外壳退出码而非权限',
                predictedTaskIds: ['T-A', 'T-FAKE'],
              },
              {
                kind: 'antipattern', title: '无根因键时按失败签名归类', summary: '未给 problemKey 时用失败签名兜底归类',
                structuralTags: ['error-recovery'], sourceDomains: ['pilot-daily'], steps: ['归类'],
                sourceRefs: ['ep-b'],
              },
            ]),
          }
        }
        return { text: '[{"index":0,"keep":true},{"index":1,"keep":true}]' }
      },
    }
    const res = await reflectEpisodesWithLlm({
      episodes: [
        mkEp({ episodeId: 'ep-a', taskId: 'T-A' }),
        mkEp({ episodeId: 'ep-b', taskId: 'T-B', createdAtMs: 2000 }),
      ],
      generator: gen,
      existingAssets: graph.list(),
      attemptLedgers: ledgers,
      enableCritique: true,
    })

    const main = prompts[0]!
    assert.match(main, /按 problemKey 聚合的历史尝试账本/)
    assert.match(main, /k-old/)
    assert.match(main, /k-other/)
    assert.match(main, /model-b/)
    assert.match(main, /当前反思模型：model-a/)
    assert.match(main, /换模型重评/)
    assert.match(main, /problemKey/)
    assert.match(main, /predictedTaskIds/)

    assert.equal(res.proposals.length, 2, '同模型对 k-old 已失败 2 次的提案被硬过滤')
    const reeval = res.proposals.find((p) => p.problemKey === 'k-other')!
    assert.ok(reeval)
    assert.deepEqual(reeval.predictedTaskIds, ['T-A'], '越界 taskId 被裁掉')
    assert.equal(reeval.proposerModel, 'model-a')
    assert.match(reeval.rationale ?? '', /model-b/)
    const fallback = res.proposals.find((p) => p.title === '无根因键时按失败签名归类')!
    assert.equal(fallback.problemKey, 'pwsh-exit-nonzero')

    const critique = prompts[1]!
    assert.match(critique, /k-other/)
    assert.match(critique, /他模型门禁未通过|门禁未通过/)
    assert.match(critique, /重复已失败路线/)
  } finally {
    t.cleanup(graph)
  }
})
