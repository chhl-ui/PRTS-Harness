/**
 * 启动硬门：读写启动前必须先过 startupCheck。
 *
 * 背景：`src/runtime/start.ts` 在 `prts chat` 路径上直接 `initCoreDb` 建表，
 * 从不调 startupCheck——断链的库会静默继续 append，缺表的库会被
 * `CREATE TABLE IF NOT EXISTS` 补成空表（verifyChain 得 events=0 的假阳性）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { Ledger } from '../../src/ledger/index.ts'
import { AuditLog } from '../../src/audit/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { assertStartupSafe } from '../../src/core/startup-check.ts'
import { makeTmp } from '../support/tmp.ts'

const goodTask = { title: 'T', objective: 'O', acceptance: { kind: 'owner-confirm' } } as const

test('正常库：不抛，返回 normal（回归：不能把好库也拦住）', () => {
  const t = makeTmp('prts-guard-')
  try {
    initCoreDb(t.db())
    const r = assertStartupSafe(t.db())
    assert.equal(r.mode, 'normal')
    assert.deepEqual(r.problems, [])
  } finally { t.cleanup() }
})

test('文件不存在：不抛（首装必须能过）', () => {
  const t = makeTmp('prts-guard-')
  try {
    const p = join(t.dir, 'nonexistent.sqlite')
    const r = assertStartupSafe(p)
    assert.equal(r.mode, 'normal')
  } finally { t.cleanup() }
})

test('断链的库：抛错，信息里点出断在哪张表', () => {
  const t = makeTmp('prts-guard-')
  const l = Ledger.open(t.db())
  const a = AuditLog.open(t.db())
  try {
    l.create({ kind: 'owner' }, goodTask)
    a.append({ kind: 'system', component: 'integrity' }, { kind: 'integrity.checked', ok: true, detail: 'd' })
  } finally { l.close(); a.close() }

  const raw = new DatabaseSync(t.db())
  try {
    raw.exec("UPDATE audit_events SET payload_json = '{\"x\":1}' WHERE seq = 1")
  } finally { raw.close() }

  // 关键：这里必须拒绝，而不是返回一个只读句柄让调用方"自己注意"
  assert.throws(
    () => assertStartupSafe(t.db()),
    (e: Error) => /未通过启动检查/.test(e.message) && /audit_events/.test(e.message),
  )
  t.cleanup()
})

test('缺表的库：抛错，信息里点出缺哪张表', () => {
  const t = makeTmp('prts-guard-')
  try {
    initCoreDb(t.db())
    const raw = new DatabaseSync(t.db())
    try { raw.exec('DROP TABLE ledger_events') } finally { raw.close() }

    assert.throws(
      () => assertStartupSafe(t.db()),
      (e: Error) => /未通过启动检查/.test(e.message) && /missing table: ledger_events/.test(e.message),
    )
  } finally { t.cleanup() }
})
