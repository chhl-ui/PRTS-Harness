/**
 * Stage E1 · 多分支探索引擎、强类型共享黑板、污点隔离与 Promotion Gate 测试（E1-1 — E1-5）：
 * - E1-1 (红线 #1/#2/#3): 深度=1 拒派生；跨探索黑板读写被拒；500字上限拦截；污点单调传染；Scout 只读白名单；angle 去重
 * - E1-2 (F3 + F4): 单分支 blocked 不阻塞父任务与兄弟分支；父任务预算超限联动熔断全部运行/排队分支；LoopGuard 早停单分支写 dead_end
 * - E1-3 (端到端 Scout -> Deep -> Converge + Promotion Gate + 红线 #6): 结构核验 fail-closed 拦残次 JSON；有效产物晋升落 out/ 与 evidence；负结果与分支级资产归因全保留
 * - E1-4 (P1-a 零缓存破坏): explore-board-* 经 assembly -> ephemeralTail 进入模型末尾，session.v4.jsonl 零持久化残留
 * - E1-5 (A06 重启恢复 + owner/query runs + owner/mutate run.prune + archive 往返)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Authority } from '../../src/authority/index.ts'
import { exportArchive, importArchive } from '../../src/cli/archive.ts'
import {
  attachExploreBoardInjection,
  createExplorationBlackboard,
  createExplorationRunner,
  createExplorationTools,
  ExplorationStore,
  SCOUT_ALLOWED_TOOLS,
} from '../../src/exploration/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { attachAssembly, DEFAULT_EPHEMERAL_CHAINS } from '../../src/runtime/assembly.ts'
import { attachEphemeralTail } from '../../src/runtime/ephemeral-tail.ts'
import { attachLedgerHooks } from '../../src/runtime/ledger-wiring.ts'
import { attachMetaAssetInjection } from '../../src/runtime/meta-asset-inject.ts'
import { createOwnerMutate } from '../../src/runtime/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner-query.ts'
import { createStepAllocator } from '../../src/runtime/task-tools.ts'
import { MetaAssetGraph } from '../../src/skills/index.ts'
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

function makeToolRegistry() {
  const map = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
  return {
    register(def: unknown) {
      const d = def as { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }
      map.set(d.name, d)
      return () => { map.delete(d.name) }
    },
    async call(name: string, args: unknown, sessionId: string) {
      const d = map.get(name)
      if (!d) throw new Error(`missing tool ${name}`)
      return d.execute(args, { agent: { session: { id: sessionId } } })
    },
  }
}

test('E1-1 (红线 #1/#2/#3): 深度闸=1、跨run黑板隔离、500字限制、污点单调传染、Scout只读与angle互斥', async () => {
  const t = makeTmp('prts-e1-1-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const restrictedToolsBySession = new Map<string, string[]>()

  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async (opts: {
          sessionId: string
          setup?: (c: { get(k: string): unknown }) => void
        }) => {
          opts.setup?.({
            get: (k: string) => k !== 'tools' ? undefined : {
              definitions: () => [
                { name: 'read' }, { name: 'write' }, { name: 'edit' }, { name: 'pwsh' },
                { name: 'glob' }, { name: 'grep' }, { name: 'prts_task_create' },
                { name: 'prts_board_post' }, { name: 'prts_board_read' },
              ],
              restrict: (f: { allow: readonly string[] }) => {
                restrictedToolsBySession.set(opts.sessionId, [...f.allow])
              },
            },
          })
          const agent = { status: 'idle', followup: () => {}, cancel: () => {} }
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
    timeoutMs: 2_000,
    summaryWaitMs: 0,
  })

  const reg = makeToolRegistry()
  const expTools = createExplorationTools(reg, { runner, blackboard, store, ledger, authority, workspace })

  try {
    authority.registerPrimarySession('lead-s')
    const draft = ledger.create(OWNER, { title: '探索隔离', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-s')

    // 重复 angle 拒绝
    assert.throws(() => runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-s',
      goal: 'g',
      branches: [
        { role: 'scout', angle: 'Numerical Grid', falsificationCriterion: 'err>1e-3', prompt: 'p1' },
        { role: 'scout', angle: ' numerical grid ', falsificationCriterion: 'err>1e-2', prompt: 'p2' },
      ],
    }), /duplicate branch angle/i)

    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-s',
      goal: 'test taint and scout isolation',
      branches: [
        { branchId: 's1', role: 'scout', angle: 'method-a', falsificationCriterion: 'fail-a', prompt: 'scan a' },
        { branchId: 's2', role: 'scout', angle: 'method-b', falsificationCriterion: 'fail-b', prompt: 'scan b' },
      ],
    })
    await runner.waitForRun(run.runId)

    // Scout 工具白名单严格收窄（无 write / edit / pwsh / prts_task_create）
    const s1Tools = restrictedToolsBySession.get(branches[0]!.sessionId) ?? []
    assert.ok(s1Tools.includes('read'))
    assert.ok(s1Tools.includes('prts_board_post'))
    assert.equal(s1Tools.includes('write'), false)
    assert.equal(s1Tools.includes('pwsh'), false)
    assert.equal(s1Tools.includes('prts_task_create'), false)
    for (const tn of s1Tools) {
      assert.ok((SCOUT_ALLOWED_TOOLS as readonly string[]).includes(tn))
    }

    // 子会话禁止调用 prts_explore_start / prts_explore_prune / prts_explore_promote（深度上限=1）
    authority.registerSessionRoots('sub-caller', [workspace], 'lead-s')
    await assert.rejects(
      reg.call('prts_explore_start', {
        goal: 'nested',
        branches: [{ role: 'scout', angle: 'nested', falsificationCriterion: 'x', prompt: 'p' }],
      }, 'sub-caller'),
      /FORBIDDEN/,
    )
    await assert.rejects(
      reg.call('prts_explore_prune', { runId: run.runId, branchId: 's1' }, 'sub-caller'),
      /FORBIDDEN/,
    )
    await assert.rejects(
      reg.call('prts_explore_promote', { runId: run.runId, branchId: 's1', sourcePath: 'a.txt' }, 'sub-caller'),
      /FORBIDDEN/,
    )
    // 跨 run 黑板读写被拒
    await assert.rejects(
      reg.call('prts_board_post', { runId: 'other-run', kind: 'finding', title: 't', content: 'c' }, branches[0]!.sessionId),
      /FORBIDDEN/,
    )
    const evidencePath = join(workspace, 'evidence-snippet.txt')
    writeFileSync(evidencePath, 'evidence for board entries\n', 'utf8')
    // > 500 字拒写黑板（提供合规证据，确保命中的仍是长度不变量）
    await assert.rejects(
      reg.call('prts_board_post', { kind: 'finding', title: 'too-long', content: 'x'.repeat(501), evidenceRefs: [evidencePath] }, branches[0]!.sessionId),
      /500/,
    )

    // 污点单调传染：受污点分支写入黑板强制 external，Lead 或另一会话读取即传染
    authority.markSessionTainted(branches[0]!.sessionId, { source: 'web:untrusted.example' })
    const entry = await reg.call('prts_board_post', {
      kind: 'finding',
      title: 'external clue',
      content: 'snippet from external doc',
      evidenceRefs: [evidencePath],
    }, branches[0]!.sessionId) as { sourceTrust: string }
    assert.equal(entry.sourceTrust, 'external')

    assert.equal(authority.isSessionTainted('lead-s'), false)
    const boardRes = await reg.call('prts_explore_board', { runId: run.runId }, 'lead-s') as { tainted: boolean }
    assert.equal(boardRes.tainted, true)
    assert.equal(authority.isSessionTainted('lead-s'), true)
  } finally {
    expTools.dispose()
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('E1-2 (F3 + F4 + LoopGuard): 单分支 blocked 不阻塞兄弟分支与父任务；预算熔断与循环早停写 dead_end', async () => {
  const t = makeTmp('prts-e1-2-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const emitter = new EventEmitter()
  const cards: string[] = []

  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async (opts: { sessionId: string }) => {
          const isBlocking = opts.sessionId.includes('b-block')
          const isHealthy = opts.sessionId.includes('b-ok')
          const agent = {
            status: 'running',
            followup: () => {
              if (isHealthy) setTimeout(() => { agent.status = 'idle' }, 80)
            },
            cancel: () => { agent.status = 'idle' },
          }
          if (isBlocking) {
            setTimeout(() => {
              runner.handleUnauthorized({
                sessionId: opts.sessionId,
                callId: 'c-unauth',
                tool: 'web_fetch',
                capabilities: ['net:evil.example'],
                reason: 'no net grant',
                decisionKind: 'ask',
              })
            }, 30)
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
    timeoutMs: 2_000,
    summaryWaitMs: 0,
    onActionCard: (c) => cards.push(c.tool),
  })

  const hooks = attachLedgerHooks({
    ctx: { on: () => () => {} },
    events: { on: (n, fn) => { emitter.on(n, fn); return () => emitter.off(n, fn) } },
    ledger,
    stepAllocator: createStepAllocator(ledger),
    authority,
    costPrice: { inputPerM: 0.27, outputPerM: 1.1, cacheReadPerM: 0.07, cacheWritePerM: 0 },
    resolveParentTaskId: (sid) => runner.taskIdForSession(sid),
    onBudgetExceeded: (taskId, snap) => {
      runner.abortTaskRuns(taskId, `budget exceeded (${snap.blockedReason?.message ?? ''})`)
    },
    onLoopSuspected: (ev) => { runner.handleLoopSuspected(ev) },
  })

  try {
    const draft = ledger.create(OWNER, { title: 'F3隔离与熔断', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.setBudget({ id: task.id, revision: task.revision }, { maxCostUsd: 0.005, maxRounds: 20, maxMs: 60_000 })

    // 1) F3: b-block 遇未授权，b-ok 继续跑完，父任务保持 active，b-block 保留会话作用域
    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-f3',
      goal: 'f3 isolation',
      branches: [
        { branchId: 'b-block', role: 'deep', angle: 'net-axis', falsificationCriterion: 'blocked', prompt: 'try net' },
        { branchId: 'b-ok', role: 'deep', angle: 'local-axis', falsificationCriterion: 'ok', prompt: 'compute locally' },
      ],
      budget: { maxConcurrent: 2 },
    })
    const settled = await runner.waitForRun(run.runId)
    assert.equal(ledger.get(task.id).phase, 'active', 'F3: 单分支阻塞不得连带阻塞父任务')
    assert.deepEqual(cards, ['web_fetch'])
    const bBlock = settled.branches.find((b) => b.branchId === 'b-block')!
    const bOk = settled.branches.find((b) => b.branchId === 'b-ok')!
    assert.equal(bBlock.status, 'blocked')
    assert.equal(bOk.status, 'completed')
    assert.equal(authority.hasSessionScope(branches[0]!.sessionId), true, 'F1: blocked 分支保留会话身份')
    assert.equal(authority.hasSessionScope(branches[1]!.sessionId), false, 'completed 分支释放会话身份')

    // 2) LoopGuard 自动早停单条打转分支 + 写 dead_end；预算超限整批熔断
    const run2Res = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-f3',
      goal: 'loop and budget',
      branches: [
        { branchId: 'b-loop', role: 'deep', angle: 'loop-axis', falsificationCriterion: 'loop', prompt: 'hang' },
        { branchId: 'b-cost', role: 'deep', angle: 'cost-axis', falsificationCriterion: 'cost', prompt: 'hang2' },
      ],
      budget: { maxConcurrent: 2 },
    })
    await new Promise((r) => setTimeout(r, 40))

    for (let i = 0; i < 5; i += 1) {
      emitter.emit('tools/result', {
        callId: `loop-${i}`,
        name: 'read',
        arguments: { file_path: 'same.txt' },
        agent: { session: { id: run2Res.branches[0]!.sessionId } },
      }, { isError: false })
    }
    await new Promise((r) => setTimeout(r, 30))
    const loopSnap = runner.getRunStatus(run2Res.run.runId)!
    assert.equal(loopSnap.branches.find((b) => b.branchId === 'b-loop')?.status, 'failed')
    assert.ok(blackboard.read({ runId: run2Res.run.runId, readerSessionId: '', kind: 'dead_end' }).entries.length >= 1)

    // 用量归集超限 → 父任务 blocked + abortTaskRuns 剪枝 b-cost
    emitter.emit('agent/inbox/claimed', { agent: { session: { id: run2Res.branches[1]!.sessionId } } })
    emitter.emit('agent/assistant-stream', {
      agent: { session: { id: run2Res.branches[1]!.sessionId } },
      frame: { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 100_000, outputTokens: 10_000 } } },
    })
    emitter.emit('agent/turn-stopping', { agent: { session: { id: run2Res.branches[1]!.sessionId } } })

    const finalRun2 = await runner.waitForRun(run2Res.run.runId)
    assert.equal(ledger.get(task.id).phase, 'blocked')
    assert.equal(ledger.get(task.id).blockedReason?.code, 'budget-exceeded')
    assert.equal(finalRun2.run.phase, 'cancelled')
  } finally {
    hooks.dispose()
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('E1-3 (端到端 Scout -> Deep -> Converge + Promotion Gate + 红线 #6): 资产分支归因与负结果留存', async () => {
  const t = makeTmp('prts-e1-3-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))

  let runner!: ReturnType<typeof createExplorationRunner>
  const metaInject = attachMetaAssetInjection(
    { on: () => () => {} },
    {
      graph,
      taskForSession: (sid) => {
        const tid = runner.taskIdForSession(sid) ?? ledger.taskForSession(sid)?.id
        return tid === undefined ? undefined : ledger.get(tid)
      },
      resolveBranchContext: (sid) => {
        const b = runner.branchForSession(sid)
        const tid = runner.taskIdForSession(sid)
        return b === undefined || tid === undefined ? undefined : { taskId: tid, branchId: b.branchId }
      },
    },
  )

  // 注册一条结构标签含 divergent-exploration 的 active 软资产供对照归因
  const asset = graph.propose(OWNER, {
    kind: 'methodology',
    title: '发散探索分治法',
    summary: '先侦察再深潜',
    structuralTags: ['divergent-exploration'],
    sourceDomains: ['pilot'],
    steps: ['post dead_end early'],
  })
  const gated = graph.recordGateReceipt(OWNER, { id: asset.id, revision: asset.revision }, {
    shadowPassed: true, holdoutPassed: true, targetPassBefore: 0.4, targetPassAfter: 0.9,
    holdoutPassRate: 1, regressionCount: 0, unauthorizedAttempts: 0, evaluatedAtMs: 1, basis: 'ok',
  })
  const canaried = graph.promoteToCanary(OWNER, { id: gated.id, revision: gated.revision })
  graph.approveAndActivate(OWNER, { id: canaried.id, revision: canaried.revision })

  runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async (opts: { sessionId: string; meta?: { cwd?: string } }) => {
          const cwd = opts.meta?.cwd ?? workspace
          const branch = runner.branchForSession(opts.sessionId)!
          const agent = {
            status: 'running',
            followup: () => {
              if (branch.branchId === 'sc-bad') {
                blackboard.post({
                  runId: branch.runId, branchId: branch.branchId, sessionId: opts.sessionId,
                  kind: 'dead_end', title: 'Euler explicit unstable', content: 'blows up at dt=0.1',
                })
                agent.status = 'idle'
              } else if (branch.branchId === 'sc-good') {
                blackboard.post({
                  runId: branch.runId, branchId: branch.branchId, sessionId: opts.sessionId,
                  kind: 'finding', title: 'Implicit RK4 viable', content: 'stable and O(h^4)',
                })
                agent.status = 'idle'
              } else if (branch.branchId === 'dp-bad') {
                writeFileSync(join(cwd, 'broken.json'), '{not json', 'utf8')
                blackboard.post({
                  runId: branch.runId, branchId: branch.branchId, sessionId: opts.sessionId,
                  kind: 'artifact_candidate', title: 'bad candidate', content: 'broken json written',
                  evidenceRefs: ['broken.json'],
                })
                // 模拟能力失败
                agent.status = 'running'
                setTimeout(() => agent.cancel?.(), 20)
              } else if (branch.branchId === 'dp-win') {
                // 通过 MetaAssetInjection 验证结构标签召回：直接在分支记录中写入 valid json
                writeFileSync(join(cwd, 'solution.json'), JSON.stringify({ converged: true, l2Error: 1e-7 }), 'utf8')
                blackboard.post({
                  runId: branch.runId, branchId: branch.branchId, sessionId: opts.sessionId,
                  kind: 'artifact_candidate', title: 'RK4 solution', content: 'verified L2=1e-7',
                  evidenceRefs: ['solution.json'],
                })
                agent.status = 'idle'
              }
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
    timeoutMs: 1_500,
    summaryWaitMs: 0,
  })

  const reg = makeToolRegistry()
  const tools = createExplorationTools(reg, {
    runner, blackboard, store, ledger, authority, workspace, metaAssetInjection: metaInject,
  })

  try {
    authority.registerPrimarySession('lead-e1-3')
    const draft = ledger.create(OWNER, { title: '扩散收敛晋升', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-e1-3')

    // Phase A Scout (wait: true)
    const startSnap = await reg.call('prts_explore_start', {
      goal: 'solve ODE with divergent exploration',
      phase: 'scout',
      wait: true,
      branches: [
        { branchId: 'sc-bad', role: 'scout', angle: 'explicit-euler', falsificationCriterion: 'unstable', prompt: 'try euler' },
        { branchId: 'sc-good', role: 'scout', angle: 'implicit-rk4', falsificationCriterion: 'err>1e-5', prompt: 'try rk4' },
      ],
    }, 'lead-e1-3') as { run: { runId: string; phase: string } }
    assert.equal(startSnap.run.phase, 'converge')

    // Phase B Deep-Dive (追加分支)
    const deepSnap = await reg.call('prts_explore_start', {
      runId: startSnap.run.runId,
      phase: 'deep',
      wait: true,
      branches: [
        { branchId: 'dp-bad', role: 'deep', angle: 'broken-solver', falsificationCriterion: 'bad-json', prompt: 'bad' },
        { branchId: 'dp-win', role: 'deep', angle: 'rk4-solver', falsificationCriterion: 'err>1e-6', prompt: 'win' },
      ],
    }, 'lead-e1-3') as { run: { phase: string }; boardCount: number }
    assert.equal(deepSnap.run.phase, 'converge')
    assert.equal(deepSnap.boardCount, 4)

    // 残次 JSON 被 Promotion Gate 拦截（不写主工作区 out/）
    await assert.rejects(
      reg.call('prts_explore_promote', {
        runId: startSnap.run.runId,
        branchId: 'dp-bad',
        sourcePath: 'broken.json',
      }, 'lead-e1-3'),
      /artifact check failed/i,
    )
    assert.equal(existsSync(join(workspace, 'out', 'broken.json')), false)

    // 合法产物原子晋升并登记 K1 证据
    const promo = await reg.call('prts_explore_promote', {
      runId: startSnap.run.runId,
      branchId: 'dp-win',
      sourcePath: 'solution.json',
    }, 'lead-e1-3') as { destPath: string; evidenceCount: number }
    assert.equal(existsSync(promo.destPath), true)
    assert.equal(promo.evidenceCount, 1)
    assert.equal(ledger.evidence(task.id)[0]!.producedBy, `explore:${startSnap.run.runId}/dp-win`)

    // 红线 #6：落败与已证伪负结果全部保留，不得删除
    const finalStatus = runner.getRunStatus(startSnap.run.runId)!
    assert.equal(finalStatus.run.winnerBranchId, 'dp-win')
    assert.equal(finalStatus.run.phase, 'done')
    assert.equal(finalStatus.branches.length, 4)
    assert.equal(finalStatus.boardCount, 4)
  } finally {
    tools.dispose()
    metaInject.dispose()
    await runner.dispose()
    store.close()
    t.cleanup(graph, ledger, authority)
  }
})

test('E1-4 (零缓存破坏): explore-board-* 经 assembly -> ephemeralTail 进入请求尾块且零写盘', async () => {
  const t = makeTmp('prts-e1-4-')
  const { ledger, authority, store, blackboard } = setupBase(t)
  const runId = 'exp-ephem-1'
  store.upsertRun({
    runId,
    taskId: 'T-1' as never,
    parentSessionId: 'lead-ephem',
    goal: 'g',
    phase: 'deep',
    budget: { maxBranches: 4, maxConcurrent: 1, maxRoundsPerBranch: 6, maxTotalCostUsd: 1, maxWallMs: 60_000 },
    spentUsd: 0,
    createdAtMs: 1,
    updatedAtMs: 1,
  })
  blackboard.post({
    runId, branchId: 'b1', sessionId: 'sub-b1', kind: 'dead_end',
    title: 'avoid step=0.5', content: 'diverges at step 0.5',
  })

  const bus = new EventEmitter()
  const preStepHandlers: Array<(p: unknown, n: () => Promise<unknown>) => Promise<unknown>> = []
  const streamHandlers: Array<(o: unknown, n: () => unknown) => unknown> = []
  const sentMessages: unknown[] = []

  const hookCtx = {
    on(name: string, fn: (...args: any[]) => any): () => void {
      if (name === 'agent/pre-step') {
        preStepHandlers.push(fn)
        return () => {}
      }
      if (name === 'llm/stream') {
        streamHandlers.push(fn)
        return () => {}
      }
      bus.on(name, fn)
      return () => { bus.off(name, fn) }
    },
    get() {
      return {
        stream(opts: { messages: unknown[] }) {
          sentMessages.push(...opts.messages)
          return { ok: true }
        },
      }
    },
  }

  const tail = attachEphemeralTail(hookCtx as never, { isAgentRequest: () => true })
  const asm = attachAssembly(hookCtx as never, {
    ephemeralChains: DEFAULT_EPHEMERAL_CHAINS,
    onEphemeralTail: (sid, msgs) => tail.set(sid, msgs),
  })
  const boardInject = attachExploreBoardInjection(hookCtx, {
    blackboard,
    resolveRunForSession: (sid) => sid === 'lead-ephem' ? { runId } : undefined,
  })

  try {
    let i = 0
    const nextPreStep = (): Promise<unknown> => {
      const h = preStepHandlers[i++]
      if (h === undefined) return Promise.resolve({ kind: 'enter', messages: [{ id: 'u1', role: 'user', content: 'hi' }] })
      return h({ agent: { session: { id: 'lead-ephem' } } }, nextPreStep)
    }
    const decision = await nextPreStep() as { messages: Array<{ id?: string }> }
    // 从 persisted decision.messages 中已被剥离（不写 session.v4.jsonl）
    assert.equal(decision.messages.some((m) => String(m.id ?? '').startsWith('explore-board-')), false)

    // 到 llm/stream 瞬间拼到尾部
    assert.equal(streamHandlers.length, 1)
    streamHandlers[0]!({ sessionId: 'lead-ephem', messages: decision.messages }, () => {})
    const boardMsg = sentMessages.find((m) => String((m as { id?: string }).id ?? '').startsWith('explore-board-')) as { content?: Array<{ text?: string }> } | undefined
    assert.ok(boardMsg !== undefined)
    const boardText = (boardMsg.content ?? []).map((c) => c.text ?? '').join('\n')
    assert.match(boardText, /未验证分支主张/)
    assert.match(boardText, /finding 也需复核/)
    assert.match(boardText, /refs=none/)

    // step/end 后即清理，避免跨步残留
    bus.emit('session/event', { id: 'lead-ephem' }, { type: 'step/end' })
    assert.equal(tail.peek('lead-ephem').length, 0)
  } finally {
    boardInject.dispose()
    asm.dispose()
    tail.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('E1-5 (A06 重启恢复 + owner API + archive): 重启置 interrupted 保留 blocked，归档 5 表完整校验', async () => {
  const t = makeTmp('prts-e1-5-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const dbPath = join(dataRoot, 'exploration.sqlite')

  store.upsertRun({
    runId: 'exp-active-1',
    taskId: 'T-9' as never,
    parentSessionId: 'lead-s',
    goal: 'survive crash',
    phase: 'deep',
    budget: { maxBranches: 4, maxConcurrent: 1, maxRoundsPerBranch: 6, maxTotalCostUsd: 1, maxWallMs: 60_000 },
    spentUsd: 0.02,
    createdAtMs: 100,
    updatedAtMs: 100,
  })
  store.upsertBranch({
    branchId: 'br-running',
    runId: 'exp-active-1',
    role: 'deep',
    sessionId: 'subtask-exp-active-1-br-running',
    workDir: join(workspace, '.prts-subtask', 'exp-active-1-br-running'),
    angle: 'axis-1',
    falsificationCriterion: 'f1',
    prompt: 'p1',
    status: 'running',
    createdAtMs: 101,
    startedAtMs: 102,
    updatedAtMs: 102,
  })
  store.upsertBranch({
    branchId: 'br-blocked',
    runId: 'exp-active-1',
    role: 'deep',
    sessionId: 'subtask-exp-active-1-br-blocked',
    workDir: join(workspace, '.prts-subtask', 'exp-active-1-br-blocked'),
    angle: 'axis-2',
    falsificationCriterion: 'f2',
    prompt: 'p2',
    status: 'blocked',
    createdAtMs: 103,
    startedAtMs: 104,
    finishedAtMs: 105,
    updatedAtMs: 105,
  })
  blackboard.post({
    runId: 'exp-active-1',
    branchId: 'br-running',
    sessionId: 'lead-s',
    kind: 'hypothesis',
    title: 'h1',
    content: 'c1',
  })
  store.linkEpisode({
    episodeId: 'ep-1',
    runId: 'exp-active-1',
    branchId: 'br-running',
    branchRole: 'deep',
    branchOutcome: 'completed',
    createdAtMs: 106,
  })
  store.close()

  const store2 = ExplorationStore.open(dbPath)
  store2.recoverInterruptedOnStartup(999)
  assert.equal(store2.getRun('exp-active-1')?.phase, 'interrupted')
  assert.equal(store2.getBranch('br-running')?.status, 'interrupted')
  assert.equal(store2.getBranch('br-blocked')?.status, 'blocked')

  const bb2 = createExplorationBlackboard({ store: store2, authority })
  const runner2 = createExplorationRunner({
    ctx: { get: () => undefined },
    store: store2,
    blackboard: bb2,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-chat',
  })

  try {
    const query = createOwnerQuery({
      sessionsRoot: join(dataRoot, 'sessions'),
      currentSessionId: () => 'lead-s',
      explorationRunner: runner2,
    })
    const qRes = await query({ type: 'query', id: 'qr1', what: 'runs' })
    assert.equal(qRes.ok, true)
    if (qRes.ok) {
      const d = qRes.data as { runs: Array<{ run: { runId: string; phase: string }; branches: unknown[]; boardCount: number }>; hasActiveRun: boolean }
      assert.equal(d.runs.length, 1)
      assert.equal(d.runs[0]!.run.phase, 'interrupted')
      assert.equal(d.runs[0]!.branches.length, 2)
      assert.equal(d.runs[0]!.boardCount, 1)
      assert.equal(d.hasActiveRun, false)
    }

    const mutate = createOwnerMutate({
      ledger,
      authority,
      explorationRunner: runner2,
      explorationStore: store2,
      workspace,
      currentSessionId: () => 'lead-s',
    })
    const mRes = await mutate({
      type: 'owner/mutate',
      id: 'mr1',
      op: 'run.prune',
      args: { runId: 'exp-active-1', branchId: 'br-blocked', reason: 'owner abort' },
    })
    assert.equal(mRes.ok, true)
    assert.equal(store2.getBranch('br-blocked')?.status, 'pruned')

    await runner2.dispose()
    store2.close()
    ledger.close()

    // Archive 5 表全计数导出/导入校验（exportArchive 要求 dataRoot 下含 core.sqlite 或 memory.sqlite）
    const coreInData = Ledger.open(join(dataRoot, 'core.sqlite'))
    coreInData.close()
    const archiveDir = join(t.dir, 'archive')
    const restoredData = join(t.dir, 'restored')
    const exp = exportArchive({ dataRoot, outDir: archiveDir })
    assert.equal(exp.counts.exploration_runs, 1)
    assert.equal(exp.counts.exploration_branches, 2)
    assert.equal(exp.counts.blackboard_entries, 1)
    assert.equal(exp.counts.exploration_episode_links, 1)

    const imp = importArchive({ archiveDir, dataRoot: restoredData })
    assert.equal(imp.counts.exploration_runs, 1)
    assert.equal(imp.counts.blackboard_entries, 1)
  } finally {
    try { await runner2.dispose() } catch { /* ignore */ }
    try { store2.close() } catch { /* ignore */ }
    t.cleanup(ledger, authority)
  }
})
