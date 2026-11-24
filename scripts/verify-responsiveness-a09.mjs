/**
 * A09 前台状态反馈 P95 <= 2s（50 次）与停止 <= 2s 阻断新动作（50 次）验收脚本：
 * - 全程在 os.tmpdir() 隔离目录运行，零写入 C:\prts-data；
 * - 50 次真实命名管道 query(tasks) 实测 P50 / P95 / Max；
 * - 50 次停止实测（3 次 Windows Supervisor S2 + 2 次 S3 挂起整树强杀 + 45 次命名管道 abort + Ledger.stopByOwner）。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuditLog } from '../src/audit/index.ts'
import { Ledger, LedgerError } from '../src/ledger/index.ts'
import { createOwnerQuery } from '../src/runtime/owner-query.ts'
import { encode, lineParser, ownerTermPipeName, pipeConnect } from '../src/runtime/owner-protocol.ts'
import { createTerminalServer } from '../src/runtime/terminal-server.ts'
import { Supervisor } from '../src/supervisor/index.ts'

const OWNER = { kind: 'owner' }
const model = (sessionId = 's-a09') => ({ kind: 'model', sessionId })
const fixture = fileURLToPath(new URL('../test/supervisor/fixtures/fake-runtime.ts', import.meta.url))
const fixtureCwd = fileURLToPath(new URL('../test/supervisor', import.meta.url))

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

async function waitFor(cond, ms = 8000, step = 25) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, step))
  }
  return cond()
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

const frozen = JSON.parse(
  readFileSync(new URL('../bench/responsiveness-a09-frozen.json', import.meta.url), 'utf8'),
)
const frozenSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
assert.equal(frozenSha, frozen.contentSha256, 'frozen tasks hash mismatch')

const root = mkdtempSync(join(tmpdir(), 'prts-a09-'))

// ---------------- 1. 50 次命名管道前台状态反馈测试 ----------------
const feedbackDir = join(root, 'feedback')
mkdirSync(feedbackDir, { recursive: true })
const fbLedger = Ledger.open(join(feedbackDir, 'core.sqlite'))
const fbTask = fbLedger.create(OWNER, { title: 'A09-FB', objective: 'status query latency', acceptance: { kind: 'owner-confirm' } })
fbLedger.activate(OWNER, { id: fbTask.id, revision: fbTask.revision })
fbLedger.bindSession(OWNER, { id: fbTask.id, revision: fbLedger.get(fbTask.id).revision }, 's-fb')

const queryHandler = createOwnerQuery({
  ledger: fbLedger,
  sessionsRoot: join(feedbackDir, 'sessions'),
  currentSessionId: () => 's-fb',
})
const fbPipe = ownerTermPipeName()
const fbTerm = createTerminalServer(fbPipe, { onQuery: queryHandler })
const fbSocket = await pipeConnect(fbPipe)

const pendingQuery = new Map()
fbSocket.on('data', lineParser((msg) => {
  if (msg && typeof msg === 'object' && msg.type === 'query.result' && typeof msg.id === 'string') {
    const res = pendingQuery.get(msg.id)
    if (res) {
      pendingQuery.delete(msg.id)
      res(msg)
    }
  }
}, () => {}))

await fbTerm.accept()

const feedbackResults = []
try {
  for (const item of frozen.tasks.filter((t) => t.group === 'feedback')) {
    const qid = `q-${item.id}`
    const t0 = performance.now()
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${item.id} query timeout`)), 5000)
      pendingQuery.set(qid, (msg) => { clearTimeout(timer); resolve(msg) })
      fbSocket.write(encode({ type: 'query', id: qid, what: 'tasks' }))
    })
    const ms = performance.now() - t0
    assert.equal(reply.ok, true)
    assert.ok(Array.isArray(reply.data?.tasks) && reply.data.tasks.length === 1)
    feedbackResults.push({ id: item.id, ok: ms <= frozen.threshold.feedbackP95MaxMs, ms: Number(ms.toFixed(3)) })
  }
} finally {
  fbSocket.destroy()
  fbTerm.close()
  fbLedger.close()
}

// ---------------- 2. 50 次停止测试（Supervisor S2/S3 + 管道 abort/stopByOwner） ----------------
const stopResults = []

async function runSupervisorStop(item, fakeMode) {
  const dir = join(root, item.id)
  mkdirSync(dir, { recursive: true })
  const pids = []
  let sup
  try {
    const l0 = Ledger.open(join(dir, 'core.sqlite'))
    const task = l0.create(OWNER, { title: item.id, objective: 'supervisor stop', acceptance: { kind: 'owner-confirm' } })
    l0.activate(OWNER, { id: task.id, revision: task.revision })
    l0.close()

    sup = await Supervisor.start({
      dataRoot: dir,
      runtime: { command: process.execPath, args: [fixture], cwd: fixtureCwd, env: { PRTS_DATA_ROOT: dir, FAKE_MODE: fakeMode } },
      ownerPipeName: `a09-${item.id}-${Math.random().toString(16).slice(2, 8)}`,
      timeouts: { s2Ms: 300, s3Ms: 800, heartbeatMs: 5000 },
    })
    assert.ok(await waitFor(() => sup.status().runtimePid !== null))
    const rpid = sup.status().runtimePid
    pids.push(rpid)
    assert.ok(await waitFor(() => sup.runtimeConnected))

    let grandchildPid
    if (fakeMode === 'hang') {
      const metaFile = join(dir, `fake-${rpid}.json`)
      assert.ok(await waitFor(() => existsSync(metaFile)))
      const meta = JSON.parse(readFileSync(metaFile, 'utf8'))
      grandchildPid = meta.grandchildPid
      pids.push(grandchildPid)
      assert.ok(pidAlive(grandchildPid))
    }

    const t0 = performance.now()
    const stopRes = await sup.stop('S2')
    const ms = performance.now() - t0

    assert.equal(sup.status().state, 'stopped-by-owner')
    if (fakeMode === 'hang') {
      assert.equal(stopRes.escalatedTo, 'S3')
      assert.ok(await waitFor(() => !pidAlive(rpid), 3000))
      assert.ok(await waitFor(() => !pidAlive(grandchildPid), 3000))
    }

    const lCheck = Ledger.open(join(dir, 'core.sqlite'), { readOnly: true })
    try {
      assert.equal(lCheck.get(task.id).phase, 'stopped-by-owner')
    } finally { lCheck.close() }

    const lWrite = Ledger.open(join(dir, 'core.sqlite'))
    try {
      let caught
      try {
        lWrite.beginStep(model(), task.id, { stepNo: 1, name: 'post-stop', idempotent: true })
      } catch (err) {
        caught = err
      }
      assert.ok(caught instanceof LedgerError && caught.code === 'TASK_STOPPED')
    } finally { lWrite.close() }

    const audit = AuditLog.open(join(dir, 'core.sqlite'), { readOnly: true })
    try {
      const kinds = audit.query({ kinds: ['stop.requested', 'stop.completed'] }).map((e) => e.event.kind)
      assert.ok(kinds.includes('stop.requested') && kinds.includes('stop.completed'))
    } finally { audit.close() }

    assert.ok(ms <= frozen.threshold.stopMaxMs, `stop latency ${ms.toFixed(1)}ms > ${frozen.threshold.stopMaxMs}ms`)
    return { id: item.id, mode: item.mode, ok: true, ms: Number(ms.toFixed(3)) }
  } finally {
    if (sup) { try { await sup.shutdown() } catch { /* ignore */ } }
    for (const p of pids) { try { process.kill(p, 'SIGKILL') } catch { /* ignore */ } }
  }
}

