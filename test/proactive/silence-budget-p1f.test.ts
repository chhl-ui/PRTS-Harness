/**
 * P1-f / ADR-09 统一沉默预算测试（SB1–SB3）：
 *
 * - SB1：proactive-recall 与 wake-clock 共享全局日上限（含日界跨天重置）；
 * - SB2：focusSilent 期屏蔽非承诺主动开口，但到期 intent（isCommitment: true）豁免；
 * - SB3：跨通道连续忽略计数触发指数退避，以及博士真实活动（recordOwnerActivity / lastOwnerTurnAtMs）清零重置。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { MemoryStore } from '../../src/memory/index.ts'
import {
  createSilenceBudget,
  openProactiveStore,
  resolveSilenceBudgetConfig,
  type ProactiveStore,
} from '../../src/proactive/index.ts'
import { attachProactiveRecall } from '../../src/runtime/proactive-recall.ts'
import { attachWakeClock, type WakeReason } from '../../src/runtime/wake-clock.ts'
import { makeTmp } from '../support/tmp.ts'

const tmps: ReturnType<typeof makeTmp>[] = []
const cleanupCallbacks: Array<() => void> = []

after(() => {
  for (const fn of cleanupCallbacks) {
    try { fn() } catch { /* ignore */ }
  }
  for (const t of tmps) t.cleanup()
})

function setupHarness() {
  const t = makeTmp('prts-p1f-sb-')
  tmps.push(t)
  const memory = MemoryStore.open(join(t.dir, 'memory.sqlite'))
  const mentions: ProactiveStore = openProactiveStore(join(t.dir, 'proactive.sqlite'))
  cleanupCallbacks.push(() => mentions.close(), () => memory.close())

  // 写入两条互相不碰撞冷却的事实供 proactive-recall 命中使用
  memory.assertFact({
    actor: 'owner',
    subject: '博士',
    predicate: '器材偏好',
    object: '长焦镜头适合周末去植物园拍鸟',
    provenance: 'stated',
    confirmationBasis: 'owner-stated',
  })
  memory.assertFact({
    actor: 'owner',
    subject: '博士',
    predicate: '行程备忘',
    object: '天文馆下周有深空摄影特展可以顺路看看',
    provenance: 'stated',
    confirmationBasis: 'owner-stated',
  })

  type PreStepHandler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>
  let preStep: PreStepHandler | undefined
  const hookCtx = {
    on(name: string, fn: PreStepHandler): () => void {
      if (name === 'agent/pre-step') preStep = fn
      return () => { if (preStep === fn) preStep = undefined }
    },
  }

  const runUserTurn = async (sessionId: string, turn: number, text: string) => {
    assert.ok(preStep !== undefined)
    const baseMsgs = [{ role: 'user', content: text }]
    return preStep(
      { agent: { session: { id: sessionId } }, messages: baseMsgs, turn, step: 0 },
      async () => ({ kind: 'enter', messages: baseMsgs }),
    ) as Promise<{ kind: string; messages: Array<{ id?: string }> }>
  }

  return { memory, mentions, hookCtx, runUserTurn }
}

test('SB1: proactive-recall 与 wake-clock 共享全局 dailyCap，跨天重置', async () => {
  const h = setupHarness()
  let clockMs = Date.UTC(2026, 10, 22, 9, 0, 0)
  const silenceBudget = createSilenceBudget({ dailyCap: 2, ignoreThreshold: 0 })

  attachProactiveRecall(h.hookCtx, {
    store: h.memory,
    mentions: h.mentions,
    minTurnsBetween: 0,
    maxPerSession: 10,
    cooldownMs: 0,
    silenceBudget,
    now: () => clockMs,
  })

  let delivered = 0
  const dueReasons: WakeReason[] = [
    { kind: 'stale-task', refId: 'task-1', text: '旧任务等你处理' },
  ]
  const clock = attachWakeClock({
    collectDue: () => dueReasons,
    deliver: async () => { delivered += 1; return `prts-clock-${delivered}` },
    onFired: () => {},
    minGapMs: 0,
    dailyCap: 10,
    silentLimit: 0,
    silenceBudget,
    now: () => clockMs,
  })

  // 第 1 次：对话内 proactive-recall 命中并占掉第 1 个日名额
  const r1 = await h.runUserTurn('s-sb1', 0, '周末带长焦镜头去哪里好')
  assert.equal(r1.messages.length, 2, '第 1 次 proactive-recall 应注入')
  assert.equal(silenceBudget.snapshot(clockMs).dayCount, 1)

  // 第 2 次：离屏 wake-clock 命中并占掉第 2 个（最后 1 个）日名额
  clockMs += 60_000
  const w1 = await clock.tick()
  assert.equal(w1.length, 1, '第 2 次 wake-clock 应投递')
  assert.equal(silenceBudget.snapshot(clockMs).dayCount, 2)

  // 全局日上限已满（2/2）：proactive-recall 与 wake-clock 两边都必须静默
  clockMs += 60_000
  const r2 = await h.runUserTurn('s-sb1', 2, '天文馆深空摄影特展呢')
  assert.equal(r2.messages.length, 1, '全局日上限到达后 proactive-recall 不得注入')
  const w2 = await clock.tick()
  assert.equal(w2.length, 0, '全局日上限到达后 wake-clock 不得开口')
  assert.ok(clock.stats().skipped >= 1)

  // 跨自然日：日计数清零，两条通路重新可用
  clockMs += 24 * 3_600_000
  const r3 = await h.runUserTurn('s-sb1', 3, '再查一下天文馆特展信息')
  assert.equal(r3.messages.length, 2, '跨日后 proactive-recall 恢复可用')
  clock.stop()
})

