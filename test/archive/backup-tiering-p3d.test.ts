import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createEncryptedBackup,
  decryptBytes,
  encryptBytes,
  hydrateFromColdTier,
  migrateToColdTier,
  restoreEncryptedBackup,
  runDisasterRecoveryDrill,
  verifyColdLinks,
} from '../../src/archive/index.ts'
import { AuditLog } from '../../src/audit/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { EmotionStore } from '../../src/emotion/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { PersonaStore } from '../../src/persona/index.ts'
import { MetaAssetGraph, SkillStore } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function seedDataRoot(dataRoot: string): void {
  mkdirSync(dataRoot, { recursive: true })
  const mem = MemoryStore.open(join(dataRoot, 'memory.sqlite'))
  try {
    mem.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: '实验样本编号 A-107' })
    mem.assertFact({
      actor: 'owner', subject: '实验', predicate: '编号', object: 'A-107',
      provenance: 'stated', confirmationBasis: 'owner-stated', pinned: true,
    })
  } finally { mem.close() }

  const corePath = join(dataRoot, 'core.sqlite')
  initCoreDb(corePath)
  const ledger = Ledger.open(corePath)
  try {
    const task = ledger.create(OWNER, { title: '灾备校验', objective: '完整恢复', acceptance: { kind: 'owner-confirm' } })
    ledger.activate(OWNER, { id: task.id, revision: task.revision })
  } finally { ledger.close() }
  const audit = AuditLog.open(corePath)
  try {
    audit.append(OWNER, { kind: 'clock.stopped', consecutive: 1, why: 'drill test' })
  } finally { audit.close() }

  const persona = PersonaStore.open(join(dataRoot, 'persona.sqlite'))
  try {
    persona.define(OWNER, { preset: 'prts', core: 'PRTS Core', style: 'concise' })
    persona.switchTo(OWNER, 'prts')
  } finally { persona.close() }

  const skills = SkillStore.open(join(dataRoot, 'skills.sqlite'))
  try {
    const sid = skills.propose(OWNER, { title: '归档自检', trigger: '备份前', steps: ['验链'] })
    const ev = skills.evaluate(OWNER, { id: sid, revision: 1 }, { verdict: 'adopt', basis: 'ok' })
    skills.adopt(OWNER, { id: sid, revision: ev.revision })
  } finally { skills.close() }

  const emotion = EmotionStore.open(join(dataRoot, 'emotion.sqlite'))
  try {
    emotion.update(OWNER, { valence: 0.4, arousal: 0.3, label: '平稳', reason: 'baseline' })
  } finally { emotion.close() }

  const meta = MetaAssetGraph.open(join(dataRoot, 'meta-assets.sqlite'))
  try {
    meta.propose(OWNER, {
      kind: 'methodology', title: '交叉验证', summary: '防过拟合',
      structuralTags: ['cross-validation'], sourceDomains: ['ml'], steps: ['split'],
    })
  } finally { meta.close() }
}

test('AR1 冷热分层迁移 + 冷指针断链检测 + sha256 校验无损回迁', () => {
  const t = makeTmp('prts-cold-1-')
  try {
    const hotRoot = join(t.dir, 'hot')
    const coldRoot = join(t.dir, 'cold')
    mkdirSync(hotRoot, { recursive: true })
    const artifactPath = join(hotRoot, 'heavy-tensor.bin')
    const payload = Buffer.from('0123456789ABCDEF'.repeat(512))
    writeFileSync(artifactPath, payload)

    const mig = migrateToColdTier({ hotFilePath: artifactPath, coldRoot, nowMs: 5000 })
    assert.equal(existsSync(artifactPath), false, '热区原文件迁移后应清理')
    assert.equal(existsSync(mig.pointerPath), true, '热区应留下冷指针')
    assert.equal(existsSync(mig.coldPath), true, '冷盘应存有实体副本')

    const v1 = verifyColdLinks(hotRoot, coldRoot)
    assert.equal(v1.total, 1)
    assert.equal(v1.ok, 1)
    assert.equal(v1.broken.length, 0)

    // 无损回迁到热区
    const hydrated = hydrateFromColdTier(mig.pointerPath, coldRoot)
    assert.equal(hydrated.restoredPath, artifactPath)
    assert.deepEqual(readFileSync(artifactPath), payload)

    // 冷盘篡改 → verifyColdLinks 报警 & hydrateFromColdTier fail-closed
    writeFileSync(mig.coldPath, Buffer.alloc(payload.length, 0xff))
    const v2 = verifyColdLinks(hotRoot, coldRoot)
    assert.equal(v2.ok, 0)
    assert.equal(v2.broken.length, 1)
    assert.throws(() => hydrateFromColdTier(mig.pointerPath, coldRoot), /损坏|篡改/)
  } finally {
    t.cleanup()
  }
})

