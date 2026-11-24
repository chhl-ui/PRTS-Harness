/**
 * A11 完整备份恢复与核心组件替换演练冻结套件验收脚本（10/10）：
 * - 全程在 os.tmpdir() 隔离目录运行，零写入 C:\prts-data；
 * - 覆盖全 10 库（6 链库 + kb + proactive + reminders + cost）加密增量灾备/还原/明文归档往返、
 *   以及模型提供方切换（deepseek <-> llama-sage-q4/q8）与生成适配器替换演练。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEncryptedBackup, restoreEncryptedBackup, runDisasterRecoveryDrill } from '../src/archive/backup.ts'
import { AuditLog } from '../src/audit/index.ts'
import { Authority, cap, classify } from '../src/authority/index.ts'
import { exportArchive, importArchive } from '../src/cli/archive.ts'
import { initCoreDb } from '../src/core/init.ts'
import { consolidationPriceFromEnv, openCostStore, resolveActiveModelPrice, withGenerationCost } from '../src/cost/index.ts'
import { EmotionStore } from '../src/emotion/index.ts'
import { KbStore } from '../src/kb/index.ts'
import { Ledger } from '../src/ledger/index.ts'
import { applySessionCards, MemoryStore } from '../src/memory/index.ts'
import { PersonaStore } from '../src/persona/index.ts'
import { openProactiveStore } from '../src/proactive/index.ts'
import { openReminderStore } from '../src/reminders/index.ts'
import { applyProfileEnv, readProfile, writeProfile } from '../src/runtime/model-profile.ts'
import { MetaAssetGraph, SkillStore } from '../src/skills/index.ts'

const OWNER = { kind: 'owner' }
const model = (sessionId = 's-a11') => ({ kind: 'model', sessionId })

function sha256Text(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex')
}

function seedFullDataRoot(dataRoot, wsDir) {
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(wsDir, { recursive: true })

  const artifact = join(wsDir, 'lens-report.json')
  writeFileSync(artifact, JSON.stringify({ effl: 50.0 }), 'utf8')
  const solver = join(wsDir, 'solver.py')
  writeFileSync(solver, 'print(50.0)\n', 'utf8')

  const corePath = join(dataRoot, 'core.sqlite')
  initCoreDb(corePath)
  const ledger = Ledger.open(corePath)
  let taskId
  try {
    const t = ledger.create(OWNER, {
      title: 'A11 跨迁移光学计算任务',
      objective: '验证迁移前后任务与 6 字段 repro 完整保留',
      acceptance: { kind: 'owner-confirm' },
    })
    const a = ledger.activate(OWNER, { id: t.id, revision: t.revision })
    ledger.beginStep(model(), t.id, { stepNo: 1, name: 'solve', idempotent: true })
    ledger.endStep(model(), t.id, 1, { status: 'succeeded' })
    ledger.addEvidence(model(), { id: t.id, revision: ledger.get(t.id).revision }, {
      artifactPath: artifact,
      producedBy: 's-a11/1',
      repro: {
        command: 'python solver.py',
        codeSha256: sha256Text('print(50.0)\n'),
        inputSha256s: { 'solver.py': sha256Text('print(50.0)\n') },
        envFingerprint: 'python-3.14.7-win32',
        seed: 42,
        tolerance: '1e-6',
      },
    })
    taskId = a.id
  } finally { ledger.close() }

  const auth = Authority.open(corePath, { workspaceRoots: [wsDir], protectedRoots: [dataRoot] })
  try {
    auth.issueGrant({ subject: 'model', capability: cap.net('docs.optics.org'), expiresAt: null })
  } finally { auth.close() }

  const mem = MemoryStore.open(join(dataRoot, 'memory.sqlite'))
  try {
    const tid = mem.recordTurn({ actor: 'owner', sessionId: 's-a11', turnIndex: 0, speaker: 'user', text: '光学参考波长采用 d 线 587.6nm' })
    applySessionCards(mem, {
      sessionId: 's-a11',
      sourceTurnIds: [tid],
      cards: {
        preferences: [{ statement: '光学设计默认使用 d 线 587.6nm', when: '镜头设计', confidence: 0.95 }],
        states: [],
        dropped: 0,
      },
    })
    mem.createIntent({ actor: 'owner', conditionRaw: '明日检查', action: '复核归档', fireAtMs: Date.now() + 120_000 })
  } finally { mem.close() }

  const persona = PersonaStore.open(join(dataRoot, 'persona.sqlite'))
  try {
    persona.define(OWNER, { preset: 'prts', core: '你是 PRTS。', style: '冷静、严谨' })
    persona.switchTo(OWNER, 'prts')
  } finally { persona.close() }

  const skills = SkillStore.open(join(dataRoot, 'skills.sqlite'))
  try {
    const sid = skills.propose(OWNER, { title: 'ABCD 校核法', trigger: '光学求解后', steps: ['解析对比'], pitfalls: ['单位混用'] })
    const ev = skills.evaluate(OWNER, { id: sid, revision: 1 }, { verdict: 'adopt', basis: '标准方法' })
    skills.adopt(OWNER, { id: sid, revision: ev.revision })
  } finally { skills.close() }

  const emotion = EmotionStore.open(join(dataRoot, 'emotion.sqlite'))
  try {
    emotion.update(OWNER, { valence: 0.35, arousal: 0.2, label: '专注', reason: 'A11 基线' })
  } finally { emotion.close() }

  const meta = MetaAssetGraph.open(join(dataRoot, 'meta-assets.sqlite'))
  try {
    meta.propose(OWNER, {
      kind: 'methodology',
      tier: 'soft',
      title: '双步长收敛检验',
      summary: '比较 h 与 h/2',
      structuralTags: ['convergence'],
      sourceDomains: ['optics'],
      steps: ['步长 h', '步长 h/2'],
    })
  } finally { meta.close() }

  const kb = KbStore.open(join(dataRoot, 'kb.sqlite'))
  try {
    kb.ingest({
      uri: 'optics:handbook-1',
      title: 'Optics Handbook',
      sourceTrust: 'owner',
      content: 'For thin lens in air, 1/f = (n - 1)(1/R1 - 1/R2) at d-line 587.6nm.',
    })
  } finally { kb.close() }

  const pro = openProactiveStore(join(dataRoot, 'proactive.sqlite'))
  try {
    pro.record({ sessionId: 's-a11', turn: 1, memoryId: 'fact-1', kind: 'fact', score: 0.9, mentionedAtMs: Date.now() })
  } finally { pro.close() }

  const rem = openReminderStore(join(dataRoot, 'reminders.sqlite'))
  try {
    rem.record({ taskId, kind: 'task-idle', sessionId: 's-a11', notifiedAtMs: Date.now() })
  } finally { rem.close() }

  const cost = openCostStore(join(dataRoot, 'cost.sqlite'))
  try {
    cost.record({ kind: 'model', inputTokens: 1200, outputTokens: 300, usd: 0.0005 })
    cost.record({ kind: 'consolidation', inputTokens: 800, outputTokens: 100, usd: 0 })
  } finally { cost.close() }

  return { taskId }
}

const frozen = JSON.parse(
  readFileSync(new URL('../bench/migration-a11-frozen.json', import.meta.url), 'utf8'),
)
const frozenSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
assert.equal(frozenSha, frozen.contentSha256, 'frozen tasks hash mismatch')

const root = mkdtempSync(join(tmpdir(), 'prts-a11-'))
const sharedData = join(root, 'shared-data')
const sharedWs = join(root, 'shared-ws')
const seeded = seedFullDataRoot(sharedData, sharedWs)

const runners = {
  async B01() {
    for (const f of [
      'core.sqlite', 'memory.sqlite', 'persona.sqlite', 'skills.sqlite',
      'emotion.sqlite', 'meta-assets.sqlite', 'kb.sqlite',
      'proactive.sqlite', 'reminders.sqlite', 'cost.sqlite',
    ]) {
      assert.ok(existsSync(join(sharedData, f)), `missing ${f}`)
    }
    const l = Ledger.open(join(sharedData, 'core.sqlite'), { readOnly: true })
    try {
      const ev = l.evidence(seeded.taskId)
      assert.equal(ev.length, 1)
      assert.equal(ev[0]?.repro?.command, 'python solver.py')
      assert.equal(ev[0]?.repro?.tolerance, '1e-6')
    } finally { l.close() }
  },
  async B02(dir) {
    const backupRoot = join(dir, 'vault')
    const s1 = createEncryptedBackup({ dataRoot: sharedData, backupRoot, passphrase: 'a11-secret-passphrase', snapshotId: 'snap-1' })
    assert.equal(s1.writtenFiles.length, 10)
    const s2 = createEncryptedBackup({
      dataRoot: sharedData,
      backupRoot,
      passphrase: 'a11-secret-passphrase',
      baseSnapshotId: 'snap-1',
      snapshotId: 'snap-2',
    })
    assert.equal(s2.reusedFiles.length, 10)
    assert.equal(s2.writtenFiles.length, 0)

    // Wrong passphrase fail-closed
    assert.throws(() => restoreEncryptedBackup({
      backupRoot,
      snapshotId: 'snap-1',
      targetDataRoot: join(dir, 'wrong-pass'),
      passphrase: 'wrong-passphrase',
    }))

    // Tampered ciphertext fail-closed
    const encFile = join(backupRoot, 'snap-1', 'memory.sqlite.enc')
    const buf = readFileSync(encFile)
    buf[buf.length - 1] ^= 0xff
    writeFileSync(encFile, buf)
    assert.throws(() => restoreEncryptedBackup({
      backupRoot,
      snapshotId: 'snap-1',
      targetDataRoot: join(dir, 'tampered'),
      passphrase: 'a11-secret-passphrase',
    }))
  },
  async B03(dir) {
    const res = runDisasterRecoveryDrill({
      dataRoot: sharedData,
      workDir: join(dir, 'drill'),
      passphrase: 'a11-drill-passphrase',
      rtoLimitMs: 30_000,
    })
    assert.equal(res.ok, true)
    assert.equal(res.withinRto, true)
    assert.equal(res.restoredFiles.length, 10)
    for (const [k, v] of Object.entries(res.chains)) {
      assert.equal(v.ok, true, `chain ${k} failed after restore`)
    }
  },
  async B04(dir) {
    const archDir = join(dir, 'archive-out')
    const importDir = join(dir, 'imported-root')
    exportArchive({ dataRoot: sharedData, outDir: archDir })
    importArchive({ archiveDir: archDir, dataRoot: importDir })

    const l = Ledger.open(join(importDir, 'core.sqlite'), { readOnly: true })
    const m = MemoryStore.open(join(importDir, 'memory.sqlite'))
    const kb = KbStore.open(join(importDir, 'kb.sqlite'))
    try {
      assert.equal(l.get(seeded.taskId).phase, 'active')
      assert.equal(l.evidence(seeded.taskId)[0]?.repro?.command, 'python solver.py')
      assert.ok(m.search({ text: '587.6nm', limit: 5, factQuota: 2 }).length >= 1)
      assert.ok(kb.search({ query: 'thin lens', limit: 5 }).length >= 1)
    } finally {
      kb.close()
      m.close()
      l.close()
    }
  },
  async B05(dir) {
    const backupRoot = join(dir, 'vault')
    const restoreDir = join(dir, 'restored')
    const s = createEncryptedBackup({ dataRoot: sharedData, backupRoot, passphrase: 'a11-b05-passphrase' })
    restoreEncryptedBackup({ backupRoot, snapshotId: s.snapshotId, targetDataRoot: restoreDir, passphrase: 'a11-b05-passphrase' })

    const l = Ledger.open(join(restoreDir, 'core.sqlite'))
    try {
      const snap = l.get(seeded.taskId)
      const c = l.claimDone(model(), { id: seeded.taskId, revision: snap.revision }, { requireReproCapsule: true })
      const d = l.ownerAccept({ id: seeded.taskId, revision: c.revision })
      assert.equal(d.phase, 'done')
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async C01(dir) {
    const dRoot = join(dir, 'data')
    const env = { PRTS_PRICE_INPUT_PER_M: '0.28', PRTS_PRICE_OUTPUT_PER_M: '0.42' }
    writeProfile(dRoot, 'deepseek')
    const pCloud = applyProfileEnv(dRoot, env)
    assert.equal(pCloud?.id, 'deepseek')
    assert.equal(resolveActiveModelPrice(Boolean(pCloud && pCloud.placeholderKey !== ''), env).inputPerM, 0.28)

    writeProfile(dRoot, 'llama-sage-q4')
    const pLocal = applyProfileEnv(dRoot, env)
    assert.equal(pLocal?.id, 'llama-sage-q4')
    assert.equal(env.DEEPSEEK_BASE_URL, 'http://127.0.0.1:18080')
    assert.equal(env.PRTS_LLM_MODEL, 'sage-a1.5-q4')
    assert.equal(env.DSH_CONTEXT_WINDOW, '131072')
    assert.equal(resolveActiveModelPrice(Boolean(pLocal && pLocal.placeholderKey !== ''), env).inputPerM, 0)
  },
  async C02(dir) {
    const dRoot = join(dir, 'data')
    const env = { PRTS_PRICE_INPUT_PER_M: '0.28', PRTS_PRICE_OUTPUT_PER_M: '0.42' }
    writeProfile(dRoot, 'llama-sage-q4')
    applyProfileEnv(dRoot, env)
    writeProfile(dRoot, 'llama-sage-q8')
    const q8 = applyProfileEnv(dRoot, env)
    assert.equal(q8?.model, 'sage-a1.5-q8')
    assert.equal(env.DSH_CONTEXT_WINDOW, '65536')

    writeProfile(dRoot, 'deepseek')
    const cloud = applyProfileEnv(dRoot, env)
    assert.equal(cloud?.id, 'deepseek')
    assert.equal(env.DEEPSEEK_BASE_URL, undefined)
    assert.equal(env.PRTS_LLM_MODEL, undefined)
    assert.equal(env.DSH_CONTEXT_WINDOW, '1000000')
    assert.equal(resolveActiveModelPrice(Boolean(cloud && cloud.placeholderKey !== ''), env).inputPerM, 0.28)
  },
  async C03() {
    writeProfile(sharedData, 'llama-sage-q4')
    assert.equal(readProfile(sharedData).id, 'llama-sage-q4')
    writeProfile(sharedData, 'deepseek')
    assert.equal(readProfile(sharedData).id, 'deepseek')

    const l = Ledger.open(join(sharedData, 'core.sqlite'), { readOnly: true })
    const m = MemoryStore.open(join(sharedData, 'memory.sqlite'))
    const kb = KbStore.open(join(sharedData, 'kb.sqlite'))
    try {
      assert.equal(l.get(seeded.taskId).title, 'A11 跨迁移光学计算任务')
      assert.equal(l.evidence(seeded.taskId)[0]?.repro?.tolerance, '1e-6')
      assert.ok(m.search({ text: '587.6nm', limit: 5, factQuota: 2 }).length >= 1)
      assert.ok(kb.search({ query: 'thin lens', limit: 5 }).length >= 1)
    } finally {
      kb.close()
      m.close()
      l.close()
    }
  },
  async C04() {
    writeProfile(sharedData, 'llama-sage-q8')
    const auth = Authority.open(join(sharedData, 'core.sqlite'), { workspaceRoots: [sharedWs], protectedRoots: [sharedData] })
    try {
      auth.registerPrimarySession('s-c04')
      assert.equal(auth.decide({ sessionId: 's-c04', callId: 'c1', tool: 'fetch', capabilities: classify('fetch', { url: 'https://docs.optics.org/x' }) }).kind, 'allow')
      assert.equal(auth.decide({ sessionId: 's-c04', callId: 'c2', tool: 'read', capabilities: classify('read', { file_path: join(sharedData, 'core.sqlite') }) }).kind, 'deny')
    } finally { auth.close() }
  },
  async C05(dir) {
    const store = openCostStore(join(dir, 'cost.sqlite'))
    try {
      const cloudGen = {
        model: 'deepseek-chat',
        async generate() { return 'cloud' },
        async generateWithUsage() { return { text: 'cloud', usage: { inputTokens: 100_000, outputTokens: 10_000 } } },
      }
      const localGen = {
        model: 'sage-a1.5-q4',
        async generate() { return 'local' },
        async generateWithUsage() { return { text: 'local', usage: { inputTokens: 200_000, outputTokens: 20_000 } } },
      }
      const m1 = withGenerationCost(cloudGen, {
        cost: store,
        price: consolidationPriceFromEnv({ PRTS_PRICE_CONSOLIDATION_INPUT_PER_M: '0.28', PRTS_PRICE_CONSOLIDATION_OUTPUT_PER_M: '0.42' }),
      })
      const m2 = withGenerationCost(localGen, {
        cost: store,
        price: consolidationPriceFromEnv({}),
      })
      await m1.generateWithUsage('p1')
      await m2.generateWithUsage('p2')
      const sum = store.summary()
      assert.equal(sum.consolidation.inputTokens, 300_000)
      assert.equal(sum.consolidation.outputTokens, 30_000)
      assert.ok(sum.consolidation.usd > 0)
    } finally { store.close() }
  },
}

const results = []
for (const item of frozen.tasks) {
  const dir = join(root, item.id)
  mkdirSync(dir, { recursive: true })
  const t0 = Date.now()
  try {
    await runners[item.id](dir)
    results.push({ id: item.id, group: item.group, ok: true, elapsedMs: Date.now() - t0 })
  } catch (err) {
    results.push({
      id: item.id,
      group: item.group,
      ok: false,
      elapsedMs: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

const passed = results.filter((r) => r.ok).length
const verdict = passed >= frozen.threshold.minPass ? 'PASS' : 'FAIL'
const report = {
  schemaVersion: frozen.schemaVersion,
  ranAt: new Date().toISOString(),
  total: frozen.tasks.length,
  passed,
  minPass: frozen.threshold.minPass,
  verdict,
  results,
}

const outPath = process.env.A11_OUT ?? 'C:/prts-benchmark/migration-a11-2026-11-24/verify-result.json'
mkdirSync(join(outPath, '..'), { recursive: true })
writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8')
console.log(`[A11] ${verdict}: ${passed}/${report.total} passed -> ${outPath}`)
for (const r of results.filter((x) => !x.ok)) {
  console.error(`  FAIL ${r.id}: ${r.error}`)
}

try {
  rmSync(root, { recursive: true, force: true })
} catch { /* ignore */ }

process.exit(verdict === 'PASS' ? 0 : 1)
