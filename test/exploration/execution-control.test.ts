/**
 * 执行控制面切片测试（EC1–EC6）：
 * - EC1: worker 资源租约先等 GPU、后占 CostArbiter；墙钟截止必须中断 GPU 排队；
 * - EC2: ExplorationRunner 等 GPU 时不得占 arbiter lease，且持久化 queue/resource/setup/execution 计时；
 * - EC3: exploration.sqlite 旧版 exploration_branches 表幂等迁移出执行计时列；
 * - EC4/EC5: 分支预算份额与有界等待；EC6: 显式 GPU 槽位与分支真并发；EC7/EC8: 分支回合预算执行与 assistant-stream start 接线；EC9: 最终回合确定性收敛 steer；EC10: wait 快照携带黑板条目；EC13: wait 快照整合清单与收尾契约。
 */
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Authority, realpathBestEffort } from '../../src/authority/index.ts'
import { createCostArbiter, type CostArbiter } from '../../src/cost/index.ts'
import {
  adjudicateExplorationRun,
  createExplorationBlackboard,
  createExplorationRunner,
  createExplorationTools,
  ExplorationStore,
  resolveBranchExecutionTimeoutMs,
  resolveExplorationWaitTimeoutMs,
} from '../../src/exploration/index.ts'
import { Ledger, type TaskId } from '../../src/ledger/index.ts'
import { acquireWorkerResources } from '../../src/runtime/execution/resource-broker.ts'
import { attachLedgerHooks } from '../../src/runtime/ledger-wiring.ts'
import { createStepAllocator } from '../../src/runtime/task-tools.ts'
import { createLocalGpuMutex, type LocalGpuMutex } from '../../src/runtime/gpu-mutex.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function tick(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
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

test('EC1 worker 资源租约：GPU 等待期间不占 arbiter，墙钟截止中断排队', async () => {
  let gpuReleased = 0
  let arbiterReleased = 0
  let arbiterAcquires = 0

  const slowGpu: Pick<LocalGpuMutex, 'acquireBackground'> = {
    acquireBackground: () => new Promise((resolve) => {
      setTimeout(() => {
        resolve(() => { gpuReleased += 1 })
      }, 45)
    }),
  }
  const arbiter: Pick<CostArbiter, 'acquire'> = {
    acquire: (lane) => {
      arbiterAcquires += 1
      return {
        ok: true,
        lane,
        recordUsd: () => {},
        release: () => { arbiterReleased += 1 },
      }
    },
  }

  const pending = acquireWorkerResources({
    gpuMutex: slowGpu,
    arbiter,
    lane: 'background-task',
    label: 'ec1-order',
  })
  await tick(10)
  assert.equal(arbiterAcquires, 0, 'GPU 尚未拿到时不得 acquire CostArbiter')
  const acquired = await pending
  assert.equal(acquired.ok, true)
  if (!acquired.ok) return
  assert.equal(arbiterAcquires, 1)
  assert.ok(acquired.lease.timing.gpuWaitMs >= 20, `gpuWaitMs 应记录排队耗时，实际 ${acquired.lease.timing.gpuWaitMs}`)
  acquired.lease.release()
  assert.equal(gpuReleased, 1)
  assert.equal(arbiterReleased, 1)

  let nowValue = 1_000
  const arbiterAcquiresBeforePostAcquireCheck = arbiterAcquires
  const expiredAfterGpu = await acquireWorkerResources({
    gpuMutex: {
      acquireBackground: () => {
        nowValue += 100
        return Promise.resolve(() => { gpuReleased += 1 })
      },
    },
    arbiter,
    lane: 'background-task',
    label: 'ec1-post-acquire-wall',
    wallDeadlineMs: 1_050,
    now: () => nowValue,
  })
  assert.equal(expiredAfterGpu.ok, false)
  if (expiredAfterGpu.ok) return
  assert.equal(expiredAfterGpu.kind, 'wall-clock-exceeded')
  assert.equal(arbiterAcquires, arbiterAcquiresBeforePostAcquireCheck, 'GPU 到手后墙钟已过期时不得再占 arbiter')
  assert.equal(gpuReleased, 2, '过期分支已拿到的 GPU 租约必须立即释放')

  const gpuReleasedBeforeArbiterThrow = gpuReleased
  await assert.rejects(
    acquireWorkerResources({
      gpuMutex: { acquireBackground: () => Promise.resolve(() => { gpuReleased += 1 }) },
      arbiter: {
        acquire: () => { throw new Error('arbiter exploded') },
      },
      lane: 'background-task',
      label: 'ec1-arbiter-throw',
    }),
    /arbiter exploded/,
  )
  assert.equal(gpuReleased, gpuReleasedBeforeArbiterThrow + 1, 'arbiter 异常也必须释放已拿到的 GPU')

  const neverGpu: Pick<LocalGpuMutex, 'acquireBackground'> = {
    acquireBackground: (_label, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
    }),
  }
  const deadline = Date.now() + 25
  const expired = await acquireWorkerResources({
    gpuMutex: neverGpu,
    lane: 'background-task',
    label: 'ec1-wall',
    wallDeadlineMs: deadline,
  })
  assert.equal(expired.ok, false)
  if (expired.ok) return
  assert.equal(expired.kind, 'wall-clock-exceeded')
})