test('AR2 加密增量备份（防错口令/篡改）与端到端一键灾备演练 runDisasterRecoveryDrill', () => {
  const t = makeTmp('prts-bk-1-')
  try {
    const pass = 'doctor-passphrase-2026'
    const secret = Buffer.from('sensitive prts archive payload')
    const enc = encryptBytes(secret, pass)
    assert.deepEqual(decryptBytes(enc, pass), secret)
    assert.throws(() => decryptBytes(enc, 'wrong-pass'))
    const tampered = Buffer.from(enc)
    tampered[tampered.length - 1]! ^= 0xff
    assert.throws(() => decryptBytes(tampered, pass))

    const dataRoot = join(t.dir, 'data')
    const backupRoot = join(t.dir, 'backups')
    seedDataRoot(dataRoot)

    // 首次全量加密快照
    const snap1 = createEncryptedBackup({
      dataRoot, backupRoot, passphrase: pass, snapshotId: 'snap-1', nowMs: 1000,
    })
    assert.ok(snap1.writtenFiles.length >= 6)
    assert.equal(snap1.reusedFiles.length, 0)

    // 仅改动 memory.sqlite，二次增量备份其余未变库必须直接复用（零重复加密落盘）
    const mem = MemoryStore.open(join(dataRoot, 'memory.sqlite'))
    try {
      mem.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 1, speaker: 'assistant', text: '已确认 A-107' })
    } finally { mem.close() }

    const snap2 = createEncryptedBackup({
      dataRoot, backupRoot, passphrase: pass, baseSnapshotId: 'snap-1', snapshotId: 'snap-2', nowMs: 2000,
    })
    assert.ok(snap2.writtenFiles.includes('memory.sqlite'))
    assert.ok(snap2.reusedFiles.includes('core.sqlite'))
    assert.ok(snap2.reusedFiles.includes('persona.sqlite'))
    assert.equal(existsSync(join(snap2.snapshotDir, 'core.sqlite.enc')), false)

    // 从增量快照完整恢复到全新目录并核对链与行数
    const restoreDir = join(t.dir, 'restored-inc')
    const res = restoreEncryptedBackup({
      backupRoot, snapshotId: 'snap-2', targetDataRoot: restoreDir, passphrase: pass,
    })
    assert.equal(res.counts.mem_turns, 2)
    assert.equal(res.counts.mem_facts, 1)
    assert.equal(res.chains['memory.sqlite']?.ok, true)
    assert.equal(res.chains['meta-assets.sqlite']?.ok, true)

    // 端到端一键灾备演练（含 RTO 检查）
    const drill = runDisasterRecoveryDrill({
      dataRoot,
      workDir: join(t.dir, 'drill-work'),
      passphrase: pass,
      rtoLimitMs: 600_000,
    })
    assert.equal(drill.ok, true)
    assert.equal(drill.withinRto, true)
    assert.equal(drill.counts.mem_turns, 2)
  } finally {
    t.cleanup()
  }
})
