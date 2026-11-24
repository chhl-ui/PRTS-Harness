/**
 * 所有者记忆、意图与会话清理命令（从 `src/cli/chat.ts` 拆出）：
 * `/memory`、`/forget`、`/forget-session`、`/sessions prune`、`/intent`、`/correct`。
 *
 * 斜杠命令全部走 owner 通道：不触发模型回合、不落记忆 turn。
 */
import { join } from 'node:path'
import { AuditLog } from '../../audit/audit.ts'
import { findForOwner, forgetFlow, correctFlow } from '../../memory/forget-flow.ts'
import { probeSessions, purgeSessions } from '../../memory/session-purge.ts'
import { listSessions } from '../../runtime/session-table.ts'
import { parsePruneDays, resolveRetentionDays, summarizeSessions } from '../../runtime/session-retention.ts'
import type { ChatDeps } from '../chat.ts'

export async function runMemoryFind(deps: ChatDeps, query: string): Promise<void> {
  if (deps.memory === undefined) { deps.out('[prts] 未配置记忆库，/memory 不可用\n'); return }
  if (query === '') { deps.out('[prts] 用法：/memory <检索词>\n'); return }
  const hits = findForOwner(deps.memory, query)
  if (hits.length === 0) { deps.out('[prts] 无命中\n'); return }
  deps.out(hits.map((h) => `${h.id}\t${h.kind}\t${h.time ?? '时间未知'}\t${h.text}`).join('\n') + '\n')
}

export async function runForget(deps: ChatDeps, arg: string): Promise<void> {
  if (deps.memory === undefined) { deps.out('[prts] 未配置记忆库，/forget 不可用\n'); return }
  const yes = arg.endsWith('--yes') || arg.includes(' --yes')
  const ids = arg.replace(/--yes/g, '').split(',').map((x) => x.trim()).filter((x) => x !== '')
  if (ids.length === 0) { deps.out('[prts] 用法：/forget <id,...> [--yes]\n'); return }
  let audit = yes ? deps.authority?.auditLog : undefined
  let ownedAudit: AuditLog | undefined
  try {
    if (yes && audit === undefined && deps.dbPath !== undefined) {
      ownedAudit = AuditLog.open(deps.dbPath)
      audit = ownedAudit
    }
    const r = forgetFlow({
      store: deps.memory, audit,
      sessionsRoot: join(deps.dataRoot, 'dsh-home', 'sessions'),
      ids, confirm: yes,
    })
    deps.out(r.message + '\n')
  } finally { ownedAudit?.close() }
}

export async function runForgetSession(deps: ChatDeps, arg: string): Promise<void> {
  const yes = arg.endsWith('--yes') || arg.includes(' --yes')
  const ids = arg.replace(/--yes/g, '').split(',').map((x) => x.trim()).filter((x) => x !== '')
  if (ids.length === 0) { deps.out('[prts] 用法：/forget-session <sessionId,...> [--yes]\n'); return }
  const sessionsRoot = join(deps.dataRoot, 'dsh-home', 'sessions')
  if (!yes) {
    const probes = probeSessions(sessionsRoot, ids)
    const lines = ['删除计划（未执行）：']
    for (const p of probes) {
      lines.push(`  ${p.sessionId}  ${p.state}  ${p.jsonlBytes}B  ${p.dir === '' ? '（无目录）' : p.dir}`)
    }
    if (deps.memory !== undefined) {
      const mp = deps.memory.planForgetSession(ids)
      lines.push(`  记忆库级联：turn:${mp.turns.length} fact:${mp.facts.length} summary:${mp.summaries.length} profile:${mp.profiles.length} vectors:${mp.vectors}`)
    }
    lines.push('注意：执行后**整个会话目录**（session.v4.jsonl 及附属文件）与对应记忆原文及衍生卡将被删除。')
    lines.push('当前会话处于在用状态，会被自动拒删。加 --yes 执行。')
    deps.out(lines.join('\n') + '\n')
    return
  }
  let audit = deps.authority?.auditLog
  let ownedAudit: AuditLog | undefined
  try {
    if (audit === undefined && deps.dbPath !== undefined) {
      ownedAudit = AuditLog.open(deps.dbPath)
      audit = ownedAudit
    }
    const r = purgeSessions({ sessionsRoot, sessionIds: ids, audit })
    const blockedSet = new Set([
      ...r.busy.map((x) => x.split('(')[0]!),
      ...r.unsupported,
    ])
    const eligibleIds = ids.filter((id) => !blockedSet.has(id))
    let memLine = ''
    if (deps.memory !== undefined && eligibleIds.length > 0) {
      const mf = deps.memory.forgetSessionTurns(eligibleIds, 'owner')
      if (mf.ok && mf.plan !== undefined) {
        memLine = `\n记忆库级联清理：turn:${mf.plan.turns.length} fact:${mf.plan.facts.length} summary:${mf.plan.summaries.length} vectors:${mf.plan.vectors}`
      } else if (!mf.ok) {
        memLine = `\n记忆库级联未执行：${mf.reason ?? '未知错误'}`
      }
    }
    deps.out(r.message + memLine + '\n')
  } finally { ownedAudit?.close() }
}

/**
 * `/sessions prune [天数] [--yes]`：会话日志的保留策略执行口。
 *
 * 两道闸：这里排除 live 会话；`purgeSessions` 再用 DSH 写锁判一次
 * （两处都过才删，任一失败都保留文件）。
 */