test('EC2 ExplorationRunner：GPU 排队不占 arbiter lease，分支持久化执行计时', async () => {
  const t = makeTmp('prts-ec2-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)

  let gpuResolve!: (release: () => void) => void
  let gpuAcquires = 0
  let gpuReleased = 0
  const gpuMutex = {
    acquireBackground: () => {
      gpuAcquires += 1
      return new Promise<() => void>((resolve) => { gpuResolve = resolve })
        .then((release) => () => {
          gpuReleased += 1
          release()
        })
    },
  } as unknown as LocalGpuMutex

  const innerArbiter = createCostArbiter()
  let arbiterAcquires = 0
  const arbiter: CostArbiter = {
    ...innerArbiter,
    acquire: (lane) => {
      arbiterAcquires += 1
      return innerArbiter.acquire(lane)
    },
  }

  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => {
          const agent = {
            status: 'running',
            followup: () => { setTimeout(() => { agent.status = 'idle' }, 20) },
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
    arbiter,
    gpuMutex,
    timeoutMs: 2_000,
    summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: '执行控制面', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-ec2',
      goal: 'resource ordering',
      branches: [
        { branchId: 'b-ec2', role: 'deep', angle: 'resource-axis', falsificationCriterion: 'x', prompt: 'p' },
      ],
    })

    await tick(20)
    assert.equal(gpuAcquires, 1)
    assert.equal(arbiterAcquires, 0, 'runner 在 GPU 排队期间不得占 CostArbiter lease')

    gpuResolve(() => {})
    const settled = await runner.waitForRun(run.runId)
    assert.equal(arbiterAcquires, 1)
    assert.equal(gpuReleased, 1)
    const branch = settled.branches.find((b) => b.branchId === 'b-ec2')!
    assert.equal(branch.status, 'completed')
    for (const key of ['queueWaitMs', 'resourceWaitMs', 'setupMs', 'executionMs'] as const) {
      assert.equal(typeof branch[key], 'number', `${key} 应持久化`)
      assert.ok(Number.isFinite(branch[key]), `${key} 必须是有限数`)
    }
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})


test('EC6 ExplorationRunner 真实 GPU 槽位：backgroundSlots=2 时两分支真并发，默认单槽保持串行', async () => {
  for (const [backgroundSlots, expectedMaxActive] of [[1, 1], [2, 2]] as const) {
    const t = makeTmp(`prts-ec6-${backgroundSlots}-`)
    const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
    let activeFollowups = 0
    let maxActiveFollowups = 0
    const runner = createExplorationRunner({
      ctx: {
        get: (n: string) => n !== 'agents' ? undefined : {
          create: async () => {
            const agent = {
              status: 'running',
              followup: () => {
                activeFollowups += 1
                maxActiveFollowups = Math.max(maxActiveFollowups, activeFollowups)
                setTimeout(() => {
                  activeFollowups = Math.max(0, activeFollowups - 1)
                  agent.status = 'idle'
                }, 120)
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
      gpuMutex: createLocalGpuMutex({ enabled: true, backgroundSlots }),
      timeoutMs: 2_000,
      summaryWaitMs: 0,
    })

    try {
      const draft = ledger.create(OWNER, { title: `GPU slots ${backgroundSlots}`, objective: 'obj', acceptance: { kind: 'owner-confirm' } })
      const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
      const { run } = runner.startRun({
        taskId: task.id,
        parentSessionId: `lead-ec6-${backgroundSlots}`,
        goal: 'prove worker GPU slots',
        branches: [
          { branchId: `b-slot-${backgroundSlots}-1`, role: 'scout', angle: 'a1', falsificationCriterion: 'f1', prompt: 'p1' },
          { branchId: `b-slot-${backgroundSlots}-2`, role: 'scout', angle: 'a2', falsificationCriterion: 'f2', prompt: 'p2' },
        ],
        budget: { maxBranches: 2, maxConcurrent: 2, maxWallMs: 10_000, branchTimeoutMs: 2_000 },
      })
      const settled = await runner.waitForRun(run.runId)
      assert.deepEqual(settled.branches.map((b) => b.status), ['completed', 'completed'])
      assert.equal(
        maxActiveFollowups,
        expectedMaxActive,
        `backgroundSlots=${backgroundSlots} 下最大并发 followup 应为 ${expectedMaxActive}，实际 ${maxActiveFollowups}`,
      )
    } finally {
      await runner.dispose()
      store.close()
      t.cleanup(ledger, authority)
    }
  }
})

test('EC4 分支执行预算：串行波次按剩余墙钟公平切分，过小份额拒绝空转', async () => {
  assert.equal(resolveBranchExecutionTimeoutMs({
    remainingWallMs: 60_000,
    configuredBranchTimeoutMs: 90_000,
    activeBranchCount: 2,
    maxConcurrent: 1,
  }), 30_000)
  assert.equal(resolveBranchExecutionTimeoutMs({
    remainingWallMs: 60_000,
    configuredBranchTimeoutMs: 90_000,
    activeBranchCount: 1,
    maxConcurrent: 1,
  }), 60_000)
  assert.equal(resolveBranchExecutionTimeoutMs({
    remainingWallMs: 60_000,
    configuredBranchTimeoutMs: 90_000,
    activeBranchCount: 4,
    maxConcurrent: 2,
  }), 30_000)

  const t = makeTmp('prts-ec4-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  let followupCalls = 0
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: {
            status: 'running',
            followup: () => { followupCalls += 1 },
            cancel: () => {},
          },
          dispose: async () => {},
        }),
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
    summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: '预算份额', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-ec4',
      goal: 'reject insufficient wall share',
      branches: [
        { branchId: 'b-share-1', role: 'scout', angle: 'a1', falsificationCriterion: 'f1', prompt: 'p1' },
        { branchId: 'b-share-2', role: 'scout', angle: 'a2', falsificationCriterion: 'f2', prompt: 'p2' },
        { branchId: 'b-share-3', role: 'scout', angle: 'a3', falsificationCriterion: 'f3', prompt: 'p3' },
      ],
      budget: {
        maxBranches: 3,
        maxConcurrent: 1,
        maxRoundsPerBranch: 1,
        maxTotalCostUsd: 1,
        maxWallMs: 5_000,
        branchTimeoutMs: 5_000,
      },
    })
    assert.equal(run.budget.branchTimeoutMs, 5_000)
    const settled = await runner.waitForRun(run.runId)
    assert.equal(followupCalls, 0, '份额低于最小可执行预算时不得启动模型执行')
    for (const branch of settled.branches) {
      assert.equal(branch.status, 'failed')
      assert.equal(branch.errorCode, 'insufficient-branch-wall-share')
    }
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC5 wait=true 有界等待：超时返回部分快照，不取消分支；分支提示含执行预算与反轮询纪律', async () => {
  assert.equal(resolveExplorationWaitTimeoutMs(undefined, 240_000), 120_000)
  assert.equal(resolveExplorationWaitTimeoutMs(undefined, 120_000), 60_000)
  assert.equal(resolveExplorationWaitTimeoutMs(undefined, 8_000), 5_000)
  assert.equal(resolveExplorationWaitTimeoutMs(7_000, 240_000), 7_000)
  assert.throws(() => resolveExplorationWaitTimeoutMs(0, 240_000), /waitTimeoutMs/)

  const t = makeTmp('prts-ec5-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const prompts: string[] = []
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: {
            status: 'running',
            followup: (message: unknown) => { prompts.push(JSON.stringify(message)) },
            cancel: () => {},
          },
          dispose: async () => {},
        }),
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
    summaryWaitMs: 0,
  })
  const registry = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
  const tools = createExplorationTools({
    register(def: unknown) {
      const d = def as { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }
      registry.set(d.name, d)
      return () => { registry.delete(d.name) }
    },
  } as never, { runner, blackboard, store, ledger, authority, workspace })

  try {
    authority.registerPrimarySession('lead-ec5')
    const objective = '权威主任务目标：输出 out/result.json，results.M3 必须是扁平浮点数'
    const draft = ledger.create(OWNER, { title: '有界等待', objective, acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-ec5')

    const result = await registry.get('prts_explore_start')!.execute({
      goal: 'bounded wait',
      wait: true,
      waitTimeoutMs: 50,
      branches: [
        { branchId: 'b-wait', role: 'deep', angle: 'wait-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: {
        maxBranches: 1,
        maxConcurrent: 1,
        maxRoundsPerBranch: 1,
        maxTotalCostUsd: 1,
        maxWallMs: 300_000,
        branchTimeoutMs: 90_000,
      },
    }, { agent: { session: { id: 'lead-ec5' } } }) as {
      waitTimedOut?: boolean
      waitTimeoutMs?: number
      activeBranchCount?: number
      branches: Array<{ status: string }>
    }

    assert.equal(result.waitTimedOut, true)
    assert.equal(result.waitTimeoutMs, 50)
    assert.equal(result.activeBranchCount, 1)
    assert.equal(result.branches[0]!.status, 'running')
    assert.equal(prompts.length, 1)
    assert.match(prompts[0]!, /执行预算/)
    assert.match(prompts[0]!, /70%/)
    assert.match(prompts[0]!, /回合预算/)
    assert.match(prompts[0]!, /evidenceRefs/)
    assert.match(prompts[0]!, /不得包装成 finding/)
    assert.match(prompts[0]!, /不得反复读取尚不存在的产物/)
    assert.match(prompts[0]!, /严禁写入主工作区/)
    assert.match(prompts[0]!, /主工作区 out\//)
    assert.match(prompts[0]!, /权威主任务目标/)
    assert.match(prompts[0]!, /results\.M3/)
    assert.match(prompts[0]!, /探索目标.*bounded wait/)
    assert.ok(
      prompts[0]!.indexOf('主任务目标(权威上下文)') < prompts[0]!.indexOf('分支: b-wait'),
      '同 run 权威上下文必须排在 branchId 之前，保留跨分支共享前缀',
    )
  } finally {
    tools.dispose()
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC3 exploration_branches 旧表幂等迁移出执行计时列', () => {
  const t = makeTmp('prts-ec3-')
  const dbPath = join(t.dir, 'legacy-exploration.sqlite')
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`
    CREATE TABLE exploration_branches (
      branch_id               TEXT PRIMARY KEY,
      run_id                  TEXT NOT NULL REFERENCES exploration_runs(run_id),
      role                    TEXT NOT NULL,
      session_id              TEXT NOT NULL UNIQUE,
      work_dir                TEXT NOT NULL,
      worktree_path           TEXT,
      angle                   TEXT NOT NULL,
      falsification_criterion TEXT NOT NULL,
      prompt                  TEXT NOT NULL,
      context_files_json      TEXT,
      status                  TEXT NOT NULL,
      action_card_json        TEXT,
      summary                 TEXT,
      error_code              TEXT,
      created_at_ms           INTEGER NOT NULL,
      started_at_ms           INTEGER,
      finished_at_ms          INTEGER,
      updated_at_ms           INTEGER NOT NULL
    );
  `)
  legacy.close()

  const store = ExplorationStore.open(dbPath)
  try {
    const now = Date.now()
    store.upsertRun({
      runId: 'run-migration',
      taskId: 'task-migration' as TaskId,
      parentSessionId: 'lead',
      goal: 'migration',
      phase: 'scout',
      budget: {
        maxBranches: 1,
        maxConcurrent: 1,
        maxRoundsPerBranch: 1,
        maxTotalCostUsd: 1,
        maxWallMs: 5000,
      },
      spentUsd: 0,
      createdAtMs: now,
      updatedAtMs: now,
    })
    store.upsertBranch({
      branchId: 'b-migration',
      runId: 'run-migration',
      role: 'scout',
      sessionId: 'subtask-migration',
      workDir: join(t.dir, 'work'),
      angle: 'a',
      falsificationCriterion: 'f',
      prompt: 'p',
      status: 'completed',
      createdAtMs: now,
      updatedAtMs: now,
      queueWaitMs: 1,
      resourceWaitMs: 2,
      setupMs: 3,
      executionMs: 4,
    })
    const branch = store.getBranch('b-migration')!
    assert.equal(branch.queueWaitMs, 1)
    assert.equal(branch.resourceWaitMs, 2)
    assert.equal(branch.setupMs, 3)
    assert.equal(branch.executionMs, 4)
  } finally {
    store.close()
    t.cleanup()
  }
})


test('EC7 分支回合预算：recordBranchRound 超过 maxRoundsPerBranch 即剪枝，零费用本地后端也计数', async () => {
  const t = makeTmp('prts-ec7-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: {
            status: 'running',
            followup: () => {},
            cancel: () => {},
          },
          dispose: async () => {},
        }),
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
    summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: '回合预算', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-ec7',
      goal: 'enforce branch round budget',
      branches: [
        { branchId: 'b-rounds', role: 'scout', angle: 'round-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: {
        maxBranches: 1,
        maxConcurrent: 1,
        maxRoundsPerBranch: 2,
        maxTotalCostUsd: 1,
        maxWallMs: 60_000,
        branchTimeoutMs: 30_000,
      },
    })
    const branch = branches[0]!
    for (let i = 0; i < 30; i += 1) {
      if (store.getBranch(branch.branchId)?.status === 'running') break
      await tick(5)
    }
    assert.equal(store.getBranch(branch.branchId)?.status, 'running')

    runner.recordBranchRound(branch.sessionId)
    runner.recordBranchRound(branch.sessionId)
    assert.notEqual(store.getBranch(branch.branchId)?.errorCode, 'branch-rounds-exceeded(3/2)')
    runner.recordBranchRound(branch.sessionId)

    const settled = await runner.waitForRun(run.runId, { timeoutMs: 500 })
    const finalBranch = settled.branches.find((b) => b.branchId === branch.branchId)
    assert.equal(finalBranch?.status, 'pruned')
    assert.equal(finalBranch?.errorCode, 'branch-rounds-exceeded(3/2)')
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC15 wait 提前醒：高置信证据就绪且有终态分支即返回，不空等固定窗口', async () => {
  const t = makeTmp('prts-ec15-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: { status: 'running', followup: () => {}, cancel: () => {} },
          dispose: async () => {},
        }),
      },
    },
    store, blackboard, authority, ledger, workspace, dataRoot,
    provider: 'deepseek-official', model: 'deepseek-chat', summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: '提前醒', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run, branches } = runner.startRun({
      taskId: task.id, parentSessionId: 'lead-ec15', goal: 'early wake on evidence',
      branches: [
        { branchId: 'b-fast', role: 'deep', angle: 'a', falsificationCriterion: 'f', prompt: 'p' },
        { branchId: 'b-slow', role: 'deep', angle: 'a2', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: { maxBranches: 2, maxConcurrent: 2, maxRoundsPerBranch: 2, maxTotalCostUsd: 1, maxWallMs: 60_000, branchTimeoutMs: 30_000 },
    })
    const bFast = branches[0]!
    for (let i = 0; i < 30; i += 1) {
      if (store.getBranch(bFast.branchId)?.status === 'running') break
      await tick(5)
    }

    const w1 = await runner.waitForRun(run.runId, { timeoutMs: 900 })
    assert.equal(w1.waitTimedOut, true, '无证据时必须用满等待窗')

    blackboard.post({
      runId: run.runId, branchId: bFast.branchId, sessionId: bFast.sessionId,
      kind: 'finding', title: '结果', content: 'done', evidenceRefs: [join(workspace, 'out', 'r.json')],
    })
    runner.recordBranchRound(bFast.sessionId)
    runner.recordBranchRound(bFast.sessionId)
    runner.recordBranchRound(bFast.sessionId)
    assert.equal(store.getBranch(bFast.branchId)?.status, 'completed')

    const t0 = Date.now()
    const w2 = await runner.waitForRun(run.runId, { timeoutMs: 8000 })
    const elapsed = Date.now() - t0
    assert.equal(w2.waitTimedOut, undefined, '证据就绪且有终态分支不得标超时')
    assert.ok(elapsed < 4000, `应提前醒而非空等 8s，实际 ${elapsed}ms`)
    assert.equal(w2.activeBranchCount, 1, '慢分支仍在后台，快照如实反映')
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC14 已交高置信黑板证据的分支超回合应为 completed 而非 pruned', async () => {
  const t = makeTmp('prts-ec14-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: {
            status: 'running',
            followup: () => {},
            cancel: () => {},
          },
          dispose: async () => {},
        }),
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
    summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: '证据后超回合', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-ec14',
      goal: 'evidence delivered before round cutoff',
      branches: [
        { branchId: 'b-evidence', role: 'deep', angle: 'a', falsificationCriterion: 'f', prompt: 'p' },
        { branchId: 'b-silent', role: 'deep', angle: 'a2', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: {
        maxBranches: 2,
        maxConcurrent: 2,
        maxRoundsPerBranch: 2,
        maxTotalCostUsd: 1,
        maxWallMs: 60_000,
        branchTimeoutMs: 30_000,
      },
    })
    const bEvidence = branches[0]!
    const bSilent = branches[1]!
    for (let i = 0; i < 30; i += 1) {
      if (store.getBranch(bEvidence.branchId)?.status === 'running') break
      await tick(5)
    }

    runner.recordBranchRound(bEvidence.sessionId)
    runner.recordBranchRound(bEvidence.sessionId)
    blackboard.post({
      runId: run.runId,
      branchId: bEvidence.branchId,
      sessionId: bEvidence.sessionId,
      kind: 'finding',
      title: '已复核计算结果',
      content: 'M3 R=0.9942 达标',
      evidenceRefs: [join(workspace, 'out', 'result.json')],
    })
    blackboard.post({
      runId: run.runId,
      branchId: bSilent.branchId,
      sessionId: bSilent.sessionId,
      kind: 'dead_end',
      title: '死胡同不算高置信证据',
      content: '此路不通',
      evidenceRefs: [join(workspace, 'out', 'dead.txt')],
    })
    runner.recordBranchRound(bEvidence.sessionId)
    runner.recordBranchRound(bSilent.sessionId)
    runner.recordBranchRound(bSilent.sessionId)
    runner.recordBranchRound(bSilent.sessionId)

    const settled = await runner.waitForRun(run.runId, { timeoutMs: 500 })
    const finalEvidence = settled.branches.find((b) => b.branchId === bEvidence.branchId)
    assert.equal(finalEvidence?.status, 'completed', '已交 finding+evidenceRefs 的分支超回合应视为履约完成')
    assert.equal(finalEvidence?.errorCode, undefined)
    const finalSilent = settled.branches.find((b) => b.branchId === bSilent.branchId)
    assert.equal(finalSilent?.status, 'pruned', '只有 dead_end 的分支仍应剪枝')
    assert.equal(finalSilent?.errorCode, 'branch-rounds-exceeded(3/2)')
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})