const pipeStopDir = join(root, 'pipe-stops')
mkdirSync(pipeStopDir, { recursive: true })
const pipeLedger = Ledger.open(join(pipeStopDir, 'core.sqlite'))

try {
  for (const item of frozen.tasks.filter((t) => t.group === 'stop')) {
    if (item.mode === 'supervisor-s2') {
      stopResults.push(await runSupervisorStop(item, 'good'))
    } else if (item.mode === 'supervisor-s3') {
      stopResults.push(await runSupervisorStop(item, 'hang'))
    } else {
      const pipe = ownerTermPipeName()
      const term = createTerminalServer(pipe)
      const task = pipeLedger.create(OWNER, { title: item.id, objective: 'pipe abort+stop', acceptance: { kind: 'owner-confirm' } })
      pipeLedger.activate(OWNER, { id: task.id, revision: task.revision })

      let aborted = false
      term.setAbortHandler(() => {
        aborted = true
        pipeLedger.stopByOwner(task.id)
        return true
      })

      const sock = await pipeConnect(pipe)
      await term.accept()
      try {
        const approvalPromise = term.requestApproval({
          callId: `call-${item.id}`,
          tool: 'pwsh',
          capabilities: ['shell.exec'],
          reason: 'stop-latency-check',
        })
        await new Promise((r) => setTimeout(r, 5))

        const t0 = performance.now()
        sock.write(encode({ type: 'abort' }))
        const allowed = await approvalPromise
        assert.equal(allowed, false)
        assert.equal(aborted, true)
        const snap = pipeLedger.get(task.id)
        assert.equal(snap.phase, 'stopped-by-owner')
        const ms = performance.now() - t0

        let caught
        try {
          pipeLedger.beginStep(model(), task.id, { stepNo: 1, name: 'blocked-after-stop', idempotent: true })
        } catch (err) {
          caught = err
        }
        assert.ok(caught instanceof LedgerError && caught.code === 'TASK_STOPPED')
        assert.ok(ms <= frozen.threshold.stopMaxMs, `pipe stop latency ${ms.toFixed(1)}ms > ${frozen.threshold.stopMaxMs}ms`)
        stopResults.push({ id: item.id, mode: item.mode, ok: true, ms: Number(ms.toFixed(3)) })
      } finally {
        sock.destroy()
        term.close()
      }
    }
  }
} finally {
  pipeLedger.close()
}

