/**
 * 会话日志保留策略（2026-11-14 挂账：「会话日志无保留策略」）。
 *
 * ## 现状与判断
 *
 * 会话日志在 `<dataRoot>/dsh-home/sessions/<--cwd-->/<sessionId>/` 下只增不减：
 * 生产实测 92 份 / 10.2 MB（2026-11-14）。它同时是**两份东西**：
 * - DSH 的持久会话状态（续会话、`/switch`、归档都读它）；
 * - 记忆巩固的原文来源之一。
 * 所以**不能自动删**——删掉的文件没有归档格式可回放，等于销毁历史。
 *
 * ## 策略（本模块的全部内容）
 *
 * 1. 保留期由 `PRTS_SESSION_RETENTION_DAYS` 定义，默认 30 天；`0` 表示不设期限
 *    （只统计不提示过期）。
 * 2. **只提示、不自动删**：`/sessions` 打出「超过保留期 N 个」，
 *    真正的删除由博士执行 `/sessions prune <天> --yes`（owner 通道，走
 *    `purgeSessions` 的写锁判定与 K4 留痕）。
 * 3. 判定依据是 `session.v4.jsonl` 的 mtime（最近一次写入），不是目录创建时间——
 *    一个天天用的长会话不该因为「建得早」被算作过期。
 * 4. **live 会话永不过期**：进程内还有 agent 的会话直接排除；即便这里漏判，
 *    `purgeSessions` 的写锁也会拒删（两道闸不互相替代）。
 */
import type { SessionEntry } from './session-table.ts'

/** 默认保留期（天）。30 天足够覆盖「跨月回看」，又不至于让磁盘无限长。 */
export const DEFAULT_RETENTION_DAYS = 30

const DAY_MS = 86_400_000

export interface RetentionPolicy {
  days: number
  /** 配置写错时的说明（属于「看得见的降级」，不是静默回落）。 */
  problems: string[]
}

/**
 * 解析保留期。
 *
 * `0` 是合法值（不设期限，只统计），与 `PRTS_CLOCK_SILENT_LIMIT` 同一类语义；
 * 负数 / 非数字**不**折算成 0：那会让配置写错变成「永不清理」，与意图相反，
 * 所以回落默认值并把问题报出来。
 */
export function resolveRetentionDays(
  raw: string | undefined = process.env.PRTS_SESSION_RETENTION_DAYS,
): RetentionPolicy {
  if (raw === undefined || raw.trim() === '') return { days: DEFAULT_RETENTION_DAYS, problems: [] }
  const n = Number(raw.trim())
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    return {
      days: DEFAULT_RETENTION_DAYS,
      problems: [`PRTS_SESSION_RETENTION_DAYS=${raw} 不是非负整数，按默认 ${DEFAULT_RETENTION_DAYS} 天处理`],
    }
  }
  return { days: n, problems: [] }
}

export interface SessionDiskUsage {
  sessions: number
  onDisk: number
  live: number
  bytes: number
  /** 超过保留期、且不在用、可被 `/sessions prune` 删除的会话 id。 */
  expired: string[]
}

/**
 * 统计磁盘占用与过期会话。
 *
 * `days <= 0` 时 `expired` 恒空（不设期限）；live 会话无论多旧都排除。
 */
export function summarizeSessions(
  entries: readonly SessionEntry[],
  nowMs: number,
  days: number,
): SessionDiskUsage {
  let onDisk = 0
  let live = 0
  let bytes = 0
  const expired: string[] = []
  const cutoff = days > 0 ? nowMs - days * DAY_MS : undefined
  for (const e of entries) {
    if (e.live) live += 1
    if (e.onDisk) {
      onDisk += 1
      bytes += e.bytes
    }
    if (cutoff === undefined || e.live || !e.onDisk || e.lastModifiedMs === null) continue
    if (e.lastModifiedMs < cutoff) expired.push(e.sessionId)
  }
  return { sessions: entries.length, onDisk, live, bytes, expired }
}

/** 人类可读的体量：不足 1 KB 时给字节，避免一屏都是 `0.0 MB`。 */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * `/sessions` 末尾那行汇总。
 *
 * 保留期设了 0 时明说「不设期限」——否则「过期 0 个」会被读成「没有要清理的」，
 * 而实际含义是「根本没有在判断」。
 */
export function renderRetentionSummary(usage: SessionDiskUsage, days: number): string {
  const head = `[prts] 共 ${usage.sessions} 个会话（磁盘 ${usage.onDisk} · 在用 ${usage.live}），会话日志占用 ${formatBytes(usage.bytes)}`
  if (days <= 0) return `${head}；保留期未设（PRTS_SESSION_RETENTION_DAYS=0），不判定过期。`
  if (usage.expired.length === 0) return `${head}；没有超过保留期（${days} 天）的会话。`
  return `${head}；超过保留期（${days} 天）${usage.expired.length} 个，`
    + `清理：/sessions prune ${days} --yes`
}

/**
 * `/sessions prune` 的天数参数：显式给就用它，没给用保留期。
 * 显式值必须 ≥1——`prune 0` 会把全部历史一次删掉，这不是「清理」，是自毁。
 */
export function parsePruneDays(arg: string | undefined, fallbackDays: number): { days: number } | { error: string } {
  if (arg === undefined || arg.trim() === '') return { days: fallbackDays > 0 ? fallbackDays : DEFAULT_RETENTION_DAYS }
  const n = Number(arg.trim())
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    return { error: `保留天数必须是不小于 1 的整数，实得 ${arg}` }
  }
  return { days: n }
}