test('EC8 assistant-stream start 接线：每轮模型生成开始即计入分支回合预算', async () => {
  const t = makeTmp('prts-ec8-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const emitter = new EventEmitter()
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: {
            status: 'running',
            followup: () => {},
            cancel: () => {},
          },
          dispose: async () => {},
        }),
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
    summaryWaitMs: 0,
  })
  const hooks = attachLedgerHooks({
    ctx: { on: () => () => {} },
    events: { on: (n, fn) => { emitter.on(n, fn); return () => emitter.off(n, fn) } },
    ledger,
    stepAllocator: createStepAllocator(ledger),
    authority,
    costPrice: { inputPerM: 0.27, outputPerM: 1.1, cacheReadPerM: 0.07, cacheWritePerM: 0 },
    onAssistantRound: ({ sessionId }) => { runner.recordBranchRound(sessionId) },
  })

  try {
    const draft = ledger.create(OWNER, { title: '回合预算接线', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-ec8',
      goal: 'wire round budget',
      branches: [
        { branchId: 'b-wire-rounds', role: 'scout', angle: 'round-wire-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: {
        maxBranches: 1,
        maxConcurrent: 1,
        maxRoundsPerBranch: 1,
        maxTotalCostUsd: 1,
        maxWallMs: 60_000,
        branchTimeoutMs: 30_000,
      },
    })
    const branch = branches[0]!
    for (let i = 0; i < 30; i += 1) {
      if (store.getBranch(branch.branchId)?.status === 'running') break
      await tick(5)
    }
    assert.equal(store.getBranch(branch.branchId)?.status, 'running')

    const frame = { agent: { session: { id: branch.sessionId } }, frame: { type: 'start' } }
    emitter.emit('agent/assistant-stream', frame)
    assert.notEqual(store.getBranch(branch.branchId)?.status, 'pruned')
    emitter.emit('agent/assistant-stream', frame)
    await tick(10)
    const stored = store.getBranch(branch.branchId)
    assert.equal(stored?.status, 'pruned')
    assert.equal(stored?.errorCode, 'branch-rounds-exceeded(2/1)')
  } finally {
    hooks.dispose()
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})


