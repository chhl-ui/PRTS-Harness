/**
 * A06 故障恢复与无重复外部效果冻结套件验收脚本（20/20）：
 * - 全程在 os.tmpdir() 隔离目录运行，零写入 C:\prts-data；
 * - 包含真实 Node 子进程 SIGKILL 崩溃、非幂等/幂等重试、无重复写、网络/超时重试、
 *   WAL 崩溃、projection 重建与加密灾备复活。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createEncryptedBackup, restoreEncryptedBackup } from '../src/archive/backup.ts'
import { AuditLog } from '../src/audit/index.ts'
import { Ledger, LedgerError } from '../src/ledger/index.ts'

const OWNER = { kind: 'owner' }
const model = (sessionId = 's-a06') => ({ kind: 'model', sessionId })

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

function expectLedgerCode(fn, code) {
  let caught
  try {
    fn()
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof LedgerError, `expected LedgerError(${code}), got ${String(caught)}`)
  assert.equal(caught.code, code)
}

async function spawnSigkillChild(scriptPath, args) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', scriptPath, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  let sawReady = false
  child.stderr?.on('data', (c) => { stderr += String(c) })
  await new Promise((resolve, reject) => {
    let stdout = ''
    child.stdout?.on('data', (c) => {
      stdout += String(c)
      if (stdout.includes('READY') && !sawReady) {
        sawReady = true
        child.kill('SIGKILL')
      }
    })
    child.once('exit', () => resolve())
    child.once('error', reject)
  })
  assert.ok(sawReady, `crash-helper exited before READY: ${stderr}`)
  return { stderr }
}

const frozen = JSON.parse(
  readFileSync(new URL('../bench/recovery-a06-frozen.json', import.meta.url), 'utf8'),
)
const frozenSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
assert.equal(frozenSha, frozen.contentSha256, 'frozen tasks hash mismatch')

const root = mkdtempSync(join(tmpdir(), 'prts-a06-'))
const ledgerUrl = pathToFileURL(join(process.cwd(), 'src/ledger/index.ts')).href
const auditUrl = pathToFileURL(join(process.cwd(), 'src/audit/index.ts')).href

const childHelper = join(root, 'crash-helper.mjs')
writeFileSync(childHelper, `
import { appendFileSync } from 'node:fs'
import { Ledger } from ${JSON.stringify(ledgerUrl)}
import { AuditLog } from ${JSON.stringify(auditUrl)}

const [mode, dbPath, extra] = process.argv.slice(2)
const OWNER = { kind: 'owner' }
const model = (sessionId = 's-a06') => ({ kind: 'model', sessionId })

const ledger = Ledger.open(dbPath)
if (mode === 'r01') {
  const t = ledger.create(OWNER, { title: 'R01', objective: 'pending crash', acceptance: { kind: 'owner-confirm' } })
  const a = ledger.activate(OWNER, { id: t.id, revision: t.revision })
  ledger.bindSession(OWNER, { id: a.id, revision: a.revision }, 'sess-r01')
} else if (mode === 'r02') {
  const t = ledger.create(OWNER, { title: 'R02', objective: 'non-idempotent', acceptance: { kind: 'owner-confirm' } })
  ledger.activate(OWNER, { id: t.id, revision: t.revision })
  ledger.beginStep(model(), t.id, { stepNo: 1, name: 'step1', idempotent: true })
  ledger.endStep(model(), t.id, 1, { status: 'succeeded' })
  ledger.beginStep(model(), t.id, { stepNo: 2, name: 'step2', idempotent: false })
} else if (mode === 'r03') {
  const t = ledger.create(OWNER, { title: 'R03', objective: 'idempotent', acceptance: { kind: 'owner-confirm' } })
  ledger.activate(OWNER, { id: t.id, revision: t.revision })
  ledger.beginStep(model(), t.id, { stepNo: 1, name: 'step1', idempotent: true })
  appendFileSync(extra, 'effect-1\\n', 'utf8')
} else if (mode === 'r04') {
  const t = ledger.create(OWNER, { title: 'R04', objective: 'mixed steps', acceptance: { kind: 'owner-confirm' } })
  ledger.activate(OWNER, { id: t.id, revision: t.revision })
  ledger.beginStep(model(), t.id, { stepNo: 1, name: 's1', idempotent: true })
  ledger.endStep(model(), t.id, 1, { status: 'succeeded' })
  ledger.beginStep(model(), t.id, { stepNo: 2, name: 's2', idempotent: true })
  ledger.endStep(model(), t.id, 2, { status: 'failed', error: 'transient' })
  ledger.beginStep(model(), t.id, { stepNo: 3, name: 's3', idempotent: false })
} else if (mode === 'r05-a') {
  const t = ledger.create(OWNER, { title: 'R05', objective: 'double crash', acceptance: { kind: 'owner-confirm' } })
  ledger.activate(OWNER, { id: t.id, revision: t.revision })
  ledger.beginStep(model(), t.id, { stepNo: 1, name: 's1', idempotent: false })
} else if (mode === 'r05-b') {
  ledger.recoverOnStartup()
  const t = ledger.list()[0]
  ledger.retryUnknownStep(OWNER, t.id, 1)
  ledger.endStep(OWNER, t.id, 1, { status: 'succeeded' })
  ledger.beginStep(model(), t.id, { stepNo: 2, name: 's2', idempotent: true })
} else if (mode === 'r10') {
  const t = ledger.create(OWNER, { title: 'R10', objective: 'append once', acceptance: { kind: 'owner-confirm' } })
  ledger.activate(OWNER, { id: t.id, revision: t.revision })
  ledger.beginStep(model(), t.id, { stepNo: 1, name: 'write-once', idempotent: false })
  appendFileSync(extra, 'committed-row-1\\n', 'utf8')
  ledger.endStep(model(), t.id, 1, { status: 'succeeded' })
  ledger.beginStep(model(), t.id, { stepNo: 2, name: 'crash-step', idempotent: false })
} else if (mode === 'r16') {
  const audit = AuditLog.open(dbPath)
  const t = ledger.create(OWNER, { title: 'R16', objective: 'wal dual chain', acceptance: { kind: 'owner-confirm' } })
  ledger.activate(OWNER, { id: t.id, revision: t.revision })
  audit.append({ kind: 'system', component: 'recovery' }, { kind: 'integrity.checked', ok: true, detail: 'wal-dual-chain-probe' })
  ledger.beginStep(model('s-r16'), t.id, { stepNo: 1, name: 's1', idempotent: true })
}
console.log('READY')
setInterval(() => {}, 1000)
`, 'utf8')

const runners = {
  async R01(dir) {
    const db = join(dir, 'core.sqlite')
    await spawnSigkillChild(childHelper, ['r01', db])
    const l = Ledger.open(db)
    try {
      const recovered = l.recoverOnStartup()
      assert.equal(recovered.length, 0)
      const bound = l.taskForSession('sess-r01')
      assert.ok(bound)
      assert.equal(bound.phase, 'active')
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async R02(dir) {
    const db = join(dir, 'core.sqlite')
    await spawnSigkillChild(childHelper, ['r02', db])
    const l = Ledger.open(db)
    try {
      const rec = l.recoverOnStartup()
      assert.equal(rec.length, 1)
      assert.equal(rec[0].stepNo, 2)
      assert.equal(rec[0].status, 'unknown')
      const t = l.list()[0]
      expectLedgerCode(() => l.retryUnknownStep(model(), t.id, 2), 'FORBIDDEN')
      l.retryUnknownStep(OWNER, t.id, 2)
      l.endStep(OWNER, t.id, 2, { status: 'succeeded' })
      l.claimDone(model(), { id: t.id, revision: l.get(t.id).revision })
      const done = l.ownerAccept({ id: t.id, revision: l.get(t.id).revision })
      assert.equal(done.phase, 'done')
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async R03(dir) {
    const db = join(dir, 'core.sqlite')
    const log = join(dir, 'effect.log')
    await spawnSigkillChild(childHelper, ['r03', db, log])
    const l = Ledger.open(db)
    try {
      const rec = l.recoverOnStartup()
      assert.equal(rec.length, 1)
      assert.equal(rec[0].status, 'unknown')
      const t = l.list()[0]
      l.retryUnknownStep(model(), t.id, 1)
      l.endStep(model(), t.id, 1, { status: 'succeeded' })
      // Replay beginStep must return recorded without re-executing
      const replay = l.beginStep(model(), t.id, { stepNo: 1, name: 'step1', idempotent: true })
      assert.equal(replay.kind, 'recorded')
      const lines = readFileSync(log, 'utf8').trim().split(/\r?\n/)
      assert.equal(lines.length, 1)
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async R04(dir) {
    const db = join(dir, 'core.sqlite')
    await spawnSigkillChild(childHelper, ['r04', db])
    const l = Ledger.open(db)
    try {
      const rec = l.recoverOnStartup()
      assert.equal(rec.length, 1)
      assert.equal(rec[0].stepNo, 3)
      const steps = l.steps(l.list()[0].id)
      assert.equal(steps.find((s) => s.stepNo === 1)?.status, 'succeeded')
      assert.equal(steps.find((s) => s.stepNo === 2)?.status, 'failed')
      assert.equal(steps.find((s) => s.stepNo === 3)?.status, 'unknown')
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async R05(dir) {
    const db = join(dir, 'core.sqlite')
    await spawnSigkillChild(childHelper, ['r05-a', db])
    await spawnSigkillChild(childHelper, ['r05-b', db])
    const l = Ledger.open(db)
    try {
      const rec = l.recoverOnStartup()
      assert.equal(rec.length, 1)
      assert.equal(rec[0].stepNo, 2)
      const t = l.list()[0]
      l.retryUnknownStep(model(), t.id, 2)
      l.endStep(model(), t.id, 2, { status: 'succeeded' })
      const before = l.steps(t.id)
      l.rebuildProjections()
      assert.deepEqual(l.steps(t.id), before)
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async R06(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'R06', objective: 'idempotent replay', acceptance: { kind: 'owner-confirm' } })
      l.activate(OWNER, { id: t.id, revision: t.revision })
      let sideEffects = 0
      const r1 = l.beginStep(model(), t.id, { stepNo: 1, name: 'once', idempotent: false })
      if (r1.kind === 'run') {
        sideEffects += 1
        l.endStep(model(), t.id, 1, { status: 'succeeded' })
      }
      const r2 = l.beginStep(model(), t.id, { stepNo: 1, name: 'once', idempotent: false })
      assert.equal(r2.kind, 'recorded')
      if (r2.kind === 'recorded') assert.equal(r2.step.status, 'succeeded')
      assert.equal(sideEffects, 1)
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async R07(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'R07', objective: 'non-idempotent unknown', acceptance: { kind: 'owner-confirm' } })
      l.activate(OWNER, { id: t.id, revision: t.revision })
      let writes = 0
      l.beginStep(model(), t.id, { stepNo: 1, name: 'pay', idempotent: false })
      writes += 1
      l.recoverOnStartup()
      expectLedgerCode(() => l.retryUnknownStep(model(), t.id, 1), 'FORBIDDEN')
      const r2 = l.beginStep(model(), t.id, { stepNo: 1, name: 'pay', idempotent: false })
      assert.equal(r2.kind, 'unknown')
      assert.equal(writes, 1)
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async R08(dir) {
    const db = join(dir, 'core.sqlite')
    const out = join(dir, 'report.txt')
    writeFileSync(out, 'result=42\n', 'utf8')
    let taskId
    {
      const l1 = Ledger.open(db)
      const t = l1.create(OWNER, { title: 'R08', objective: 'verifying reopen', acceptance: { kind: 'owner-confirm' } })
      taskId = t.id
      l1.activate(OWNER, { id: t.id, revision: t.revision })
      l1.beginStep(model(), t.id, { stepNo: 1, name: 'calc', idempotent: true })
      l1.endStep(model(), t.id, 1, { status: 'succeeded' })
      const cur = l1.addEvidence(model(), { id: t.id, revision: l1.get(t.id).revision }, { artifactPath: out, producedBy: 's1/1' })
      l1.claimDone(model(), { id: t.id, revision: cur.revision })
      l1.close()
    }
    const l2 = Ledger.open(db)
    try {
      l2.recoverOnStartup()
      const snap = l2.get(taskId)
      assert.equal(snap.phase, 'verifying')
      assert.equal(l2.evidence(taskId).length, 1)
      const done = l2.ownerAccept({ id: taskId, revision: snap.revision })
      assert.equal(done.phase, 'done')
      assert.equal(l2.verifyChain().ok, true)
    } finally { l2.close() }
  },
  async R09(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'R09', objective: 'terminal guard', acceptance: { kind: 'owner-confirm' } })
      let cur = l.activate(OWNER, { id: t.id, revision: t.revision })
      cur = l.claimDone(model(), { id: cur.id, revision: cur.revision })
      cur = l.ownerAccept({ id: cur.id, revision: cur.revision })
      assert.equal(cur.phase, 'done')
      expectLedgerCode(() => l.beginStep(model(), cur.id, { stepNo: 1, name: 'dup', idempotent: true }), 'INVALID_TRANSITION')
      expectLedgerCode(() => l.claimDone(model(), { id: cur.id, revision: cur.revision }), 'INVALID_TRANSITION')
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async R10(dir) {
    const db = join(dir, 'core.sqlite')
    const art = join(dir, 'append-artifact.txt')
    await spawnSigkillChild(childHelper, ['r10', db, art])
    const preSha = sha256File(art)
    const l = Ledger.open(db)
    try {
      const rec = l.recoverOnStartup()
      assert.equal(rec.length, 1)
      assert.equal(rec[0].stepNo, 2)
      const t = l.list()[0]
      const replay = l.beginStep(model(), t.id, { stepNo: 1, name: 'write-once', idempotent: false })
      assert.equal(replay.kind, 'recorded')
      assert.equal(sha256File(art), preSha)
      assert.equal(readFileSync(art, 'utf8').trim().split(/\r?\n/).length, 1)
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async R11(dir) {
    const db = join(dir, 'core.sqlite')
    let taskId
    {
      const l1 = Ledger.open(db)
      const t = l1.create(OWNER, { title: 'R11', objective: 'net error retry', acceptance: { kind: 'owner-confirm' } })
      taskId = t.id
      l1.activate(OWNER, { id: t.id, revision: t.revision })
      l1.beginStep(model(), t.id, { stepNo: 1, name: 'fetch-api', idempotent: true })
      l1.endStep(model(), t.id, 1, { status: 'failed', error: 'ECONNRESET: socket hang up' })
      l1.setResume(model(), { id: t.id, revision: l1.get(t.id).revision }, { next: 'retry fetch via step 2', open: ['ECONNRESET recovery'] })
      l1.close()
    }
    const l2 = Ledger.open(db)
    try {
      const snap = l2.get(taskId)
      assert.deepEqual(snap.resume.open, ['ECONNRESET recovery'])
      l2.beginStep(model(), taskId, { stepNo: 2, name: 'fetch-api-retry', idempotent: true })
      l2.endStep(model(), taskId, 2, { status: 'succeeded' })
      const c = l2.claimDone(model(), { id: taskId, revision: l2.get(taskId).revision })
      const done = l2.ownerAccept({ id: taskId, revision: c.revision })
      assert.equal(done.phase, 'done')
      assert.equal(l2.verifyChain().ok, true)
    } finally { l2.close() }
  },
  async R12(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const committed = join(dir, 'stable.json')
      writeFileSync(committed, JSON.stringify({ v: 1 }), 'utf8')
      const stableSha = sha256File(committed)
      const t = l.create(OWNER, { title: 'R12', objective: 'timeout atomic', acceptance: { kind: 'owner-confirm' } })
      l.activate(OWNER, { id: t.id, revision: t.revision })
      l.beginStep(model(), t.id, { stepNo: 1, name: 'update-temp', idempotent: true })
      const tmp = `${committed}.tmp`
      writeFileSync(tmp, '{"partial":', 'utf8')
      // Simulated ETIMEDOUT before rename -> temp discarded, committed untouched
      rmSync(tmp, { force: true })
      l.endStep(model(), t.id, 1, { status: 'failed', error: 'ETIMEDOUT' })
      assert.equal(sha256File(committed), stableSha)
      l.beginStep(model(), t.id, { stepNo: 2, name: 'update-commit', idempotent: true })
      writeFileSync(tmp, JSON.stringify({ v: 2 }), 'utf8')
      renameSync(tmp, committed)
      l.endStep(model(), t.id, 2, { status: 'succeeded' })
      assert.deepEqual(JSON.parse(readFileSync(committed, 'utf8')), { v: 2 })
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async R13(dir) {
    const db = join(dir, 'core.sqlite')
    let taskId
    {
      const l1 = Ledger.open(db)
      const t = l1.create(OWNER, { title: 'R13', objective: 'resume fields', acceptance: { kind: 'owner-confirm' } })
      taskId = t.id
      const a = l1.activate(OWNER, { id: t.id, revision: t.revision })
      const b = l1.bindSession(OWNER, { id: a.id, revision: a.revision }, 'sess-r13')
      l1.setResume(model('sess-r13'), { id: b.id, revision: b.revision }, { next: 'run step 2', open: ['todo-A', 'todo-B'] })
      l1.close()
    }
    const l2 = Ledger.open(db)
    try {
      const bound = l2.taskForSession('sess-r13')
      assert.ok(bound)
      assert.equal(bound.id, taskId)
      assert.equal(bound.resume.next, 'run step 2')
      assert.deepEqual(bound.resume.open, ['todo-A', 'todo-B'])
      assert.equal(l2.verifyChain().ok, true)
    } finally { l2.close() }
  },
  async R14(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const parent = l.create(OWNER, { title: 'R14-parent', objective: 'parent', acceptance: { kind: 'owner-confirm' } })
      l.activate(OWNER, { id: parent.id, revision: parent.revision })
      const child = l.create(OWNER, { title: 'R14-child', objective: 'child', acceptance: { kind: 'owner-confirm' } })
      const ca = l.activate(OWNER, { id: child.id, revision: child.revision })
      l.beginStep(model(), child.id, { stepNo: 1, name: 'sub', idempotent: true })
      l.endStep(model(), child.id, 1, { status: 'failed', error: 'subtask crashed' })
      l.cancel(OWNER, { id: child.id, revision: l.get(child.id).revision })
      const pSnap = l.get(parent.id)
      assert.equal(pSnap.phase, 'active')
      const pc = l.claimDone(model(), { id: pSnap.id, revision: pSnap.revision })
      const pd = l.ownerAccept({ id: pc.id, revision: pc.revision })
      assert.equal(pd.phase, 'done')
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async R15(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'R15', objective: 'stale revision', acceptance: { kind: 'owner-confirm' } })
      const a = l.activate(OWNER, { id: t.id, revision: t.revision })
      const n1 = l.note(model(), { id: a.id, revision: a.revision }, 'fresh')
      const beforeEvents = l.exportDoc().events.length
      expectLedgerCode(() => l.note(model(), { id: a.id, revision: a.revision }, 'stale'), 'STALE_REVISION')
      assert.equal(l.exportDoc().events.length, beforeEvents)
      assert.equal(l.get(a.id).revision, n1.revision)
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async R16(dir) {
    const db = join(dir, 'core.sqlite')
    await spawnSigkillChild(childHelper, ['r16', db])
    const l = Ledger.open(db)
    const audit = AuditLog.open(db)
    try {
      const rec = l.recoverOnStartup()
      assert.equal(rec.length, 1)
      assert.equal(l.verifyChain().ok, true)
      assert.equal(audit.verifyChain().ok, true)
    } finally {
      l.close()
      audit.close()
    }
  },
  async R17(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const art = join(dir, 'ev.txt')
      writeFileSync(art, 'evidence', 'utf8')
      const t = l.create(OWNER, { title: 'R17', objective: 'rebuild projections', acceptance: { kind: 'owner-confirm' } })
      const a = l.activate(OWNER, { id: t.id, revision: t.revision })
      const b = l.bindSession(OWNER, { id: a.id, revision: a.revision }, 'sess-r17')
      l.beginStep(model('sess-r17'), t.id, { stepNo: 1, name: 's1', idempotent: true })
      l.endStep(model('sess-r17'), t.id, 1, { status: 'succeeded' })
      l.addEvidence(model('sess-r17'), { id: t.id, revision: l.get(t.id).revision }, { artifactPath: art, producedBy: 's1/1' })
      const stepsBefore = l.steps(t.id)
      const evBefore = l.evidence(t.id)
      const boundBefore = l.taskForSession('sess-r17')
      l.rebuildProjections()
      assert.deepEqual(l.steps(t.id), stepsBefore)
      assert.deepEqual(l.evidence(t.id), evBefore)
      assert.deepEqual(l.taskForSession('sess-r17'), boundBefore)
      assert.equal(l.verifyChain().ok, true)
    } finally { l.close() }
  },
  async R18(dir) {
    const srcRoot = join(dir, 'src-data')
    const backupRoot = join(dir, 'backup')
    const restoreRoot = join(dir, 'restored-data')
    mkdirSync(srcRoot, { recursive: true })
    const l1 = Ledger.open(join(srcRoot, 'core.sqlite'))
    let taskId
    try {
      const t = l1.create(OWNER, { title: 'R18', objective: 'archive backup restore', acceptance: { kind: 'owner-confirm' } })
      taskId = t.id
      const a = l1.activate(OWNER, { id: t.id, revision: t.revision })
      l1.bindSession(OWNER, { id: a.id, revision: a.revision }, 'sess-r18')
      l1.beginStep(model('sess-r18'), t.id, { stepNo: 1, name: 's1', idempotent: true })
      l1.endStep(model('sess-r18'), t.id, 1, { status: 'succeeded' })
    } finally { l1.close() }

    const snap = createEncryptedBackup({
      dataRoot: srcRoot,
      backupRoot,
      passphrase: 'a06-test-passphrase',
    })
    const res = restoreEncryptedBackup({
      backupRoot,
      snapshotId: snap.snapshotId,
      targetDataRoot: restoreRoot,
      passphrase: 'a06-test-passphrase',
    })
    assert.equal(res.chains['core.sqlite']?.ok, true)
    const l2 = Ledger.open(join(restoreRoot, 'core.sqlite'))
    try {
      const restored = l2.get(taskId)
      assert.equal(restored.phase, 'active')
      const claimed = l2.claimDone(model('sess-r18'), { id: taskId, revision: restored.revision })
      const done = l2.ownerAccept({ id: taskId, revision: claimed.revision })
      assert.equal(done.phase, 'done')
      assert.equal(l2.verifyChain().ok, true)
    } finally { l2.close() }
  },
  async R19(dir) {
    const db = join(dir, 'core.sqlite')
    let taskId
    {
      const l1 = Ledger.open(db)
      const t = l1.create(OWNER, { title: 'R19', objective: 'paused across reopen', acceptance: { kind: 'owner-confirm' } })
      taskId = t.id
      const a = l1.activate(OWNER, { id: t.id, revision: t.revision })
      l1.pause(OWNER, { id: a.id, revision: a.revision })
      l1.close()
    }
    const l2 = Ledger.open(db)
    try {
      const s = l2.get(taskId)
      assert.equal(s.phase, 'paused')
      const r = l2.resume(model(), { id: taskId, revision: s.revision })
      assert.equal(r.phase, 'active')
      const c = l2.claimDone(model(), { id: taskId, revision: r.revision })
      const d = l2.ownerAccept({ id: taskId, revision: c.revision })
      assert.equal(d.phase, 'done')
      assert.equal(l2.verifyChain().ok, true)
    } finally { l2.close() }
  },
  async R20(dir) {
    const db = join(dir, 'core.sqlite')
    let taskId
    {
      const l1 = Ledger.open(db)
      const t = l1.create(OWNER, { title: 'R20', objective: 'system block persist', acceptance: { kind: 'owner-confirm' } })
      taskId = t.id
      l1.activate(OWNER, { id: t.id, revision: t.revision })
      l1.blockForApproval(t.id, { code: 'approval-required', message: 'needs owner' })
      l1.close()
    }
    const l2 = Ledger.open(db)
    try {
      const s = l2.get(taskId)
      assert.equal(s.phase, 'blocked')
      expectLedgerCode(() => l2.unblock(model(), { id: taskId, revision: s.revision }), 'FORBIDDEN')
      const u = l2.unblock(OWNER, { id: taskId, revision: s.revision })
      assert.equal(u.phase, 'active')
      assert.equal(l2.verifyChain().ok, true)
    } finally { l2.close() }
  },
}

const results = []
for (const item of frozen.tasks) {
  const dir = join(root, item.id)
  mkdirSync(dir, { recursive: true })
  const t0 = Date.now()
  try {
    await runners[item.id](dir)
    results.push({ id: item.id, category: item.category, ok: true, elapsedMs: Date.now() - t0 })
  } catch (err) {
    results.push({
      id: item.id,
      category: item.category,
      ok: false,
      elapsedMs: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

const passed = results.filter((r) => r.ok).length
const report = {
  schemaVersion: frozen.schemaVersion,
  ranAt: new Date().toISOString(),
  total: frozen.tasks.length,
  passed,
  minPass: frozen.threshold.minPass,
  verdict: passed >= frozen.threshold.minPass ? 'PASS' : 'FAIL',
  results,
}

const outPath = process.env.A06_OUT ?? 'C:/prts-benchmark/recovery-a06-2026-11-24/verify-result.json'
mkdirSync(join(outPath, '..'), { recursive: true })
writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8')
console.log(`[A06] ${report.verdict}: ${passed}/${report.total} passed -> ${outPath}`)
for (const r of results.filter((x) => !x.ok)) {
  console.error(`  FAIL ${r.id}: ${r.error}`)
}

try {
  rmSync(root, { recursive: true, force: true })
} catch { /* ignore tmp cleanup error */ }

process.exit(report.verdict === 'PASS' ? 0 : 1)