test('SB2: focusSilent 屏蔽普通主动开口与提醒，但到期 intent 时间承诺豁免', async () => {
  const h = setupHarness()
  const clockMs = Date.UTC(2026, 10, 22, 14, 0, 0)
  const silenceBudget = createSilenceBudget({ dailyCap: 8, ignoreThreshold: 0 })

  attachProactiveRecall(h.hookCtx, {
    store: h.memory,
    mentions: h.mentions,
    silenceBudget,
    now: () => clockMs,
  })

  let dueQueue: WakeReason[] = [
    { kind: 'fact', refId: 'fact-x', text: '旧事提醒' },
    { kind: 'stale-task', refId: 'task-x', text: '停滞任务' },
  ]
  const firedRefs: string[] = []
  const clock = attachWakeClock({
    collectDue: () => dueQueue,
    deliver: async (r) => { firedRefs.push(r.refId); return 'c-focus' },
    onFired: () => {},
    minGapMs: 0,
    dailyCap: 8,
    silentLimit: 0,
    silenceBudget,
    now: () => clockMs,
  })

  silenceBudget.setFocusSilent(true)
  assert.equal(silenceBudget.snapshot(clockMs).focusSilent, true)

  const suppressedTurn = await h.runUserTurn('s-sb2', 0, '长焦镜头有什么推荐拍摄点')
  assert.equal(suppressedTurn.messages.length, 1, '专注静默期不触发 proactive-recall')

  const nonCommitmentTick = await clock.tick()
  assert.equal(nonCommitmentTick.length, 0, '专注静默期不触发非承诺型 fact/stale-task')

  // 到期 intent（时间承诺）在专注静默期仍应被兑现
  dueQueue = [
    { kind: 'fact', refId: 'fact-x', text: '旧事提醒' },
    { kind: 'intent', refId: 'intent-1', text: '你定好现在提交实验数据' },
  ]
  const commitmentTick = await clock.tick()
  assert.equal(commitmentTick.length, 1)
  assert.equal(commitmentTick[0]!.refId, 'intent-1')
  assert.deepEqual(firedRefs, ['intent-1'])

  silenceBudget.setFocusSilent(false)
  const resumedTurn = await h.runUserTurn('s-sb2', 1, '长焦镜头有什么推荐拍摄点')
  assert.equal(resumedTurn.messages.length, 2, '关闭专注静默后正常触发 proactive-recall')
  clock.stop()
})

test('SB3: 跨通道连续忽略触发指数退避，博士回应后清零重置', () => {
  let ownerAt: number | undefined
  const envCfg = resolveSilenceBudgetConfig({
    PRTS_PROACTIVE_GLOBAL_DAILY_CAP: '10',
    PRTS_PROACTIVE_IGNORE_THRESHOLD: '2',
    PRTS_PROACTIVE_BACKOFF_BASE_MS: '1000',
    PRTS_PROACTIVE_BACKOFF_MAX_MS: '4000',
    PRTS_FOCUS_SILENT: '0',
  })
  const sb = createSilenceBudget({
    ...envCfg,
    lastOwnerTurnAtMs: () => ownerAt,
  })

  let now = 10_000
  sb.recordFired({ channel: 'proactive-recall', nowMs: now })
  now += 100
  // 第 1 次被忽略还不到 threshold=2，仍允许
  assert.equal(sb.check({ channel: 'wake-clock', nowMs: now }).allow, true)

  // 第 2 次也未回应 -> unanswered=2，开始指数退避 base=1000ms
  sb.recordFired({ channel: 'wake-clock', nowMs: now })
  assert.equal(sb.snapshot(now).unanswered, 2)
  const denied1 = sb.check({ channel: 'proactive-recall', nowMs: now + 500 })
  assert.equal(denied1.allow, false)
  if (!denied1.allow) {
    assert.equal(denied1.reason, 'ignore-backoff')
    assert.equal(denied1.retryAfterMs, 500)
  }

  // 超过 1000ms 后解锁；若继续无人回应（unanswered=3），退避加倍到 2000ms
  now += 1000
  assert.equal(sb.check({ channel: 'proactive-recall', nowMs: now }).allow, true)
  sb.recordFired({ channel: 'proactive-recall', nowMs: now })
  assert.equal(sb.snapshot(now).unanswered, 3)
  const denied2 = sb.check({ channel: 'wake-clock', nowMs: now + 1500 })
  assert.equal(denied2.allow, false)
  if (!denied2.allow) {
    assert.equal(denied2.reason, 'ignore-backoff')
    assert.equal(denied2.retryAfterMs, 500)
  }

  // 博士主动回应（lastOwnerTurnAtMs > lastFiredAtMs 或 recordOwnerActivity）立即清零退避
  ownerAt = now + 100
  assert.equal(sb.check({ channel: 'wake-clock', nowMs: now + 200 }).allow, true)
  assert.equal(sb.snapshot(now + 200).unanswered, 0)

  sb.recordFired({ channel: 'wake-clock', nowMs: now + 300 })
  sb.recordFired({ channel: 'wake-clock', nowMs: now + 400 })
  assert.equal(sb.check({ channel: 'proactive-recall', nowMs: now + 450 }).allow, false)
  sb.recordOwnerActivity(now + 460)
  assert.equal(sb.check({ channel: 'proactive-recall', nowMs: now + 460 }).allow, true)
})
