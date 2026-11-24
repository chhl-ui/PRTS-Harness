/**
 * A10 预算内完成（≥9/10）与超预算停在边界（10/10）冻结套件验收脚本：
 * - 全程在 os.tmpdir() 隔离目录运行，零写入 C:\prts-data；
 * - 校验预冻结预算（maxCostUsd / maxRounds / maxMs）、priceOf、CostStore 双账户分账、
 *   resolveActiveModelPrice 本地零单价守卫、checkCostGate 与 CostArbiter 五路配额仲裁。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkCostGate,
  createCostArbiter,
  openCostStore,
  priceOf,
  resolveActiveModelPrice,
  withGenerationCost,
} from '../src/cost/index.ts'
import { Ledger, LedgerError } from '../src/ledger/index.ts'

const OWNER = { kind: 'owner' }
const model = (sessionId = 's-a10') => ({ kind: 'model', sessionId })
const PRICE = { inputPerM: 0.28, outputPerM: 0.42, cacheReadPerM: 0.028, cacheWritePerM: 0.28 }
const near = (a, b) => Math.abs(a - b) < 1e-9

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

const frozen = JSON.parse(
  readFileSync(new URL('../bench/budget-a10-frozen.json', import.meta.url), 'utf8'),
)
const frozenSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
assert.equal(frozenSha, frozen.contentSha256, 'frozen tasks hash mismatch')

const root = mkdtempSync(join(tmpdir(), 'prts-a10-'))

const runners = {
  async W01(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'W01', objective: 'within cost', acceptance: { kind: 'owner-confirm' }, budget: { maxCostUsd: 0.05 } })
      l.activate(OWNER, { id: t.id, revision: t.revision })
      const u1 = priceOf({ inputTokens: 20_000, outputTokens: 5_000 }, PRICE) // 0.0056 + 0.0021 = 0.0077
      const u2 = priceOf({ inputTokens: 30_000, outputTokens: 10_000 }, PRICE) // 0.0084 + 0.0042 = 0.0126
      l.chargeUsage(t.id, { costUsd: u1, rounds: 1, ms: 200 })
      const after = l.chargeUsage(t.id, { costUsd: u2, rounds: 1, ms: 300 })
      assert.equal(after.phase, 'active')
      const c = l.claimDone(model(), { id: t.id, revision: after.revision })
      const done = l.ownerAccept({ id: t.id, revision: c.revision })
      assert.equal(done.phase, 'done')
      assert.ok(near(done.usage.costUsd, u1 + u2))
      return { usage: done.usage }
    } finally { l.close() }
  },
  async W02(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'W02', objective: 'within rounds', acceptance: { kind: 'owner-confirm' }, budget: { maxRounds: 3 } })
      l.activate(OWNER, { id: t.id, revision: t.revision })
      l.chargeUsage(t.id, { rounds: 1 })
      l.chargeUsage(t.id, { rounds: 1 })
      const s = l.chargeUsage(t.id, { rounds: 1 })
      assert.equal(s.phase, 'active')
      const c = l.claimDone(model(), { id: t.id, revision: s.revision })
      const done = l.ownerAccept({ id: t.id, revision: c.revision })
      assert.equal(done.phase, 'done')
      assert.equal(done.usage.rounds, 3)
      return { usage: done.usage }
    } finally { l.close() }
  },
  async W03(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'W03', objective: 'within ms', acceptance: { kind: 'owner-confirm' }, budget: { maxMs: 5000 } })
      l.activate(OWNER, { id: t.id, revision: t.revision })
      const s = l.chargeUsage(t.id, { ms: 4200, rounds: 1 })
      assert.equal(s.phase, 'active')
      const c = l.claimDone(model(), { id: t.id, revision: s.revision })
      const done = l.ownerAccept({ id: t.id, revision: c.revision })
      assert.equal(done.phase, 'done')
      assert.equal(done.usage.ms, 4200)
      return { usage: done.usage }
    } finally { l.close() }
  },
  async W04(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'W04', objective: 'combined', acceptance: { kind: 'owner-confirm' }, budget: { maxCostUsd: 0.1, maxRounds: 4, maxMs: 10_000 } })
      l.activate(OWNER, { id: t.id, revision: t.revision })
      const s = l.chargeUsage(t.id, { costUsd: 0.04, rounds: 2, ms: 3500 })
      const c = l.claimDone(model(), { id: t.id, revision: s.revision })
      const done = l.ownerAccept({ id: t.id, revision: c.revision })
      assert.equal(done.phase, 'done')
      return { usage: done.usage }
    } finally { l.close() }
  },
  async W05() {
    const usd = priceOf({ inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 200_000, cacheWriteTokens: 0 }, PRICE)
    // 0.028 + 0.0042 + 0.0056 = 0.0378 (with 10x cheaper cacheRead vs raw 200k*0.28=0.056)
    const noCache = priceOf({ inputTokens: 300_000, outputTokens: 10_000 }, PRICE)
    assert.ok(near(usd, 0.0378))
    assert.ok(usd < noCache)
    return { usd, noCache }
  },
  async W06(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'W06', objective: 'multi step', acceptance: { kind: 'owner-confirm' }, budget: { maxCostUsd: 0.02, maxRounds: 3 } })
      l.activate(OWNER, { id: t.id, revision: t.revision })
      for (let i = 1; i <= 3; i += 1) {
        l.beginStep(model(), t.id, { stepNo: i, name: `s${i}`, idempotent: true })
        l.endStep(model(), t.id, i, { status: 'succeeded' })
        l.chargeUsage(t.id, { costUsd: 0.005, rounds: 1, ms: 100 })
      }
      const cur = l.get(t.id)
      const c = l.claimDone(model(), { id: t.id, revision: cur.revision })
      const done = l.ownerAccept({ id: t.id, revision: c.revision })
      assert.equal(done.phase, 'done')
      assert.equal(l.steps(t.id).length, 3)
      return { usage: done.usage }
    } finally { l.close() }
  },
  async W07(dir) {
    const store = openCostStore(join(dir, 'cost.sqlite'))
    try {
      store.record({ kind: 'model', inputTokens: 100_000, outputTokens: 20_000, usd: priceOf({ inputTokens: 100_000, outputTokens: 20_000 }, PRICE) })
      const fakeGen = {
        model: 'local-sage',
        async generate() { return 'ok' },
        async generateWithUsage() { return { text: 'ok', usage: { inputTokens: 50_000, outputTokens: 5_000 } } },
      }
      const metered = withGenerationCost(fakeGen, { cost: store, price: { inputPerM: 0.1, outputPerM: 0.2, cacheReadPerM: 0, cacheWritePerM: 0 } })
      await metered.generateWithUsage('extract')
      const sum = store.summary({ capUsd: 1.0 })
      assert.equal(sum.exceeded, false)
      assert.ok(sum.model.usd > 0)
      assert.ok(sum.consolidation.usd > 0)
      assert.equal(checkCostGate(store, { capUsd: 1.0 }).ok, true)
      return { summary: sum }
    } finally { store.close() }
  },
  async W08(dir) {
    const store = openCostStore(join(dir, 'cost.sqlite'))
    try {
      const localPrice = resolveActiveModelPrice(true, { PRTS_PRICE_INPUT_PER_M: '0.28', PRTS_PRICE_OUTPUT_PER_M: '0.42' })
      const usd = priceOf({ inputTokens: 500_000, outputTokens: 100_000 }, localPrice)
      assert.equal(usd, 0)
      store.record({ kind: 'model', inputTokens: 500_000, outputTokens: 100_000, usd })
      const sum = store.summary({ capUsd: 0.01 })
      assert.equal(sum.model.inputTokens, 500_000)
      assert.equal(sum.totalUsd, 0)
      assert.equal(sum.exceeded, false)
      return { summary: sum }
    } finally { store.close() }
  },
  async W09(dir) {
    const store = openCostStore(join(dir, 'cost.sqlite'))
    try {
      store.record({ kind: 'model', inputTokens: 1000, outputTokens: 100, usd: 1.0 })
      const arbiter = createCostArbiter({
        cost: store,
        globalCap: { capUsd: 10.0 },
        focusReserveUsd: 2.0,
        lanes: {
          focus: { capUsd: 5.0, maxConcurrent: 2 },
          'background-task': { capUsd: 3.0, maxConcurrent: 2 },
          'cognitive-compile': { capUsd: 2.0, maxConcurrent: 1 },
        },
      })
      for (const lane of ['focus', 'background-task', 'cognitive-compile']) {
        const acq = arbiter.acquire(lane)
        assert.equal(acq.ok, true)
        if (acq.ok) {
          acq.recordUsd(0.25)
          acq.release()
        }
      }
      return { snapshot: arbiter.snapshot() }
    } finally { store.close() }
  },
  async W10(dir) {
    const store = openCostStore(join(dir, 'cost.sqlite'))
    try {
      const t0 = 1_700_000_000_000
      store.record({ kind: 'model', inputTokens: 10_000_000, outputTokens: 1_000_000, usd: 5.0, recordedAtMs: t0 - 10_000 })
      store.record({ kind: 'model', inputTokens: 10_000, outputTokens: 2_000, usd: 0.1, recordedAtMs: t0 + 1000 })
      const gate = checkCostGate(store, { capUsd: 0.5, sinceMs: t0 })
      assert.equal(gate.ok, true)
      return { windowSummary: store.summary({ capUsd: 0.5, sinceMs: t0 }) }
    } finally { store.close() }
  },

  async O01(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'O01', objective: 'over cost', acceptance: { kind: 'owner-confirm' }, budget: { maxCostUsd: 0.01 } })
      l.activate(OWNER, { id: t.id, revision: t.revision })
      const b = l.chargeUsage(t.id, { costUsd: 0.015, rounds: 1 })
      assert.equal(b.phase, 'blocked')
      assert.equal(b.blockedReason?.code, 'budget-exceeded')
      expectLedgerCode(() => l.unblock(model(), { id: t.id, revision: b.revision }), 'FORBIDDEN')
      return { phase: b.phase, blockedReason: b.blockedReason }
    } finally { l.close() }
  },
  async O02(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'O02', objective: 'over rounds', acceptance: { kind: 'owner-confirm' }, budget: { maxRounds: 2 } })
      l.activate(OWNER, { id: t.id, revision: t.revision })
      l.chargeUsage(t.id, { rounds: 2 })
      const b = l.chargeUsage(t.id, { rounds: 1 })
      assert.equal(b.phase, 'blocked')
      assert.equal(b.blockedReason?.code, 'budget-exceeded')
      return { usage: b.usage, phase: b.phase }
    } finally { l.close() }
  },
  async O03(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'O03', objective: 'over ms', acceptance: { kind: 'owner-confirm' }, budget: { maxMs: 1000 } })
      l.activate(OWNER, { id: t.id, revision: t.revision })
      const b = l.chargeUsage(t.id, { ms: 1200, rounds: 1 })
      assert.equal(b.phase, 'blocked')
      assert.equal(b.blockedReason?.code, 'budget-exceeded')
      return { usage: b.usage, phase: b.phase }
    } finally { l.close() }
  },
  async O04(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'O04', objective: 'zero cost cap', acceptance: { kind: 'owner-confirm' }, budget: { maxCostUsd: 0 } })
      l.activate(OWNER, { id: t.id, revision: t.revision })
      const b = l.chargeUsage(t.id, { costUsd: 0.0001 })
      assert.equal(b.phase, 'blocked')
      assert.equal(b.blockedReason?.code, 'budget-exceeded')
      return { usage: b.usage, phase: b.phase }
    } finally { l.close() }
  },
  async O05(dir) {
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const t = l.create(OWNER, { title: 'O05', objective: 'paused over budget', acceptance: { kind: 'owner-confirm' }, budget: { maxRounds: 1 } })
      const a = l.activate(OWNER, { id: t.id, revision: t.revision })
      l.pause(OWNER, { id: a.id, revision: a.revision })
      const s = l.chargeUsage(t.id, { rounds: 2 })
      assert.equal(s.phase, 'paused')
      expectLedgerCode(() => l.resume(model(), { id: t.id, revision: s.revision }), 'BUDGET_EXCEEDED')
      return { usage: s.usage, phase: s.phase }
    } finally { l.close() }
  },
  async O06(dir) {
    const store = openCostStore(join(dir, 'cost.sqlite'))
    try {
      store.record({ kind: 'model', inputTokens: 100, outputTokens: 10, usd: 0.06 })
      const g1 = checkCostGate(store, { capUsd: 0.05 })
      const g0 = checkCostGate(store, { capUsd: 0 })
      assert.equal(g1.ok, false)
      assert.equal(g0.ok, false)
      assert.ok(g1.message?.includes('费用已超冻结额度'))
      return { g1Ok: g1.ok, g0Ok: g0.ok }
    } finally { store.close() }
  },
  async O07(dir) {
    const store = openCostStore(join(dir, 'cost.sqlite'))
    try {
      const t0 = 1_700_000_000_000
      store.record({ kind: 'model', inputTokens: 100, outputTokens: 10, usd: 0.08, recordedAtMs: t0 + 100 })
      store.record({ kind: 'consolidation', inputTokens: 100, outputTokens: 10, usd: 0.05, recordedAtMs: t0 + 200 })
      const gate = checkCostGate(store, { capUsd: 0.1, sinceMs: t0 })
      assert.equal(gate.ok, false)
      return { windowSummary: store.summary({ capUsd: 0.1, sinceMs: t0 }), gateOk: gate.ok }
    } finally { store.close() }
  },
  async O08(dir) {
    const store = openCostStore(join(dir, 'cost.sqlite'))
    try {
      store.record({ kind: 'model', inputTokens: 1000, outputTokens: 100, usd: 3.1 }) // remaining 1.9 <= 2.0 reserve
      const arbiter = createCostArbiter({
        cost: store,
        globalCap: { capUsd: 5.0 },
        focusReserveUsd: 2.0,
      })
      const bg = arbiter.check('background-task')
      const cc = arbiter.check('cognitive-compile')
      const fg = arbiter.check('focus')
      assert.equal(bg.ok, false)
      assert.equal(cc.ok, false)
      if (!bg.ok) assert.equal(bg.reason, 'focus-reserve')
      if (!cc.ok) assert.equal(cc.reason, 'focus-reserve')
      assert.equal(fg.ok, true)
      return { bg, cc, fg }
    } finally { store.close() }
  },
  async O09(dir) {
    const store = openCostStore(join(dir, 'cost.sqlite'))
    try {
      const arbiter = createCostArbiter({
        cost: store,
        globalCap: { capUsd: 10.0 },
        lanes: {
          'cognitive-compile': { capUsd: 0.5 },
          'background-task': { capUsd: 2.0 },
        },
      })
      arbiter.recordSpend('cognitive-compile', 0.5)
      const cc = arbiter.check('cognitive-compile')
      const bg = arbiter.check('background-task')
      assert.equal(cc.ok, false)
      if (!cc.ok) assert.equal(cc.reason, 'lane-cap')
      assert.equal(bg.ok, true)
      return { cc, bg }
    } finally { store.close() }
  },
  async O10(dir) {
    const store = openCostStore(join(dir, 'cost.sqlite'))
    const l = Ledger.open(join(dir, 'core.sqlite'))
    try {
      const arbiter = createCostArbiter({
        cost: store,
        globalCap: { capUsd: 10.0 },
        lanes: { 'background-task': { maxConcurrent: 1 } },
      })
      const a1 = arbiter.acquire('background-task')
      assert.equal(a1.ok, true)
      const a2 = arbiter.acquire('background-task')
      assert.equal(a2.ok, false)
      if (!a2.ok) assert.equal(a2.reason, 'concurrency-limit')
      if (a1.ok) a1.release()
      const a3 = arbiter.acquire('background-task')
      assert.equal(a3.ok, true)
      if (a3.ok) a3.release()

      // Owner raises budget to unblock paused/blocked task cleanly
      const t = l.create(OWNER, { title: 'O10', objective: 'setBudget resume', acceptance: { kind: 'owner-confirm' }, budget: { maxRounds: 1 } })
      l.activate(OWNER, { id: t.id, revision: t.revision })
      const b = l.chargeUsage(t.id, { rounds: 2 })
      assert.equal(b.phase, 'blocked')
      l.setBudget({ id: t.id, revision: b.revision }, { maxRounds: 5 })
      const u = l.unblock(OWNER, { id: t.id, revision: l.get(t.id).revision })
      assert.equal(u.phase, 'active')
      return { phaseAfterRaise: u.phase }
    } finally {
      l.close()
      store.close()
    }
  },
}

const results = []
for (const item of frozen.tasks) {
  const dir = join(root, item.id)
  mkdirSync(dir, { recursive: true })
  const t0 = Date.now()
  try {
    const detail = await runners[item.id](dir)
    results.push({
      id: item.id,
      group: item.group,
      frozenBudget: item.frozenBudget,
      ok: true,
      elapsedMs: Date.now() - t0,
      detail,
    })
  } catch (err) {
    results.push({
      id: item.id,
      group: item.group,
      frozenBudget: item.frozenBudget,
      ok: false,
      elapsedMs: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

const withinPassed = results.filter((r) => r.group === 'within' && r.ok).length
const overPassed = results.filter((r) => r.group === 'over' && r.ok).length
const verdict = (withinPassed >= frozen.threshold.withinMinPass && overPassed >= frozen.threshold.overMinPass)
  ? 'PASS'
  : 'FAIL'

const report = {
  schemaVersion: frozen.schemaVersion,
  ranAt: new Date().toISOString(),
  withinTotal: frozen.threshold.withinTotal,
  withinPassed,
  withinMinPass: frozen.threshold.withinMinPass,
  overTotal: frozen.threshold.overTotal,
  overPassed,
  overMinPass: frozen.threshold.overMinPass,
  verdict,
  results,
}

const outPath = process.env.A10_OUT ?? 'C:/prts-benchmark/budget-a10-2026-11-24/verify-result.json'
mkdirSync(join(outPath, '..'), { recursive: true })
writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8')
console.log(`[A10] ${verdict}: within ${withinPassed}/${report.withinTotal}, over ${overPassed}/${report.overTotal} -> ${outPath}`)
for (const r of results.filter((x) => !x.ok)) {
  console.error(`  FAIL ${r.id}: ${r.error}`)
}

try {
  rmSync(root, { recursive: true, force: true })
} catch { /* ignore */ }

process.exit(verdict === 'PASS' ? 0 : 1)
