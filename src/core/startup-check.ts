import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { verifyChainRows } from '../chain/index.ts'
import type { ChainVerifyResult } from '../chain/index.ts'

export type TableCheckResult = ChainVerifyResult | { ok: false; missing: true }

export interface StartupCheckResult {
  mode: 'normal' | 'read-only'
  ledger: TableCheckResult
  audit: TableCheckResult
  problems: string[]
}

interface RawEventRow {
  seq: number
  prev_hash: string
  hash: string
  [col: string]: unknown
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  return row !== undefined
}

/**
 * 启动完整性检查（K5 的前半）：单条只读连接查 sqlite_master 判定表存在性，
 * 再逐表 verifyChain。缺表或断链 → mode 'read-only'，problems 逐条记录。
 * 文件不存在 → normal、两链 events=0，且不创建文件。不写任何东西。
 */
export function startupCheck(dbPath: string): StartupCheckResult {
  const problems: string[] = []
  const empty: ChainVerifyResult = { ok: true, events: 0 }
  if (!existsSync(dbPath)) {
    return { mode: 'normal', ledger: empty, audit: { ...empty }, problems }
  }

  // 单只读连接：不存在第二个 open，无泄漏面；无论如何都关闭。
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 5000')

    const ledger = checkTable(db, 'ledger_events', (r) => ({
      seq: r.seq,
      task_id: r.task_id,
      revision: r.revision,
      kind: r.kind,
      actor: JSON.parse(r.actor_json as string),
      payload: JSON.parse(r.payload_json as string),
      ts: r.ts,
    }), problems)
    const audit = checkTable(db, 'audit_events', (r) => ({
      seq: r.seq,
      kind: r.kind,
      actor: JSON.parse(r.actor_json as string),
      payload: JSON.parse(r.payload_json as string),
      ts: r.ts,
    }), problems)

    const mode: StartupCheckResult['mode'] =
      ledger.ok === true && audit.ok === true ? 'normal' : 'read-only'
    return { mode, ledger, audit, problems }
  } finally {
    db.close()
  }
}

function checkTable(
  db: DatabaseSync,
  table: string,
  toFields: (row: RawEventRow) => Record<string, unknown>,
  problems: string[],
): TableCheckResult {
  if (!tableExists(db, table)) {
    problems.push(`missing table: ${table}`)
    return { ok: false, missing: true }
  }
  const rows = db.prepare(`SELECT * FROM ${table} ORDER BY seq`).all() as unknown as RawEventRow[]
  const res = verifyChainRows(rows, toFields)
  if (!res.ok) {
    problems.push(`${table} hash chain broken at seq ${res.brokenAtSeq}`)
  }
  return res
}

/**
 * 读写启动前的硬门：断链或缺表时**拒绝**启动，而不是安静地接着写。
 *
 * 为什么是抛错、不是"降级为只读打开"：运行时没有只读模式——Ledger 的写方法会在
 * 第一轮对话就抛 READ_ONLY，故障会以「聊天报错」的形态出现，离根因很远。
 * 断链意味着「这份账本可能被篡改过」，静默继续 append 正是护栏要防的那件事。
 *
 * 调用点必须在 `initCoreDb` **之前**：`CREATE TABLE IF NOT EXISTS` 会把缺表补成
 * 空表，`verifyChain` 随后得到 events=0 的假阳性；断链的库则会被继续写下去。
 */
export function assertStartupSafe(dbPath: string): StartupCheckResult {
  const result = startupCheck(dbPath)
  if (result.mode !== 'normal') {
    const detail = result.problems.length > 0 ? result.problems.join('; ') : 'unknown problem'
    throw new Error(
      `core 数据库未通过启动检查，拒绝以读写方式打开：${detail}。`
      + '先运行 `node src/cli/prts.ts verify` 排查，或从备份恢复后重启。',
    )
  }
  return result
}
