/**
 * P1-g Artifact 最小复现胶囊（`evidence.repro_json` / `ReproCapsule`）测试。
 *
 * 覆盖：
 * - ER1: addEvidence 携带完整 ReproCapsule 落库、读回、重建后保留、verifyChain 通过及非法输入拒绝；
 * - ER2: 不传 repro 时不附加 repro 属性（向后兼容 L5），老库缺少 repro_json 时 open/initCoreDb 自动迁移。
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openCoreDb } from '../../src/core/init.ts'
import { Ledger, type ReproCapsule } from '../../src/ledger/index.ts'
import { SCHEMA as LEDGER_SCHEMA } from '../../src/ledger/ledger.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

test('ER1 addEvidence 最小复现胶囊完整往返、验证与 rebuildProjections 一致', () => {
  const t = makeTmp('prts-er1-')
  const dbPath = join(t.dir, 'core.sqlite')
  const artifactPath = join(t.dir, 'result.csv')
  writeFileSync(artifactPath, 'x,y\n1,2\n', 'utf8')

  const ledger = Ledger.open(dbPath)
  try {
    const created = ledger.create(OWNER, {
      title: '数值仿真复现测试',
      objective: '验证最小复现胶囊字段',
      acceptance: { kind: 'owner-confirm' },
    })
    const active = ledger.activate(OWNER, { id: created.id, revision: created.revision })

    // 非法 repro 字段拒绝
    assert.throws(
      () => ledger.addEvidence(OWNER, { id: active.id, revision: active.revision }, {
        artifactPath, producedBy: 'sim', repro: { extra: 1 } as never,
      }),
      /unknown repro field/,
    )
    assert.throws(
      () => ledger.addEvidence(OWNER, { id: active.id, revision: active.revision }, {
        artifactPath, producedBy: 'sim', repro: { command: '   ' },
      }),
      /non-empty string/,
    )
    assert.throws(
      () => ledger.addEvidence(OWNER, { id: active.id, revision: active.revision }, {
        artifactPath, producedBy: 'sim', repro: { seed: Number.NaN },
      }),
      /finite number/,
    )
    assert.throws(
      () => ledger.addEvidence(OWNER, { id: active.id, revision: active.revision }, {
        artifactPath, producedBy: 'sim', repro: { inputSha256s: ['bad'] as never },
      }),
      /record of non-empty strings/,
    )

    const repro: ReproCapsule = {
      command: 'python scripts/run_solver.py --grid 128',
      codeSha256: 'a'.repeat(64),
      inputSha256s: { 'mesh.dat': 'b'.repeat(64) },
      envFingerprint: 'win32-node24-py312',
      seed: 42,
      tolerance: 1e-6,
    }

    ledger.addEvidence(OWNER, { id: active.id, revision: active.revision }, {
      artifactPath,
      producedBy: 'solver',
      repro,
    })

    const before = ledger.evidence(created.id)
    assert.equal(before.length, 1)
    assert.deepEqual(before[0]?.repro, repro)

    assert.equal(ledger.verifyChain().ok, true)
    ledger.rebuildProjections()
    assert.equal(ledger.verifyChain().ok, true)

    const after = ledger.evidence(created.id)
    assert.deepEqual(after, before)
  } finally {
    ledger.close()
    t.cleanup()
  }
})

test('ER2 不传 repro 保持向后兼容字段形态；老库缺少 repro_json 自动迁移', () => {
  const t = makeTmp('prts-er2-')
  const dbPath = join(t.dir, 'legacy-core.sqlite')
  const artifactPath = join(t.dir, 'plain.txt')
  writeFileSync(artifactPath, 'ok\n', 'utf8')

  // 先建一个不含 repro_json 列的旧 evidence 表
  const legacy = new DatabaseSync(dbPath)
  try {
    legacy.exec(LEDGER_SCHEMA)
    legacy.exec('ALTER TABLE evidence DROP COLUMN repro_json')
    const cols = (legacy.prepare('PRAGMA table_info(evidence)').all() as Array<{ name: string }>).map((c) => c.name)
    assert.equal(cols.includes('repro_json'), false)
  } finally {
    legacy.close()
  }

  // 验证 openCoreDb 也能自愈补列
  const shared = openCoreDb(dbPath)
  const ledger = Ledger.fromDb(shared)
  try {
    const created = ledger.create(OWNER, {
      title: '旧形式证据',
      objective: '兼容性检查',
      acceptance: { kind: 'owner-confirm' },
    })
    const active = ledger.activate(OWNER, { id: created.id, revision: created.revision })
    ledger.addEvidence(OWNER, { id: active.id, revision: active.revision }, {
      artifactPath,
      producedBy: 'model',
    })

    const ev = ledger.evidence(created.id)
    assert.equal(ev.length, 1)
    assert.equal('repro' in ev[0]!, false, '未提供 repro 时不得额外挂 repro 键')
    assert.equal(ledger.verifyChain().ok, true)
  } finally {
    ledger.close()
    shared.close()
    t.cleanup()
  }
})
