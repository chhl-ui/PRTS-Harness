/**
 * Stage E2/E3 · Scout 工作区盲区修复、contextFiles 路径域收敛与 A/B 逐条报错遥测 TDD 测试。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { Authority, cap } from '../../src/authority/index.ts'
import { summarizeArmOutcome } from '../../src/bench/exploration-ab-runner.ts'
import { collectExplorationBranchTelemetry } from '../../src/bench/task-e2e-runner.ts'
import {
  createExplorationBlackboard,
  createExplorationRunner,
  ExplorationStore,
} from '../../src/exploration/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function setupBase(t: ReturnType<typeof makeTmp>) {
  const workspace = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(join(workspace, 'data'), { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  writeFileSync(join(workspace, 'data', 'input.json'), '{"ok":true}\n', 'utf8')
  const ledger = Ledger.open(t.db('core.sqlite'))
  const authority = Authority.open(t.db('audit.sqlite'), {
    workspaceRoots: [workspace],
    protectedRoots: [dataRoot],
  })
  const store = ExplorationStore.open(join(dataRoot, 'exploration.sqlite'))
  const blackboard = createExplorationBlackboard({ store, authority })
  return { workspace, dataRoot, ledger, authority, store, blackboard }
}

test('T1: Scout 提示包含真实主工作区与已解析绝对 contextFiles，且拒绝越界/受保护路径', async () => {
  const t = makeTmp('prts-scout-prompt-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const promptsBySession = new Map<string, string>()

  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async (opts: { sessionId: string; meta?: { cwd?: string } }) => ({
          agent: {
            status: 'idle',
            followup: (m: { content?: Array<{ type?: string; text?: string }> }) => {
              const text = (m.content ?? []).map((b) => b.text ?? '').join('')
              promptsBySession.set(opts.sessionId, text)
            },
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
    timeoutMs: 2_000,
    summaryWaitMs: 0,
  })

  try {
    authority.registerPrimarySession('lead-t1')
    const draft = ledger.create(OWNER, { title: 'Scout path check', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-t1')

    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-t1',
      goal: 'inspect data/input.json',
      phase: 'scout',
      branches: [
        {
          branchId: 'b1',
          role: 'scout',
          angle: 'axis-a',
          falsificationCriterion: 'missing key',
          prompt: 'read data/input.json',
          contextFiles: ['data/input.json'],
        },
      ],
    })
    await runner.waitForRun(run.runId)

    const b1Prompt = promptsBySession.get(branches[0]!.sessionId) ?? ''
    const realWs = realpathSync(workspace)
    const realInput = realpathSync(join(workspace, 'data', 'input.json'))
    assert.ok(b1Prompt.includes(`主工作区(只读参考): ${realWs}`), `expected real workspace in prompt, got:\n${b1Prompt}`)
    assert.ok(b1Prompt.includes(realInput), `expected resolved contextFile path in prompt, got:\n${b1Prompt}`)

    // 越界路径与受保护数据根必须被同步拒绝
    assert.throws(() => runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-t1',
      goal: 'escape check',
      branches: [
        {
          branchId: 'b-esc',
          role: 'scout',
          angle: 'axis-escape',
          falsificationCriterion: 'f',
          prompt: 'p',
          contextFiles: ['../outside.txt'],
        },
      ],
    }), /必须位于工作区内|escapes workspace|outside workspace|contextFiles/i)

    assert.throws(() => runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-t1',
      goal: 'protected check',
      branches: [
        {
          branchId: 'b-prot',
          role: 'scout',
          angle: 'axis-prot',
          falsificationCriterion: 'f',
          prompt: 'p',
          contextFiles: [join(dataRoot, 'secret.txt')],
        },
      ],
    }), /受保护|protected|必须位于工作区内/i)
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('T2: Scout cwd 设为 workspace（Deep 仍为 workDir），且 Authority 仍硬拒绝 Scout 写主工作区 (W2)', async () => {
  const t = makeTmp('prts-scout-cwd-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const cwdBySession = new Map<string, string>()
  let writeDeniedInWorkspace: string | undefined
  let readDeniedInWorkspace: string | undefined

  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async (opts: { sessionId: string; meta?: { cwd?: string } }) => {
          cwdBySession.set(opts.sessionId, opts.meta?.cwd ?? '')
          return {
            agent: {
              status: 'idle',
              followup: () => {
                if (opts.sessionId.includes('scout-b1')) {
                  readDeniedInWorkspace = authority.guard({
                    sessionId: opts.sessionId,
                    callId: 'c-read',
                    tool: 'read',
                    capabilities: [cap.fsRead(join(workspace, 'data', 'input.json'))],
                  })
                  writeDeniedInWorkspace = authority.guard({
                    sessionId: opts.sessionId,
                    callId: 'c-write',
                    tool: 'write',
                    capabilities: [cap.fsWrite(join(workspace, 'evil.txt'))],
                  })
                }
              },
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
    timeoutMs: 2_000,
    summaryWaitMs: 0,
  })

  try {
    authority.registerPrimarySession('lead-t2')
    const draft = ledger.create(OWNER, { title: 'Scout vs Deep cwd', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-t2')

    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-t2',
      goal: 'check cwds',
      branches: [
        { branchId: 'scout-b1', role: 'scout', angle: 'scout-axis', falsificationCriterion: 'f', prompt: 'read' },
        { branchId: 'deep-b2', role: 'deep', angle: 'deep-axis', falsificationCriterion: 'f', prompt: 'write' },
      ],
      budget: { maxConcurrent: 2 },
    })
    await runner.waitForRun(run.runId)

    const scoutBranch = branches.find((b) => b.branchId === 'scout-b1')!
    const deepBranch = branches.find((b) => b.branchId === 'deep-b2')!
    assert.equal(cwdBySession.get(scoutBranch.sessionId), workspace, 'Scout cwd 必须指向主工作区以便相对路径只读')
    assert.equal(cwdBySession.get(deepBranch.sessionId), deepBranch.workDir, 'Deep cwd 必须保持隔离 workDir')
    assert.equal(readDeniedInWorkspace, undefined, 'Scout 应被允许只读工作区文件')
    assert.ok(typeof writeDeniedInWorkspace === 'string' && writeDeniedInWorkspace.includes('denied'), 'W2 不变量：Scout 写工作区必须被 Authority 硬拒绝')
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('T3: summarizeArmOutcome 保留 errorByTool 与带 sessionId 的 errorSamples（上限 20 条）', () => {
  const toolCalls = Array.from({ length: 24 }, (_, idx) => ({
    seq: idx + 1,
    name: idx % 3 === 0 ? 'prts_board_post' : 'read',
    sessionId: idx < 10 ? 'subtask-exp-1-b1' : 'lead-parent',
    isError: idx !== 0, // 23 个报错，1 个成功
    durationMs: 12,
    ...(idx === 0 ? {} : { errorSnippet: `err-${idx + 1}: ENOENT` }),
  }))

  const summary = summarizeArmOutcome({
    passed: false,
    failedChecks: [{ id: 'artifact:out/res.json' }],
    telemetry: {
      wallMs: 1234,
      costUsd: 0,
      inputTokens: 100,
      outputTokens: 50,
      totalToolCalls: toolCalls.length,
      errorToolCalls: 23,
      outsideApprovalsRequested: 0,
      toolDeniedCount: 0,
      toolCalls,
    },
  })

  assert.deepEqual(summary.errorByTool, {
    read: 16,
    prts_board_post: 7,
  })
  assert.ok(Array.isArray(summary.errorSamples))
  assert.equal(summary.errorSamples.length, 20, 'errorSamples 最多保留 20 条')
  assert.deepEqual(summary.errorSamples[0], {
    seq: 2,
    name: 'read',
    sessionId: 'subtask-exp-1-b1',
    errorSnippet: 'err-2: ENOENT',
  })
})

test('T4: summarizeArmOutcome 保留探索分支生效预算、时间戳与 queue/resource/setup/execution 计时', () => {
  const explorationBranches = [
    {
      runId: 'exp-1',
      branchId: 'b1',
      role: 'scout',
      status: 'completed',
      createdAtMs: 1_000,
      startedAtMs: 1_130,
      finishedAtMs: 2_050,
      errorCode: 'wall-clock-exceeded',
      budget: {
        maxBranches: 4,
        maxConcurrent: 2,
        maxRoundsPerBranch: 6,
        maxTotalCostUsd: 0.5,
        maxWallMs: 300_000,
      },
      queueWaitMs: 3,
      resourceWaitMs: 120,
      setupMs: 8,
      executionMs: 900,
    },
  ]
  const collected = collectExplorationBranchTelemetry({
    listRuns: () => [{ runId: 'exp-1' }],
    getRunStatus: (runId: string) => runId === 'exp-1'
      ? {
        run: {
          budget: {
            maxBranches: 4,
            maxConcurrent: 2,
            maxRoundsPerBranch: 6,
            maxTotalCostUsd: 0.5,
            maxWallMs: 300_000,
          },
        },
        branches: [
          {
            branchId: 'b1',
            role: 'scout',
            status: 'completed',
            createdAtMs: 1_000,
            startedAtMs: 1_130,
            finishedAtMs: 2_050,
            errorCode: 'wall-clock-exceeded',
            queueWaitMs: 3,
            resourceWaitMs: 120,
            setupMs: 8,
            executionMs: 900,
          },
        ],
      }
      : undefined,
  })
  assert.deepEqual(collected, explorationBranches)

  const summary = summarizeArmOutcome({
    passed: true,
    failedChecks: [],
    telemetry: {
      wallMs: 1500,
      costUsd: 0,
      inputTokens: 10,
      outputTokens: 5,
      totalToolCalls: 1,
      errorToolCalls: 0,
      outsideApprovalsRequested: 0,
      toolDeniedCount: 0,
      toolCalls: [],
      explorationBranches,
    },
  })
  assert.deepEqual(summary.explorationBranches, explorationBranches)
})

test('T5: summarizeArmOutcome 保留 GPU 互斥启用状态与后台槽位；T6/T7: 保留失败 detail 与黑板摘要', () => {
  const summary = summarizeArmOutcome({
    passed: true,
    failedChecks: [],
    telemetry: {
      wallMs: 100,
      costUsd: 0,
      inputTokens: 1,
      outputTokens: 1,
      totalToolCalls: 0,
      errorToolCalls: 0,
      outsideApprovalsRequested: 0,
      toolDeniedCount: 0,
      toolCalls: [],
      gpuMutexEnabled: true,
      gpuBackgroundSlots: 2,
    },
  })
  assert.equal(summary.gpuMutexEnabled, true)
  assert.equal(summary.gpuBackgroundSlots, 2)
})


test('T6: collectExplorationBranchTelemetry 按 branch sessionId 汇总 turn/tool/token 与黑板进度', () => {
  const branch = {
    branchId: 'b1', runId: 'r1', role: 'scout', sessionId: 'subtask-exp-r1-b1', workDir: 'w',
    angle: 'a', falsificationCriterion: 'f', prompt: 'p', status: 'failed', errorCode: 'branch-timeout',
    createdAtMs: 100, startedAtMs: 110, finishedAtMs: 200, updatedAtMs: 200,
  }
  const run = {
    runId: 'r1', taskId: 'T', parentSessionId: 'parent', goal: 'g', phase: 'scout',
    budget: { maxBranches: 2, maxConcurrent: 2, maxRoundsPerBranch: 3, maxTotalCostUsd: 0.4, maxWallMs: 180000, branchTimeoutMs: 60000 },
    spentUsd: 0, createdAtMs: 90, updatedAtMs: 200,
  }
  const source = {
    listRuns: () => [run],
    getRunStatus: () => ({ run, branches: [branch], boardCount: 0 }),
  }
  const rows = collectExplorationBranchTelemetry(source as any, {
    toolCalls: [
      { seq: 1, name: 'read', sessionId: branch.sessionId, isError: false, durationMs: 3, atMs: 120 },
      { seq: 2, name: 'prts_board_post', sessionId: branch.sessionId, isError: true, durationMs: 2, atMs: 130 },
      { seq: 3, name: 'read', sessionId: 'other', isError: false, durationMs: 2, atMs: 131 },
    ] as any,
    usageBySession: new Map([[branch.sessionId, { turnCount: 3, inputTokens: 1000, outputTokens: 200 }]]) as any,
  })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].turnCount, 3)
  assert.equal(rows[0].inputTokens, 1000)
  assert.equal(rows[0].outputTokens, 200)
  assert.equal(rows[0].toolCallCount, 2)
  assert.equal(rows[0].toolErrorCount, 1)
  assert.equal(rows[0].boardPostAttempts, 1)
  assert.equal(rows[0].boardPostSuccesses, 0)
  assert.equal(rows[0].lastBoardPostAtMs, undefined)
  assert.equal(rows[0].noBlackboardProgress, true)
})


test('T6: summarizeArmOutcome 保留失败检查 detail，支撑父会话失败归因', () => {
  const summary = summarizeArmOutcome({
    passed: false,
    telemetry: { wallMs: 1, toolCalls: [] },
    failedChecks: [
      { id: 'json:out/tmm_selection.json:results.M1', detail: 'results.M1=0.75' },
      { id: 'json:out/tmm_selection.json:results.M2', detail: 'results.M2=0.94' },
    ],
  })
  assert.deepEqual(summary.failedCheckIds, [
    'json:out/tmm_selection.json:results.M1',
    'json:out/tmm_selection.json:results.M2',
  ])
  assert.deepEqual(summary.failedCheckDetails, [
    { id: 'json:out/tmm_selection.json:results.M1', detail: 'results.M1=0.75' },
    { id: 'json:out/tmm_selection.json:results.M2', detail: 'results.M2=0.94' },
  ])
})


test('T7: collectExplorationBranchTelemetry 嵌入分支黑板条目摘要，报告可脱离临时 dataRoot 复盘', () => {
  const runner = {
    listRuns: () => [{ runId: 'run-bb' }],
    getRunStatus: () => ({
      run: { budget: { maxBranches: 1, maxConcurrent: 1, maxRoundsPerBranch: 3, maxTotalCostUsd: 0, maxWallMs: 1000 } },
      branches: [{ branchId: 'b-bb', sessionId: 's-bb', role: 'scout', status: 'pruned' }],
    }),
  }
  const store = {
    listBoardEntries: (runId: string) => runId === 'run-bb' ? [
      {
        entryId: 'bb-1', runId, branchId: 'b-bb', kind: 'dead_end', title: '分支侦查截止',
        content: '已核实: M3 最高', evidenceRefs: ['scratch/note.txt'], sourceTrust: 'local', createdAtMs: 123,
      },
      {
        entryId: 'bb-2', runId, branchId: 'other', kind: 'finding', title: '其他',
        content: 'other', evidenceRefs: [], sourceTrust: 'local', createdAtMs: 124,
      },
    ] : [],
  }
  const rows = collectExplorationBranchTelemetry(runner as any, { boardEntryStore: store as any })
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0]?.boardEntries, [
    {
      entryId: 'bb-1', kind: 'dead_end', title: '分支侦查截止', content: '已核实: M3 最高',
      evidenceRefs: ['scratch/note.txt'], sourceTrust: 'local', createdAtMs: 123,
    },
  ])
})


test('T8: collectExplorationBranchTelemetry 捕获工作区内 evidenceRefs 产物快照，越界引用不读本仓外文件', () => {
  const t = makeTmp('prts-branch-evidence-artifacts-')
  const workspace = join(t.dir, 'ws')
  const branchDir = join(workspace, '.prts-subtask', 'exp-run-ev-b-ev')
  mkdirSync(branchDir, { recursive: true })
  writeFileSync(join(branchDir, 'calc.py'), 'print("ok")\n', 'utf8')
  writeFileSync(join(branchDir, 'result.json'), '{"M3":0.9941848263214289}\n', 'utf8')
  const outsidePath = join(t.dir, 'outside.txt')
  writeFileSync(outsidePath, 'do not capture\n', 'utf8')

  const runner = {
    listRuns: () => [{ runId: 'run-ev' }],
    getRunStatus: () => ({
      run: { budget: { maxBranches: 1, maxConcurrent: 1, maxRoundsPerBranch: 3, maxTotalCostUsd: 0, maxWallMs: 1000 } },
      branches: [{ branchId: 'b-ev', sessionId: 's-ev', role: 'deep', status: 'completed', workDir: branchDir }],
    }),
  }
  const store = {
    listBoardEntries: (runId: string) => runId === 'run-ev' ? [
      {
        entryId: 'bb-ev', runId, branchId: 'b-ev', kind: 'artifact_candidate', title: 'TMM 计算产物',
        content: '已执行 python，结果见产物', evidenceRefs: ['result.json', outsidePath], sourceTrust: 'local', createdAtMs: 123,
      },
    ] : [],
  }
  const rows = collectExplorationBranchTelemetry(runner as any, {
    boardEntryStore: store as any,
    workspace,
  } as any)
  const artifacts = rows[0]?.boardEntries?.[0]?.evidenceArtifacts
  assert.equal(artifacts?.length, 2)
  assert.equal(artifacts?.[0]?.status, 'captured')
  assert.equal(artifacts?.[0]?.path?.replaceAll(String.fromCharCode(92), '/').endsWith('result.json'), true)
  assert.equal(artifacts?.[0]?.sha256, createHash('sha256').update('{"M3":0.9941848263214289}\n', 'utf8').digest('hex'))
  assert.match(artifacts?.[0]?.textSnippet ?? '', /0\.9941848263214289/)
  assert.equal(artifacts?.[1]?.status, 'outside-workspace')
  assert.equal(artifacts?.[1]?.textSnippet, undefined)
  t.cleanup()
})


test('T9: collectExplorationBranchTelemetry 捕获 deep 分支 workdir 小型产物清单，即使黑板未写成功也可复盘', () => {
  const t = makeTmp('prts-branch-workdir-artifacts-')
  const workspace = join(t.dir, 'ws')
  const branchDir = join(workspace, '.prts-subtask', 'exp-run-wd-b-wd')
  mkdirSync(branchDir, { recursive: true })
  writeFileSync(join(branchDir, 'tmm_calc.py'), 'print("calc")\n', 'utf8')
  writeFileSync(join(branchDir, 'tmm_result.json'), '{"M3":0.9941848263214289}\n', 'utf8')
  mkdirSync(join(branchDir, '.git'), { recursive: true })
  writeFileSync(join(branchDir, '.git', 'ignored.txt'), 'skip\n', 'utf8')

  const runner = {
    listRuns: () => [{ runId: 'run-wd' }],
    getRunStatus: () => ({
      run: { budget: { maxBranches: 1, maxConcurrent: 1, maxRoundsPerBranch: 3, maxTotalCostUsd: 0, maxWallMs: 1000 } },
      branches: [{ branchId: 'b-wd', sessionId: 's-wd', role: 'deep', status: 'failed', workDir: branchDir }],
    }),
  }
  const rows = collectExplorationBranchTelemetry(runner as any, { workspace } as any)
  const artifacts = rows[0]?.workdirArtifacts
  assert.equal(artifacts?.length, 2)
  assert.deepEqual(artifacts?.map((a) => a.ref).sort(), ['tmm_calc.py', 'tmm_result.json'])
  const result = artifacts?.find((a) => a.ref === 'tmm_result.json')
  assert.equal(result?.status, 'captured')
  assert.match(result?.textSnippet ?? '', /0\.9941848263214289/)
  t.cleanup()
})

test('T10: summarizeArmOutcome 保留有界工具时间线与参数摘要，支撑父/分支行为归因', () => {
  const summary = summarizeArmOutcome({
    passed: true,
    telemetry: {
      wallMs: 1,
      totalToolCalls: 3,
      toolCalls: [
        { seq: 1, name: 'prts_explore_start', sessionId: 'parent', isError: false, durationMs: 10, atMs: 100, argumentSnippet: '{"wait":true}' },
        { seq: 2, name: 'pwsh', sessionId: 'subtask-b1', isError: false, durationMs: 20, atMs: 110, argumentSnippet: '{"command":"python tmm.py"}' },
        { seq: 3, name: 'write', sessionId: 'parent', isError: false, durationMs: 5, atMs: 120, argumentSnippet: '{"path":"out/tmm_selection.json"}' },
      ],
    },
    failedChecks: [],
  })
  assert.deepEqual(summary.toolCallTimeline, [
    { seq: 1, name: 'prts_explore_start', sessionId: 'parent', isError: false, durationMs: 10, atMs: 100, argumentSnippet: '{"wait":true}' },
    { seq: 2, name: 'pwsh', sessionId: 'subtask-b1', isError: false, durationMs: 20, atMs: 110, argumentSnippet: '{"command":"python tmm.py"}' },
    { seq: 3, name: 'write', sessionId: 'parent', isError: false, durationMs: 5, atMs: 120, argumentSnippet: '{"path":"out/tmm_selection.json"}' },
  ])
})
