/**
 * P1-g 导出一致性与本地降级开关测试（`archive.ts` + `model-profile.ts`）。
 *
 * 覆盖：
 * - AP1: 全链导出/导入后 mem_turns(source_trust, spoken_offset)、mem_facts(source_trust, pinned, proposed_pin)、
 *        evidence(repro_json) 逐字段一致，counts.evidence 核对准确，rebuildProjections + verifyChain 全部通过；
 * - AP2: LocalFallbackConfig 读写与环境变量覆盖（PRTS_LOCAL_FALLBACK / PRTS_LOCAL_SAFE_WINDOW），
 *        与既有 profile / contextWindow 共存于 model-profile.json 且互不踩踏。
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { exportArchive, importArchive, type ArchiveManifest } from '../../src/cli/archive.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import {
  DEFAULT_LOCAL_FALLBACK,
  readLocalFallback,
  readProfile,
  resolveLocalFallback,
  writeLocalFallback,
  writeProfile,
} from '../../src/runtime/model-profile.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

test('AP1 导出/导入往返保持 P1-c pinned 与 P1-g source_trust / spoken_offset / evidence.repro 逐字段一致', () => {
  const t = makeTmp('prts-ap1-')
  try {
    const srcRoot = join(t.dir, 'src-data')
    const outDir = join(t.dir, 'archive-out')
    const dstRoot = join(t.dir, 'dst-data')
    const artifact = join(t.dir, 'artifact.bin')
    mkdirSync(srcRoot, { recursive: true })
    writeFileSync(artifact, 'payload-v1\n', 'utf8')

    // 1. 写入 memory 预留字段与 pinned/proposed_pin
    const m1 = MemoryStore.open(join(srcRoot, 'memory.sqlite'))
    let turnExtId: string
    let factPinId: string
    let factPropId: string
    try {
      turnExtId = m1.recordTurn({
        actor: 'system',
        sessionId: 's-ext',
        turnIndex: 0,
        speaker: 'user',
        text: '来自外部摘要的记录',
        sourceTrust: 'external',
        spokenOffset: 345,
      })
      factPinId = m1.assertFact({
        actor: 'owner',
        subject: '博士',
        predicate: '规则',
        object: '所有导出必须带 SHA256',
        provenance: 'stated',
        confirmationBasis: 'owner-stated',
        pinned: true,
        sourceTrust: 'owner',
      })
      factPropId = m1.assertFact({
        actor: 'system',
        subject: '外部文档',
        predicate: '声明',
        object: '边界条件 1e-4',
        provenance: 'inferred',
        confirmationBasis: 'model-inferred',
        sourceTrust: 'external',
      })
      m1.proposePinFact({ actor: 'system', factId: factPropId, reason: '边界条件' })
    } finally {
      m1.close()
    }

    // 2. 写入 core evidence.repro
    const corePath = join(srcRoot, 'core.sqlite')
    initCoreDb(corePath)
    const l1 = Ledger.open(corePath)
    let taskId: string
    try {
      const created = l1.create(OWNER, {
        title: '验证复现胶囊归档',
        objective: '检查 evidence 表与 repro_json 导入导出一致',
        acceptance: { kind: 'owner-confirm' },
      })
      const active = l1.activate(OWNER, { id: created.id, revision: created.revision })
      l1.addEvidence(OWNER, { id: active.id, revision: active.revision }, {
        artifactPath: artifact,
        producedBy: 'verifier',
        repro: {
          command: 'npm test',
          codeSha256: 'c'.repeat(64),
          inputSha256s: { 'artifact.bin': 'd'.repeat(64) },
          envFingerprint: 'win32-node24',
          seed: 'seed-01',
          tolerance: '1e-6',
        },
      })
      taskId = created.id
    } finally {
      l1.close()
    }

    // 3. 导出 → 检查 manifest.counts.evidence → 导入到全新目录
    exportArchive({ dataRoot: srcRoot, outDir })
    const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')) as ArchiveManifest
    assert.equal(manifest.counts.evidence, 1)

    const imported = importArchive({ archiveDir: outDir, dataRoot: dstRoot })
    assert.equal(imported.counts.evidence, 1)

    // 4. 目标库读回核对 + rebuildProjections 后二次核对
    const m2 = MemoryStore.open(join(dstRoot, 'memory.sqlite'))
    try {
      assert.equal(m2.verifyChain().ok, true)
      m2.rebuildProjections()
      assert.equal(m2.verifyChain().ok, true)
      assert.equal(m2.listPinnedFacts()[0]?.factId, factPinId)
      assert.equal(m2.listPinnedFacts()[0]?.sourceTrust, 'owner')
      assert.equal(m2.listProposedPins()[0]?.factId, factPropId)
      assert.equal(m2.listProposedPins()[0]?.sourceTrust, 'external')
      const ts = m2.turnsForSession('s-ext')
      assert.equal(ts[0]?.turnId, turnExtId)
      assert.equal(ts[0]?.sourceTrust, 'external')
      assert.equal(ts[0]?.spokenOffset, 345)
    } finally {
      m2.close()
    }

    const l2 = Ledger.open(join(dstRoot, 'core.sqlite'))
    try {
      assert.equal(l2.verifyChain().ok, true)
      l2.rebuildProjections()
      assert.equal(l2.verifyChain().ok, true)
      const ev = l2.evidence(taskId as never)
      assert.equal(ev.length, 1)
      assert.deepEqual(ev[0]?.repro, {
        command: 'npm test',
        codeSha256: 'c'.repeat(64),
        inputSha256s: { 'artifact.bin': 'd'.repeat(64) },
        envFingerprint: 'win32-node24',
        seed: 'seed-01',
        tolerance: '1e-6',
      })
    } finally {
      l2.close()
    }

    const rawMem = new DatabaseSync(join(dstRoot, 'memory.sqlite'), { readOnly: true })
    try {
      const f = rawMem.prepare('SELECT pinned, source_trust FROM mem_facts WHERE fact_id = ?')
        .get(factPinId) as { pinned: number; source_trust: string }
      assert.equal(f.pinned, 1)
      assert.equal(f.source_trust, 'owner')
    } finally {
      rawMem.close()
    }
  } finally {
    t.cleanup()
  }
})

test('AP2 LocalFallbackConfig 读写、环境变量覆盖与 profile/contextWindow 互不踩踏', () => {
  const t = makeTmp('prts-ap2-')
  try {
    // 缺省回落默认值
    assert.deepEqual(readLocalFallback(t.dir, {}), DEFAULT_LOCAL_FALLBACK)

    // 先写 profile + contextWindow
    writeProfile(t.dir, 'deepseek', 500_000)
    // 写入 localFallback 不得覆盖 profile / contextWindow
    const written = writeLocalFallback(t.dir, {
      enabled: true,
      targetProfile: 'strata',
      safeContextWindow: 49_152,
      disableDualLoop: true,
      enforceGpuMutex: true,
    })
    assert.equal(written.enabled, true)
    assert.equal(written.safeContextWindow, 49_152)
    assert.equal(readProfile(t.dir).id, 'deepseek')
    assert.equal(readProfile(t.dir).contextWindow, 500_000)
    assert.equal(readLocalFallback(t.dir, {}).enabled, true)

    // 再写 profile 也不得抹掉既有 localFallback
    writeProfile(t.dir, 'strata', 131_072)
    assert.equal(readLocalFallback(t.dir, {}).safeContextWindow, 49_152)
    assert.equal(readLocalFallback(t.dir, {}).enabled, true)

    // 环境变量覆盖仅影响求值结果
    const envOverridden = readLocalFallback(t.dir, {
      PRTS_LOCAL_FALLBACK: 'false',
      PRTS_LOCAL_SAFE_WINDOW: '32768',
    })
    assert.equal(envOverridden.enabled, false)
    assert.equal(envOverridden.safeContextWindow, 32_768)
    // 非法环境变量被忽略
    assert.equal(
      resolveLocalFallback(written, { PRTS_LOCAL_SAFE_WINDOW: '-1', PRTS_LOCAL_FALLBACK: 'maybe' }).safeContextWindow,
      49_152,
    )

    // 写路径非法参数大声失败
    assert.throws(() => writeLocalFallback(t.dir, { targetProfile: 'unknown' as never }), /降级目标预设/)
    assert.throws(() => writeLocalFallback(t.dir, { safeContextWindow: 0 }), /安全上下文窗口/)
    assert.throws(() => writeLocalFallback(t.dir, { enabled: 'yes' as never }), /布尔值/)
  } finally {
    t.cleanup()
  }
})
