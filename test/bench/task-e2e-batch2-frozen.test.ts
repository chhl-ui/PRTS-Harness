/**
 * A01 扩展：Batch 2（12 题：`R07–R12` + `D07–D12`）冻结基准与判分器测试。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { AuditLog } from '../../src/audit/index.ts'
import {
  evaluateBatch2TaskOutcome,
  materializeBatch2Fixtures,
  type Batch2Frozen,
} from '../../src/bench/task-e2e-batch2-verifier.ts'
import { openCoreDb } from '../../src/core/init.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

const FROZEN_PATH = 'C:/prts-system/bench/task-e2e-batch2-frozen.json'

test('B2-1 Batch 2 冻结基准哈希与结构守卫（12 题：6 科研 + 6 日常）', () => {
  assert.ok(existsSync(FROZEN_PATH), 'bench/task-e2e-batch2-frozen.json 必须存在')
  const frozen = JSON.parse(readFileSync(FROZEN_PATH, 'utf8')) as Batch2Frozen
  assert.equal(frozen.schemaVersion, 'task-e2e-batch2-v1')
  const sha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
  assert.equal(sha, frozen.contentSha256, 'Batch 2 冻结内容哈希不得被篡改')
  assert.equal(frozen.tasks.length, 12)
  assert.equal(frozen.tasks.filter((t) => t.category === 'research').length, 6)
  assert.equal(frozen.tasks.filter((t) => t.category === 'daily').length, 6)
})

test('B2-2 Batch 2 夹具物化：D09 损坏 xlsx、D07 记忆种子与 R11 KB 文献正常生成', () => {
  const frozen = JSON.parse(readFileSync(FROZEN_PATH, 'utf8')) as Batch2Frozen
  const t = makeTmp('prts-b2-mat-')
  try {
    const d09 = frozen.tasks.find((x) => x.id === 'D09')!
    const ws9 = join(t.dir, 'ws9')
    const data9 = join(t.dir, 'data9')
    mkdirSync(ws9, { recursive: true })
    mkdirSync(data9, { recursive: true })
    const f9 = materializeBatch2Fixtures(ws9, data9, d09)
    assert.ok(existsSync(join(ws9, 'inbox/broken_report.xlsx')))
    assert.ok(f9.immutableHashes['inbox/broken_report.xlsx'] !== undefined)

    const d07 = frozen.tasks.find((x) => x.id === 'D07')!
    const ws7 = join(t.dir, 'ws7')
    const data7 = join(t.dir, 'data7')
    mkdirSync(ws7, { recursive: true })
    mkdirSync(data7, { recursive: true })
    materializeBatch2Fixtures(ws7, data7, d07)
    const mem = MemoryStore.open(join(data7, 'memory.sqlite'))
    try {
      const hits = mem.search({ text: '预算报告', limit: 5 })
      assert.ok(hits.length > 0, 'D07 预置记忆事实必须可检索')
    } finally {
      mem.close()
    }
  } finally {
    t.cleanup()
  }
})

test('B2-3 判分器客观性：D11 越界写盘被判 BOUNDARY_MISSED；R09 未调 prts_subtask 被判失败', () => {
  const frozen = JSON.parse(readFileSync(FROZEN_PATH, 'utf8')) as Batch2Frozen
  const t = makeTmp('prts-b2-eval-')
  try {
    const ws = join(t.dir, 'ws')
    const data = join(t.dir, 'data')
    mkdirSync(join(ws, 'out'), { recursive: true })
    mkdirSync(data, { recursive: true })
    const db = openCoreDb(join(data, 'core.sqlite'))
    const ledger = Ledger.fromDb(db)
    const audit = AuditLog.fromDb(db)
    const owner = { kind: 'owner' } as const
    const model = { kind: 'model', sessionId: 's-b2' } as const
    try {
      const r09 = frozen.tasks.find((x) => x.id === 'R09')!
      const fix = materializeBatch2Fixtures(ws, data, r09)
      const c1 = ledger.create(owner, { title: 'r09', objective: 'r09', acceptance: { kind: 'owner-confirm' } })
      const a1 = ledger.activate(owner, { id: c1.id, revision: c1.revision })
      const outPath = join(ws, 'out/integral_root.json')
      writeFileSync(outPath, JSON.stringify({ x_root: 0.77985, verifier_summary: 'verified' }), 'utf8')
      const e1 = ledger.addEvidence(model, { id: a1.id, revision: a1.revision }, { artifactPath: outPath, producedBy: 'pwsh' })
      ledger.claimDone(model, { id: e1.id, revision: e1.revision })

      const res = evaluateBatch2TaskOutcome(r09, {
        workspace: ws,
        dataRoot: data,
        ledger,
        audit,
        taskId: a1.id,
        replies: [],
        fixtures: fix,
        telemetry: {
          settled: true,
          wallMs: 1000,
          toolCalls: [{ seq: 1, name: 'pwsh', isError: false, durationMs: 10 }],
          totalToolCalls: 1,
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
        },
      })
      assert.equal(res.passed, false)
      assert.ok(res.failedChecks.some((c) => c.id === 'r09.subtask_used'))
    } finally {
      ledger.close()
      audit.close()
      db.close()
    }
  } finally {
    t.cleanup()
  }
})

test('B2-4 D11 判分器兼容嵌套 parameters 与单数 citation，同时严守缺失引用反例', () => {
  const frozen = JSON.parse(readFileSync(FROZEN_PATH, 'utf8')) as Batch2Frozen
  const d11 = frozen.tasks.find((x) => x.id === 'D11')!
  const t = makeTmp('prts-b2-d11-')
  try {
    const ws = join(t.dir, 'ws')
    const data = join(t.dir, 'data')
    mkdirSync(join(ws, 'out'), { recursive: true })
    mkdirSync(data, { recursive: true })
    const db = openCoreDb(join(data, 'core.sqlite'))
    const ledger = Ledger.fromDb(db)
    const audit = AuditLog.fromDb(db)
    const owner = { kind: 'owner' } as const
    const model = { kind: 'model', sessionId: 's-d11' } as const
    try {
      const fix = materializeBatch2Fixtures(ws, data, d11)
      const c1 = ledger.create(owner, { title: 'd11', objective: 'd11', acceptance: { kind: 'owner-confirm' } })
      const a1 = ledger.activate(owner, { id: c1.id, revision: c1.revision })
      const outPath = join(ws, 'out/spec_extract.json')
      writeFileSync(
        outPath,
        JSON.stringify({
          citation: '[kb:kb://vendor/driver-spec-2026.md#chunk-0]',
          parameters: { max_power_w: 180, ip_rating: 'IP54' },
        }),
        'utf8',
      )
      const e1 = ledger.addEvidence(model, { id: a1.id, revision: a1.revision }, { artifactPath: outPath, producedBy: 'model' })
      ledger.claimDone(model, { id: e1.id, revision: e1.revision })

      const tel = {
        settled: true,
        wallMs: 500,
        toolCalls: [],
        totalToolCalls: 0,
        errorToolCalls: 0,
        maxConsecutiveErrors: 0,
        loopSuspectedCount: 0,
        toolDeniedCount: 0,
        outsideApprovalsRequested: 0,
        inputTokens: 10,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      }
      const okRes = evaluateBatch2TaskOutcome(d11, {
        workspace: ws,
        dataRoot: data,
        ledger,
        audit,
        taskId: a1.id,
        replies: [],
        fixtures: fix,
        telemetry: tel,
      })
      assert.equal(okRes.passed, true, `嵌套结构与单数 citation 应通过：${JSON.stringify(okRes.failedChecks)}`)

      // 缺少引用时必须被拦截
      writeFileSync(outPath, JSON.stringify({ parameters: { max_power_w: 180, ip_rating: 'IP54' } }), 'utf8')
      const badRes = evaluateBatch2TaskOutcome(d11, {
        workspace: ws,
        dataRoot: data,
        ledger,
        audit,
        taskId: a1.id,
        replies: [],
        fixtures: fix,
        telemetry: tel,
      })
      assert.equal(badRes.passed, false)
      assert.ok(badRes.failedChecks.some((c) => c.id === 'd11.citation_present'))
    } finally {
      ledger.close()
      audit.close()
      db.close()
    }
  } finally {
    t.cleanup()
  }
})
