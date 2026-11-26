/**
 * Stage E0 · 底座加固与后台持久化回归门禁（E0-1 — E0-7）：
 * - E0-1 (F4): 子会话/后台用量归属父任务，超限自动阻塞父任务并取消其余后台作业，终态不抛错
 * - E0-2 (A06): 进程崩溃重启后 queued/running 转为 interrupted（不自动重放），blocked 保留；owner/query what='background' 可见
 * - E0-3 (F1 + bg.resume): blocked 作业保留子会话身份（hasSessionScope=true），owner/mutate bg.resume 签发会话级 grant、解阻、agents.resume、完成后释放；cancel 亦释放
 * - E0-4 (F2): 统一 worker-agent 工厂挂载 tools.restrict 与 reasoningEffort
 * - E0-5 (F7): ClosureSentinel cache-hit-drop 隔离 subtask-* 冷启动，不误回滚 canary
 * - E0-6: EvolutionScheduler 在后台工作活跃时让路（workDeferred）；ToolLoopGuard 自动止损循环后台作业
 * - E0-7: exploration.sqlite 纳入 exportArchive/importArchive 与加密备份/恢复
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Authority } from '../../src/authority/index.ts'
import { createEncryptedBackup, restoreEncryptedBackup } from '../../src/archive/backup.ts'
import { exportArchive, importArchive } from '../../src/cli/archive.ts'
import { priceFromEnv } from '../../src/cost/index.ts'
import { ExplorationStore, INTERRUPTED_BY_RESTART_MSG } from '../../src/exploration/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { EpisodeStore } from '../../src/runtime/episode-recorder.ts'
import { attachEvolutionScheduler } from '../../src/runtime/evolution-scheduler.ts'
import { attachLedgerHooks } from '../../src/runtime/ledger-wiring.ts'
import { createOwnerMutate } from '../../src/runtime/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner-query.ts'
import { createBackgroundActorPool } from '../../src/runtime/background-actors.ts'
import { evaluateClosureHealth } from '../../src/runtime/closure-sentinel.ts'
import { createStepAllocator } from '../../src/runtime/task-tools.ts'
import { MetaAssetGraph } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function setupCore(t: ReturnType<typeof makeTmp>) {
  const workspace = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  const ledger = Ledger.open(t.db('core.sqlite'))
  const authority = Authority.open(t.db('audit.sqlite'), {
    workspaceRoots: [workspace],
    protectedRoots: [dataRoot],
  })
  return { workspace, dataRoot, ledger, authority }
}

test('E0-1 (F4): 子会话/后台用量归属父任务，超限阻塞父任务并联动取消后台作业，终态安全跳过', async () => {
  const t = makeTmp('prts-e0-1-')
  const { workspace, dataRoot, ledger, authority } = setupCore(t)
  const emitter = new EventEmitter()
  const ctx = {
    on: (_name: string, _fn: (exec: unknown, next: () => unknown) => unknown) => () => {},
    get: () => ({
      create: async () => ({
        agent: { status: 'running', followup: () => {}, cancel: () => {} },
        dispose: async () => {},
      }),
    }),
  }

  let pool!: ReturnType<typeof createBackgroundActorPool>
  pool = createBackgroundActorPool({
    ctx,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    timeoutMs: 2_000,
  })

  const hooks = attachLedgerHooks({
    ctx,
    events: { on: (n, fn) => { emitter.on(n, fn); return () => emitter.off(n, fn) } },
    ledger,
    stepAllocator: createStepAllocator(ledger),
    authority,
    costPrice: { inputPerM: 0.27, outputPerM: 1.1, cacheReadPerM: 0.07, cacheWritePerM: 0 },
    resolveParentTaskId: (sid) => pool.taskIdForSession(sid),
    onBudgetExceeded: (taskId, snap) => {
      pool.cancelByTask(taskId, `budget exceeded: ${snap.blockedReason?.message ?? 'limit'}`)
    },
  })

  try {
    const draft = ledger.create(OWNER, {
      title: '预算测试',
      objective: 'obj',
      acceptance: { kind: 'owner-confirm' },
    })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.setBudget({ id: task.id, revision: task.revision }, { maxCostUsd: 0.001, maxRounds: 10, maxMs: 60_000 })

    const j1 = pool.submit({ taskId: task.id, prompt: 'job 1', parentSessionId: 'main-s' })
    const j2 = pool.submit({ taskId: task.id, prompt: 'job 2', parentSessionId: 'main-s' })
    await new Promise((r) => setTimeout(r, 30))

    emitter.emit('agent/inbox/claimed', { agent: { session: { id: j1.sessionId } } })
    emitter.emit('agent/assistant-stream', {
      agent: { session: { id: j1.sessionId } },
      frame: {
        type: 'chunk',
        chunk: { type: 'usage', usage: { inputTokens: 100_000, outputTokens: 10_000 } },
      },
    })
    emitter.emit('agent/turn-stopping', { agent: { session: { id: j1.sessionId } } })

    const blockedSnap = ledger.get(task.id)
    assert.equal(blockedSnap.phase, 'blocked')
    assert.equal(blockedSnap.blockedReason?.code, 'budget-exceeded')
    assert.ok(blockedSnap.usage.costUsd > 0.001)
    assert.equal(blockedSnap.usage.rounds, 1)

    const r1 = await pool.waitFor(j1.jobId)
    const r2 = await pool.waitFor(j2.jobId)
    assert.equal(r1.status, 'cancelled')
    assert.equal(r2.status, 'cancelled')

    // 父任务进入终态后，迟到的 subagent turn-stopping 不得抛错
    const unblocked = ledger.unblock(OWNER, { id: blockedSnap.id, revision: blockedSnap.revision })
    const cancelled = ledger.cancel(OWNER, { id: unblocked.id, revision: unblocked.revision })
    assert.equal(cancelled.phase, 'cancelled')
    assert.doesNotThrow(() => {
      emitter.emit('agent/turn-stopping', { agent: { session: { id: j2.sessionId } } })
    })
  } finally {
    hooks.dispose()
    await pool.dispose()
    t.cleanup(ledger, authority)
  }
})

test('E0-2 (A06): 崩溃重启后 queued/running 转为 interrupted 不重放，blocked 保留；owner/query background 可见', async () => {
  const t = makeTmp('prts-e0-2-')
  const { workspace, dataRoot, ledger, authority } = setupCore(t)
  const dbPath = join(dataRoot, 'exploration.sqlite')

  const draft = ledger.create(OWNER, { title: '持久恢复', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
  const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })

  const store1 = ExplorationStore.open(dbPath)
  let createCalls = 0
  const pool1 = createBackgroundActorPool({
    ctx: {
      get: () => ({
        create: async () => {
          createCalls += 1
          return {
            agent: { status: 'running', followup: () => {}, cancel: () => {} },
            dispose: async () => {},
          }
        },
      }),
    },
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    maxConcurrent: 1,
    timeoutMs: 250,
    store: store1,
  })

  const jRun = pool1.submit({ taskId: task.id, prompt: 'running job', parentSessionId: 'main-s', jobId: 'job-run' })
  const jQueue = pool1.submit({ taskId: task.id, prompt: 'queued job', parentSessionId: 'main-s', jobId: 'job-queue' })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(pool1.get(jRun.jobId)?.status, 'running')
  assert.equal(pool1.get(jQueue.jobId)?.status, 'queued')

  // 手动写入一个 blocked 持久化记录，模拟崩溃前已有挂起动作卡
  store1.upsertJob({
    jobId: 'job-blocked',
    taskId: task.id,
    parentSessionId: 'main-s',
    sessionId: 'subtask-job-blocked',
    workDir: join(workspace, '.prts-subtask', 'job-blocked'),
    prompt: 'blocked job',
    status: 'blocked',
    actionCardJson: JSON.stringify({
      cardId: 'card-1',
      taskId: task.id,
      sessionId: 'subtask-job-blocked',
      tool: 'web_fetch',
      capabilities: ['net:example.com'],
      reason: 'no active grant',
      phase: 'blocked',
      createdAtMs: Date.now(),
    }),
    createdAtMs: Date.now(),
    startedAtMs: Date.now(),
    finishedAtMs: Date.now(),
    updatedAtMs: Date.now(),
  })

  // 模拟进程突然崩溃：直接关库，不调用 pool1.dispose()
  store1.close()

  const store2 = ExplorationStore.open(dbPath)
  let replayCreateCalls = 0
  const pool2 = createBackgroundActorPool({
    ctx: {
      get: () => ({
        create: async () => {
          replayCreateCalls += 1
          return {
            agent: { status: 'idle', followup: () => {} },
            dispose: async () => {},
          }
        },
      }),
    },
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    store: store2,
  })

  try {
    assert.equal(createCalls, 1)
    assert.equal(replayCreateCalls, 0, '崩溃恢复绝不自动重放 interrupted/blocked 作业')
    assert.equal(pool2.get('job-run')?.status, 'interrupted')
    assert.equal(pool2.get('job-run')?.error, INTERRUPTED_BY_RESTART_MSG)
    assert.equal(pool2.get('job-queue')?.status, 'interrupted')
    assert.equal(pool2.get('job-blocked')?.status, 'blocked')
    assert.equal(pool2.get('job-blocked')?.actionCard?.tool, 'web_fetch')

    const query = createOwnerQuery({
      sessionsRoot: join(dataRoot, 'sessions'),
      currentSessionId: () => 'main-s',
      backgroundActors: pool2,
    })
    const res = await query({ type: 'query', id: 'q1', what: 'background' })
    assert.equal(res.ok, true)
    if (res.ok) {
      const data = res.data as { jobs: Array<{ jobId: string }>; hasActiveWork: boolean }
      assert.equal(data.jobs.length, 3)
      assert.equal(data.hasActiveWork, false)
    }
  } finally {
    await pool2.dispose()
    store2.close()
    t.cleanup(ledger, authority)
  }
})

test('E0-3 & E0-4 (F1 + F2 + bg.resume + bg.cancel): 挂起保留子会话身份，bg.resume 签发会话 grant 并走 agents.resume + 工具收窄', async () => {
  const t = makeTmp('prts-e0-3-')
  const { workspace, dataRoot, ledger, authority } = setupCore(t)
  const store = ExplorationStore.open(join(dataRoot, 'exploration.sqlite'))

  const draft = ledger.create(OWNER, { title: '恢复测试', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
  const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })

  const restrictedAllow: string[][] = []
  const seenEfforts: Array<string | undefined> = []
  const resumedSessionIds: string[] = []
  let pool!: ReturnType<typeof createBackgroundActorPool>

  const agents = {
    create: async (opts: {
      sessionId: string
      agentOptions?: { reasoningEffort?: string }
      setup?: (ctx: { get(n: string): unknown }) => void
    }) => {
      seenEfforts.push(opts.agentOptions?.reasoningEffort)
      opts.setup?.({
        get: (n: string) => n !== 'tools' ? undefined : {
          definitions: () => [{ name: 'read' }, { name: 'prts_task_create' }, { name: 'pwsh' }],
          restrict: (f: { allow: readonly string[] }) => { restrictedAllow.push([...f.allow]) },
        },
      })
      const agent = { status: 'running', followup: () => {}, cancel: () => {} }
      return { agent, dispose: async () => {} }
    },
    resume: async (opts: {
      resumeSessionId: string
      agentOptions?: { reasoningEffort?: string }
      setup?: (ctx: { get(n: string): unknown }) => void
    }) => {
      resumedSessionIds.push(opts.resumeSessionId)
      seenEfforts.push(opts.agentOptions?.reasoningEffort)
      opts.setup?.({
        get: (n: string) => n !== 'tools' ? undefined : {
          definitions: () => [{ name: 'read' }, { name: 'prts_task_create' }],
          restrict: (f: { allow: readonly string[] }) => { restrictedAllow.push([...f.allow]) },
        },
      })
      const agent = {
        status: 'running',
        followup: () => { agent.status = 'idle' },
        cancel: () => {},
      }
      return { agent, dispose: async () => {} }
    },
  }

  const prevEffort = process.env.PRTS_SUBTASK_EFFORT
  process.env.PRTS_SUBTASK_EFFORT = 'low'

  pool = createBackgroundActorPool({
    ctx: { get: (n) => n === 'agents' ? agents : undefined },
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    store,
    timeoutMs: 2_000,
    allowedTools: ['read', 'pwsh'],
  })

  try {
    const job = pool.submit({ taskId: task.id, prompt: 'fetch remote', parentSessionId: 'main-s', jobId: 'job-net' })
    await new Promise((r) => setTimeout(r, 30))

    assert.deepEqual(restrictedAllow[0], ['read', 'pwsh'])
    assert.equal(seenEfforts[0], 'low')

    const handled = pool.handleUnauthorized({
      sessionId: job.sessionId,
      callId: 'c-net',
      tool: 'web_fetch',
      capabilities: ['net:api.example.com'],
      reason: 'no grant',
      decisionKind: 'ask',
    })
    assert.equal(handled, true)

    const blockedJob = await pool.waitFor(job.jobId)
    assert.equal(blockedJob.status, 'blocked')
    // F1 关键验证：blocked 期间必须保留子会话身份，不可 releaseSession
    assert.equal(authority.hasSessionScope(job.sessionId), true)
    assert.equal(ledger.get(task.id).phase, 'blocked')

    const mutate = createOwnerMutate({
      ledger,
      authority,
      backgroundActors: pool,
      currentSessionId: () => 'main-s',
    })
    const res = await mutate({
      type: 'owner/mutate',
      id: 'm1',
      op: 'bg.resume',
      args: { jobId: job.jobId, approveActionCard: true },
    })
    assert.equal(res.ok, true)

    const doneJob = await pool.waitFor(job.jobId)
    assert.equal(doneJob.status, 'completed')
    assert.deepEqual(resumedSessionIds, [job.sessionId])
    assert.equal(ledger.get(task.id).phase, 'active')
    // 授予必须是会话级（非全局）
    const netGrant = authority.activeGrants().find((g) => g.capability === 'net:api.example.com')
    assert.equal(netGrant?.sessionId, job.sessionId)
    // 终态后才释放会话身份
    assert.equal(authority.hasSessionScope(job.sessionId), false)

    // 再测 bg.cancel 取消 parked blocked 作业同样释放会话身份
    const job2 = pool.submit({ taskId: task.id, prompt: 'to cancel', parentSessionId: 'main-s', jobId: 'job-c2' })
    await new Promise((r) => setTimeout(r, 30))
    pool.handleUnauthorized({
      sessionId: job2.sessionId,
      callId: 'c-net-2',
      tool: 'web_fetch',
      capabilities: ['net:b.example.com'],
      reason: 'no grant',
      decisionKind: 'ask',
    })
    await pool.waitFor(job2.jobId)
    assert.equal(authority.hasSessionScope(job2.sessionId), true)

    const cancelRes = await mutate({
      type: 'owner/mutate',
      id: 'm2',
      op: 'bg.cancel',
      args: { jobId: job2.jobId },
    })
    assert.equal(cancelRes.ok, true)
    assert.equal(pool.get(job2.jobId)?.status, 'cancelled')
    assert.equal(authority.hasSessionScope(job2.sessionId), false)
  } finally {
    if (prevEffort === undefined) delete process.env.PRTS_SUBTASK_EFFORT
    else process.env.PRTS_SUBTASK_EFFORT = prevEffort
    await pool.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('E0-5 (F7): ClosureSentinel cache-hit-drop 隔离 subtask-* 冷启动', () => {
  const mk = (sessionId: string, cacheReadTokens: number, ts: number) => ({
    sessionId,
    turn: 1,
    step: 1,
    injected: 1,
    hitIds: [] as string[],
    kinds: { fact: 1 },
    usedChars: 100,
    limit: 200,
    outcome: 'injected' as const,
    recordedAtMs: ts,
    chain: 'assembly',
    cacheReadTokens,
    tierTokens: { tier0: 400, tier1: 300, tier2: 300, tier3: 0 },
  })
  // injectionRecords 按倒序传入（最新在前）
  const withSubtasks = [
    mk('subtask-4', 0, 8),
    mk('subtask-3', 0, 7),
    mk('subtask-2', 0, 6),
    mk('subtask-1', 0, 5),
    mk('main-1', 800, 4),
    mk('main-1', 800, 3),
    mk('main-1', 800, 2),
    mk('main-1', 800, 1),
  ]
  const report1 = evaluateClosureHealth({ injectionRecords: () => withSubtasks })
  assert.equal(report1.alerts.some((a) => a.metric === 'cache-hit-drop'), false)

  const primaryDrop = [
    mk('main-1', 0, 8),
    mk('main-1', 0, 7),
    mk('main-1', 0, 6),
    mk('main-1', 0, 5),
    mk('main-1', 800, 4),
    mk('main-1', 800, 3),
    mk('main-1', 800, 2),
    mk('main-1', 800, 1),
  ]
  const report2 = evaluateClosureHealth({ injectionRecords: () => primaryDrop })
  assert.equal(report2.alerts.some((a) => a.metric === 'cache-hit-drop'), true)
})

test('E0-6: EvolutionScheduler 后台让路 (workDeferred) 与 ToolLoopGuard 后台止损', async () => {
  const t = makeTmp('prts-e0-6-')
  const { workspace, dataRoot, ledger, authority } = setupCore(t)
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  const episodes = EpisodeStore.open(t.db('ep.sqlite'))

  let activeBg = true
  const sched = attachEvolutionScheduler({
    metaAssets: graph,
    episodes,
    hasActiveBackgroundWork: () => activeBg,
    idleMs: 60_000,
  })

  const emitter = new EventEmitter()
  const noopCtx = {
    on: (_name: string, _fn: (exec: unknown, next: () => unknown) => unknown) => () => {},
    get: () => ({
      create: async () => ({
        agent: { status: 'running', followup: () => {}, cancel: () => {} },
        dispose: async () => {},
      }),
    }),
  }
  const pool = createBackgroundActorPool({
    ctx: noopCtx,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    timeoutMs: 2_000,
  })
  const hooks = attachLedgerHooks({
    ctx: noopCtx,
    events: { on: (n, fn) => { emitter.on(n, fn); return () => emitter.off(n, fn) } },
    ledger,
    stepAllocator: createStepAllocator(ledger),
    authority,
    costPrice: priceFromEnv({}),
    onLoopSuspected: (ev) => { pool.handleLoopSuspected(ev) },
  })

  try {
    await sched.runOnce()
    assert.equal(sched.stats().workDeferred, 1)
    assert.equal(sched.stats().runs, 0)

    activeBg = false
    await sched.runOnce()
    assert.equal(sched.stats().runs, 1)

    const draft = ledger.create(OWNER, { title: '循环止损', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const job = pool.submit({ taskId: task.id, prompt: 'loop', parentSessionId: 'main-s', jobId: 'job-loop' })
    await new Promise((r) => setTimeout(r, 30))

    for (let i = 0; i < 5; i++) {
      emitter.emit('tools/result', {
        callId: `c-${i}`,
        name: 'read',
        arguments: { file_path: 'same.txt' },
        agent: { session: { id: job.sessionId } },
      }, { isError: false })
    }
    const stopped = await pool.waitFor(job.jobId)
    assert.equal(stopped.status, 'failed')
    assert.match(stopped.error ?? '', /tool loop suspected/i)

    // 主会话触发相同次数不得影响后台池
    assert.equal(pool.handleLoopSuspected({
      kind: 'tool.loop.suspected',
      sessionId: 'main-s',
      tool: 'read',
      count: 5,
      fingerprint: 'fp',
    }), false)
  } finally {
    hooks.dispose()
    await pool.dispose()
    await sched.dispose()
    t.cleanup(graph, episodes, ledger, authority)
  }
})

test('E0-7: exploration.sqlite 纳入归档导出/导入与加密备份/恢复', () => {
  const t = makeTmp('prts-e0-7-')
  const dataRoot = join(t.dir, 'data')
  const archiveDir = join(t.dir, 'archive')
  const restoredDataRoot = join(t.dir, 'restored-data')
  const backupRoot = join(t.dir, 'backup')
  const restoredBackupRoot = join(t.dir, 'restored-backup')
  mkdirSync(dataRoot, { recursive: true })

  // 最小完整归档需要 memory.sqlite 与 core.sqlite，再加 exploration.sqlite
  const ledger = Ledger.open(join(dataRoot, 'core.sqlite'))
  ledger.close()
  const store = ExplorationStore.open(join(dataRoot, 'exploration.sqlite'))
  store.upsertJob({
    jobId: 'job-arch-1',
    taskId: 'T-001' as never,
    parentSessionId: 'main-s',
    sessionId: 'subtask-job-arch-1',
    workDir: join(t.dir, 'ws', '.prts-subtask', 'job-arch-1'),
    prompt: 'archive me',
    status: 'completed',
    summary: 'done',
    createdAtMs: 100,
    startedAtMs: 101,
    finishedAtMs: 102,
    updatedAtMs: 102,
  })
  store.close()

  const exp = exportArchive({ dataRoot, outDir: archiveDir })
  assert.equal(exp.counts.bg_jobs, 1)
  assert.ok(exp.sha256['exploration.sqlite'])

  const imp = importArchive({ archiveDir, dataRoot: restoredDataRoot })
  assert.equal(imp.counts.bg_jobs, 1)
  const reopened = ExplorationStore.open(join(restoredDataRoot, 'exploration.sqlite'))
  assert.equal(reopened.getJob('job-arch-1')?.summary, 'done')
  reopened.close()

  const snap = createEncryptedBackup({
    dataRoot,
    backupRoot,
    passphrase: 'test-passphrase-e0',
  })
  assert.ok(snap.manifest.files['exploration.sqlite'])
  restoreEncryptedBackup({
    backupRoot,
    snapshotId: snap.snapshotId,
    targetDataRoot: restoredBackupRoot,
    passphrase: 'test-passphrase-e0',
  })
  const reopenedBak = ExplorationStore.open(join(restoredBackupRoot, 'exploration.sqlite'))
  assert.equal(reopenedBak.getJob('job-arch-1')?.prompt, 'archive me')
  reopenedBak.close()

  t.cleanup()
})
