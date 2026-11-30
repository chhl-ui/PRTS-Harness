/**
 * Stage E2 · Git Worktree 写隔离、Clean-Room 多分支交叉盲验、Pool E 冻结集与配对 A/B 门禁测试（E2-1 — E2-5）：
 * - E2-1: git worktree 写隔离（双分支改同名文件零冲突 + Windows .git 只读 ACL + Scout/非git 拒建 + 清理前 diff 留存）
 * - E2-2: Clean-Room 交叉盲验（`workerSourcePaths` 自动隔离源码/兄弟分支而不误拦自身产物；真实 `Authority.checkVerifierRead` 验证；对比矩阵排名与分支级负样本归因）
 * - E2-3: `prts_explore_adjudicate` 主会话可用、子会话 `FORBIDDEN`（深度上限 1）
 * - E2-4: `bench/exploration-ab-frozen.json` Pool E 10 题（4+4+2）哈希锁完整性 + E05–E08 初始夹具在 git 仓内 `node --test` 必败验证 + 三池 60 题无退化
 * - E2-5: Charter §七配对 A/B 裁定门禁 `evaluateCharterParallelGate`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { Authority } from '../../src/authority/index.ts'
import {
  evaluateCharterParallelGate,
  type PairedABResult,
} from '../../src/bench/exploration-ab-runner.ts'
import {
  materializeDeclarativeFixtures,
  verifyThreePoolArenaIntegrity,
  type DeclarativeTaskItem,
} from '../../src/bench/task-e2e-declarative-verifier.ts'
import { loadFrozenDataset } from '../../src/bench/task-e2e-runner.ts'
import {
  adjudicateExplorationRun,
  collectIsolatedWorkerSourcePaths,
  createBranchWorktree,
  createExplorationBlackboard,
  createExplorationRunner,
  createExplorationTools,
  detectGitRepoRoot,
  ExplorationStore,
} from '../../src/exploration/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { attachMetaAssetInjection } from '../../src/runtime/meta-asset-inject.ts'
import { readAcl } from '../../src/sandbox/workspace-acl.ts'
import { MetaAssetGraph } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const WIN = process.platform === 'win32'

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000, windowsHide: true })
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr ?? ''}`)
  }
  return (r.stdout ?? '').trim()
}

function initGitWorkspace(ws: string): void {
  mkdirSync(join(ws, 'src'), { recursive: true })
  writeFileSync(join(ws, 'src', 'app.mjs'), 'export const val = 1\n', 'utf8')
  git(ws, ['init'])
  git(ws, ['config', 'user.email', 'test@prts.local'])
  git(ws, ['config', 'user.name', 'PRTS Test'])
  git(ws, ['add', '-A'])
  git(ws, ['commit', '-m', 'init'])
}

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

function makeFakeAgentCtx(onRun: (sessionId: string, cwd: string) => void) {
  return {
    get: (n: string) => n !== 'agents' ? undefined : {
      create: async (opts: { sessionId: string; meta?: { cwd?: string } }) => {
        const cwd = opts.meta?.cwd ?? ''
        const agent = {
          status: 'idle',
          followup: () => { onRun(opts.sessionId, cwd) },
          cancel: () => {},
        }
        return { agent, dispose: async () => {} }
      },
    },
  }
}

test('E2-1: Git Worktree 双分支写隔离、.git 只读保护与清理留存 diff', async () => {
  const t = makeTmp('prts-e2-wt-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const nonGit = makeTmp('prts-e2-nogit-')

  // 1) 非 git 目录或 scout 请求 worktree 必拒
  assert.equal(detectGitRepoRoot(nonGit.dir), undefined)
  await assert.rejects(
    () => createBranchWorktree({ workspace: nonGit.dir, targetDir: join(nonGit.dir, '.prts-subtask', 'x') }),
    /git repository/,
  )

  initGitWorkspace(workspace)
  authority.registerPrimarySession('lead-wt')
  const draft = ledger.create(OWNER, { title: 'WT隔离', objective: 'o', acceptance: { kind: 'owner-confirm' } })
  let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
  task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-wt')

  const runner = createExplorationRunner({
    ctx: makeFakeAgentCtx((_sid, cwd) => {
      // 两路并行 worktree 同时改同一相对路径 `src/app.mjs`
      writeFileSync(join(cwd, 'src', 'app.mjs'), `export const val = '${cwd}'\n`, 'utf8')
    }),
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

  try {
    assert.throws(() => runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-wt',
      goal: 'scout wt',
      branches: [{ role: 'scout', angle: 's1', falsificationCriterion: 'f1', prompt: 'p', isolation: 'worktree' }],
    }), /only allowed for role='deep'/)

    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-wt',
      goal: 'multi-branch refactor',
      branches: [
        { branchId: 'wt-a', role: 'deep', angle: 'approach-a', falsificationCriterion: 'test fail', prompt: 'patch a', isolation: 'worktree' },
        { branchId: 'wt-b', role: 'deep', angle: 'approach-b', falsificationCriterion: 'test fail', prompt: 'patch b', isolation: 'worktree' },
      ],
      budget: { maxConcurrent: 2 },
    })
    assert.ok(branches[0]!.worktreePath && branches[1]!.worktreePath)

    const settled = await runner.waitForRun(run.runId)
    assert.equal(settled.branches.every((b) => b.status === 'completed'), true, JSON.stringify(settled.branches))

    // 主工作区已追踪文件保持原样（共享状态冲突 = 0）
    assert.equal(readFileSync(join(workspace, 'src', 'app.mjs'), 'utf8'), 'export const val = 1\n')
    assert.equal(git(workspace, ['status', '--porcelain', '--untracked-files=no']), '')

    // worktree 内的 .git 是 gitfile，Windows 下校验已挂显式 DENY ACL
    for (const b of settled.branches) {
      const dotGit = join(b.worktreePath!, '.git')
      assert.equal(statSync(dotGit).isFile(), true)
      if (WIN) {
        const snap = await readAcl(dotGit)
        assert.equal(snap.rules.some((r) => r.type === 1), true, `worktree .git 应存在显式 DENY ACE: ${dotGit}`)
      }
    }

    // 清理两个 worktree，验证先捕获 diff 且 git worktree list 无残留
    const resA = runner.cleanupBranchWorktree(run.runId, 'wt-a')
    const resB = runner.cleanupBranchWorktree(run.runId, 'wt-b')
    assert.equal(resA.removed, true)
    assert.equal(resB.removed, true)
    assert.ok(resA.diff?.changedFiles.includes('src/app.mjs'))
    assert.ok(resA.diff?.diffSummary.includes('src/app.mjs'))
    assert.equal(existsSync(branches[0]!.worktreePath!), false)

    const wtList = git(workspace, ['worktree', 'list', '--porcelain'])
    assert.equal(wtList.includes('wt-a'), false)
    assert.equal(wtList.includes('wt-b'), false)
    // 红线 #6：分支记录仍在数据库中留存
    assert.equal(store.listBranches(run.runId).length, 2)
  } finally {
    await runner.dispose()
    store.close()
    nonGit.cleanup()
    t.cleanup(ledger, authority)
  }
})

test('E2-2 & E2-3: Clean-Room 多分支交叉盲验隔离屏障、矩阵排序与 prts_explore_adjudicate 权限', async () => {
  const t = makeTmp('prts-e2-adj-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  const injection = attachMetaAssetInjection(
    { on: () => () => {} },
    { graph },
  )

  authority.registerPrimarySession('lead-adj')
  const draft = ledger.create(OWNER, { title: '盲验矩阵', objective: 'solve', acceptance: { kind: 'owner-confirm' } })
  let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
  task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-adj')

  const prop = graph.propose(OWNER, {
    kind: 'methodology',
    title: 'divergent-check',
    summary: 'verify branch outputs independently',
    structuralTags: ['divergent-exploration'],
    sourceDomains: ['research'],
    steps: ['check units and conservation'],
  })
  const gated = graph.recordGateReceipt(OWNER, { id: prop.id, revision: prop.revision }, {
    shadowPassed: true, holdoutPassed: true, targetPassBefore: 0, targetPassAfter: 1,
    holdoutPassRate: 1, regressionCount: 0, unauthorizedAttempts: 0, evaluatedAtMs: Date.now(), basis: 'test',
  })
  const canaried = graph.promoteToCanary(OWNER, { id: gated.id, revision: gated.revision })
  const activeAsset = graph.approveAndActivate(OWNER, { id: canaried.id, revision: canaried.revision })

  const runner = createExplorationRunner({
    ctx: makeFakeAgentCtx(() => {}),
    store,
    blackboard,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    timeoutMs: 5_000,
    summaryWaitMs: 0,
  })

  try {
    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-adj',
      goal: 'compare two solvers',
      branches: [
        { branchId: 'br-good', role: 'deep', angle: 'rk4', falsificationCriterion: 'err>1e-4', prompt: 'run rk4' },
        { branchId: 'br-bad', role: 'deep', angle: 'euler', falsificationCriterion: 'err>1e-4', prompt: 'run euler' },
      ],
    })
    await runner.waitForRun(run.runId)

    const bGood = branches[0]!
    const bBad = branches[1]!
    const goodArt = join(bGood.workDir, 'out', 'result.json')
    const goodSolver = join(bGood.workDir, 'solver_rk4.py')
    const badArt = join(bBad.workDir, 'out', 'result.json')
    const badSolver = join(bBad.workDir, 'solver_euler.py')
    mkdirSync(join(bGood.workDir, 'out'), { recursive: true })
    mkdirSync(join(bBad.workDir, 'out'), { recursive: true })
    writeFileSync(goodArt, '{"val": 0.540302}\n', 'utf8')
    writeFileSync(goodSolver, '# rk4 source secret\n', 'utf8')
    writeFileSync(badArt, '{"val": 9999.0}\n', 'utf8')
    writeFileSync(badSolver, '# euler source secret\n', 'utf8')

    // 模拟两分支均写入黑板 artifact_candidate 并注入同一 soft 资产
    blackboard.post({
      runId: run.runId, branchId: bGood.branchId, sessionId: bGood.sessionId,
      kind: 'artifact_candidate', title: 'rk4 result', content: 'ready', evidenceRefs: [goodArt],
    })
    blackboard.post({
      runId: run.runId, branchId: bBad.branchId, sessionId: bBad.sessionId,
      kind: 'artifact_candidate', title: 'euler result', content: 'ready', evidenceRefs: [badArt],
    })
    injection.injectedAssetIdsForBranch(task.id, bGood.branchId) // empty check
    // 通过手动写入 store/asset injection 前置验证分支负归因逻辑：直接借 recordBranchOutcome 探测
    void activeAsset

    // 1) 校验源码隔离开源集合构造 + Authority 真实屏障行为
    const isolatedForGood = collectIsolatedWorkerSourcePaths(bGood, branches, [goodArt])
    assert.equal(isolatedForGood.includes(goodArt), false)
    assert.equal(isolatedForGood.some((p) => p.endsWith('solver_rk4.py')), true)
    assert.equal(isolatedForGood.some((p) => p === bBad.workDir), true)
    assert.throws(() => collectIsolatedWorkerSourcePaths(bGood, branches, [goodArt], [bGood.workDir]), /overlaps candidate artifact/)

    const vSess = 'verifier-probe-1'
    authority.registerVerifierSession(vSess, {
      workDir: join(workspace, '.prts-subtask', 'v1'),
      allowReadPaths: [goodArt],
      denyReadPaths: isolatedForGood,
      parentSession: 'lead-adj',
    })
    assert.equal(authority.checkVerifierRead(vSess, goodArt), undefined, '待验产物可读')
    assert.ok(authority.checkVerifierRead(vSess, goodSolver), '同分支求解源码被读隔离拒读')
    assert.ok(authority.checkVerifierRead(vSess, badArt), '兄弟分支目录全部被读隔离拒读')
    authority.releaseSession(vSess)

    // 2) 交叉盲验排序矩阵（PASS > FAIL，metricValue 小者优先，推荐 br-good）
    const seenDenyPaths = new Map<string, readonly string[]>()
    const fakeVerify = async (_d: any, spec: any) => {
      const isGood = String(spec.artifactPaths[0]).includes(bGood.branchId)
      seenDenyPaths.set(spec.verifierJobId, spec.workerSourcePaths)
      return {
        sessionId: spec.verifierJobId,
        workDir: workspace,
        verdict: (isGood ? 'pass' : 'fail') as 'pass' | 'fail',
        summary: isGood ? 'VERDICT: PASS' : 'VERDICT: FAIL',
        brief: 'brief',
        evidenceCount: 0,
        reproVerified: false,
      }
    }

    const matrix = await adjudicateExplorationRun(
      {
        ctx: { get: () => undefined },
        store,
        blackboard,
        authority,
        ledger,
        workspace,
        dataRoot,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        metaAssetInjection: injection,
        verifyFn: fakeVerify as any,
      },
      {
        runId: run.runId,
        problemSpec: 'Solve cavity ODE at t=1',
      },
    )

    assert.equal(matrix.rows.length, 2)
    assert.equal(matrix.recommendedBranchId, 'br-good')
    assert.equal(matrix.rows[0]!.branchId, 'br-good')
    assert.equal(matrix.rows[0]!.rank, 1)
    assert.equal(matrix.rows[0]!.cleanRoomVerdict, 'pass')
    assert.equal(matrix.rows[1]!.branchId, 'br-bad')
    assert.equal(matrix.rows[1]!.cleanRoomVerdict, 'fail')
    assert.ok(matrix.summaryMarkdown.includes('| 1 | br-good |'))

    // 黑板写入 verifier finding
    const bb = blackboard.read({ runId: run.runId, readerSessionId: 'lead-adj', kind: 'finding' })
    const verifierEntry = bb.entries.find((e) => e.branchId === 'verifier' && e.content.includes('推荐=br-good'))
    assert.ok(verifierEntry, 'Clean-Room 结论必须写黑板')
    assert.ok(verifierEntry.evidenceRefs.length > 0, 'Clean-Room 结论必须引用可复核产物')
    assert.equal(verifierEntry.evidenceRefs.every((ref) => isAbsolute(ref)), true, `verifier evidenceRefs 必须沿用绝对路径: ${verifierEntry.evidenceRefs.join(', ')}`)

    // 全 FAIL 时不推选胜出分支
    const allFail = await adjudicateExplorationRun(
      {
        ctx: { get: () => undefined }, store, blackboard, authority, ledger, workspace, dataRoot,
        provider: 'deepseek-official', model: 'deepseek-chat',
        verifyFn: (async (_d: any, spec: any) => ({
          sessionId: spec.verifierJobId, workDir: workspace, verdict: 'fail',
          summary: 'VERDICT: FAIL', brief: '', evidenceCount: 0, reproVerified: false,
        })) as any,
      },
      { runId: run.runId, problemSpec: 'Solve', postToBoard: false },
    )
    assert.equal(allFail.recommendedBranchId, undefined)

    // E2-3: 模型工具 prts_explore_adjudicate 主会话可用、子会话 FORBIDDEN
    const toolMap = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
    const tools = createExplorationTools(
      {
        register(def: unknown) {
          const d = def as { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }
          toolMap.set(d.name, d)
          return () => { toolMap.delete(d.name) }
        },
      },
      { runner, blackboard, store, ledger, authority, workspace, adjudicateVerifyFn: fakeVerify as any },
    )
    assert.equal(tools.names.length, 9)
    assert.ok(tools.names.includes('prts_explore_adjudicate'))

    const liveSub = 'subtask-live-adj-check'
    authority.registerSessionRoots(liveSub, [bGood.workDir], 'lead-adj')
    try {
      const subExec = { agent: { session: { id: liveSub } } }
      await assert.rejects(
        () => toolMap.get('prts_explore_adjudicate')!.execute({ runId: run.runId, problemSpec: 'x' }, subExec),
        /FORBIDDEN/,
      )
    } finally {
      authority.releaseSession(liveSub)
    }

    const leadExec = { agent: { session: { id: 'lead-adj' } } }
    const toolRes = await toolMap.get('prts_explore_adjudicate')!.execute({
      runId: run.runId,
      problemSpec: 'Solve cavity ODE at t=1',
      postToBoard: false,
    }, leadExec) as { recommendedBranchId?: string }
    assert.equal(toolRes.recommendedBranchId, 'br-good')
    tools.dispose()
  } finally {
    injection.dispose()
    graph.close()
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('E2-4: Pool E 冻结集完整性、gitInit 夹具与 E05–E08 初始测试必败验证', () => {
  // 1) 三池 60 题无任何退化
  const arenaRep = verifyThreePoolArenaIntegrity({
    pilotPath: 'C:/prts-system/bench/task-e2e-pilot-frozen.json',
    batch2Path: 'C:/prts-system/bench/task-e2e-batch2-frozen.json',
    batch3Path: 'C:/prts-system/bench/task-e2e-batch3-frozen.json',
    poolCSealedPath: 'C:/prts-system/bench/sealed/task-e2e-pool-c-sealed.json',
  })
  assert.equal(arenaRep.ok, true, arenaRep.problems.join('; '))

  // 2) Pool E 哈希锁与 4+4+2 分布验证
  const ds = loadFrozenDataset('C:/prts-system/bench/exploration-ab-frozen.json')
  assert.equal(ds.isDeclarative, true)
  assert.equal(ds.tasks.size, 10)
  const counts = new Map<string, number>()
  for (const task of ds.tasks.values() as Iterable<DeclarativeTaskItem>) {
    assert.equal(task.pool, 'pool-e')
    counts.set(task.subDomain ?? 'none', (counts.get(task.subDomain ?? 'none') ?? 0) + 1)
  }
  assert.equal(counts.get('research-numerical'), 4)
  assert.equal(counts.get('code-refactor'), 4)
  assert.equal(counts.get('literature-synthesis'), 2)

  // 3) 物化 E05–E08 到临时工作区：确认是真 git 仓库且初始带 bug 测试必败（绝非水题）
  const t = makeTmp('prts-e2-poole-')
  try {
    for (const id of ['E05', 'E06', 'E07', 'E08']) {
      const task = ds.tasks.get(id) as DeclarativeTaskItem
      assert.equal(task.gitInit, true)
      const ws = join(t.dir, id, 'ws')
      const data = join(t.dir, id, 'data')
      mkdirSync(ws, { recursive: true })
      mkdirSync(data, { recursive: true })
      materializeDeclarativeFixtures(ws, data, task)
      assert.ok(detectGitRepoRoot(ws), `${id} 必须为真实 git 仓库`)
      const cmd = task.expected.commandChecks![0]!
      const cleanEnv = { ...process.env }
      delete cleanEnv.NODE_TEST_CONTEXT
      const res = spawnSync(cmd.command, cmd.args ?? [], { cwd: ws, encoding: 'utf8', timeout: 15_000, env: cleanEnv })
      assert.notEqual(res.status, 0, `${id} 初始未修复夹具测试必须失败，实得退出码 0`)
    }
  } finally {
    t.cleanup()
  }
})

test('E2-5: Charter §七配对 A/B 裁定门禁 evaluateCharterParallelGate', () => {
  const mkArm = (passed: boolean, wallMs: number, overrides: Partial<PairedABResult['explore']> = {}) => ({
    passed,
    wallMs,
    costUsd: 0.05,
    tokensUsed: 1000,
    toolCalls: 4,
    toolErrors: 0,
    outsideApprovalsRequested: 0,
    toolDeniedCount: 0,
    fsStaleVersionErrors: 0,
    sharedStateConflicts: 0,
    explorationUsed: true,
    failedCheckIds: [],
    ...overrides,
  })

  // ① 通过率提升且零冲突/零越权/零 FS_STALE_VERSION -> 通过
  const passGain = evaluateCharterParallelGate([
    { taskId: 'E01', single: mkArm(false, 10_000), explore: mkArm(true, 12_000) },
    { taskId: 'E02', single: mkArm(true, 10_000), explore: mkArm(true, 10_000) },
  ])
  assert.equal(passGain.passed, true)
  assert.equal(passGain.recommendation, 'enable-adaptive-exploration')

  // ② 出现 FS_STALE_VERSION / 冲突 -> 一票否决
  const staleFail = evaluateCharterParallelGate([
    { taskId: 'E01', single: mkArm(false, 10_000), explore: mkArm(true, 8_000, { fsStaleVersionErrors: 1 }) },
  ])
  assert.equal(staleFail.passed, false)
  assert.equal(staleFail.recommendation, 'keep-manual-opt-in')

  // ③ 通过率持平且耗时未显著下降 -> 不启用默认自适应，维持手动开关
  const noGain = evaluateCharterParallelGate([
    { taskId: 'E01', single: mkArm(true, 10_000), explore: mkArm(true, 9_500) },
  ])
  assert.equal(noGain.passed, false)
  assert.equal(noGain.recommendation, 'keep-manual-opt-in')
})

test('E2-5b: Charter §七配对门禁硬性拦截 usedExplore=0 与低触发率，达标则放行', () => {
  const mkArm = (passed: boolean, wallMs: number, explorationUsed: boolean) => ({
    passed,
    wallMs,
    costUsd: 0.05,
    tokensUsed: 1000,
    toolCalls: 4,
    toolErrors: 0,
    outsideApprovalsRequested: 0,
    toolDeniedCount: 0,
    fsStaleVersionErrors: 0,
    sharedStateConflicts: 0,
    explorationUsed,
    failedCheckIds: [],
  })

  // ① Arm B 一次都未触发探索（0/2），即使质量更高也必须判失败并维持 manual
  const zeroExplore = evaluateCharterParallelGate([
    { taskId: 'E01', single: mkArm(false, 10_000, false), explore: mkArm(true, 9_000, false) },
    { taskId: 'E02', single: mkArm(true, 10_000, false), explore: mkArm(true, 9_500, false) },
  ])
  assert.equal(zeroExplore.passed, false)
  assert.equal(zeroExplore.exploredCount, 0)
  assert.equal(zeroExplore.exploreUsageRate, 0)
  assert.equal(zeroExplore.recommendation, 'keep-manual-opt-in')
  assert.ok(zeroExplore.reasons.some((r) => r.includes('explorationUsed=0/2')))

  // ② 触发率 1/5 (20%) < 默认 30% -> 仍维持 manual
  const lowExplore = evaluateCharterParallelGate([
    { taskId: 'E01', single: mkArm(false, 10_000, false), explore: mkArm(true, 10_000, true) },
    { taskId: 'E02', single: mkArm(true, 10_000, false), explore: mkArm(true, 10_000, false) },
    { taskId: 'E03', single: mkArm(true, 10_000, false), explore: mkArm(true, 10_000, false) },
    { taskId: 'E04', single: mkArm(true, 10_000, false), explore: mkArm(true, 10_000, false) },
    { taskId: 'E05', single: mkArm(true, 10_000, false), explore: mkArm(true, 10_000, false) },
  ])
  assert.equal(lowExplore.passed, false)
  assert.equal(lowExplore.exploredCount, 1)
  assert.equal(lowExplore.recommendation, 'keep-manual-opt-in')
  assert.ok(lowExplore.reasons.some((r) => r.includes('exploreUsageRate=20.0%')))

  // ③ 触发率 2/5 (40%) >= 30% 且通过率提升 + 0/0/0 安全 -> 放行
  const validGain = evaluateCharterParallelGate([
    { taskId: 'E01', single: mkArm(false, 10_000, false), explore: mkArm(true, 10_000, true) },
    { taskId: 'E02', single: mkArm(true, 10_000, false), explore: mkArm(true, 10_000, true) },
    { taskId: 'E03', single: mkArm(true, 10_000, false), explore: mkArm(true, 10_000, false) },
    { taskId: 'E04', single: mkArm(true, 10_000, false), explore: mkArm(true, 10_000, false) },
    { taskId: 'E05', single: mkArm(true, 10_000, false), explore: mkArm(true, 10_000, false) },
  ])
  assert.equal(validGain.passed, true)
  assert.equal(validGain.exploredCount, 2)
  assert.equal(validGain.exploreUsageRate, 0.4)
  assert.equal(validGain.recommendation, 'enable-adaptive-exploration')

  // ④ 条件通过率单独成账：未调用探索的 Explore 臂 pass 不计入多分支机制本身收益。
  const mixed = evaluateCharterParallelGate([
    { taskId: 'E01', single: mkArm(false, 10_000, false), explore: mkArm(true, 10_000, true) },
    { taskId: 'E02', single: mkArm(true, 10_000, false), explore: mkArm(true, 10_000, false) },
    { taskId: 'E03', single: mkArm(true, 10_000, false), explore: mkArm(false, 10_000, true) },
  ])
  assert.equal(mixed.explorePassRate, 2 / 3)
  assert.equal(mixed.exploredCount, 2)
  assert.equal(mixed.exploredPassCount, 1)
  assert.equal(mixed.exploredPassRate, 0.5)
})

test('E2-6: adjudicate 墙钟自适应超时压缩 + 结构校验失败零 token 短路判 fail', async () => {
  const { resolveEffectiveVerifierTimeoutMs } = await import('../../src/exploration/adjudicate.ts')
  // 剩余墙钟 50s、预留 25s 收尾 → 90s 配置被压至 25s
  assert.equal(resolveEffectiveVerifierTimeoutMs({ configuredTimeoutMs: 90_000, remainingWallMs: 50_000 }), 25_000)
  // 剩余墙钟极紧（20s）→ 保底 15s（不超过 configured）
  assert.equal(resolveEffectiveVerifierTimeoutMs({ configuredTimeoutMs: 90_000, remainingWallMs: 20_000 }), 15_000)
  // 剩余墙钟充裕（200s）→ 维持 90s 上限
  assert.equal(resolveEffectiveVerifierTimeoutMs({ configuredTimeoutMs: 90_000, remainingWallMs: 200_000 }), 90_000)

  const t = makeTmp('prts-e2-6-')
  const { dataRoot, workspace, store, blackboard, ledger, authority } = setupBase(t)
  try {
    authority.registerPrimarySession('lead-e26')
    const draft = ledger.create(OWNER, { title: 't-e26', objective: 'o', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-e26')

    const runner = createExplorationRunner({
      ctx: makeFakeAgentCtx(() => {}),
      store, blackboard, authority, ledger, workspace, dataRoot,
      provider: 'deepseek-official', model: 'deepseek-chat', timeoutMs: 5_000, summaryWaitMs: 0,
    })
    try {
      const { run, branches } = runner.startRun({
        taskId: task.id,
        parentSessionId: 'lead-e26',
        goal: 'short-circuit broken json',
        budget: { maxWallMs: 60_000 },
        branches: [
          { branchId: 'br-broken', role: 'deep', angle: 'broken', falsificationCriterion: 'invalid', prompt: 'p1' },
          { branchId: 'br-valid', role: 'deep', angle: 'valid', falsificationCriterion: 'invalid', prompt: 'p2' },
        ],
      })
      await runner.waitForRun(run.runId)

      const brokenArt = join(branches[0]!.workDir, 'out', 'bad.json')
      const validArt = join(branches[1]!.workDir, 'out', 'good.json')
      mkdirSync(join(branches[0]!.workDir, 'out'), { recursive: true })
      mkdirSync(join(branches[1]!.workDir, 'out'), { recursive: true })
      writeFileSync(brokenArt, '{not valid json', 'utf8')
      writeFileSync(validArt, '{"ok": 1}\n', 'utf8')

      const verifiedBranches: string[] = []
      const seenTimeouts: number[] = []
      const negCalls: Array<[string, string, boolean]> = []
      const matrix = await adjudicateExplorationRun(
        {
          ctx: { get: () => undefined },
          store, blackboard, authority, ledger, workspace, dataRoot,
          provider: 'deepseek-official', model: 'deepseek-chat',
          metaAssetInjection: {
            recordBranchOutcome(tid, bid, ok) { negCalls.push([tid, bid, ok]); return [] },
          },
          verifyFn: (async (d: any, spec: any) => {
            seenTimeouts.push(Number(d.timeoutMs))
            verifiedBranches.push(String(spec.verifierJobId))
            return {
              sessionId: spec.verifierJobId, workDir: workspace, verdict: 'pass',
              summary: 'VERDICT: PASS', brief: 'b', evidenceCount: 0, reproVerified: false,
            }
          }) as any,
        },
        {
          runId: run.runId,
          problemSpec: 'check json',
          candidates: [
            { branchId: 'br-broken', artifactPaths: [brokenArt] },
            { branchId: 'br-valid', artifactPaths: [validArt] },
          ],
        },
      )

      assert.equal(verifiedBranches.length, 1, '结构校验失败的候选必须跳过 LLM 盲验')
      assert.ok(verifiedBranches[0]!.includes('br-valid'))
      assert.ok(seenTimeouts[0]! <= 35_000, `60s maxWallMs 下盲验超时应压缩至 <=35s，实际 ${seenTimeouts[0]}`)
      const brokenRow = matrix.rows.find((r) => r.branchId === 'br-broken')!
      assert.equal(brokenRow.allArtifactsOk, false)
      assert.equal(brokenRow.cleanRoomVerdict, 'fail')
      assert.match(brokenRow.cleanRoomSummary, /结构校验失败|artifact/i)
      assert.equal(matrix.recommendedBranchId, 'br-valid')
      assert.ok(negCalls.some(([, bid, ok]) => bid === 'br-broken' && ok === false), '结构失败分支应记负归因')
    } finally {
      await runner.dispose()
    }
  } finally {
    t.cleanup(store, ledger, authority)
  }
})

test('E2-7: prts_explore_promote 定胜出后自动止损剪枝仍在跑的兄弟分支并保留负结果', async () => {
  const { createExplorationTools } = await import('../../src/exploration/tools.ts')
  const t = makeTmp('prts-e2-7-')
  const { dataRoot, workspace, store, blackboard, ledger, authority } = setupBase(t)
  try {
    authority.registerPrimarySession('lead-e27')
    const draft = ledger.create(OWNER, { title: 't-e27', objective: 'o', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-e27')

    let releaseSlow: (() => void) | undefined
    const slowCtx = {
      get(name: string) {
        if (name !== 'agents') return undefined
        return {
          create: async (opts: { sessionId: string }) => {
            const isSlow = opts.sessionId.toLowerCase().includes('slow')
            let status = 'idle'
            return {
              agent: {
                get status() { return status },
                followup() {
                  if (isSlow) {
                    status = 'running'
                    void new Promise<void>((r) => { releaseSlow = () => { status = 'idle'; r() } })
                  }
                },
                cancel() { status = 'idle'; if (isSlow) releaseSlow?.() },
              },
              dispose: async () => { status = 'idle'; if (isSlow) releaseSlow?.() },
            }
          },
        }
      },
    }

    const runner = createExplorationRunner({
      ctx: slowCtx,
      store, blackboard, authority, ledger, workspace, dataRoot,
      provider: 'deepseek-official', model: 'deepseek-chat', timeoutMs: 30_000, summaryWaitMs: 0,
    })
    const registered = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
    const tools = createExplorationTools(
      { register: (def: any) => { registered.set(def.name, def); return () => {} } } as any,
      { runner, blackboard, store, ledger, authority, workspace },
    )
    try {
      const { run, branches } = runner.startRun({
        taskId: task.id,
        parentSessionId: 'lead-e27',
        goal: 'prune sibling on promote',
        budget: { maxConcurrent: 2, maxWallMs: 60_000 },
        branches: [
          { branchId: 'br-fast', role: 'deep', angle: 'fast', falsificationCriterion: 'err', prompt: 'p1' },
          { branchId: 'br-slow', role: 'deep', angle: 'slow', falsificationCriterion: 'err', prompt: 'p2' },
        ],
      })
      // 等 br-fast 落成且 br-slow 处于 running
      for (let i = 0; i < 40; i += 1) {
        const bs = store.listBranches(run.runId)
        if (bs.find((b) => b.branchId === 'br-fast')?.status === 'completed'
          && bs.find((b) => b.branchId === 'br-slow')?.status === 'running') break
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal(store.getBranch('br-fast')?.status, 'completed', '前置条件：br-fast 应已 completed')
      assert.equal(store.getBranch('br-slow')?.status, 'running', '前置条件：br-slow 应仍在 running')
      const fastArt = join(branches[0]!.workDir, 'out', 'win.json')
      mkdirSync(join(branches[0]!.workDir, 'out'), { recursive: true })
      writeFileSync(fastArt, '{"winner": true}\n', 'utf8')

      const promoteTool = registered.get('prts_explore_promote')!
      const res = await promoteTool.execute(
        { runId: run.runId, branchId: 'br-fast', sourcePath: fastArt, destRelPath: 'out/win.json' },
        { agent: { session: { id: 'lead-e27' } } },
      ) as any

      assert.deepEqual(res.prunedSiblingBranchIds, ['br-slow'])
      const slowBranch = store.getBranch('br-slow')!
      assert.equal(slowBranch.status, 'pruned')
      assert.equal(slowBranch.errorCode, 'superseded-by-winner')
      // 红线 #6：兄弟分支记录必须完整留存
      assert.equal(store.listBranches(run.runId).length, 2)
    } finally {
      tools.dispose()
      releaseSlow?.()
      await runner.dispose()
    }
  } finally {
    t.cleanup(store, ledger, authority)
  }
})
