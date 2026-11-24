/**
 * `prts trial report` 只读核销报表测试（TR1–TR3）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuditLog } from '../../src/audit/index.ts'
import { buildTrialReport, formatTrialReport, trialCommand } from '../../src/cli/trial.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { openCostStore } from '../../src/cost/index.ts'
import { KbStore } from '../../src/kb/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { openProactiveStore } from '../../src/proactive/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const model = (sessionId = 's-tr') => ({ kind: 'model', sessionId } as const)

test('TR1: 空或不存在的数据根返回零计数且绝不创建任何文件', () => {
  const t = makeTmp('prts-tr1-')
  try {
    const missing = join(t.dir, 'nonexistent-root')
    const report = buildTrialReport(missing)
    assert.equal(existsSync(missing), false, '只读报表不得创建数据目录')
    assert.equal(report.tasks.total, 0)
    assert.equal(report.memory.turns, 0)
    assert.equal(report.memory.verifierFacts, 0)
    assert.equal(report.kb.exists, false)
    assert.equal(report.gates.v1_13_crossDaysProgress, '0/7 天')
    assert.ok(formatTrialReport(report).includes('PRTS T0-a'))
  } finally { t.cleanup() }
})

test('TR2: 真实多库样本准确汇总跨日天数、verifier 事实、驳回修复轨迹、双账户费用、主动回忆与 KB', () => {
  const t = makeTmp('prts-tr2-')
  try {
    const root = join(t.dir, 'data')
    mkdirSync(root, { recursive: true })
    const corePath = join(root, 'core.sqlite')
    initCoreDb(corePath)

    const ledger = Ledger.open(corePath)
    try {
      const task = ledger.create(OWNER, { title: '科研求解', objective: '测驳回修复', acceptance: { kind: 'owner-confirm' } })
      const a = ledger.activate(OWNER, { id: task.id, revision: task.revision })
      const c1 = ledger.claimDone(model(), { id: a.id, revision: a.revision })
      const rej = ledger.ownerReject({ id: a.id, revision: c1.revision }, '误差超容差')
      const c2 = ledger.claimDone(model(), { id: a.id, revision: rej.revision })
      ledger.ownerAccept({ id: a.id, revision: c2.revision })
    } finally { ledger.close() }

    const audit = AuditLog.open(corePath)
    try {
      audit.append(OWNER, { kind: 'stop.requested', level: 'S2' })
    } finally { audit.close() }

    const mem = MemoryStore.open(join(root, 'memory.sqlite'))
    try {
      mem.recordTurn({ actor: 'owner', sessionId: 's1', turnIndex: 0, speaker: 'user', text: 'day1', occurredAtMs: Date.parse('2026-11-20T10:00:00Z') })
      mem.recordTurn({ actor: 'owner', sessionId: 's2', turnIndex: 0, speaker: 'user', text: 'day2', occurredAtMs: Date.parse('2026-11-21T10:00:00Z') })
      mem.assertFact({ actor: 'system', subject: '我', predicate: '做过', object: '任务A', provenance: 'inferred', confirmationBasis: 'verifier' })
      mem.assertFact({ actor: 'model', subject: '博士', predicate: '偏好', object: '用表格', provenance: 'inferred', confirmationBasis: 'model-inferred' })
    } finally { mem.close() }

    const cost = openCostStore(join(root, 'cost.sqlite'))
    try {
      cost.record({ kind: 'model', inputTokens: 1000, outputTokens: 200, usd: 0.001, recordedAtMs: Date.parse('2026-11-24T10:00:00Z') })
      cost.record({ kind: 'consolidation', inputTokens: 500, outputTokens: 50, usd: 0.0002, recordedAtMs: Date.parse('2026-11-24T11:00:00Z') })
    } finally { cost.close() }

    const pro = openProactiveStore(join(root, 'proactive.sqlite'))
    try {
      pro.record({ sessionId: 's2', turn: 1, memoryId: 'fact-1', kind: 'fact', score: 0.9, mentionedAtMs: Date.parse('2026-11-24T12:00:00Z') })
    } finally { pro.close() }

    const kb = KbStore.open(join(root, 'kb.sqlite'))
    try {
      kb.ingest({ uri: 'paper:1', title: 'Optics', sourceTrust: 'external', content: 'ABCD paraxial matrix.' })
    } finally { kb.close() }

    const r = buildTrialReport(root)
    assert.equal(r.tasks.total, 1)
    assert.equal(r.tasks.byPhase.done, 1)
    assert.equal(r.tasks.rejectFixCount, 1)
    assert.ok(r.tasks.crossDayCount >= 2)
    assert.equal(r.memory.turns, 2)
    assert.equal(r.memory.verifierFacts, 1)
    assert.equal(r.memory.inferredCards, 2)
    assert.equal(r.cost.model.entries, 1)
    assert.equal(r.cost.consolidation.entries, 1)
    assert.ok(Math.abs(r.cost.totalUsd - 0.0012) < 1e-9)
    assert.equal(r.proactive.totalMentions, 1)
    assert.equal(r.audit.stopEvents, 1)
    assert.equal(r.kb.exists, true)
    assert.equal(r.kb.docs, 1)
    assert.equal(r.gates.t3a_verifierFactsProgress, '1/20 条')
    assert.equal(r.gates.t3a_rejectFixProgress, '1/5 条')
  } finally { t.cleanup() }
})

test('TR3: prts trial report --json 返回合法 JSON 且退出码 0', () => {
  const t = makeTmp('prts-tr3-')
  try {
    const code = trialCommand(['unknown'])
    assert.equal(code, 2)
    const run = spawnSync(process.execPath, [
      '--disable-warning=ExperimentalWarning',
      'src/cli/prts.ts',
      'trial',
      'report',
      '--data-root',
      t.dir,
      '--json',
    ], { encoding: 'utf8', cwd: process.cwd() })
    assert.equal(run.status, 0, run.stderr)
    const parsed = JSON.parse(run.stdout) as { dataRoot: string; tasks: { total: number } }
    assert.equal(parsed.dataRoot, t.dir)
    assert.equal(parsed.tasks.total, 0)
  } finally { t.cleanup() }
})
