/**
 * P2-c / ADR-24 外部事件摄入 Fast-Path 规则快筛与统一 SilenceBudget 联动测试（EI1–EI3）：
 *
 * - EI1: 强标 sourceTrust: 'external'（外部自报 'owner' 一律覆写为 'external'）+ 规则快筛 drop/digest/wake；
 * - EI2: 接入统一 SilenceBudget：专注静默时 critical/wake 外部事件不得豁免并降级进 digestQueue，
 *        放开后与其它主动通道共享 dailyCap 与 ignoreThreshold 指数退避，博士发言清零退避；
 * - EI3: 去重窗（externalId 与内容哈希）、单源滑窗限流、超长截断及非法事件拒绝。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createExternalEventIntake,
  createSilenceBudget,
} from '../../src/proactive/index.ts'

test('EI1 强标 external 不可伪造洗白 + Fast-Path 规则快筛 drop / digest / wake', () => {
  let now = 1_700_000_000_000
  const wakes: string[] = []
  const intake = createExternalEventIntake({
    now: () => now,
    rules: [
      { id: 'drop-ci-heartbeat', action: 'drop', sources: ['ci'], kinds: ['heartbeat'] },
      { id: 'wake-cluster-oom', action: 'wake', minPriority: 'high', matchKeywords: ['OOM', 'cuda error'] },
      { id: 'digest-arxiv', action: 'digest', sources: ['arxiv'] },
    ],
    onWake: (ev) => { wakes.push(`${ev.eventId}:${ev.sourceTrust}:${ev.title}`) },
  })

  // 1) 即使外部恶意传入 sourceTrust: 'owner'，也强制固定为 'external'
  const wakeRes = intake.ingest({
    source: 'cluster-monitor',
    kind: 'alert',
    title: 'Node 0 GPU OOM killed worker',
    body: 'Exit code 137',
    priority: 'critical',
    sourceTrust: 'owner',
  })
  assert.equal(wakeRes.action, 'wake')
  assert.equal(wakeRes.reason, 'rule-wake')
  assert.equal(wakeRes.ruleId, 'wake-cluster-oom')
  assert.equal(wakeRes.event.sourceTrust, 'external')
  assert.equal(wakes.length, 1)
  assert.ok(wakes[0]?.includes(':external:'))

  // 2) drop 规则直接丢弃，不进摘要队列
  const dropRes = intake.ingest({
    source: 'ci',
    kind: 'heartbeat',
    title: 'runner alive',
    sourceTrust: 'local',
  })
  assert.equal(dropRes.action, 'drop')
  assert.equal(dropRes.reason, 'rule-drop')
  assert.equal(intake.peekDigest().length, 0)

  // 3) digest 规则 + 无规则命中默认进 digestQueue（不默认唤醒）
  const d1 = intake.ingest({ source: 'arxiv', kind: 'paper', title: 'New Preprint on PDE' })
  const d2 = intake.ingest({ source: 'email', kind: 'newsletter', title: 'Weekly Digest', sourceTrust: 'owner' })
  assert.equal(d1.action, 'digest')
  assert.equal(d1.reason, 'rule-digest')
  assert.equal(d2.action, 'digest')
  assert.equal(d2.reason, 'default-digest')
  assert.equal(d2.event.sourceTrust, 'external')

  const drained = intake.drainDigest()
  assert.equal(drained.length, 2)
  assert.equal(intake.peekDigest().length, 0)
  assert.equal(intake.stats().woke, 1)
  assert.equal(intake.stats().droppedByRule, 1)
  assert.equal(intake.stats().digested, 2)
})

test('EI2 接入统一 SilenceBudget：专注静默不豁免、日上限与退避跨通道共享', () => {
  let now = 1_700_000_000_000
  const budget = createSilenceBudget({
    dailyCap: 3,
    ignoreThreshold: 2,
    backoffBaseMs: 60_000,
    minGapMs: 0,
  })
  const wakes: string[] = []
  const intake = createExternalEventIntake({
    now: () => now,
    silenceBudget: budget,
    rules: [
      { id: 'wake-all-high', action: 'wake', minPriority: 'high', matchPattern: /URGENT/i },
    ],
    onWake: (ev) => { wakes.push(ev.title) },
  })

  // 1) 专注静默期间：即使 priority='critical' 也绝不走 isCommitment 豁免，一律降级入 digest
  budget.setFocusSilent(true)
  const silenced = intake.ingest({
    source: 'webhook',
    kind: 'alert',
    title: 'URGENT server metric spike',
    priority: 'critical',
    externalId: 'ext-1',
  })
  assert.equal(silenced.action, 'digest')
  assert.equal(silenced.reason, 'silence-budget')
  assert.equal(silenced.silenceReason, 'focus-silent')
  assert.equal(wakes.length, 0)
  assert.equal(intake.stats().silenceDeferred, 1)

  // 2) 解除专注静默：外部事件 wake 与 proactive-recall 共享同一未回复 streak
  budget.setFocusSilent(false)
  budget.recordFired({ channel: 'proactive-recall', nowMs: now, refId: 'pr-1' })
  now += 1_000
  const w2 = intake.ingest({
    source: 'webhook',
    kind: 'alert',
    title: 'URGENT disk 95%',
    priority: 'high',
    externalId: 'ext-2',
  })
  assert.equal(w2.action, 'wake')
  // 现在 unanswered=2 (>= ignoreThreshold=2)，立刻启动 60_000ms 退避
  now += 5_000
  const backedOff = intake.ingest({
    source: 'webhook',
    kind: 'alert',
    title: 'URGENT disk 97%',
    priority: 'high',
    externalId: 'ext-3',
  })
  assert.equal(backedOff.action, 'digest')
  assert.equal(backedOff.reason, 'silence-budget')
  assert.equal(backedOff.silenceReason, 'ignore-backoff')

  // 3) 博士发话重置退避，第 3 次成功唤醒触达 dailyCap=3
  budget.recordOwnerActivity(now + 1_000)
  now += 2_000
  const w3 = intake.ingest({
    source: 'webhook',
    kind: 'alert',
    title: 'URGENT job failed',
    priority: 'high',
    externalId: 'ext-4',
  })
  assert.equal(w3.action, 'wake')
  // 再来一条超过日上限 3 -> daily-cap
  now += 2_000
  const capped = intake.ingest({
    source: 'webhook',
    kind: 'alert',
    title: 'URGENT another alert',
    priority: 'high',
    externalId: 'ext-5',
  })
  assert.equal(capped.action, 'digest')
  assert.equal(capped.reason, 'silence-budget')
  assert.equal(capped.silenceReason, 'daily-cap')
  assert.equal(wakes.length, 2)
})

test('EI3 去重窗、单源滑窗限流、载荷截断与非法输入防护', () => {
  let now = 1_700_000_000_000
  const intake = createExternalEventIntake({
    now: () => now,
    dedupeWindowMs: 5_000,
    rateWindowMs: 10_000,
    perSourceMaxPerWindow: 2,
    maxBodyChars: 12,
  })

  // 1) 非法输入
  assert.deepEqual(intake.ingest({ source: '', kind: 'a', title: 't' }), { action: 'drop', reason: 'invalid' })
  assert.deepEqual(intake.ingest({ source: 's', kind: '  ', title: 't' }), { action: 'drop', reason: 'invalid' })

  // 2) 去重窗 + 超长 body 截断
  const first = intake.ingest({
    source: 'github',
    kind: 'issue',
    title: 'Bug report',
    body: '1234567890ABCDEF',
    externalId: 'gh-100',
  })
  assert.equal(first.action, 'digest')
  if (first.action === 'digest') {
    assert.equal(first.event.truncated, true)
    assert.equal(first.event.body, '1234567890AB')
  }

  now += 2_000
  const dup = intake.ingest({
    source: 'github',
    kind: 'issue',
    title: 'Bug report',
    externalId: 'gh-100',
  })
  assert.equal(dup.action, 'drop')
  assert.equal(dup.reason, 'duplicate')

  // 去重窗过期后放行（作为第 2 次命中源 github 滑窗限额 2/10s）
  now += 4_000
  const second = intake.ingest({
    source: 'github',
    kind: 'issue',
    title: 'Bug report',
    externalId: 'gh-100',
  })
  assert.equal(second.action, 'digest')

  // 同源 github 在 10s 内第 3 个不同事件 -> rate-limited
  now += 100
  const limited = intake.ingest({
    source: 'github',
    kind: 'pr',
    title: 'Another PR',
    externalId: 'gh-101',
  })
  assert.equal(limited.action, 'drop')
  assert.equal(limited.reason, 'rate-limited')

  // 另一外部源 gitlab 不受 github 限流影响
  const otherSrc = intake.ingest({
    source: 'gitlab',
    kind: 'mr',
    title: 'Merge request #1',
    externalId: 'gl-1',
  })
  assert.equal(otherSrc.action, 'digest')
})
