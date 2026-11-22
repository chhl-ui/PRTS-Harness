import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AuditLog } from '../../src/audit/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { createDeviceTwinRegistry } from '../../src/devices/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const MODEL = { kind: 'model', sessionId: 's-dev-1' } as const

test('DT1 指令下发只入 pending，传感器观测一致才进入 synced；已同步漂移可检', async () => {
  const t = makeTmp('prts-dt-1-')
  const corePath = t.db('core.sqlite')
  initCoreDb(corePath)
  const audit = AuditLog.open(corePath)
  let clock = 1000
  const reg = createDeviceTwinRegistry({ auditLog: audit, now: () => clock })
  try {
    const dev = reg.register({
      deviceId: 'lab-ac-1',
      name: '光学实验室空调',
      kind: 'hvac',
      riskLevel: 'low',
      safeState: { power: 'off', tempC: 22 },
      reconcileTimeoutMs: 5000,
      initialObserved: { power: 'off', tempC: 22 },
    })
    assert.equal(dev.status, 'synced')

    let dispatched = false
    const pending = await reg.setDesired(MODEL, 'lab-ac-1', { power: 'on', tempC: 20 }, {
      dispatch: () => { dispatched = true },
    })
    assert.equal(dispatched, true)
    // 绝不能把「指令发送成功」等同于「物理状态达成」
    assert.equal(pending.status, 'pending')
    assert.deepEqual(pending.driftFields, ['power', 'tempC'])

    // 部分达成仍保持 pending
    const partial = await reg.reportObserved('lab-ac-1', { power: 'on', tempC: 21 })
    assert.equal(partial.status, 'pending')
    assert.deepEqual(partial.driftFields, ['tempC'])

    // 全部字段对齐才进入 synced
    const synced = await reg.reportObserved('lab-ac-1', { power: 'on', tempC: 20 })
    assert.equal(synced.status, 'synced')
    assert.deepEqual(synced.driftFields, [])

    // 物理世界被人手动改回 → drifted
    const drifted = await reg.reportObserved('lab-ac-1', { power: 'off', tempC: 24 })
    assert.equal(drifted.status, 'drifted')
    assert.deepEqual(drifted.driftFields, ['power', 'tempC'])
  } finally {
    t.cleanup(audit)
  }
})

test('DT2 高危设备强制 owner 确认令牌（防缺令牌/错哈希/过期/重放）与超时安全态联锁回退', async () => {
  const t = makeTmp('prts-dt-2-')
  const corePath = t.db('core.sqlite')
  initCoreDb(corePath)
  const audit = AuditLog.open(corePath)
  let clock = 10_000
  let failSafeTriggered = 0
  const reg = createDeviceTwinRegistry({
    auditLog: audit,
    now: () => clock,
    defaultTokenTtlMs: 5000,
    onFailSafe: () => { failSafeTriggered += 1 },
  })
  try {
    reg.register({
      deviceId: 'laser-pump-1',
      name: '高功率泵浦激光器',
      kind: 'laser',
      riskLevel: 'high',
      safeState: { shutter: 'closed', powerMw: 0 },
      reconcileTimeoutMs: 3000,
      initialObserved: { shutter: 'closed', powerMw: 0 },
    })

    // 模型无权签发确认令牌
    assert.throws(
      () => reg.issueConfirmation(MODEL, 'laser-pump-1', { shutter: 'open', powerMw: 500 }),
      { code: 'FORBIDDEN' },
    )

    // 缺失令牌拒执行
    await assert.rejects(
      () => reg.setDesired(MODEL, 'laser-pump-1', { shutter: 'open', powerMw: 500 }),
      { code: 'FORBIDDEN' },
    )

    // 状态哈希不匹配拒执行
    const tok1 = reg.issueConfirmation(OWNER, 'laser-pump-1', { shutter: 'open', powerMw: 500 })
    await assert.rejects(
      () => reg.setDesired(MODEL, 'laser-pump-1', { shutter: 'open', powerMw: 900 }, { confirmationToken: tok1.token }),
      { code: 'FORBIDDEN' },
    )

    // 过期令牌拒执行
    clock += 6000
    await assert.rejects(
      () => reg.setDesired(MODEL, 'laser-pump-1', { shutter: 'open', powerMw: 500 }, { confirmationToken: tok1.token }),
      { code: 'FORBIDDEN' },
    )

    // 有效令牌执行成功进入 pending，并禁止重放
    const tok2 = reg.issueConfirmation(OWNER, 'laser-pump-1', { shutter: 'open', powerMw: 500 })
    const p = await reg.setDesired(OWNER, 'laser-pump-1', { shutter: 'open', powerMw: 500 }, {
      confirmationToken: tok2.token,
    })
    assert.equal(p.status, 'pending')

    await assert.rejects(
      () => reg.setDesired(OWNER, 'laser-pump-1', { shutter: 'open', powerMw: 500 }, { confirmationToken: tok2.token }),
      { code: 'FORBIDDEN' },
    )

    // 超时未观测对齐 → 高危设备自动触发 failed-safe 并回退 safeState + 入审计链
    clock += 4000
    const timeouts = await reg.checkTimeouts()
    assert.equal(timeouts.length, 1)
    assert.equal(timeouts[0]!.newStatus, 'failed-safe')
    assert.equal(failSafeTriggered, 1)

    const afterFailSafe = reg.get('laser-pump-1')!
    assert.equal(afterFailSafe.status, 'failed-safe')
    assert.deepEqual(afterFailSafe.desired, { shutter: 'closed', powerMw: 0 })

    const auditKinds = audit.exportDoc().events.map((e) => e.kind)
    assert.ok(auditKinds.includes('device.desired-set'))
    assert.ok(auditKinds.includes('device.fail-safe-triggered'))
  } finally {
    t.cleanup(audit)
  }
})