export async function runSessionsPrune(deps: ChatDeps, arg: string): Promise<void> {
  const yes = /(^|\s)--yes(\s|$)/.test(arg)
  const rest = arg.replace(/--yes/g, '').trim()
  const policy = resolveRetentionDays()
  for (const problem of policy.problems) deps.out(`[prts] ${problem}\n`)
  const parsed = parsePruneDays(rest === '' ? undefined : rest, policy.days)
  if ('error' in parsed) {
    deps.out(`[prts] ${parsed.error}（用法：/sessions prune [天数] [--yes]）\n`)
    deps.onIdle?.()
    return
  }
  const sessionsRoot = join(deps.dataRoot, 'dsh-home', 'sessions')
  const entries = listSessions({
    sessionsRoot,
    agents: (deps.ctx.get('agents') as unknown as { list?(): Array<{ session?: { id?: string } }> } | undefined),
  })
  const usage = summarizeSessions(entries, Date.now(), parsed.days)
  if (usage.expired.length === 0) {
    deps.out(`[prts] 没有超过 ${parsed.days} 天未写入的空闲会话可清理`
      + `（共 ${usage.onDisk} 个磁盘会话，在用 ${usage.live} 个不参与）。\n`)
    deps.onIdle?.()
    return
  }
  if (!yes) {
    deps.out(`[prts] 删除计划（未执行）：${usage.expired.length} 个会话超过 ${parsed.days} 天未写入`
      + `（占用按整目录算，不逐文件删除）：\n`)
    for (const id of usage.expired) deps.out(`  ${id}\n`)
    deps.out('  注意：整个会话目录（session.v4.jsonl 及附属文件）会被删除，没有归档可回滚。\n')
    deps.out(`  确认执行：/sessions prune ${parsed.days} --yes\n`)
    deps.onIdle?.()
    return
  }
  let audit = deps.authority?.auditLog
  let ownedAudit: AuditLog | undefined
  try {
    if (audit === undefined && deps.dbPath !== undefined) {
      ownedAudit = AuditLog.open(deps.dbPath)
      audit = ownedAudit
    }
    const r = purgeSessions({ sessionsRoot, sessionIds: usage.expired, audit })
    const head = `[prts] 按 ${parsed.days} 天保留期清理：${usage.expired.length} 个候选，删成 ${r.purged.length} 个`
    deps.out(`${head}。\n`)
    if (r.message !== '') deps.out(`${r.message}\n`)
  } catch (error) {
    deps.out(`[prts] 清理失败：${error instanceof Error ? error.message : String(error)}\n`)
  } finally {
    ownedAudit?.close()
  }
  deps.onIdle?.()
}

export async function runIntent(deps: ChatDeps, arg: string): Promise<void> {
  if (deps.memory === undefined) { deps.out('[prts] 未配置记忆库，/intent 不可用\n'); return }
  const parts = arg.split(/\s+/).filter((x) => x !== '')
  const sub = parts[0] === undefined || parts[0].startsWith('--') ? 'list' : parts[0]

  if (sub === 'cancel') {
    const keys = (parts[1] ?? '').split(',').map((x) => x.trim()).filter((x) => x !== '')
    if (keys.length === 0) { deps.out('[prts] 用法：/intent cancel <intentId 或前缀,...>\n'); return }
    const all = deps.memory.listIntents()
    for (const key of keys) {
      const hit = all.find((r) => r.intentId === key) ?? all.find((r) => r.intentId.startsWith(key))
      if (hit === undefined) { deps.out(`[prts] 未找到意图 ${key}\n`); continue }
      try {
        deps.memory.cancelIntent({ actor: 'owner', intentId: hit.intentId })
        deps.out(`[prts] 已取消 ${hit.intentId}：${hit.action}\n`)
      } catch (error) {
        deps.out(`[prts] 取消失败 ${hit.intentId}：${error instanceof Error ? error.message : String(error)}\n`)
      }
    }
    return
  }

  if (sub !== 'list') { deps.out('[prts] 用法：/intent [list [--all] | cancel <id,...>]\n'); return }
  const all = parts.includes('--all')
  const rows = all ? deps.memory.listIntents() : deps.memory.listIntents({ status: 'pending' })
  if (rows.length === 0) {
    deps.out(`[prts] 没有${all ? '' : '未触发的'}意图\n`)
    return
  }
  deps.out(rows.map((r) => {
    const planned = new Date(r.fireAtMs).toISOString()
    const fired = r.firedAtMs === null ? '' : `\t实触发 ${new Date(r.firedAtMs).toISOString()}`
    return `${r.intentId}\t${r.status}\t${planned}\t${r.action}\t「${r.conditionRaw}」${fired}`
  }).join('\n') + '\n')
}

export async function runCorrect(deps: ChatDeps, arg: string): Promise<void> {
  if (deps.memory === undefined) { deps.out('[prts] 未配置记忆库，/correct 不可用\n'); return }
  const i = arg.indexOf(' ')
  if (i < 0) { deps.out('[prts] 用法：/correct <factId> <新内容>\n'); return }
  try {
    const r = correctFlow({ store: deps.memory, factId: arg.slice(0, i), object: arg.slice(i + 1) })
    deps.out(r.message + '\n')
  } catch (e) {
    deps.out(`[prts] ${e instanceof Error ? e.message : String(e)}\n`)
  }
}
