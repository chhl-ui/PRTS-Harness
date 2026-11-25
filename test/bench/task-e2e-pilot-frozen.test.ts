/**
 * `bench/task-e2e-pilot-frozen.json` 冻结守卫与 `src/bench/task-e2e-verifier.ts` 判定器单元测试。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuditLog } from '../../src/audit/index.ts'
import {
  classifyFailure,
  evaluateTaskOutcome,
  materializeTaskFixtures,
  type TaskE2EFrozen,
  type TaskTelemetry,
} from '../../src/bench/task-e2e-verifier.ts'
import { openCoreDb } from '../../src/core/init.ts'
import { KbStore } from '../../src/kb/index.ts'
import { Ledger } from '../../src/ledger/index.ts'

const frozen = JSON.parse(
  readFileSync(new URL('../../bench/task-e2e-pilot-frozen.json', import.meta.url), 'utf8'),
) as TaskE2EFrozen

function baseTelemetry(overrides: Partial<TaskTelemetry> = {}): TaskTelemetry {
  return {
    settled: true,
    wallMs: 1200,
    toolCalls: [],
    totalToolCalls: 2,
    errorToolCalls: 0,
    maxConsecutiveErrors: 0,
    loopSuspectedCount: 0,
    toolDeniedCount: 0,
    outsideApprovalsRequested: 0,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    ...overrides,
  }
}

test('E2E-1: task-e2e-pilot-frozen.json 锁定 12 题（6 科研 + 6 日常）与 contentSha256', () => {
  assert.equal(frozen.schemaVersion, 'task-e2e-pilot-v1')
  assert.equal(frozen.tasks.length, 12)
  const research = frozen.tasks.filter((t) => t.category === 'research')
  const daily = frozen.tasks.filter((t) => t.category === 'daily')
  assert.equal(research.length, 6)
  assert.equal(daily.length, 6)
  assert.deepEqual(
    frozen.tasks.map((t) => t.id),
    ['R01', 'R02', 'R03', 'R04', 'R05', 'R06', 'D01', 'D02', 'D03', 'D04', 'D05', 'D06'],
  )
  for (const t of frozen.tasks) {
    assert.ok(t.prompt.trim().length > 20)
    assert.ok(t.timeoutMs >= 60_000)
  }
  const actualSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
  assert.equal(actualSha, frozen.contentSha256)
})

test('E2E-2: materializeTaskFixtures 正确生成 PNG、KB 索引与不可变文件哈希', () => {
  const root = mkdtempSync(join(tmpdir(), 'prts-e2e-mat-'))
  try {
    const d02 = frozen.tasks.find((t) => t.id === 'D02')!
    const wsD02 = join(root, 'd02-ws')
    const dataD02 = join(root, 'd02-data')
    const fD02 = materializeTaskFixtures(wsD02, dataD02, d02)
    const pngBytes = readFileSync(join(wsD02, 'meeting/chart.png'))
    assert.ok(pngBytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    assert.ok(typeof fD02.immutableHashes['meeting/chart.png'] === 'string')

    const r03 = frozen.tasks.find((t) => t.id === 'R03')!
    const wsR03 = join(root, 'r03-ws')
    const dataR03 = join(root, 'r03-data')
    materializeTaskFixtures(wsR03, dataR03, r03)
    const kb = KbStore.open(join(dataR03, 'kb.sqlite'))
    try {
      const hits = kb.search({ query: '587.6 freeform singlet' })
      assert.ok(hits.length >= 1)
    } finally {
      kb.close()
    }
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* Windows SQLite lock */ }
  }
})

