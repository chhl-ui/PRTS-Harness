import { DatabaseSync } from 'node:sqlite'
import { ensureEvidenceReproColumn, ensureTasksReviewColumn, SCHEMA as LEDGER_SCHEMA } from '../ledger/ledger.ts'
import { SCHEMA as AUDIT_SCHEMA } from '../audit/audit.ts'

/**
 * 打开（并幂等建表）K1 + K4 共用的 core.sqlite 连接。
 * 运行时启动顺序：startupCheck → 正常则 openCoreDb → Ledger.fromDb / AuditLog.fromDb 共享同一句柄。
 * 只读模式下不得调用。
 */
export function openCoreDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(LEDGER_SCHEMA)
      ensureEvidenceReproColumn(db)
      ensureTasksReviewColumn(db)
      db.exec(AUDIT_SCHEMA)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    return db
  } catch (e) {
    try { db.close() } catch { /* ignore */ }
    throw e
  }
}

/** 幂等建齐 K1 + K4 的全部表后即关闭连接。 */
export function initCoreDb(dbPath: string): void {
  openCoreDb(dbPath).close()
}
