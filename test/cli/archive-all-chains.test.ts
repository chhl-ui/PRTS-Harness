/**
 * P0.5-a / C4：V1-12 全 5 条链库（memory / core / persona / skills / emotion）导出/导入与链校验。
 *
 * 覆盖目标：
 * 1. 导出产出 5 个数据库副本，manifest 记录 5 份 sha256、全表条数与 5 项链状态；
 * 2. 导入到全新 dataRoot 后，条数一致、6 条链全部 verifyChain 通过、rebuildProjections 后投影一致；
 * 3. 归档文件被篡改时被 sha256 校验拒绝；
 * 4. 链本身断裂时导出记录 brokenAtSeq，导入时被链校验拒绝。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AuditLog } from '../../src/audit/index.ts'
import { exportArchive, importArchive, type ArchiveManifest } from '../../src/cli/archive.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { EmotionStore } from '../../src/emotion/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { PersonaStore } from '../../src/persona/index.ts'
import { MetaAssetGraph, SkillStore, type SkillId } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function seedAllFiveStores(dataRoot: string) {
  mkdirSync(dataRoot, { recursive: true })

  // 1. memory.sqlite
  const memory = MemoryStore.open(join(dataRoot, 'memory.sqlite'))
  try {
    memory.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: '我住在杭州' })
    memory.assertFact({
      actor: 'owner', subject: '博士', predicate: '居住', object: '杭州',
      provenance: 'stated', confirmationBasis: 'owner-stated',
    })
  } finally { memory.close() }

  // 2. core.sqlite (ledger + audit 双链)
  const corePath = join(dataRoot, 'core.sqlite')
  initCoreDb(corePath)
  const ledger = Ledger.open(corePath)
  let taskId: string
  try {
    const t = ledger.create(OWNER, {
      title: '核对全量归档', objective: '5 库全部导出与校验', acceptance: { kind: 'owner-confirm' },
    })
    ledger.activate(OWNER, { id: t.id, revision: t.revision })
    taskId = t.id
  } finally { ledger.close() }
  const audit = AuditLog.open(corePath)
  try {
    audit.append(OWNER, { kind: 'clock.stopped', consecutive: 1, why: '归档测试事件' })
  } finally { audit.close() }

  // 3. persona.sqlite
  const persona = PersonaStore.open(join(dataRoot, 'persona.sqlite'))
  try {
    persona.define(OWNER, { preset: 'prts', core: '你是 PRTS。', style: '冷静、精确' })
    persona.switchTo(OWNER, 'prts')
  } finally { persona.close() }

  // 4. skills.sqlite
  const skills = SkillStore.open(join(dataRoot, 'skills.sqlite'))
  let skillId: SkillId
  try {
    skillId = skills.propose(OWNER, {
      title: '导出前核对全链',
      trigger: '执行归档导出时',
      steps: ['逐库 VACUUM INTO', '逐链 verifyChain'],
      pitfalls: ['漏掉 skills 或 emotion 库'],
    })
    const ev = skills.evaluate(OWNER, { id: skillId, revision: 1 }, { verdict: 'adopt', basis: '覆盖 5 链库' })
    skills.adopt(OWNER, { id: skillId, revision: ev.revision })
  } finally { skills.close() }

  // 5. emotion.sqlite
  const emotion = EmotionStore.open(join(dataRoot, 'emotion.sqlite'))
  try {
    emotion.update(OWNER, { valence: 0.45, arousal: 0.3, label: '平稳', reason: '归档一致性基线' })
  } finally { emotion.close() }

  // 6. meta-assets.sqlite
  const metaAssets = MetaAssetGraph.open(join(dataRoot, 'meta-assets.sqlite'))
  let assetId: string
  try {
    const proposed = metaAssets.propose(OWNER, {
      kind: 'methodology',
      tier: 'soft',
      title: '收敛阶双步长核验法',
      summary: '用 h 与 h/2 网格步长比值对照独立解析解',
      structuralTags: ['grid-convergence', 'numerical-verification'],
      sourceDomains: ['quantum-mechanics'],
      steps: ['在步长 h 求解', '在步长 h/2 求解', '检验误差比值收敛阶'],
    })
    assetId = proposed.id
  } finally { metaAssets.close() }

  return { taskId, skillId, assetId }
}

test('AC1 导出产出全部 6 个链库，manifest 记录 6 份 sha256、表条数与链状态', () => {
  const t = makeTmp('prts-arch-all-1-')
  try {
    const dataRoot = join(t.dir, 'data')
    seedAllFiveStores(dataRoot)
    const outDir = join(t.dir, 'out')

    const r = exportArchive({ dataRoot, outDir })

    for (const file of ['memory.sqlite', 'core.sqlite', 'persona.sqlite', 'skills.sqlite', 'emotion.sqlite', 'meta-assets.sqlite']) {
      assert.ok(existsSync(join(outDir, file)), `导出目录必须包含 ${file}`)
      assert.match(r.sha256[file] ?? '', /^[0-9a-f]{64}$/, `${file} sha256 格式正确`)
    }

    const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')) as ArchiveManifest
    assert.equal(manifest.counts.mem_turns, 1)
    assert.equal(manifest.counts.mem_facts, 1)
    assert.equal(manifest.counts.ledger_events, 2)
    assert.equal(manifest.counts.audit_events, 1)
    assert.equal(manifest.counts.tasks, 1)
    assert.equal(manifest.counts.persona_presets, 1)
    assert.equal(manifest.counts.skill_events, 3)
    assert.equal(manifest.counts.skills, 1)
    assert.equal(manifest.counts.emotion_events, 1)
    assert.equal(manifest.counts.emotion_state, 1)
    assert.equal(manifest.counts.meta_asset_events, 1)
    assert.equal(manifest.counts.meta_assets, 1)

    assert.equal(manifest.chain.memory.ok, true)
    assert.equal(manifest.chain.core.ok, true)
    assert.equal(manifest.chain.persona?.ok, true)
    assert.equal(manifest.chain.skills?.ok, true)
    assert.equal(manifest.chain.emotion?.ok, true)
    assert.equal(manifest.chain.metaAssets?.ok, true)
  } finally { t.cleanup() }
})

test('AC2 导入到全新 dataRoot：7 条链全过，rebuildProjections 后投影一致', () => {
  const t = makeTmp('prts-arch-all-2-')
  try {
    const src = join(t.dir, 'src')
    const { taskId, skillId, assetId } = seedAllFiveStores(src)
    const outDir = join(t.dir, 'out')
    exportArchive({ dataRoot: src, outDir })

    const dst = join(t.dir, 'fresh')
    const res = importArchive({ archiveDir: outDir, dataRoot: dst })
    assert.equal(res.counts.skill_events, 3)
    assert.equal(res.counts.skills, 1)
    assert.equal(res.counts.emotion_events, 1)
    assert.equal(res.counts.emotion_state, 1)
    assert.equal(res.counts.meta_asset_events, 1)
    assert.equal(res.counts.meta_assets, 1)

    const memory = MemoryStore.open(join(dst, 'memory.sqlite'))
    try {
      assert.equal(memory.verifyChain().ok, true)
      memory.rebuildProjections()
      assert.equal(memory.search({ text: '杭州' }).length > 0, true)
    } finally { memory.close() }

    const ledger = Ledger.open(join(dst, 'core.sqlite'))
    try {
      assert.equal(ledger.verifyChain().ok, true)
      ledger.rebuildProjections()
      assert.equal(ledger.get(taskId as never).phase, 'active')
    } finally { ledger.close() }

    const audit = AuditLog.open(join(dst, 'core.sqlite'))
    try {
      assert.equal(audit.verifyChain().ok, true)
      audit.rebuildProjections()
      assert.equal(audit.query({ kinds: ['clock.stopped'] }).length, 1)
    } finally { audit.close() }

    const persona = PersonaStore.open(join(dst, 'persona.sqlite'))
    try {
      assert.equal(persona.verifyChain().ok, true)
      persona.rebuildProjections()
      assert.equal(persona.activePreset(), 'prts')
      assert.equal(persona.get('prts')?.style, '冷静、精确')
    } finally { persona.close() }

    const skills = SkillStore.open(join(dst, 'skills.sqlite'))
    try {
      assert.equal(skills.verifyChain().ok, true)
      skills.rebuildProjections()
      const snap = skills.get(skillId)
      assert.equal(snap?.phase, 'active')
      assert.equal(snap?.title, '导出前核对全链')
    } finally { skills.close() }

    const emotion = EmotionStore.open(join(dst, 'emotion.sqlite'))
    try {
      assert.equal(emotion.verifyChain().ok, true)
      emotion.rebuildProjections()
      const state = emotion.get()
      assert.equal(state?.label, '平稳')
      assert.equal(state?.valence, 0.45)
    } finally { emotion.close() }

    const metaAssets = MetaAssetGraph.open(join(dst, 'meta-assets.sqlite'))
    try {
      assert.equal(metaAssets.verifyChain().ok, true)
      metaAssets.rebuildProjections()
      const asset = metaAssets.get(assetId)
      assert.equal(asset?.phase, 'candidate')
      assert.equal(asset?.title, '收敛阶双步长核验法')
    } finally { metaAssets.close() }
  } finally { t.cleanup() }
})

for (const target of ['skills.sqlite', 'emotion.sqlite', 'meta-assets.sqlite'] as const) {
  test(`AC3 篡改归档内 ${target} 字节 → importArchive 因 sha256 不符拒绝`, () => {
    const t = makeTmp('prts-arch-tamper-')
    try {
      const src = join(t.dir, 'src')
      seedAllFiveStores(src)
      const outDir = join(t.dir, 'out')
      exportArchive({ dataRoot: src, outDir })

      const p = join(outDir, target)
      writeFileSync(p, Buffer.concat([readFileSync(p), Buffer.from([1])]))

      assert.throws(
        () => importArchive({ archiveDir: outDir, dataRoot: join(t.dir, 'dst') }),
        /sha256|校验|损坏/,
      )
    } finally { t.cleanup() }
  })
}

test('AC4 skills / emotion / meta-assets 链断裂：导出入档 brokenAtSeq 且导入拒绝', () => {
  for (const spec of [
    { file: 'skills.sqlite', table: 'skill_events', field: 'skills' as const },
    { file: 'emotion.sqlite', table: 'emotion_events', field: 'emotion' as const },
    { file: 'meta-assets.sqlite', table: 'meta_asset_events', field: 'metaAssets' as const },
  ]) {
    const t = makeTmp(`prts-arch-broken-${spec.field}-`)
    try {
      const src = join(t.dir, 'src')
      seedAllFiveStores(src)
      const db = new DatabaseSync(join(src, spec.file))
      try {
        db.prepare(`UPDATE ${spec.table} SET hash = ? WHERE seq = 1`).run('deadbeef'.repeat(8))
      } finally { db.close() }

      const outDir = join(t.dir, 'out')
      exportArchive({ dataRoot: src, outDir })
      const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')) as ArchiveManifest
      assert.equal(manifest.chain[spec.field]?.ok, false, `${spec.file} 断链必须在 manifest 留痕`)
      assert.equal(manifest.chain[spec.field]?.brokenAtSeq, 1)

      assert.throws(
        () => importArchive({ archiveDir: outDir, dataRoot: join(t.dir, 'dst') }),
        new RegExp(`${spec.file}.*第 1 条断裂`),
      )
    } finally { t.cleanup() }
  }
})
