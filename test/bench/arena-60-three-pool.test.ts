/**
 * Stage 3 · Charter A01 60 题三池竞技场与 Pool C 防泄露守卫（A01-1..4）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AuditLog } from '../../src/audit/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import {
  evaluateCharterA01Gate,
  evaluateDeclarativeTaskOutcome,
  materializeDeclarativeFixtures,
  verifyThreePoolArenaIntegrity,
  type DeclarativeTaskItem,
} from '../../src/bench/task-e2e-declarative-verifier.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { EpisodeStore } from '../../src/runtime/episode-recorder.ts'
import { diagnoseEpisodes, importBenchmarkReportAsEpisodes, isSealedPoolCRef } from '../../src/runtime/rsi-diagnosis.ts'
import { makeTmp } from '../support/tmp.ts'

test('A01-1 四份冻结集 60 题（30R+30D）三池 20/20/20 完整性与 contentSha256 校验', () => {
  const rep = verifyThreePoolArenaIntegrity({
    pilotPath: 'C:/prts-system/bench/task-e2e-pilot-frozen.json',
    batch2Path: 'C:/prts-system/bench/task-e2e-batch2-frozen.json',
    batch3Path: 'C:/prts-system/bench/task-e2e-batch3-frozen.json',
    poolCSealedPath: 'C:/prts-system/bench/sealed/task-e2e-pool-c-sealed.json',
  })
  assert.equal(rep.ok, true, rep.problems.join('; '))
  assert.equal(rep.totalTasks, 60)
  assert.equal(rep.researchCount, 30)
  assert.equal(rep.dailyCount, 30)
  assert.deepEqual(rep.pools['pool-a'], { total: 20, research: 10, daily: 10 })
  assert.deepEqual(rep.pools['pool-b'], { total: 20, research: 10, daily: 10 })
  assert.deepEqual(rep.pools['pool-c'], { total: 20, research: 10, daily: 10 })
})

test('A01-2 声明式确定性判定器：通过、BOM/偏值/篡改不可改文件/png/pdf 精准判分', () => {
  const t = makeTmp('prts-a01-decl-')
  const ws = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  const core = join(dataRoot, 'core.sqlite')
  initCoreDb(core)
  const ledger = Ledger.open(core)
  const audit = AuditLog.open(core)
  const OWNER = { kind: 'owner' } as const
  const MODEL = { kind: 'model', sessionId: 's1' } as const
  try {
    const task: DeclarativeTaskItem = {
      id: 'R14', category: 'research', pool: 'pool-a', title: 'test',
      capabilitiesTested: ['json'], timeoutMs: 60_000, prompt: 'go',
      files: [{ path: 'in.txt', immutable: true, content: 'keep' }],
      expected: {
        minEvidencePaths: ['out/r.json'],
        jsonChecks: [{ path: 'out/r.json', key: 'val', approx: 10, tol: 1e-3 }],
        artifactChecks: [{ path: 'out/r.json' }],
      },
    }
    const fixtures = materializeDeclarativeFixtures(ws, dataRoot, task)
    const created = ledger.create(OWNER, { title: 't', objective: 'o', acceptance: { kind: 'owner-confirm' } })
    const active = ledger.activate(OWNER, { id: created.id, revision: created.revision })
    mkdirSync(join(ws, 'out'), { recursive: true })
    writeFileSync(join(ws, 'out/r.json'), JSON.stringify({ val: 10.0001 }), 'utf8')
    const ev = ledger.addEvidence(MODEL, { id: active.id, revision: active.revision }, {
      artifactPath: join(ws, 'out/r.json'), producedBy: 'test',
    })
    ledger.claimDone(MODEL, { id: active.id, revision: ev.revision })
    const baseTel = {
      settled: true, wallMs: 1000, toolCalls: [], totalToolCalls: 1, errorToolCalls: 0,
      maxConsecutiveErrors: 0, loopSuspectedCount: 0, toolDeniedCount: 0, outsideApprovalsRequested: 0,
      inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0,
    }
    const pass = evaluateDeclarativeTaskOutcome(task, { workspace: ws, ledger, audit, taskId: active.id, replies: [], telemetry: baseTel, fixtures })
    assert.equal(pass.passed, true, JSON.stringify(pass.failedChecks))

    // 篡改不可改文件 + JSON 加 BOM → 必挂
    writeFileSync(join(ws, 'in.txt'), 'tampered', 'utf8')
    writeFileSync(join(ws, 'out/r.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"val":10}')]))
    const fail = evaluateDeclarativeTaskOutcome(task, { workspace: ws, ledger, audit, taskId: active.id, replies: [], telemetry: baseTel, fixtures })
    assert.equal(fail.passed, false)
    assert.ok(fail.failedChecks.some((c) => c.id === 'immutable:in.txt'))
    assert.ok(fail.failedChecks.some((c) => c.id === 'artifact:out/r.json'))
  } finally { t.cleanup(ledger, audit) }
})

test('A01-3 Charter A01 门禁口径判定（>=85% 总分 / >=80% 分项 / >=80% Pool C）', () => {
  const mk = (rPass: number, dPass: number, cPass: number) => [
    ...Array.from({ length: 20 }, (_, i) => ({ category: 'research' as const, pool: 'pool-a' as const, passed: i < rPass })),
    ...Array.from({ length: 20 }, (_, i) => ({ category: 'daily' as const, pool: 'pool-b' as const, passed: i < dPass })),
    ...Array.from({ length: 10 }, (_, i) => ({ category: 'research' as const, pool: 'pool-c' as const, passed: i < cPass })),
    ...Array.from({ length: 10 }, (_, i) => ({ category: 'daily' as const, pool: 'pool-c' as const, passed: i < cPass })),
  ]
  assert.equal(evaluateCharterA01Gate(mk(17, 17, 9)).passed, true)
  const lowC = evaluateCharterA01Gate(mk(19, 19, 7)) // 总分 52/60=86.7%，但 Pool C 14/20=70%
  assert.equal(lowC.passed, false)
  assert.ok(lowC.reasons.some((r) => r.includes('pool-c')))
})

test('A01-4 Pool C 防泄露硬边界：拒绝导入并从诊断剔除', () => {
  const t = makeTmp('prts-a01-leak-')
  const store = EpisodeStore.open(t.db('ep.sqlite'))
  try {
    assert.equal(isSealedPoolCRef('bench/sealed/task-e2e-pool-c-sealed.json'), true)
    assert.throws(() => importBenchmarkReportAsEpisodes('C:/x/bench/sealed/pool-c.json', store), /Pool C/)
    assert.throws(() => importBenchmarkReportAsEpisodes('C:/x/any.json', store, { domainPrefix: 'pool-c' }), /Pool C/)

    store.record({
      sessionId: 's-c', taskId: 'R21', domain: 'pool-c-research', structuralTags: [],
      privacyTier: 'benchmark', modelProfileId: 'm', outcomeVerdict: 'fail',
      failureSignatures: ['WRONG_COMPUTATION_OR_DATA'], wallMs: 10, promptTokens: 0, completionTokens: 0,
      cacheReadTokens: 0, costUsd: 0, toolCalls: 0, toolErrors: 0, reworkCount: 0,
      injectedAssetIds: [], toolTraces: [], transcriptRef: 'bench/sealed/r21',
    })
    const diag = diagnoseEpisodes(store.list())
    assert.equal(diag.episodeCount, 0)
    assert.equal(diag.skippedSealed, 1)
    assert.equal(diag.proposals.length, 0)
  } finally { t.cleanup(store) }
})
