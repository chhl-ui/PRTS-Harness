/**
 * 执行控制面切片测试（EC1–EC3）：
 * - EC1: worker 资源租约先等 GPU、后占 CostArbiter；墙钟截止必须中断 GPU 排队；
 * - EC2: ExplorationRunner 等 GPU 时不得占 arbiter lease，且持久化 queue/resource/setup/execution 计时；
 * - EC3: exploration.sqlite 旧版 exploration_branches 表幂等迁移出执行计时列。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Authority } from '../../src/authority/index.ts'
import { createCostArbiter, type CostArbiter } from '../../src/cost/index.ts'
import { createExplorationBlackboard, createExplorationRunner, ExplorationStore } from '../../src/exploration/index.ts'
import { Ledger, type TaskId } from '../../src/ledger/index.ts'
import { acquireWorkerResources } from '../../src/runtime/execution/resource-broker.ts'
import type { LocalGpuMutex } from '../../src/runtime/gpu-mutex.ts'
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