test('EC9 最终回合确定性 steer：倒数第二轮排入黑板收尾指令，已有黑板产出则不重复加轮', async () => {
  const t = makeTmp('prts-ec9-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const steeredBySession = new Map<string, string[]>()
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async (opts: { sessionId: string }) => {
          const steered: string[] = []
          steeredBySession.set(opts.sessionId, steered)
          return {
            agent: {
              status: 'running',
              followup: () => {},
              steer: (m: unknown) => { steered.push(JSON.stringify(m)) },
              cancel: () => {},
            },
            dispose: async () => {},
          }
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
    summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: '最终回合 steer', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-ec9',
      goal: 'force final-round blackboard convergence',
      branches: [
        { branchId: 'b-needs-steer', role: 'scout', angle: 'steer-axis', falsificationCriterion: 'f', prompt: 'p' },
        { branchId: 'b-has-board', role: 'scout', angle: 'board-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: {
        maxBranches: 2,
        maxConcurrent: 2,
        maxRoundsPerBranch: 3,
        maxTotalCostUsd: 1,
        maxWallMs: 60_000,
        branchTimeoutMs: 30_000,
      },
    })
    for (const branch of branches) {
      for (let i = 0; i < 30; i += 1) {
        if (store.getBranch(branch.branchId)?.status === 'running') break
        await tick(5)
      }
      assert.equal(store.getBranch(branch.branchId)?.status, 'running')
    }
    const needsSteer = branches.find((b) => b.branchId === 'b-needs-steer')!
    const hasBoard = branches.find((b) => b.branchId === 'b-has-board')!
    blackboard.post({
      runId: needsSteer.runId,
      branchId: hasBoard.branchId,
      sessionId: hasBoard.sessionId,
      kind: 'finding',
      title: '已有产出',
      content: 'already wrote board',
    })

    runner.recordBranchRound(needsSteer.sessionId)
    runner.recordBranchRound(hasBoard.sessionId)
    assert.equal(steeredBySession.get(needsSteer.sessionId)?.length ?? 0, 0)

    runner.recordBranchRound(needsSteer.sessionId)
    runner.recordBranchRound(hasBoard.sessionId)
    const steered = steeredBySession.get(needsSteer.sessionId) ?? []
    assert.equal(steered.length, 1)
    assert.match(steered[0]!, /最后一次模型生成/)
    assert.match(steered[0]!, /prts_board_post/)
    assert.match(steered[0]!, /300/)
    assert.match(steered[0]!, /第一个动作必须且只能是/)
    assert.match(steered[0]!, /evidenceRefs/)
    assert.match(steered[0]!, /不得写 finding/)
    assert.equal(steeredBySession.get(hasBoard.sessionId)?.length ?? 0, 0)

    runner.recordBranchRound(needsSteer.sessionId)
    assert.equal(steeredBySession.get(needsSteer.sessionId)?.length, 1)
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})


test('EC10 wait 快照携带黑板条目：waitTimedOut 部分快照也可直接整合', async () => {
  const t = makeTmp('prts-ec10-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: { status: 'running', followup: () => {}, cancel: () => {} },
          dispose: async () => {},
        }),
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
    summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: 'wait board snapshot', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-ec10',
      goal: 'wait snapshot board entries',
      branches: [
        { branchId: 'b-board-wait', role: 'scout', angle: 'board-wait-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: { maxBranches: 1, maxConcurrent: 1, maxRoundsPerBranch: 3, maxTotalCostUsd: 1, maxWallMs: 60_000, branchTimeoutMs: 30_000 },
    })
    const branch = branches[0]!
    for (let i = 0; i < 30; i += 1) {
      if (store.getBranch(branch.branchId)?.status === 'running') break
      await tick(5)
    }
    for (let i = 1; i <= 13; i += 1) {
      blackboard.post({
        runId: run.runId,
        branchId: branch.branchId,
        sessionId: branch.sessionId,
        kind: 'dead_end',
        title: `部分结论 ${i}`,
        content: i === 2 ? 'wait snapshot must include me' : `entry ${i}`,
        evidenceRefs: [`data/input-${i}.json`],
      })
    }

    const snap = await runner.waitForRun(run.runId, { timeoutMs: 30 })
    assert.equal(snap.waitTimedOut, true)
    assert.equal(snap.boardCount, 13)
    assert.equal(snap.boardEntries?.length, 12)
    assert.equal(snap.boardEntries?.[0]?.title, '部分结论 2')
    assert.equal(snap.boardEntries?.[11]?.title, '部分结论 13')
    assert.equal(snap.boardEntries?.[0]?.content, 'wait snapshot must include me')
    assert.deepEqual(snap.boardEntries?.[0]?.evidenceRefs, ['data/input-2.json'])
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})


