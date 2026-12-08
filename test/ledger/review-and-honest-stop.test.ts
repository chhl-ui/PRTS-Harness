/**
 * Wave 3B：Ledger 30 秒审查面（TaskReviewBrief）与诚实停工契约（missingEvidence / verifiedFacts）单测。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { HONEST_STOP_CODES, Ledger, LedgerError } from '../../src/ledger/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' as const }
const MODEL = { kind: 'model' as const, sessionId: 's-wave3' }

test('W3-L1: claimDone 支持可选 review，写入哈希链，支持 rebuildProjections 与 export/import，驳回返工后清空', () => {
  const t = makeTmp('prts-w3-ledger-')
  try {
    const dbPath = join(t.dir, 'ledger.sqlite')
    const ledger = Ledger.open(dbPath)
    try {
      const created = ledger.create(OWNER, {
        title: '非代码科研核验',
        objective: '分析实验协议并给排障建议',
        acceptance: { kind: 'owner-confirm' },
      })
      const active = ledger.activate(OWNER, { id: created.id, revision: created.revision })
      const verifying = ledger.claimDone(MODEL, { id: active.id, revision: active.revision }, {
        review: {
          assumptions: ['室温缓冲液按 0.85g NaCl 口径理解', '  '],
          blindSpots: ['未拿到批次质检报告'],
          riskBoundary: '若细胞已冷冻保存则结论翻转',
          tradeoffs: '优先修改 Step 2 盐浓度而非提高离心转速',
          verification: '重新逐行回读 protocol.txt Step 1–8',
        },
      })
      assert.equal(verifying.phase, 'verifying')
      assert.deepEqual(verifying.review, {
        assumptions: ['室温缓冲液按 0.85g NaCl 口径理解'],
        blindSpots: ['未拿到批次质检报告'],
        riskBoundary: '若细胞已冷冻保存则结论翻转',
        tradeoffs: '优先修改 Step 2 盐浓度而非提高离心转速',
        verification: '重新逐行回读 protocol.txt Step 1–8',
      })

      assert.equal(ledger.verifyChain().ok, true)
      ledger.rebuildProjections()
      const rebuilt = ledger.get(active.id)
      assert.deepEqual(rebuilt.review, verifying.review)

      const exported = ledger.exportDoc()
      const imported = Ledger.importDoc(join(t.dir, 'ledger-import.sqlite'), exported)
      try {
        assert.deepEqual(imported.get(active.id).review, verifying.review)
      } finally {
        imported.close()
      }

      // 驳回返工后清空旧审查面，防止过时审查面残留
      const rejected = ledger.ownerReject({ id: verifying.id, revision: verifying.revision }, '补充浓度换算')
      assert.equal(rejected.phase, 'active')
      assert.equal(rejected.review, undefined)

      // 再次无 review 提交也完全向后兼容，且验收后保持 done
      const verifying2 = ledger.claimDone(MODEL, { id: rejected.id, revision: rejected.revision })
      assert.equal(verifying2.review, undefined)
      const done = ledger.ownerAccept({ id: verifying2.id, revision: verifying2.revision })
      assert.equal(done.phase, 'done')
    } finally {
      ledger.close()
    }
  } finally {
    t.cleanup()
  }
})

test('W3-L2: claimDone 拒绝空 review 对象或未知字段', () => {
  const t = makeTmp('prts-w3-ledger-bad-')
  try {
    const ledger = Ledger.open(join(t.dir, 'ledger.sqlite'))
    try {
      const c = ledger.create(OWNER, { title: 't', objective: 'o', acceptance: { kind: 'owner-confirm' } })
      const a = ledger.activate(OWNER, { id: c.id, revision: c.revision })
      assert.throws(
        () => ledger.claimDone(MODEL, { id: a.id, revision: a.revision }, { review: { assumptions: [], blindSpots: [] } }),
        (e: unknown) => e instanceof LedgerError && e.code === 'INVALID_INPUT',
      )
      assert.throws(
        () => ledger.claimDone(MODEL, { id: a.id, revision: a.revision }, {
          review: { assumptions: ['ok'], blindSpots: [], extra: 1 } as never,
        }),
        (e: unknown) => e instanceof LedgerError && e.code === 'INVALID_INPUT',
      )
    } finally {
      ledger.close()
    }
  } finally {
    t.cleanup()
  }
})

test('W3-L3: block 支持诚实停工码与 missingEvidence / verifiedFacts，且旧库缺 review_json 列可自动平滑迁移', () => {
  const t = makeTmp('prts-w3-block-')
  try {
    const dbPath = join(t.dir, 'legacy.sqlite')
    // 构造不含 review_json 列的旧库，验证 ensureTasksReviewColumn 平滑迁移
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE ledger_events (
        seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL, revision INTEGER NOT NULL,
        kind TEXT NOT NULL, actor_json TEXT NOT NULL, payload_json TEXT NOT NULL,
        ts INTEGER NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL
      );
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, title TEXT NOT NULL,
        objective TEXT NOT NULL, phase TEXT NOT NULL, blocked_json TEXT,
        last_rejection TEXT, acceptance_json TEXT NOT NULL, budget_json TEXT NOT NULL,
        usage_json TEXT NOT NULL, resume_json TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE task_steps (
        task_id TEXT NOT NULL, step_no INTEGER NOT NULL, name TEXT NOT NULL,
        idempotent INTEGER NOT NULL, status TEXT NOT NULL, tool_call_ref TEXT,
        output_ref TEXT, PRIMARY KEY (task_id, step_no)
      );
      CREATE TABLE evidence (
        task_id TEXT NOT NULL, artifact_path TEXT NOT NULL, sha256 TEXT NOT NULL,
        produced_by TEXT NOT NULL, recorded_at INTEGER NOT NULL
      );
      CREATE TABLE task_bindings (
        task_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, bound_at INTEGER NOT NULL
      );
    `)
    raw.close()

    const ledger = Ledger.open(dbPath)
    try {
      assert.ok(HONEST_STOP_CODES.includes('INSUFFICIENT_EVIDENCE'))
      assert.ok(HONEST_STOP_CODES.includes('SOURCE_UNREACHABLE'))
      const c = ledger.create(OWNER, { title: '文献核查', objective: '核对原文表 S2', acceptance: { kind: 'owner-confirm' } })
      const a = ledger.activate(OWNER, { id: c.id, revision: c.revision })
      const blocked = ledger.block(MODEL, { id: a.id, revision: a.revision }, {
        code: 'SOURCE_UNREACHABLE',
        message: '缺少论文补充材料原文，网络检索被权限拒绝',
        missingEvidence: ['DOI 10.1038/nature20098 Supplementary Table S2', ''],
        verifiedFacts: ['工作区无本地附件'],
      })
      assert.equal(blocked.phase, 'blocked')
      assert.deepEqual(blocked.blockedReason, {
        code: 'SOURCE_UNREACHABLE',
        message: '缺少论文补充材料原文，网络检索被权限拒绝',
        by: 'model',
        missingEvidence: ['DOI 10.1038/nature20098 Supplementary Table S2'],
        verifiedFacts: ['工作区无本地附件'],
      })
      ledger.rebuildProjections()
      assert.deepEqual(ledger.get(a.id).blockedReason, blocked.blockedReason)
    } finally {
      ledger.close()
    }
  } finally {
    t.cleanup()
  }
})
