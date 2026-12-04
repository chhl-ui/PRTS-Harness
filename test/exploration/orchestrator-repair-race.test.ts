/**
 * Phase 2 · 宿主托管自纠闭环 (autoRepairRounds) 与竞速探索 (strategy='race') 回归（OR1–OR2）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Authority } from '../../src/authority/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import {
  adjudicateExplorationRun,
  createExplorationBlackboard,
  createExplorationRunner,
  ExplorationStore,
} from '../../src/exploration/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

test('OR1 adjudicateExplorationRun autoRepairRounds=1：初验 FAIL -> 定向修复 -> 复验 PASS', async () => {
  const t = makeTmp('prts-or-1-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })

  const authority = Authority.open(t.db('audit.sqlite'), { workspaceRoots: [ws], protectedRoots: [] })
  const ledger = Ledger.open(t.db('core.sqlite'))
  const store = ExplorationStore.open(t.db('exploration.sqlite'))
  const blackboard = createExplorationBlackboard({ store, authority })

  try {
    const task = ledger.create(OWNER, { title: 't', objective: 'o', acceptance: { kind: 'owner-confirm' }, budget: { maxCostUsd: 5 } })
    ledger.activate(OWNER, { id: task.id, revision: task.revision })
    ledger.bindSession(OWNER, { id: task.id, revision: task.revision + 1 }, 'primary-1')

    const bDir = join(ws, '.prts-subtask', 'exp-or1-b1')
    mkdirSync(bDir, { recursive: true })
    const artPath = join(bDir, 'result.json')
    writeFileSync(artPath, JSON.stringify({ value: 1 }), 'utf8')

    const nowMs = Date.now()
    store.upsertRun({
      runId: 'exp-or1',
      taskId: task.id,
      parentSessionId: 'primary-1',
      goal: 'solve x',
      phase: 'deep',
      budget: { maxBranches: 2, maxConcurrent: 1, maxRoundsPerBranch: 5, maxTotalCostUsd: 5, maxWallMs: 120_000 },
      spentUsd: 0,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    })
    store.upsertBranch({
      branchId: 'b1',
      runId: 'exp-or1',
      role: 'deep',
      sessionId: 'subtask-exp-or1-b1',
      workDir: bDir,
      angle: 'newton',
      falsificationCriterion: 'error > 1e-6',
      prompt: 'solve x',
      status: 'completed',
      createdAtMs: nowMs,
      startedAtMs: nowMs,
      finishedAtMs: nowMs + 1000,
      updatedAtMs: nowMs + 1000,
    })

    let verifyCalls = 0
    let repairCalls = 0
    const matrix = await adjudicateExplorationRun(
      {
        ctx: { get: () => undefined },
        store,
        blackboard,
        authority,
        ledger,
        workspace: ws,
        dataRoot: t.dir,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        verifyFn: async () => {
          verifyCalls += 1
          if (verifyCalls === 1) {
            return {
              sessionId: 'subtask-v1',
              workDir: bDir,
              verdict: 'fail',
              summary: 'VERDICT: FAIL\nExpected value=2, got 1',
              brief: 'b',
              evidenceCount: 0,
              reproVerified: false,
            }
          }
          return {
            sessionId: 'subtask-v2',
            workDir: bDir,
            verdict: 'pass',
            summary: 'VERDICT: PASS\nvalue=2 verified',
            brief: 'b',
            evidenceCount: 0,
            reproVerified: false,
          }
        },
        repairBranch: async (_runId, branchId, feedback) => {
          repairCalls += 1
          assert.equal(branchId, 'b1')
          assert.match(feedback, /Expected value=2/)
          writeFileSync(artPath, JSON.stringify({ value: 2 }), 'utf8')
          return { ok: true, summary: 'fixed value=2', artifactPaths: [artPath] }
        },
      },
      {
        runId: 'exp-or1',
        problemSpec: 'value must equal 2',
        candidates: [{ branchId: 'b1', artifactPaths: [artPath] }],
        autoRepairRounds: 1,
      },
    )

    assert.equal(repairCalls, 1)
    assert.equal(verifyCalls, 2)
    assert.equal(matrix.repairAttempted, true)
    assert.equal(matrix.recommendedBranchId, 'b1')
    assert.equal(matrix.rows[0]?.cleanRoomVerdict, 'pass')
  } finally {
    t.cleanup(store, ledger, authority.auditLog)
  }
})

test('OR2 strategy=race：首条 deep 分支完成且交付有效候选后自动剪枝仍在跑的兄弟分支', async () => {
  const t = makeTmp('prts-or-2-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })

  const authority = Authority.open(t.db('audit.sqlite'), { workspaceRoots: [ws], protectedRoots: [] })
  const ledger = Ledger.open(t.db('core.sqlite'))
  const store = ExplorationStore.open(t.db('exploration.sqlite'))
  const blackboard = createExplorationBlackboard({ store, authority })

  const task = ledger.create(OWNER, { title: 't', objective: 'o', acceptance: { kind: 'owner-confirm' }, budget: { maxCostUsd: 5 } })
  ledger.activate(OWNER, { id: task.id, revision: task.revision })
  ledger.bindSession(OWNER, { id: task.id, revision: task.revision + 1 }, 'primary-1')

  let idx = 0
  const agents = {
    async create(opts: any) {
      const myIdx = idx++
      let st: 'idle' | 'running' = 'running'
      if (myIdx === 0) {
        const outFile = join(opts.meta.cwd, 'ans.json')
        writeFileSync(outFile, '{"ok":true}', 'utf8')
        blackboard.post({
          runId: 'exp-race-1',
          branchId: 'fast',
          sessionId: opts.sessionId,
          kind: 'artifact_candidate',
          title: 'fast candidate',
          content: 'done fast',
          evidenceRefs: [outFile],
        })
        setTimeout(() => { st = 'idle' }, 20)
      }
      return {
        agent: {
          get status() { return st },
          followup() {},
          cancel() { st = 'idle' },
        },
        async dispose() {},
      }
    },
  }

  const runner = createExplorationRunner({
    ctx: { get: (n: string) => (n === 'agents' ? agents : undefined) },
    store,
    blackboard,
    authority,
    ledger,
    workspace: ws,
    dataRoot: t.dir,
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    summaryWaitMs: 50,
  })

  try {
    runner.startRun({
      runId: 'exp-race-1',
      taskId: task.id,
      parentSessionId: 'primary-1',
      goal: 'race test',
      strategy: 'race',
      budget: { maxConcurrent: 2, maxWallMs: 10_000, branchTimeoutMs: 5_000 },
      branches: [
        { branchId: 'fast', role: 'deep', angle: 'a1', falsificationCriterion: 'f1', prompt: 'p1' },
        { branchId: 'slow', role: 'deep', angle: 'a2', falsificationCriterion: 'f2', prompt: 'p2' },
      ],
    })
    const snap = await runner.waitForRun('exp-race-1', { timeoutMs: 4_000 })
    const fast = snap.branches.find((b) => b.branchId === 'fast')
    const slow = snap.branches.find((b) => b.branchId === 'slow')
    assert.equal(fast?.status, 'completed')
    assert.equal(slow?.status, 'pruned')
    assert.match(slow?.errorCode ?? '', /^race-winner-settled:fast/)
  } finally {
    await runner.dispose()
    t.cleanup(store, ledger, authority.auditLog)
  }
})