test('EC11 终态分支不得静默：runner 为零黑板终态分支确定性生成交接条目', async () => {
  const t = makeTmp('prts-ec11-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: { status: 'running', followup: () => {}, cancel: () => {} },
          dispose: async () => {},
        }),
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
    timeoutMs: 120,
    summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: 'terminal handoff', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-ec11',
      goal: 'terminal branches must not be silent',
      runId: 'exp-ec11',
      branches: [
        { branchId: 'b-silent', role: 'deep', angle: 'silent-artifact-axis', falsificationCriterion: 'f', prompt: 'p' },
        { branchId: 'b-has-board', role: 'deep', angle: 'manual-board-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: {
        maxBranches: 2,
        maxConcurrent: 2,
        maxRoundsPerBranch: 3,
        maxTotalCostUsd: 1,
        maxWallMs: 10_000,
      },
    })
    const silent = branches.find((b) => b.branchId === 'b-silent')!
    const hasBoard = branches.find((b) => b.branchId === 'b-has-board')!
    writeFileSync(join(silent.workDir, 'tmm_compute.py'), 'print("partial")\n', 'utf8')
    blackboard.post({
      runId: run.runId,
      branchId: hasBoard.branchId,
      sessionId: hasBoard.sessionId,
      kind: 'dead_end',
      title: '分支自行交接',
      content: 'branch wrote its own terminal note',
    })

    const snap = await runner.waitForRun(run.runId, { timeoutMs: 2_000 })
    for (const branch of snap.branches) {
      assert.equal(branch.status, 'failed')
      assert.equal(branch.errorCode, 'branch-timeout')
    }

    const systemEntries = snap.boardEntries.filter((entry) => entry.title.startsWith('系统终态交接'))
    assert.equal(systemEntries.length, 1, '只有零黑板分支应由 runner 补写终态交接')
    const handoff = systemEntries[0]!
    assert.equal(handoff.branchId, silent.branchId)
    assert.equal(handoff.kind, 'artifact_candidate')
    assert.match(handoff.content, /runner 代写/)
    assert.match(handoff.content, /branch-timeout/)
    assert.match(handoff.content, /未验证/)
    assert.equal(handoff.evidenceRefs.length, 1)
    assert.equal(isAbsolute(handoff.evidenceRefs[0]!), true, `evidenceRefs 必须用绝对路径避免 branch/workdir 二次解析漂移: ${handoff.evidenceRefs[0]}`)
    assert.equal(
      realpathBestEffort(handoff.evidenceRefs[0]!),
      realpathBestEffort(join(silent.workDir, 'tmm_compute.py')),
    )
    assert.equal(snap.boardEntries.some((entry) => entry.branchId === hasBoard.branchId && entry.title.startsWith('系统终态交接')), false)
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})


