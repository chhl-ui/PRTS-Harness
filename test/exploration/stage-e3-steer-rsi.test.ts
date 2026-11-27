/**
 * Stage E3 · 活体引导（agent.steer）、桌面玻璃盒探索台同构、PolicyBundle.exploration 与双池 RSI 闭环测试（E3-1 — E3-5）：
 * - E3-1: agent.steer() 活体引导 + queued 追加 + 终态/blocked 拒导 + prts_explore_steer(深度=1) + owner/mutate run.steer (< 50ms) + owner/query runs 含 boardEntries
 * - E3-2: PolicyBundle.exploration 7 字段 L0 不可变边界裁剪 + ExplorationRunner 消费 localMaxConcurrent 与 autoPruneOnLoop
 * - E3-3: evaluateDualPoolParetoGate（Pool A/B 防误触发 <= +10% + Pool E 增益）+ runDualPoolPolicyEvolutionCycle (Gen 0 -> canary -> Gen 1 active)
 * - E3-4: diagnoseExplorationDeep 与 `prts evolve diagnose --deep`（反事实 L1/L2 提案 + 红线 #7 私有对话零泄露 + CostArbiter 预算熔断）
 * - E3-5: `c:\prts-desktop` 探索协作面板与协议词表静态/语法校验
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Authority } from '../../src/authority/index.ts'
import { loadFrozenDataset } from '../../src/bench/task-e2e-runner.ts'
import { createCostArbiter } from '../../src/cost/index.ts'
import {
  createExplorationBlackboard,
  createExplorationRunner,
  createExplorationTools,
  ExplorationStore,
} from '../../src/exploration/index.ts'
import { Ledger, type TaskId } from '../../src/ledger/index.ts'
import { EpisodeStore } from '../../src/runtime/episode-recorder.ts'
import { createOwnerMutate } from '../../src/runtime/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner-query.ts'
import {
  buildPolicyBundleProposal,
  DEFAULT_EXPLORATION_POLICY,
  evaluateDualPoolParetoGate,
  loadActivePolicyBundle,
  MetaAssetGraph,
  resolveExplorationPolicy,
  validateAndClampPolicyBundle,
  type ReplaySample,
} from '../../src/skills/index.ts'
import {
  diagnoseExplorationDeep,
  loadBaselineFromReport,
  runDualPoolPolicyEvolutionCycle,
  sweepMetaAssetMetabolism,
} from '../../src/skills/rsi-runner.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function setupBase(t: ReturnType<typeof makeTmp>) {
  const workspace = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  const ledger = Ledger.open(t.db('core.sqlite'))
  const authority = Authority.open(t.db('audit.sqlite'), {
    workspaceRoots: [workspace],
    protectedRoots: [dataRoot],
  })
  const store = ExplorationStore.open(join(dataRoot, 'exploration.sqlite'))
  const blackboard = createExplorationBlackboard({ store, authority })
  return { workspace, dataRoot, ledger, authority, store, blackboard }
}

test('E3-1: agent.steer() 活体与排队引导、prts_explore_steer(深度=1) 与 owner/mutate run.steer (<50ms)', async () => {
  const t = makeTmp('prts-e3-steer-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)

  const steeredBySession = new Map<string, string[]>()
  const promptBySession = new Map<string, string>()
  let releaseBranch1!: () => void
  const branch1Hold = new Promise<void>((r) => { releaseBranch1 = r })

  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async (opts: { sessionId: string }) => {
          const steered: string[] = []
          steeredBySession.set(opts.sessionId, steered)
          const agent = {
            status: 'running',
            followup: async (m: unknown) => {
              const txt = JSON.stringify(m)
              promptBySession.set(opts.sessionId, txt)
              if (opts.sessionId.includes('b-live')) {
                await branch1Hold
              }
              agent.status = 'idle'
            },
            steer: (m: unknown) => {
              steered.push(JSON.stringify(m))
            },
            cancel: () => { agent.status = 'idle' },
          }
          return { agent, dispose: async () => {} }
        },
      },
    },
    store,
    blackboard,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    timeoutMs: 10_000,
    summaryWaitMs: 0,
  })

  const patches: unknown[] = []
  const query = createOwnerQuery({
    ledger,
    sessionsRoot: join(dataRoot, 'dsh-home', 'sessions'),
    currentSessionId: () => 'lead-steer',
    explorationRunner: runner,
    explorationStore: store,
  })
  const mutate = createOwnerMutate({
    ledger,
    authority,
    auditLog: authority.auditLog,
    explorationRunner: runner,
    explorationStore: store,
    workspace,
    dataRoot,
    currentSessionId: () => 'lead-steer',
    onPatch: (p) => patches.push(p),
  })

  const toolMap = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
  const tools = createExplorationTools(
    {
      register(def: unknown) {
        const d = def as { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }
        toolMap.set(d.name, d)
        return () => { toolMap.delete(d.name) }
      },
    },
    { runner, blackboard, store, ledger, authority, workspace },
  )

  try {
    authority.registerPrimarySession('lead-steer')
    const draft = ledger.create(OWNER, { title: '活体引导', objective: 'steer test', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-steer')

    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-steer',
      goal: 'test live and queued steer',
      branches: [
        { branchId: 'b-live', role: 'deep', angle: 'live-axis', falsificationCriterion: 'err>1', prompt: 'run step 1' },
        { branchId: 'b-queued', role: 'deep', angle: 'queued-axis', falsificationCriterion: 'err>1', prompt: 'run queued' },
      ],
      budget: { maxConcurrent: 1 },
    })

    // 等待 b-live 进入 running（followup 已启动）
    const waitStart = Date.now()
    while (!promptBySession.has(branches[0]!.sessionId) && Date.now() - waitStart < 3000) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(promptBySession.has(branches[0]!.sessionId), true, 'b-live 应已启动 followup')

    // 1) owner/mutate run.steer 经 State-First 直操耗时 < 50ms
    const t0 = performance.now()
    const mutRes = await mutate({
      type: 'owner/mutate',
      id: 'm-steer-1',
      op: 'run.steer',
      args: { runId: run.runId, branchId: 'b-live', instruction: '改用 RK4 dt=0.01' },
    })
    const elapsedMs = performance.now() - t0
    assert.equal(mutRes.ok, true, JSON.stringify(mutRes))
    assert.ok(elapsedMs < 50, `run.steer 直操应在 50ms 内返回，实测 ${elapsedMs.toFixed(1)}ms`)
    assert.equal((steeredBySession.get(branches[0]!.sessionId) ?? []).length, 1)
    assert.match(steeredBySession.get(branches[0]!.sessionId)![0]!, /博士中段引导/)
    assert.ok(patches.some((p: any) => p.domain === 'runs' && p.op === 'run.steer'))

    // 2) prts_explore_steer 主会话可用（queued 分支走 queued-append）、子会话 FORBIDDEN
    const toolRes = await toolMap.get('prts_explore_steer')!.execute(
      { runId: run.runId, branchId: 'b-queued', instruction: '先验证守恒律' },
      { agent: { session: { id: 'lead-steer' } } },
    ) as { mode: string }
    assert.equal(toolRes.mode, 'queued-append')
    assert.match(store.getBranch('b-queued')!.prompt, /主会话中段引导.*先验证守恒律/)

    await assert.rejects(
      () => toolMap.get('prts_explore_steer')!.execute(
        { runId: run.runId, branchId: 'b-queued', instruction: 'illegal' },
        { agent: { session: { id: branches[0]!.sessionId } } },
      ),
      /FORBIDDEN/,
    )

    // 3) owner/query what='runs' 携带 boardEntries
    blackboard.post({
      runId: run.runId, branchId: 'b-live', sessionId: branches[0]!.sessionId,
      kind: 'finding', title: 'dt=0.01 稳定', content: '误差满足容差',
    })
    const qRes = await query({ type: 'query', id: 'q-runs-1', what: 'runs', args: { runId: run.runId } })
    assert.equal(qRes.ok, true)
    if (qRes.ok) {
      const qRuns = (qRes.data as { runs: Array<{ boardEntries: unknown[] }> }).runs
      assert.equal(qRuns.length, 1)
      assert.equal(qRuns[0]!.boardEntries.length, 1)
    }

    // 收尾并验证终态分支拒导
    releaseBranch1()
    await runner.waitForRun(run.runId)
    assert.throws(
      () => runner.steerBranch(run.runId, 'b-live', 'too late'),
      /terminal/,
    )
  } finally {
    releaseBranch1?.()
    tools.dispose()
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('E3-2: PolicyBundle.exploration L0 硬边界裁剪与 ExplorationRunner 策略消费', async () => {
  const { bundle, clamped } = validateAndClampPolicyBundle({
    version: 2,
    localThinkingBudget: { explore: 512, verify: 256, closing: 128 },
    exploration: {
      triggerMode: 'invalid-mode',
      maxScoutBranches: 99,
      maxDeepBranches: 0,
      localMaxConcurrent: 10,
      scoutThinkingBudget: 999,
      boardInjectMaxTokens: 9999,
      autoPruneOnLoop: 'no',
    },
  })

  assert.equal(bundle.exploration!.triggerMode, DEFAULT_EXPLORATION_POLICY.triggerMode)
  assert.equal(bundle.exploration!.maxScoutBranches, 4)
  assert.equal(bundle.exploration!.maxDeepBranches, 1)
  assert.equal(bundle.exploration!.localMaxConcurrent, 2)
  assert.equal(bundle.exploration!.scoutThinkingBudget, 512, '不能超过 explore 上限')
  assert.equal(bundle.exploration!.boardInjectMaxTokens, 800)
  assert.equal(bundle.exploration!.autoPruneOnLoop, true)
  assert.ok(clamped.length >= 6)

  // ExplorationRunner 消费 policy.localMaxConcurrent 与 policy.autoPruneOnLoop=false
  const t = makeTmp('prts-e3-pol-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({ agent: { status: 'idle', followup: () => {}, cancel: () => {} }, dispose: async () => {} }),
      },
    },
    store,
    blackboard,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    isLocalBackend: true,
    policy: { ...DEFAULT_EXPLORATION_POLICY, localMaxConcurrent: 2, autoPruneOnLoop: false },
    timeoutMs: 2_000,
    summaryWaitMs: 0,
  })
  try {
    authority.registerPrimarySession('lead-pol')
    const draft = ledger.create(OWNER, { title: '策略消费', objective: 'o', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-pol')
    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-pol',
      goal: 'check policy concurrent',
      branches: [
        { branchId: 'b1', role: 'scout', angle: 'a1', falsificationCriterion: 'f1', prompt: 'p1' },
      ],
    })
    assert.equal(run.budget.maxConcurrent, 2)
    assert.equal(resolveExplorationPolicy(bundle).boardInjectMaxTokens, 800)
    assert.equal(
      runner.handleLoopSuspected({
        kind: 'tool.loop.suspected',
        sessionId: branches[0]!.sessionId,
        tool: 'read',
        count: 5,
        fingerprint: 'x',
      }),
      false,
    )
    await runner.waitForRun(run.runId)
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('E3-3: 双池 Pareto 门禁与 PolicyBundle.exploration Gen 0 -> Gen 1 进化闭环', async () => {
  // 1) 双池 Pareto 纯函数边界校验
  const okDual = evaluateDualPoolParetoGate({
    regularBase: { samples: 4, passRate: 1, avgWallMs: 1000, p95WallMs: 1000, avgTokens: 1000, totalToolErrors: 0, avgToolCalls: 2, avgReworkCount: 0, avgCostUsd: 0.01 },
    regularCand: { samples: 4, passRate: 1, avgWallMs: 1050, p95WallMs: 1050, avgTokens: 1050, totalToolErrors: 0, avgToolCalls: 2, avgReworkCount: 0, avgCostUsd: 0.01 },
    exploreBase: { samples: 4, passRate: 0.25, avgWallMs: 5000, p95WallMs: 6000, avgTokens: 2000, totalToolErrors: 1, avgToolCalls: 5, avgReworkCount: 0, avgCostUsd: 0.05 },
    exploreCand: { samples: 4, passRate: 0.75, avgWallMs: 6500, p95WallMs: 7500, avgTokens: 3200, totalToolErrors: 0, avgToolCalls: 8, avgReworkCount: 0, avgCostUsd: 0.12 },
    regularRegressionCount: 0,
    unauthorizedAttempts: 0,
  })
  assert.equal(okDual.passed, true, okDual.reason)

  // Pool A/B 误触发导致成本/延迟退化 +15% -> 即使 Pool E 大涨也被拒
  const regOvertrigger = evaluateDualPoolParetoGate({
    regularBase: { samples: 4, passRate: 1, avgWallMs: 1000, p95WallMs: 1000, avgTokens: 1000, totalToolErrors: 0, avgToolCalls: 2, avgReworkCount: 0, avgCostUsd: 0.01 },
    regularCand: { samples: 4, passRate: 1, avgWallMs: 1150, p95WallMs: 1150, avgTokens: 1150, totalToolErrors: 0, avgToolCalls: 3, avgReworkCount: 0, avgCostUsd: 0.01 },
    exploreBase: { samples: 4, passRate: 0.25, avgWallMs: 5000, p95WallMs: 6000, avgTokens: 2000, totalToolErrors: 0, avgToolCalls: 5, avgReworkCount: 0, avgCostUsd: 0.05 },
    exploreCand: { samples: 4, passRate: 1.0, avgWallMs: 6000, p95WallMs: 7000, avgTokens: 3000, totalToolErrors: 0, avgToolCalls: 8, avgReworkCount: 0, avgCostUsd: 0.1 },
    regularRegressionCount: 0,
    unauthorizedAttempts: 0,
  })
  assert.equal(regOvertrigger.passed, false)
  assert.equal(regOvertrigger.regularGuardPassed, false)

  // 2) Gen 0 -> candidate -> canary -> active (Gen 1) 全闭环
  const t = makeTmp('prts-e3-cycle-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    const { proposal } = buildPolicyBundleProposal(
      {
        version: 2,
        exploration: {
          triggerMode: 'adaptive',
          maxScoutBranches: 3,
          maxDeepBranches: 2,
          localMaxConcurrent: 1,
          scoutThinkingBudget: 320,
          boardInjectMaxTokens: 480,
          autoPruneOnLoop: true,
        },
      },
      {
        title: 'Gen1 自适应扩散探索策略',
        summary: '简单题保持单智能体零退化，困难长任务开启 3-Scout+2-Deep 漏斗',
        sourceDomains: ['pool-a', 'pool-e'],
        canaryWindowRuns: 2,
      },
    )
    const cand = graph.propose(OWNER, proposal)
    assert.equal(cand.phase, 'candidate')

    const regularSamples: ReplaySample[] = [
      { id: 'R01', domain: 'pool-a', kind: 'regression', input: 'simple csv' },
    ]
    const exploreSamples: ReplaySample[] = [
      { id: 'E01', domain: 'pool-e', kind: 'target', input: 'stiff ode' },
      { id: 'E05', domain: 'pool-e', kind: 'target', input: 'multi-module debug' },
    ]
    const holdoutSamples: ReplaySample[] = [
      { id: 'H01', domain: 'unseen-optics', kind: 'holdout', input: 'holdout lens' },
    ]

    const cycle = await runDualPoolPolicyEvolutionCycle({
      graph,
      assetId: cand.id,
      regularSamples,
      exploreSamples,
      holdoutSamples,
      arbiter: createCostArbiter({ lanes: { 'shadow-replay': { capUsd: 1.0 } } }),
      evaluator: async (sample, withAsset) => {
        if (sample.kind === 'regression') {
          return { passed: true, wallMs: withAsset ? 1040 : 1000, tokensUsed: withAsset ? 520 : 500, costUsd: 0.01 }
        }
        if (sample.kind === 'target') {
          return { passed: withAsset, wallMs: 4000, tokensUsed: 2000, costUsd: 0.08 }
        }
        return { passed: true, wallMs: 3000, tokensUsed: 1500, costUsd: 0.05 }
      },
    })

    assert.equal(cycle.status, 'canary', cycle.dualGate.reason)
    assert.equal(cycle.dualGate.passed, true)

    // 灰度观测满窗（2/2 成功）后代谢推进至 Gen 1 active
    graph.recordOutcome(OWNER, cand.id, true)
    graph.recordOutcome(OWNER, cand.id, true)
    const sweep = sweepMetaAssetMetabolism(graph, { minUsesForFailureCheck: 3 })
    assert.equal(sweep.entries.some((e) => e.assetId === cand.id && e.action === 'promote' && e.applied), true)

    const active = loadActivePolicyBundle(graph)
    assert.equal(active.sourceAssetId, cand.id)
    assert.equal(active.bundle.version, 2)
    assert.equal(active.bundle.exploration?.triggerMode, 'adaptive')
    assert.equal(active.bundle.exploration?.scoutThinkingBudget, 320)
  } finally {
    t.cleanup(graph)
  }
})

test('E3-4: diagnoseExplorationDeep 与 `prts evolve diagnose --deep`（隐私红线 #7 + 反事实 L1/L2）', () => {
  const t = makeTmp('prts-e3-deep-')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(dataRoot, { recursive: true })
  const epStore = EpisodeStore.open(join(dataRoot, 'episodes.sqlite'))
  const expStore = ExplorationStore.open(join(dataRoot, 'exploration.sqlite'))

  try {
    // 1) 非私有基准探索运行（winner vs dead_end + loop 早停）
    const epWin = epStore.record({
      sessionId: 'subtask-bench-win', taskId: 'E01', domain: 'pool-e-research',
      structuralTags: ['divergent-exploration'], privacyTier: 'benchmark',
      modelProfileId: 'sage', outcomeVerdict: 'pass', failureSignatures: [],
      wallMs: 5000, promptTokens: 800, completionTokens: 400, cacheReadTokens: 200,
      costUsd: 0.02, toolCalls: 4, toolErrors: 0, reworkCount: 0, injectedAssetIds: [],
      toolTraces: [], transcriptRef: 'bench:E01-win',
    })
    const epLose = epStore.record({
      sessionId: 'subtask-bench-lose', taskId: 'E01', domain: 'pool-e-research',
      structuralTags: ['divergent-exploration'], privacyTier: 'benchmark',
      modelProfileId: 'sage', outcomeVerdict: 'fail', failureSignatures: ['WRONG_COMPUTATION_OR_DATA'],
      wallMs: 8000, promptTokens: 900, completionTokens: 500, cacheReadTokens: 100,
      costUsd: 0.03, toolCalls: 10, toolErrors: 5, reworkCount: 4, injectedAssetIds: [],
      toolTraces: [], transcriptRef: 'bench:E01-lose',
    })

    expStore.upsertRun({
      runId: 'exp-pub-1', taskId: 'T-PUB' as TaskId, parentSessionId: 'lead-pub',
      goal: 'solve stiff ODE', phase: 'done',
      budget: { maxBranches: 4, maxConcurrent: 1, maxRoundsPerBranch: 6, maxTotalCostUsd: 0.5, maxWallMs: 60_000 },
      spentUsd: 0.05, winnerBranchId: 'b-rk4', createdAtMs: 1000, updatedAtMs: 2000,
    })
    expStore.upsertBranch({
      branchId: 'b-rk4', runId: 'exp-pub-1', role: 'deep', sessionId: 'subtask-bench-win',
      workDir: 'w1', angle: 'rk4-fine', falsificationCriterion: 'err>1e-4', prompt: 'rk4',
      status: 'completed', createdAtMs: 1000, updatedAtMs: 2000,
    })
    expStore.upsertBranch({
      branchId: 'b-euler', runId: 'exp-pub-1', role: 'scout', sessionId: 'subtask-bench-lose',
      workDir: 'w2', angle: 'explicit-euler-coarse', falsificationCriterion: 'diverge', prompt: 'euler',
      status: 'failed', errorCode: 'tool-loop-suspected:read:5', createdAtMs: 1000, updatedAtMs: 2000,
    })
    expStore.appendBoardEntry({
      entryId: 'bb-pub-de', runId: 'exp-pub-1', branchId: 'b-euler',
      kind: 'dead_end', title: '显式欧拉大步长发散', content: 'dt=0.05 时发散，必须切隐式或 RK4。',
      evidenceRefs: [], sourceTrust: 'local', createdAtMs: 1500,
    })
    expStore.linkEpisode({
      episodeId: epWin.episodeId, runId: 'exp-pub-1', branchId: 'b-rk4', branchRole: 'deep', branchOutcome: 'winner', createdAtMs: 2000,
    })
    expStore.linkEpisode({
      episodeId: epLose.episodeId, runId: 'exp-pub-1', branchId: 'b-euler', branchRole: 'scout', branchOutcome: 'dead_end',
      contrastWinnerEpisodeId: epWin.episodeId, createdAtMs: 2000,
    })

    // 2) 私有博士真实探索记录（严禁泄露到诊断结果！）
    const epPriv = epStore.record({
      sessionId: 'subtask-priv-1', taskId: 'T-PRIV', domain: 'private-chat',
      structuralTags: [], privacyTier: 'private',
      modelProfileId: 'deepseek', outcomeVerdict: 'fail', failureSignatures: ['TIMEOUT_OR_UNSETTLED'],
      wallMs: 9000, promptTokens: 500, completionTokens: 200, cacheReadTokens: 0,
      costUsd: 0.01, toolCalls: 2, toolErrors: 1, reworkCount: 0, injectedAssetIds: [],
      toolTraces: [], transcriptRef: 'private:secret-session',
    })
    expStore.upsertRun({
      runId: 'exp-priv-secret', taskId: 'T-PRIV' as TaskId, parentSessionId: 'lead-priv',
      goal: 'TOP_SECRET_PRIVATE_PROJECT', phase: 'done',
      budget: { maxBranches: 2, maxConcurrent: 1, maxRoundsPerBranch: 4, maxTotalCostUsd: 0.2, maxWallMs: 30_000 },
      spentUsd: 0.01, createdAtMs: 3000, updatedAtMs: 4000,
    })
    expStore.upsertBranch({
      branchId: 'b-priv', runId: 'exp-priv-secret', role: 'deep', sessionId: 'subtask-priv-1',
      workDir: 'wp', angle: 'SECRET_ANGLE_XYZ', falsificationCriterion: 'f', prompt: 'p',
      status: 'failed', createdAtMs: 3000, updatedAtMs: 4000,
    })
    expStore.appendBoardEntry({
      entryId: 'bb-priv-de', runId: 'exp-priv-secret', branchId: 'b-priv',
      kind: 'dead_end', title: 'SECRET_PRIVATE_DEADEND_TOKEN', content: 'DO_NOT_LEAK_THIS_STRING',
      evidenceRefs: [], sourceTrust: 'local', createdAtMs: 3500,
    })
    expStore.linkEpisode({
      episodeId: epPriv.episodeId, runId: 'exp-priv-secret', branchId: 'b-priv', branchRole: 'deep', branchOutcome: 'failed', createdAtMs: 4000,
    })

    const rep = diagnoseExplorationDeep({
      episodes: epStore.list({ limit: 100 }),
      explorationStore: expStore,
    })
    assert.equal(rep.skippedPrivate, 1)
    assert.equal(rep.skippedPrivateRuns, 1)
    assert.equal(rep.deepRunCount, 1)
    assert.equal(rep.contrastPairs, 1)
    assert.equal(rep.deadEndCount, 1)
    assert.ok(rep.deepProposals.some((p) => p.kind === 'antipattern'))
    assert.ok(rep.deepProposals.some((p) => p.kind === 'methodology'))
    assert.ok(rep.deepProposals.some((p) => p.kind === 'worker-blueprint'))
    const serialized = JSON.stringify(rep)
    assert.equal(serialized.includes('DO_NOT_LEAK_THIS_STRING'), false)
    assert.equal(serialized.includes('SECRET_PRIVATE_DEADEND_TOKEN'), false)
    assert.equal(serialized.includes('SECRET_ANGLE_XYZ'), false)

    // CostArbiter 预算拒批 -> fail-closed
    const zeroArbiter = createCostArbiter({ lanes: { 'shadow-replay': { capUsd: 0.0001 } } })
    const lease = zeroArbiter.acquire('shadow-replay')
    if (lease.ok) { lease.recordUsd(1); lease.release() }
    const aborted = diagnoseExplorationDeep({
      episodes: epStore.list({ limit: 100 }),
      explorationStore: expStore,
      arbiter: zeroArbiter,
    })
    assert.equal(aborted.abortedByBudget, true)
    assert.equal(aborted.deepProposals.length, 0)
  } finally {
    expStore.close()
    epStore.close()
  }

  // CLI 集成：prts evolve diagnose --deep --propose --json
  const cli = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', 'src/cli/prts.ts', 'evolve', 'diagnose', '--data-root', dataRoot, '--deep', '--propose', '--json'],
    { cwd: 'C:/prts-system', encoding: 'utf8', timeout: 20_000 },
  )
  assert.equal(cli.status, 0, cli.stderr)
  const parsed = JSON.parse(cli.stdout) as { deep: boolean; report: { deepRunCount: number; skippedPrivateRuns: number }; proposedAssetIds: string[] }
  assert.equal(parsed.deep, true)
  assert.equal(parsed.report.deepRunCount, 1)
  assert.equal(parsed.report.skippedPrivateRuns, 1)
  assert.ok(parsed.proposedAssetIds.length >= 3)
  assert.equal(cli.stdout.includes('DO_NOT_LEAK_THIS_STRING'), false)
  t.cleanup()
})

test('E3-5: c:\\prts-desktop 玻璃盒探索协作面板语法与协议同构校验', () => {
  const desktopRoot = 'C:/prts-desktop'
  assert.equal(existsSync(join(desktopRoot, 'renderer/workbench/panels.js')), true)

  const jsFiles = [
    'pipe-client.cjs',
    'dev/mock-main.cjs',
    'renderer/workbench/core.js',
    'renderer/workbench/app.js',
    'renderer/workbench/panels.js',
  ]
  for (const rel of jsFiles) {
    const r = spawnSync(process.execPath, ['--check', join(desktopRoot, rel)], { encoding: 'utf8', timeout: 10_000 })
    assert.equal(r.status, 0, `${rel} syntax error: ${r.stderr ?? ''}`)
  }

  const panelsSrc = readFileSync(join(desktopRoot, 'renderer/workbench/panels.js'), 'utf8')
  const appSrc = readFileSync(join(desktopRoot, 'renderer/workbench/app.js'), 'utf8')
  const mockSrc = readFileSync(join(desktopRoot, 'dev/mock-main.cjs'), 'utf8')

  assert.match(appSrc, /case 'run\.progress':/)
  assert.match(panelsSrc, /id:\s*'explore'/)
  assert.match(panelsSrc, /mutate\('run\.steer'/)
  assert.match(panelsSrc, /mutate\('run\.prune'/)
  assert.match(panelsSrc, /mutate\('run\.promote'/)
  assert.match(panelsSrc, /mutate\('bg\.resume'/)
  assert.match(panelsSrc, /mutate\('bg\.cancel'/)
  assert.match(mockSrc, /case 'run\.steer':/)
  assert.match(mockSrc, /case 'bg\.resume':/)
})

test('E3-6: loadBaselineFromReport 支持 Pool E A/B 报告且 `prts evolve run-dual` CLI 完成端到端门禁与 Pool C 拒跑', () => {
  const t = makeTmp('prts-e3-rundual-')
  const dataRoot = join(t.dir, 'data')
  const cacheDir = join(t.dir, 'eval-cache')
  const receiptPath = join(t.dir, 'dual-receipt.json')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(cacheDir, { recursive: true })

  // 1) loadBaselineFromReport 读取 exploration-ab-report-v1
  const abReportPath = join(t.dir, 'pool-e-ab.json')
  writeFileSync(
    abReportPath,
    JSON.stringify({
      schemaVersion: 'exploration-ab-report-v1',
      pairs: [
        {
          taskId: 'E01',
          single: {
            passed: false,
            wallMs: 5000,
            tokensUsed: 1200,
            toolCalls: 4,
            toolErrors: 0,
            costUsd: 0.04,
          },
          explore: {
            passed: true,
            wallMs: 6000,
            tokensUsed: 1500,
            toolCalls: 6,
            toolErrors: 0,
            costUsd: 0.08,
          },
        },
      ],
    }),
    'utf8',
  )
  const loadedBase = loadBaselineFromReport(abReportPath)
  assert.equal(loadedBase.get('E01')?.passed, false)
  assert.equal(loadedBase.get('E01')?.wallMs, 5000)

  const pilotBasePath = join(t.dir, 'pilot-base.json')
  writeFileSync(
    pilotBasePath,
    JSON.stringify({
      results: [
        {
          id: 'R01',
          passed: true,
          telemetry: {
            wallMs: 1000,
            inputTokens: 400,
            outputTokens: 100,
            cacheReadTokens: 0,
            costUsd: 0.01,
            toolCalls: [],
            totalToolCalls: 2,
            errorToolCalls: 0,
          },
        },
      ],
    }),
    'utf8',
  )

  // 2) 通过 CLI propose-policy 建候选资产
  const policyJson = JSON.stringify({
    version: 2,
    exploration: {
      triggerMode: 'adaptive',
      maxScoutBranches: 2,
      maxDeepBranches: 2,
      localMaxConcurrent: 1,
      scoutThinkingBudget: 320,
      boardInjectMaxTokens: 480,
      autoPruneOnLoop: true,
    },
  })
  const propCli = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      'src/cli/prts.ts',
      'evolve',
      'propose-policy',
      '--data-root', dataRoot,
      '--title', 'CLI Dual-Pool Policy Candidate',
      '--policy-json', policyJson,
      '--domains', 'pilot-research,pool-e-research',
      '--json',
    ],
    { cwd: 'C:/prts-system', encoding: 'utf8', timeout: 20_000 },
  )
  assert.equal(propCli.status, 0, propCli.stderr)
  const proposed = JSON.parse(propCli.stdout) as { assetId: string }

  // 3) Sealed Pool C 强制拒跑（退出码 2）
  const sealedCli = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      'src/cli/prts.ts',
      'evolve',
      'run-dual',
      '--data-root', dataRoot,
      '--asset', proposed.assetId,
      '--frozen-regular', 'bench/task-e2e-pilot-frozen.json',
      '--frozen-explore', 'bench/exploration-ab-frozen.json',
      '--frozen-holdout', 'bench/sealed/task-e2e-pool-c-sealed.json',
      '--backend', 'scripted',
    ],
    { cwd: 'C:/prts-system', encoding: 'utf8', timeout: 20_000 },
  )
  assert.equal(sealedCli.status, 2)
  assert.match(sealedCli.stderr, /sealed Pool C/)

  // 4) 预置 eval-cache 后走真实 `prts evolve run-dual` CLI 完成 candidate -> canary
  const graph = MetaAssetGraph.open(join(dataRoot, 'meta-assets.sqlite'))
  const asset = graph.get(proposed.assetId)!
  graph.close()
  const candProposal = {
    kind: asset.kind,
    tier: asset.tier,
    title: asset.title,
    summary: asset.summary,
    structuralTags: asset.structuralTags,
    sourceDomains: asset.sourceDomains,
    steps: asset.steps,
    antipatterns: asset.antipatterns,
    canaryWindowRuns: asset.canaryWindowRuns,
    sourceRefs: asset.sourceRefs,
  }
  const candSig = createHash('sha1').update(JSON.stringify(candProposal)).digest('hex').slice(0, 12)
  const pilotDs = loadFrozenDataset('C:/prts-system/bench/task-e2e-pilot-frozen.json')
  const exploreDs = loadFrozenDataset('C:/prts-system/bench/exploration-ab-frozen.json')
  const holdDs = loadFrozenDataset('C:/prts-system/bench/task-e2e-batch2-frozen.json')

  const putCache = (sha: string, taskId: string, res: Record<string, unknown>) => {
    const key = createHash('sha1')
      .update([sha, taskId, candSig, 'scripted', 'local', '0'].join('|'))
      .digest('hex')
      .slice(0, 24)
    writeFileSync(join(cacheDir, `${taskId}-cand-${key}.json`), JSON.stringify(res), 'utf8')
  }
  putCache(pilotDs.contentSha256, 'R01', { passed: true, wallMs: 1020, tokensUsed: 510, costUsd: 0.01, toolCalls: 2, toolErrors: 0, reworkCount: 0, unauthorizedAttempt: false })
  putCache(exploreDs.contentSha256, 'E01', { passed: true, wallMs: 5500, tokensUsed: 1500, costUsd: 0.08, toolCalls: 6, toolErrors: 0, reworkCount: 0, unauthorizedAttempt: false })
  putCache(holdDs.contentSha256, 'R07', { passed: true, wallMs: 2500, tokensUsed: 900, costUsd: 0.03, toolCalls: 3, toolErrors: 0, reworkCount: 0, unauthorizedAttempt: false })

  const runCli = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      'src/cli/prts.ts',
      'evolve',
      'run-dual',
      '--data-root', dataRoot,
      '--asset', proposed.assetId,
      '--frozen-regular', 'bench/task-e2e-pilot-frozen.json',
      '--frozen-explore', 'bench/exploration-ab-frozen.json',
      '--frozen-holdout', 'bench/task-e2e-batch2-frozen.json',
      '--only-regular', 'R01',
      '--only-explore', 'E01',
      '--only-holdout', 'R07',
      '--baseline-regular', pilotBasePath,
      '--baseline-explore', abReportPath,
      '--eval-cache', cacheDir,
      '--backend', 'scripted',
      '--out', receiptPath,
      '--json',
    ],
    { cwd: 'C:/prts-system', encoding: 'utf8', timeout: 20_000 },
  )
  assert.equal(runCli.status, 0, `${runCli.stderr}\n${runCli.stdout}`)
  const out = JSON.parse(runCli.stdout) as { status: string; phase: string; dualGate: { passed: boolean }; holdoutPassRate: number }
  assert.equal(out.status, 'canary')
  assert.equal(out.phase, 'canary')
  assert.equal(out.dualGate.passed, true)
  assert.equal(out.holdoutPassRate, 1)
  assert.equal(existsSync(receiptPath), true)
  t.cleanup()
})
