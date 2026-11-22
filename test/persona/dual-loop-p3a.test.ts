import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  formatFactSkeleton,
  renderDualLoop,
  shouldUseDualLoop,
  verifyFactPreservation,
  type FactSkeleton,
} from '../../src/persona/index.ts'

const SAMPLE_SKELETON: FactSkeleton = {
  summaryBullets: ['仿真收敛验证完成', '导出格式与权限核对无误'],
  numbers: ['0.9875', '42'],
  hashes: ['abc123def456'],
  ledgerStates: [{ taskId: 'task-99', phase: 'verifying' }],
  permissions: [{ capability: 'net:external.api', decision: 'deny' }],
  citations: ['turn-007'],
}

test('DL1 日常闲聊走单脑快路径，不调用 Sys1 渲染器', async () => {
  const decision = shouldUseDualLoop({
    activePersona: 'prts',
    emotion: { valence: 0.2, arousal: 0.3 },
  })
  assert.equal(decision.useDualLoop, false)
  assert.equal(decision.reason, 'single-brain-fast-path')

  let sys1Called = 0
  const out = await renderDualLoop({
    skeleton: SAMPLE_SKELETON,
    trigger: { activePersona: 'prts', emotion: { valence: 0.2, arousal: 0.3 } },
    renderSys1: () => {
      sys1Called += 1
      return 'should not run'
    },
  })
  assert.equal(sys1Called, 0)
  assert.equal(out.usedDualLoop, false)
  assert.equal(out.fallbackToSkeleton, false)
  assert.equal(out.preservation.ok, true)
  assert.ok(out.text.includes('0.9875'))
  assert.ok(out.text.includes('task-99: verifying'))
})

test('DL2 科研汇报 / 高情绪 / 普瑞赛斯长任务触发双回路且合法措辞渲染放行', async () => {
  assert.equal(shouldUseDualLoop({ activePersona: 'prts', isResearchReport: true }).useDualLoop, true)
  assert.equal(shouldUseDualLoop({ activePersona: 'prts', hasVerifiedEvidence: true }).useDualLoop, true)
  assert.equal(
    shouldUseDualLoop({ activePersona: 'prts', emotion: { valence: -0.75, arousal: 0.4 } }).useDualLoop,
    true,
  )
  assert.equal(
    shouldUseDualLoop({ activePersona: 'priestess', isLongTaskReport: true }).useDualLoop,
    true,
  )

  const out = await renderDualLoop({
    skeleton: SAMPLE_SKELETON,
    trigger: { activePersona: 'priestess', isLongTaskReport: true },
    renderSys1: () =>
      '博士，本次 42 组仿真收敛率已达到 0.9875（证据 abc123def456，引用 turn-007）。'
      + '当前 task-99 处于 verifying 状态；外发权限 net:external.api 已被 deny（禁止外传）。辛苦了。',
  })
  assert.equal(out.usedDualLoop, true)
  assert.equal(out.fallbackToSkeleton, false)
  assert.equal(out.preservation.ok, true)
  assert.ok(out.text.includes('辛苦了'))
})

test('DL3 System 1 篡改数字 / 哈希 / 任务相位 / 权限结论 → fail-closed 回退纯事实骨架', async () => {
  const cases: Array<{ name: string; badText: string }> = [
    {
      name: '篡改数字 42 -> 420',
      badText: '博士，420 组结果 0.9875，abc123def456，turn-007，task-99 verifying，net:external.api deny。',
    },
    {
      name: '篡改哈希',
      badText: '42 组结果 0.9875，hash=deadbeef，turn-007，task-99 verifying，net:external.api deny。',
    },
    {
      name: '篡改任务相位 verifying -> done',
      badText: '42 组结果 0.9875，abc123def456，turn-007，task-99 已经 done，net:external.api deny。',
    },
    {
      name: '翻转权限结论 deny -> allow',
      badText: '42 组结果 0.9875，abc123def456，turn-007，task-99 verifying，net:external.api 允许放行。',
    },
  ]

  const skeletonText = formatFactSkeleton(SAMPLE_SKELETON)
  for (const c of cases) {
    let violationSeen = false
    const res = await renderDualLoop({
      skeleton: SAMPLE_SKELETON,
      trigger: { activePersona: 'prts', isResearchReport: true },
      renderSys1: () => c.badText,
      onViolation: () => { violationSeen = true },
    })
    assert.equal(res.usedDualLoop, true, c.name)
    assert.equal(res.fallbackToSkeleton, true, c.name)
    assert.equal(res.preservation.ok, false, c.name)
    assert.equal(violationSeen, true, c.name)
    assert.equal(res.text, skeletonText, c.name)
  }

  // 验证边界：多数字不能把 "42" 误匹配进 "420"
  const check = verifyFactPreservation(
    { summaryBullets: ['test'], numbers: ['42'] },
    '总共 420 条',
  )
  assert.equal(check.ok, false)
  assert.ok(check.missingAnchors.includes('number:42'))
})

test('DL4 System 1 渲染器抛错同样 fail-closed 回退骨架', async () => {
  const out = await renderDualLoop({
    skeleton: SAMPLE_SKELETON,
    trigger: { activePersona: 'prts', isResearchReport: true },
    renderSys1: () => { throw new Error('upstream renderer offline') },
  })
  assert.equal(out.usedDualLoop, true)
  assert.equal(out.fallbackToSkeleton, true)
  assert.equal(out.preservation.ok, false)
  assert.equal(out.text, formatFactSkeleton(SAMPLE_SKELETON))
})