const fbSorted = feedbackResults.map((r) => r.ms).sort((a, b) => a - b)
const stopSorted = stopResults.map((r) => r.ms).sort((a, b) => a - b)

const feedbackP50Ms = percentile(fbSorted, 50)
const feedbackP95Ms = percentile(fbSorted, 95)
const feedbackMaxMs = fbSorted[fbSorted.length - 1] ?? 0
const stopPassed = stopResults.filter((r) => r.ok).length
const stopP50Ms = percentile(stopSorted, 50)
const stopP95Ms = percentile(stopSorted, 95)
const stopMaxMs = stopSorted[stopSorted.length - 1] ?? 0

const verdict = (
  feedbackResults.length === frozen.threshold.feedbackTrials
  && feedbackP95Ms <= frozen.threshold.feedbackP95MaxMs
  && stopPassed === frozen.threshold.stopTrials
  && stopMaxMs <= frozen.threshold.stopMaxMs
) ? 'PASS' : 'FAIL'

const report = {
  schemaVersion: frozen.schemaVersion,
  ranAt: new Date().toISOString(),
  feedback: {
    trials: feedbackResults.length,
    p50Ms: feedbackP50Ms,
    p95Ms: feedbackP95Ms,
    maxMs: feedbackMaxMs,
    limitP95Ms: frozen.threshold.feedbackP95MaxMs,
  },
  stop: {
    trials: stopResults.length,
    passed: stopPassed,
    p50Ms: stopP50Ms,
    p95Ms: stopP95Ms,
    maxMs: stopMaxMs,
    limitMaxMs: frozen.threshold.stopMaxMs,
  },
  verdict,
  feedbackResults,
  stopResults,
}

const outPath = process.env.A09_OUT ?? 'C:/prts-benchmark/responsiveness-a09-2026-11-24/verify-result.json'
mkdirSync(join(outPath, '..'), { recursive: true })
writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8')
console.log(
  `[A09] ${verdict}: feedback P95=${feedbackP95Ms}ms (max ${feedbackMaxMs}ms, ${feedbackResults.length} trials); `
  + `stop ${stopPassed}/${stopResults.length} P95=${stopP95Ms}ms max=${stopMaxMs}ms -> ${outPath}`,
)

try {
  rmSync(root, { recursive: true, force: true })
} catch { /* ignore */ }

process.exit(verdict === 'PASS' ? 0 : 1)