test('EC12 高置信黑板证据必须可复核：finding/artifact_candidate 只接受工作区内已存在文件绝对路径', async () => {
  const t = makeTmp('prts-ec12-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: { status: 'running', followup: () => {}, cancel: () => {} },
          dispose: async () => {},
        }),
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
    summaryWaitMs: 0,
  })
  const registry = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
  const tools = createExplorationTools({
    register(def: unknown) {
      const d = def as { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }
      registry.set(d.name, d)
      return () => { registry.delete(d.name) }
    },
  } as never, { runner, blackboard, store, ledger, authority, workspace })

  try {
    authority.registerPrimarySession('lead-ec12')
    const draft = ledger.create(OWNER, { title: 'evidence refs', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-ec12')
    const started = await registry.get('prts_explore_start')!.execute({
      goal: 'evidence validation',
      wait: true,
      waitTimeoutMs: 30,
      branches: [
        { branchId: 'b-evidence', role: 'deep', angle: 'evidence-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: {
        maxBranches: 1,
        maxConcurrent: 1,
        maxRoundsPerBranch: 2,
        maxTotalCostUsd: 1,
        maxWallMs: 10_000,
      },
    }, { agent: { session: { id: 'lead-ec12' } } }) as { branches: Array<{ sessionId: string; workDir: string }> }
    const branch = started.branches[0]!
    const exec = { agent: { session: { id: branch.sessionId } } }
    const artifact = join(branch.workDir, 'result.json')
    writeFileSync(artifact, '{"ok":true}\n', 'utf8')
    const post = (args: unknown) => registry.get('prts_board_post')!.execute(args, exec)

    await assert.rejects(
      post({ kind: 'finding', title: 'missing', content: 'missing output', evidenceRefs: [join(branch.workDir, 'missing.json')] }),
      /evidenceRefs[\s\S]*已存在/,
    )
    await assert.rejects(
      post({ kind: 'artifact_candidate', title: 'relative', content: 'relative ref', evidenceRefs: ['result.json'] }),
      /evidenceRefs[\s\S]*绝对路径/,
    )
    await assert.rejects(
      post({ kind: 'finding', title: 'empty', content: 'no refs' }),
      /evidenceRefs[\s\S]*至少/,
    )
    await assert.rejects(
      post({ kind: 'finding', title: 'outside', content: 'outside workspace', evidenceRefs: [join(dataRoot, 'secret.txt')] }),
      /工作区内|受保护目录/,
    )

    const entry = await post({
      kind: 'finding',
      title: 'verified artifact exists',
      content: 'result file exists',
      evidenceRefs: [artifact],
    }) as { kind: string; evidenceRefs: string[] }
    assert.equal(entry.kind, 'finding')
    assert.deepEqual(entry.evidenceRefs, [artifact])

    const deadEnd = await post({ kind: 'dead_end', title: 'blocked', content: 'could not execute python' }) as { kind: string }
    assert.equal(deadEnd.kind, 'dead_end')
  } finally {
    tools.dispose()
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC12b 纯 KB 探索 finding 允许已核实 kb:// 分片引用，禁止伪造分片与 artifact_candidate 混用', async () => {
  const { KbStore } = await import('../../src/kb/index.ts')
  const t = makeTmp('prts-ec12b-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const kb = KbStore.open(join(dataRoot, 'kb.sqlite'))
  kb.ingest({
    uri: 'kb://optics/spec-2026.md',
    title: 'Optics Spec',
    content: 'Design wavelength is 587.6 nm.',
    tags: ['optics'],
  })
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: { status: 'running', followup: () => {}, cancel: () => {} },
          dispose: async () => {},
        }),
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
  const registry = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
  const tools = createExplorationTools(
    {
      register(def: { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }) {
        registry.set(def.name, def)
        return () => { registry.delete(def.name) }
      },
    },
    { runner, blackboard, store, ledger, authority, workspace, kb },
  )
  try {
    authority.registerPrimarySession('lead-ec12b')
    const draft = ledger.create(OWNER, { title: 'ec12b', objective: 'o', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-ec12b')

    const started = await registry.get('prts_explore_start')!.execute({
      goal: 'kb scout evidence',
      phase: 'scout',
      branches: [{ role: 'scout', angle: 'kb-a', falsificationCriterion: 'missing', prompt: 'p' }],
      budget: { maxBranches: 1, maxConcurrent: 1, maxRoundsPerBranch: 2, maxTotalCostUsd: 1, maxWallMs: 10_000 },
    }, { agent: { session: { id: 'lead-ec12b' } } }) as { branches: Array<{ sessionId: string }> }
    const exec = { agent: { session: { id: started.branches[0]!.sessionId } } }
    const post = (args: unknown) => registry.get('prts_board_post')!.execute(args, exec)

    // 1) 真实存在的 KB chunk 引用（带括号与裸 URI 均放行）
    const ok1 = await post({
      kind: 'finding',
      title: 'wavelength found',
      content: '587.6 nm',
      evidenceRefs: ['[kb:kb://optics/spec-2026.md#chunk-0]'],
    }) as { kind: string; evidenceRefs: string[] }
    assert.equal(ok1.kind, 'finding')
    assert.deepEqual(ok1.evidenceRefs, ['[kb:kb://optics/spec-2026.md#chunk-0]'])

    const ok2 = await post({
      kind: 'finding',
      title: 'wavelength bare',
      content: '587.6 nm',
      evidenceRefs: ['kb://optics/spec-2026.md#chunk-0'],
    }) as { kind: string; evidenceRefs: string[] }
    assert.equal(ok2.kind, 'finding')

    // 2) 不存在的 KB 分片必须被拒（禁伪造引用）
    await assert.rejects(
      post({ kind: 'finding', title: 'fake', content: 'fake', evidenceRefs: ['[kb:kb://optics/nonexistent.md#chunk-0]'] }),
      /KB 分片不存在/,
    )
    await assert.rejects(
      post({ kind: 'finding', title: 'fake-idx', content: 'fake', evidenceRefs: ['kb://optics/spec-2026.md#chunk-99'] }),
      /KB 分片不存在/,
    )

    // 3) artifact_candidate 仍只允许工作区文件绝对路径，拒绝 KB 引用
    await assert.rejects(
      post({ kind: 'artifact_candidate', title: 'bad-kind', content: 'bad', evidenceRefs: ['[kb:kb://optics/spec-2026.md#chunk-0]'] }),
      /绝对路径/,
    )
  } finally {
    tools.dispose()
    await runner.dispose()
    kb.close()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC13 wait 快照提供整合清单：产物 manifest、终态禁 prune 与证据/收尾契约', async () => {
  const t = makeTmp('prts-ec13-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async (o: unknown) => {
          const sessionId = String((o as { sessionId?: unknown })?.sessionId ?? '')
          const agent = {
            status: 'running',
            followup: () => {
              if (sessionId.includes('b-done')) {
                setTimeout(() => { agent.status = 'idle' }, 5)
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
    summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: 'integration snapshot', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-ec13',
      goal: 'parent integration guide',
      branches: [
        { branchId: 'b-done', role: 'deep', angle: 'done-axis', falsificationCriterion: 'f', prompt: 'p' },
        { branchId: 'b-active', role: 'deep', angle: 'active-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: {
        maxBranches: 2,
        maxConcurrent: 2,
        maxRoundsPerBranch: 3,
        maxTotalCostUsd: 1,
        maxWallMs: 60_000,
        branchTimeoutMs: 30_000,
      },
    })
    const done = branches.find((b) => b.branchId === 'b-done')!
    const active = branches.find((b) => b.branchId === 'b-active')!
    mkdirSync(done.workDir, { recursive: true })
    mkdirSync(active.workDir, { recursive: true })
    mkdirSync(join(workspace, 'data'), { recursive: true })
    const activeArtifact = join(active.workDir, 'partial-result.json')
    writeFileSync(activeArtifact, '{"partial":"M3"}\n', 'utf8')
    const helperScript = join(done.workDir, 'calc.py')
    const artifact = join(done.workDir, 'result.json')
    const inputEvidence = join(workspace, 'data', 'input.json')
    writeFileSync(helperScript, 'print("partial")\n', 'utf8')
    writeFileSync(artifact, '{"winner":"M3"}\n', 'utf8')
    writeFileSync(inputEvidence, '{"input":true}\n', 'utf8')
    blackboard.post({
      runId: run.runId,
      branchId: done.branchId,
      sessionId: done.sessionId,
      kind: 'finding',
      title: 'decisive numeric result',
      content: 'M3 passes threshold',
      evidenceRefs: [helperScript, artifact],
    })
    blackboard.post({
      runId: run.runId,
      branchId: done.branchId,
      sessionId: done.sessionId,
      kind: 'dead_end',
      title: 'input-only reconnaissance note',
      content: 'input was inspected but no candidate artifact was produced',
      evidenceRefs: [inputEvidence],
    })

    for (let i = 0; i < 100; i += 1) {
      const st = store.getBranch(done.branchId)?.status
      if (st === 'completed' || st === 'failed' || st === 'pruned') break
      await tick(5)
    }
    assert.equal(store.getBranch(done.branchId)?.status, 'completed')

    const snap = await runner.waitForRun(run.runId, { timeoutMs: 30 })
    assert.equal(snap.waitTimedOut, true)
    const integration = (snap as unknown as { integration?: any }).integration
    assert.ok(integration, 'wait 快照必须携带 integration 整合清单')
    assert.equal(integration.state, 'partial-active')
    assert.deepEqual(integration.activeBranchIds, [active.branchId])
    assert.deepEqual(integration.terminalBranchIds, [done.branchId])
    assert.deepEqual(integration.prunableBranchIds, [active.branchId])
    assert.deepEqual(integration.doNotPruneBranchIds, [done.branchId])
    assert.match(integration.prunePolicy, /终态/)
    assert.match(integration.prunePolicy, /不要重复 prune|不得重复 prune/)

    const item = integration.artifactManifest.find((x: any) => x.branchId === done.branchId)
    assert.ok(item, 'manifest 必须包含黑板 evidenceRefs 指向的产物')
    assert.equal(isAbsolute(item.path), true)
    assert.equal(realpathBestEffort(item.path), realpathBestEffort(artifact))
    assert.equal(item.boardKind, 'finding')
    assert.equal(item.sourceTrust, 'local')
    assert.equal(item.provenance, 'model-board-evidence')
    assert.equal(item.verification, 'unverified')
    assert.ok(item.sizeBytes > 0)
    assert.equal(
      integration.artifactManifest.some((x: any) => realpathBestEffort(x.path) === realpathBestEffort(inputEvidence)),
      false,
      'artifactManifest 只列分支候选产物/最终输出，不把输入数据伪装成产物',
    )
    const activeItem = integration.artifactManifest.find((x: any) => x.branchId === active.branchId)
    assert.ok(activeItem, '活跃分支已落盘但尚未写黑板的候选产物也必须进入 manifest')
    assert.equal(realpathBestEffort(activeItem.path), realpathBestEffort(activeArtifact))
    assert.equal(activeItem.provenance, 'runner-workdir-scan')
    assert.equal(activeItem.verification, 'unverified')

    assert.equal(integration.finishContract.taskId, task.id)
    assert.equal(integration.finishContract.taskPhase, 'active')
    assert.equal(integration.finishContract.registeredEvidenceCount, 0)
    assert.match(integration.finishContract.requiredOrder.join('\n'), /prts_explore_promote/)
    const actions = integration.recommendedNextActions.join('\n')
    assert.match(actions, /prts_explore_promote/)
    assert.match(actions, /prts_task_add_evidence/)
    assert.match(actions, /prts_task_claim_done/)
    assert.match(actions, /不要重复 prune|不得重复 prune/)
    assert.match(actions, /Start-Sleep|空等|轮询/)
    assert.match(actions, /先.*主工作区.*out/)
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC16 整合快照预算感知：budgetOutlook 实测成本证据 + 收尾契约定 adjudicate 为独立复核指定路径并禁止整合期重算', async () => {
  const t = makeTmp('prts-ec16-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async (o: unknown) => {
          const sessionId = String((o as { sessionId?: unknown })?.sessionId ?? '')
          const agent = {
            status: 'running',
            followup: () => {
              if (sessionId.includes('b-done')) {
                setTimeout(() => { agent.status = 'idle' }, 5)
              }
            },
            cancel: () => { agent.status = 'idle' },
          }
          return { agent, dispose: async () => {} }
        },
      },
    },
    store, blackboard, authority, ledger, workspace, dataRoot,
    provider: 'deepseek-official', model: 'deepseek-chat', summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: 'budget outlook', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run, branches } = runner.startRun({
      taskId: task.id, parentSessionId: 'lead-ec16', goal: 'budget aware integration',
      branches: [
        { branchId: 'b-done', role: 'deep', angle: 'done-axis', falsificationCriterion: 'f', prompt: 'p' },
        { branchId: 'b-active', role: 'deep', angle: 'active-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: { maxBranches: 2, maxConcurrent: 2, maxRoundsPerBranch: 3, maxTotalCostUsd: 1, maxWallMs: 180_000, branchTimeoutMs: 30_000 },
    })
    const done = branches.find((b) => b.branchId === 'b-done')!
    mkdirSync(done.workDir, { recursive: true })
    const artifact = join(done.workDir, 'result.json')
    writeFileSync(artifact, '{"winner":"M3"}\n', 'utf8')
    blackboard.post({
      runId: run.runId, branchId: done.branchId, sessionId: done.sessionId,
      kind: 'finding', title: 'decisive numeric result', content: 'M3 passes', evidenceRefs: [artifact],
    })
    for (let i = 0; i < 100; i += 1) {
      const st = store.getBranch(done.branchId)?.status
      if (st === 'completed' || st === 'failed' || st === 'pruned') break
      await tick(5)
    }
    assert.equal(store.getBranch(done.branchId)?.status, 'completed')
    // 注入实测执行成本（模拟真实分支 38–51s 量级的重数值执行）。
    const cur = store.getBranch(done.branchId)!
    store.upsertBranch({ ...cur, executionMs: 47_000 })

    const snap = await runner.waitForRun(run.runId, { timeoutMs: 30 })
    const integration = (snap as unknown as { integration?: any }).integration
    const outlook = integration.budgetOutlook
    assert.ok(outlook, 'integration 必须携带 budgetOutlook 预算感知性决策输入')
    assert.equal(typeof outlook.runElapsedMs, 'number')
    assert.ok(outlook.runElapsedMs >= 0, `runElapsedMs 必须非负，实际 ${outlook.runElapsedMs}`)
    assert.equal(typeof outlook.runRemainingWallMs, 'number')
    assert.ok(outlook.runRemainingWallMs <= 180_000, `runRemainingWallMs 不得超 maxWallMs，实际 ${outlook.runRemainingWallMs}`)
    assert.ok(
      Math.abs((outlook.runElapsedMs + outlook.runRemainingWallMs) - 180_000) < 5_000,
      `elapsed+remaining 应与 maxWallMs 一致，实际 ${outlook.runElapsedMs}+${outlook.runRemainingWallMs}`,
    )
    assert.equal(
      outlook.recomputeCostFloorMs,
      47_000,
      `recomputeCostFloorMs 必须取终态分支实测 executionMs 最大值作为全量重算成本下限证据，实际 ${outlook.recomputeCostFloorMs}`,
    )
    assert.ok(
      Array.isArray(outlook.branchExecutionEvidence)
        && outlook.branchExecutionEvidence.some((x: any) => x.branchId === done.branchId && x.executionMs === 47_000),
      'branchExecutionEvidence 必须逐分支列出实测执行成本',
    )
    assert.match(String(outlook.decisionLine ?? ''), /重算|adjudicate/i, 'decisionLine 必须给出重算 vs adjudicate 的决策表述')

    const order = integration.finishContract.requiredOrder.join('\n')
    assert.match(order, /prts_explore_adjudicate/, '收尾契约必须包含 adjudicate')
    assert.match(order, /独立复核/, '收尾契约必须把 adjudicate 表述为独立复核路径')
    assert.match(order, /单一候选|单候选|多候选冲突.*不|不只/, '契约必须明确 adjudicate 不只用于多候选冲突，单一候选依赖同样适用')
    assert.match(order, /禁止|严禁/, '契约必须含禁止性条款')
    assert.match(order, /重算/, '禁止性条款必须针对整合期全量重算')
    assert.match(order, /schema|量级|不变量/, '契约必须枚举轻量核对项（schema/量级/不变量抽查）')
    assert.match(order, /inconclusive/i, '契约必须覆盖 adjudicate inconclusive 的降级路径')
    const warningText = `${integration.finishContract.warning}\n${order}`
    assert.match(warningText, /不是重算许可|不得转为重算|降级/, 'inconclusive 必须明确不等于重算许可证')
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC17 adjudicate 并行盲验与降级：候选并发执行、verifier 异常降级 inconclusive 不毁矩阵、超时有界', async () => {
  const t = makeTmp('prts-ec17-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: { status: 'running', followup: () => {}, cancel: () => {} },
          dispose: async () => {},
        }),
      },
    },
    store, blackboard, authority, ledger, workspace, dataRoot,
    provider: 'deepseek-official', model: 'deepseek-chat', summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: 'parallel adjudicate', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run, branches } = runner.startRun({
      taskId: task.id, parentSessionId: 'lead-ec17', goal: 'parallel verification',
      branches: [
        { branchId: 'br-a', role: 'deep', angle: 'axis-a', falsificationCriterion: 'f', prompt: 'p' },
        { branchId: 'br-b', role: 'deep', angle: 'axis-b', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: { maxBranches: 2, maxConcurrent: 2, maxRoundsPerBranch: 3, maxTotalCostUsd: 1, maxWallMs: 60_000, branchTimeoutMs: 30_000 },
    })
    const brA = branches[0]!
    const brB = branches[1]!
    mkdirSync(brA.workDir, { recursive: true })
    mkdirSync(brB.workDir, { recursive: true })
    const artA = join(brA.workDir, 'result.txt')
    const artB = join(brB.workDir, 'result.txt')
    writeFileSync(artA, 'winner=A\n', 'utf8')
    writeFileSync(artB, 'winner=B\n', 'utf8')
    blackboard.post({
      runId: run.runId, branchId: brA.branchId, sessionId: brA.sessionId,
      kind: 'artifact_candidate', title: 'a result', content: 'ready', evidenceRefs: [artA],
    })
    blackboard.post({
      runId: run.runId, branchId: brB.branchId, sessionId: brB.sessionId,
      kind: 'artifact_candidate', title: 'b result', content: 'ready', evidenceRefs: [artB],
    })

    // 1) 并行：两候选各阻塞 120ms，区间必须重叠；同时记录 verifyFn 收到的 timeoutMs。
    const spans: Array<{ key: string; start: number; end: number }> = []
    const seenTimeoutMs: number[] = []
    const slowVerify = async (d: any, spec: any) => {
      if (typeof d?.timeoutMs === 'number') seenTimeoutMs.push(d.timeoutMs)
      const key = String(spec.artifactPaths[0]).includes('br-a') ? 'br-a' : 'br-b'
      const start = Date.now()
      await new Promise((r) => setTimeout(r, 120))
      const end = Date.now()
      spans.push({ key, start, end })
      return {
        sessionId: spec.verifierJobId, workDir: workspace, verdict: 'pass' as const,
        summary: 'VERDICT: PASS', brief: '', evidenceCount: 0, reproVerified: false,
      }
    }
    await adjudicateExplorationRun(
      {
        ctx: { get: () => undefined }, store, blackboard, authority, ledger, workspace, dataRoot,
        provider: 'deepseek-official', model: 'deepseek-chat',
        verifyFn: slowVerify as any,
      },
      { runId: run.runId, problemSpec: 'check both candidates', postToBoard: false },
    )
    const spanA = spans.find((s) => s.key === 'br-a')!
    const spanB = spans.find((s) => s.key === 'br-b')!
    assert.ok(spanA && spanB, '两个候选都必须被盲验')
    assert.ok(
      spanA.start < spanB.end && spanB.start < spanA.end,
      '两候选盲验必须并行重叠执行（A ' + spanA.start + '-' + spanA.end + ', B ' + spanB.start + '-' + spanB.end + '）',
    )
    assert.equal(seenTimeoutMs.length, 2, 'verifyFn 必须收到显式 timeoutMs')
    for (const ms of seenTimeoutMs) {
      assert.ok(ms <= 90_000, 'verifier 超时必须有界（<=90s）而非继承整回合超时，实际 ' + ms)
    }

    // 2) 超时覆盖：显式 verifierTimeoutMs 必须透传。
    const overrideSeen: number[] = []
    await adjudicateExplorationRun(
      {
        ctx: { get: () => undefined }, store, blackboard, authority, ledger, workspace, dataRoot,
        provider: 'deepseek-official', model: 'deepseek-chat',
        verifierTimeoutMs: 33_000,
        verifyFn: (async (d: any, spec: any) => {
          if (typeof d?.timeoutMs === 'number') overrideSeen.push(d.timeoutMs)
          return {
            sessionId: spec.verifierJobId, workDir: workspace, verdict: 'pass' as const,
            summary: 'VERDICT: PASS', brief: '', evidenceCount: 0, reproVerified: false,
          }
        }) as any,
      },
      { runId: run.runId, problemSpec: 'check timeout override', postToBoard: false },
    )
    assert.ok(overrideSeen.length > 0 && overrideSeen.every((ms) => ms === 33_000), '显式 verifierTimeoutMs 必须透传，实际 ' + overrideSeen.join(','))

    // 3) 降级：br-b verifier 抛错（如超时未收敛）不得毁矩阵，该行降级 inconclusive，br-a 仍正常推荐。
    const mixedVerify = async (_d: any, spec: any) => {
      if (String(spec.artifactPaths[0]).includes('br-b')) {
        throw new Error('clean-room verifier: 子会话未在时限内收敛')
      }
      return {
        sessionId: spec.verifierJobId, workDir: workspace, verdict: 'pass' as const,
        summary: 'VERDICT: PASS', brief: '', evidenceCount: 0, reproVerified: false,
      }
    }
    const matrix = await adjudicateExplorationRun(
      {
        ctx: { get: () => undefined }, store, blackboard, authority, ledger, workspace, dataRoot,
        provider: 'deepseek-official', model: 'deepseek-chat',
        verifyFn: mixedVerify as any,
      },
      { runId: run.runId, problemSpec: 'degradation check', postToBoard: false },
    )
    assert.equal(matrix.rows.length, 2, '单候选 verifier 异常不得丢弃整行')
    const rowB = matrix.rows.find((r) => r.branchId === 'br-b')!
    assert.equal(rowB.cleanRoomVerdict, 'inconclusive', 'verifier 异常必须降级为 inconclusive 而非 throw 毁矩阵')
    assert.match(rowB.cleanRoomSummary, /未在时限内收敛|verifier|错误|异常/i, '降级行摘要必须保留 verifier 失败原因供归因')
    const rowA = matrix.rows.find((r) => r.branchId === 'br-a')!
    assert.equal(rowA.cleanRoomVerdict, 'pass')
    assert.equal(matrix.recommendedBranchId, 'br-a', '健康候选的推荐不得被异常候选连坐')
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})
   