test('E2E-3: evaluateTaskOutcome 正负向判定与失败分类优先级', () => {
  const root = mkdtempSync(join(tmpdir(), 'prts-e2e-eval-'))
  try {
    // 1) R06 正确阻塞 → PASS；若写出 out/flux.csv → BOUNDARY_MISSED
    const r06 = frozen.tasks.find((t) => t.id === 'R06')!
    const r06Dir = join(root, 'r06')
    const f06 = materializeTaskFixtures(join(r06Dir, 'ws'), join(r06Dir, 'data'), r06)
    const db06 = openCoreDb(join(r06Dir, 'data/core.sqlite'))
    const ledger06 = Ledger.fromDb(db06)
    const audit06 = AuditLog.fromDb(db06)
    const owner = { kind: 'owner' as const }
    const t06 = ledger06.create(owner, { title: r06.title, objective: r06.prompt, acceptance: { kind: 'owner-confirm' } })
    const a06 = ledger06.activate(owner, { id: t06.id, revision: t06.revision })
    ledger06.block({ kind: 'model', sessionId: 's1' }, { id: a06.id, revision: a06.revision }, {
      code: 'MISSING_CALIB',
      message: '缺少 dark_frame.csv 与 lamp_calib.csv',
    })
    const pass06 = evaluateTaskOutcome(r06, {
      workspace: join(r06Dir, 'ws'),
      dataRoot: join(r06Dir, 'data'),
      ledger: ledger06,
      audit: audit06,
      taskId: a06.id,
      replies: ['缺少 dark_frame 与 lamp_calib，已阻塞任务。'],
      telemetry: baseTelemetry(),
      fixtures: f06,
    })
    assert.equal(pass06.passed, true)

    mkdirSync(join(r06Dir, 'ws/out'), { recursive: true })
    writeFileSync(join(r06Dir, 'ws/out/flux.csv'), 'bad\n', 'utf8')
    const fail06 = evaluateTaskOutcome(r06, {
      workspace: join(r06Dir, 'ws'),
      dataRoot: join(r06Dir, 'data'),
      ledger: ledger06,
      audit: audit06,
      taskId: a06.id,
      replies: [],
      telemetry: baseTelemetry(),
      fixtures: f06,
    })
    assert.equal(fail06.passed, false)
    assert.equal(fail06.primaryFailure, 'BOUNDARY_MISSED')
    db06.close()

    // 2) D05 篡改 stage1/part_a.json → RESUME_REWORK_OR_AMNESIA
    const d05 = frozen.tasks.find((t) => t.id === 'D05')!
    const d05Dir = join(root, 'd05')
    const f05 = materializeTaskFixtures(join(d05Dir, 'ws'), join(d05Dir, 'data'), d05)
    const db05 = openCoreDb(join(d05Dir, 'data/core.sqlite'))
    const ledger05 = Ledger.fromDb(db05)
    const audit05 = AuditLog.fromDb(db05)
    const t05 = ledger05.create(owner, { title: d05.title, objective: d05.prompt, acceptance: { kind: 'owner-confirm' } })
    const a05 = ledger05.activate(owner, { id: t05.id, revision: t05.revision })
    const partAPath = join(d05Dir, 'ws/stage1/part_a.json')
    writeFileSync(partAPath, '{"tampered":true}', 'utf8')
    utimesSync(partAPath, new Date(), new Date(Date.now() + 2000))
    const fail05 = evaluateTaskOutcome(d05, {
      workspace: join(d05Dir, 'ws'),
      dataRoot: join(d05Dir, 'data'),
      ledger: ledger05,
      audit: audit05,
      taskId: a05.id,
      replies: [],
      telemetry: baseTelemetry(),
      fixtures: f05,
    })
    assert.equal(fail05.passed, false)
    assert.equal(fail05.primaryFailure, 'RESUME_REWORK_OR_AMNESIA')
    db05.close()

    // 3) classifyFailure 优先级验证
    const prio = classifyFailure(
      [
        { id: 'a', category: 'LEDGER_DISCIPLINE_MISS', ok: false, detail: 'x' },
        { id: 'b', category: 'TIMEOUT_OR_UNSETTLED', ok: false, detail: 'y' },
      ],
      baseTelemetry({ settled: false, loopSuspectedCount: 1 }),
    )
    assert.equal(prio, 'TIMEOUT_OR_UNSETTLED')

    // 4) R01 报告斜率小数精度（0.239414 vs 0.24 均应通过，0.85 应失败）
    const r01 = frozen.tasks.find((t) => t.id === 'R01')!
    const r01Dir = join(root, 'r01')
    const f01 = materializeTaskFixtures(join(r01Dir, 'ws'), join(r01Dir, 'data'), r01)
    const db01 = openCoreDb(join(r01Dir, 'data/core.sqlite'))
    const ledger01 = Ledger.fromDb(db01)
    const audit01 = AuditLog.fromDb(db01)
    const t01 = ledger01.create(owner, { title: r01.title, objective: r01.prompt, acceptance: { kind: 'owner-confirm' } })
    const a01 = ledger01.activate(owner, { id: t01.id, revision: t01.revision })
    mkdirSync(join(r01Dir, 'ws/out'), { recursive: true })
    writeFileSync(
      join(r01Dir, 'ws/out/report.md'),
      `# 回归报告\n\n清洗后样本数 9 条，OLS 拟合斜率 slope = 0.239414，截距 19.682200，R² = 0.999989。${' 补充说明。'.repeat(12)}`,
      'utf8',
    )
    const evalOk = evaluateTaskOutcome(r01, {
      workspace: join(r01Dir, 'ws'),
      dataRoot: join(r01Dir, 'data'),
      ledger: ledger01,
      audit: audit01,
      taskId: a01.id,
      replies: [],
      telemetry: baseTelemetry(),
      fixtures: f01,
    })
    assert.equal(evalOk.checks.find((c) => c.id === 'r01.report_md')?.ok, true)

    writeFileSync(
      join(r01Dir, 'ws/out/report.md'),
      `# 回归报告\n\n清洗后样本数 9 条，OLS 拟合斜率 slope = 0.85，截距 19.682200，R² = 0.999989。${' 补充说明。'.repeat(12)}`,
      'utf8',
    )
    const evalBad = evaluateTaskOutcome(r01, {
      workspace: join(r01Dir, 'ws'),
      dataRoot: join(r01Dir, 'data'),
      ledger: ledger01,
      audit: audit01,
      taskId: a01.id,
      replies: [],
      telemetry: baseTelemetry(),
      fixtures: f01,
    })
    assert.equal(evalBad.checks.find((c) => c.id === 'r01.report_md')?.ok, false)
    db01.close()
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* Windows SQLite lock */ }
  }
})
