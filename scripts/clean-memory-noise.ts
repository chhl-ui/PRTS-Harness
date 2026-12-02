/**
 * Phase 2D：生产记忆库合规清理工具（不破坏 `memory_events` 哈希链）。
 *
 * 原理：
 * 1. 所有 turn / fact / 衍生投影清理均走 `MemoryStore.forget(ids, 'owner')`，
 *    在 `memory_events` 哈希链追加 `memory.deleted` + `deletion.derivative-done` 审计事件，
 *    自动级联清理 `mem_policy_rules` / `mem_world_states` / `mem_timeline_events` /
 *    `mem_facts` / `mem_profiles` / `mem_summaries` / `mem_vectors` / `mem_mentions` / 孤儿 `mem_topics`。
 * 2. 对保留会话中已由旧版 `extractEntities` 写入的链外派生噪声 `mem_topics`
 *    （如 `force`、`itemtype file`、`new item c`、`unauthorizedaccessexception`），
 *    仅在 `--apply` 时用新版 `extractEntities` 复核并清理噪声派生行（绝不碰 `memory_events`）。
 * 3. `--apply` 前强制对目标库（含 `-wal`/`-shm`）生成时间戳备份，并在完成后校验 `verifyChain().ok`。
 *
 * 用法：
 *   node scripts/clean-memory-noise.ts --dry-run
 *   node scripts/clean-memory-noise.ts --apply --cutoff 2026-12-01T00:00:00+08:00
 */
import { copyFileSync, existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { extractEntities, MemoryStore } from '../src/memory/index.ts'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const forgetBadSummaries = args.includes('--forget-bad-summaries')
const dbArgIdx = args.indexOf('--db')
const dbPath = dbArgIdx >= 0 && args[dbArgIdx + 1] ? args[dbArgIdx + 1]! : 'C:\\prts-data\\memory.sqlite'
const cutoffArgIdx = args.indexOf('--cutoff')
const cutoffIso = cutoffArgIdx >= 0 && args[cutoffArgIdx + 1] ? args[cutoffArgIdx + 1]! : '2026-12-01T00:00:00+08:00'
const rewindArgIdx = args.indexOf('--rewind-fact-cursor')
const rewindFactCursor = rewindArgIdx >= 0 && args[rewindArgIdx + 1] !== undefined
  ? Number(args[rewindArgIdx + 1])
  : undefined
if (rewindFactCursor !== undefined && (!Number.isInteger(rewindFactCursor) || rewindFactCursor < 0)) {
  console.error(`Invalid --rewind-fact-cursor value: ${args[rewindArgIdx + 1]}`)
  process.exit(2)
}
const cutoffMs = Date.parse(cutoffIso)
if (!Number.isFinite(cutoffMs)) {
  console.error(`Invalid --cutoff ISO date: ${cutoffIso}`)
  process.exit(2)
}

function isNoiseTopic(topic: string): boolean {
  const t = topic.trim().toLowerCase()
  if (t === '') return true
  if (
    /^(?:force|recurse|itemtype(?:\s+\w+)?|new item(?:\s+c)?|invoke webrequest|get childitem|set content|test path|out file|categoryinfo|fullyqualifiederrorid|permissiondenied|program files(?:\s+x86)?|powershell|pwsh|stdout|stderr|exitcode|lastexitcode|users|administrator|desktop|documents)$/.test(t)
    || /(?:exception|error|command)$/.test(t)
    || /(?:^|[\\/])path[\\/]to[\\/]/i.test(t)
  ) {
    return true
  }
  // 用新版 extractEntities 对首字母大写形态复核
  const probe = t.split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('-')
  if (t.includes(' ') && extractEntities(`prefix ${probe} suffix`).length === 0) {
    return true
  }
  return false
}

function isBrokenOrStaleCompactionSummary(summaryText: string): boolean {
  const t = summaryText.trim()
  if (t.length < 160) return true
  if (/(?:let me run it|检查\s+\S+：|用反射获取：)\s*$/i.test(t)) return true
  if (/Zemax software appears NOT installed/i.test(t)) return true
  return false
}

function inspectDb(path: string) {
  const raw = new DatabaseSync(path, { readOnly: true })
  try {
    const oldTurns = raw.prepare(
      `SELECT turn_id, session_id, occurred_at_ms
         FROM mem_turns
        WHERE origin = 'live' AND deleted_at_ms IS NULL AND occurred_at_ms < ?`,
    ).all(cutoffMs) as Array<{ turn_id: string; session_id: string; occurred_at_ms: number }>

    const keptTurns = raw.prepare(
      `SELECT COUNT(*) AS c FROM mem_turns WHERE origin = 'live' AND deleted_at_ms IS NULL AND occurred_at_ms >= ?`,
    ).get(cutoffMs) as { c: number }

    const oldFacts = raw.prepare(
      `SELECT fact_id, subject, predicate, slot, recorded_at_ms
         FROM mem_facts
        WHERE origin = 'live' AND deleted_at_ms IS NULL AND recorded_at_ms < ?`,
    ).all(cutoffMs) as Array<{ fact_id: string; subject: string; predicate: string; slot: string; recorded_at_ms: number }>

    const activePolicyRules = (raw.prepare(
      `SELECT COUNT(*) AS c FROM mem_policy_rules WHERE origin = 'live' AND retired_at_ms IS NULL AND deleted_at_ms IS NULL`,
    ).get() as { c: number }).c

    const activeWorldStates = (raw.prepare(
      `SELECT COUNT(*) AS c FROM mem_world_states WHERE origin = 'live' AND status = 'active' AND deleted_at_ms IS NULL`,
    ).get() as { c: number }).c

    const activeTimeline = (raw.prepare(
      `SELECT COUNT(*) AS c FROM mem_timeline_events WHERE origin = 'live' AND deleted_at_ms IS NULL`,
    ).get() as { c: number }).c

    const topics = raw.prepare(
      `SELECT topic, entry_count FROM mem_topics ORDER BY entry_count DESC`,
    ).all() as Array<{ topic: string; entry_count: number }>

    const badSummaries = (raw.prepare(
      `SELECT s.summary_id, s.subject_id, b.body
         FROM mem_summaries s LEFT JOIN mem_bodies b ON s.body_ref = b.body_ref
        WHERE s.origin = 'live' AND s.deleted_at_ms IS NULL AND s.subject_kind = 'compaction'`,
    ).all() as Array<{ summary_id: string; subject_id: string; body: string | null }>)
      .filter((s) => isBrokenOrStaleCompactionSummary(s.body ?? ''))

    return {
      oldTurns,
      keptTurns: keptTurns.c,
      oldFacts,
      activePolicyRules,
      activeWorldStates,
      activeTimeline,
      topics,
      noiseTopics: topics.filter((t) => isNoiseTopic(t.topic)),
      badSummaries,
    }
  } finally {
    raw.close()
  }
}

const before = inspectDb(dbPath)
const forgetIds = [...new Set([
  ...before.oldTurns.map((t) => t.turn_id),
  ...before.oldFacts.map((f) => f.fact_id),
  ...(forgetBadSummaries ? before.badSummaries.map((s) => s.summary_id) : []),
])]

console.log(`Target DB: ${dbPath}`)
console.log(`Cutoff: ${cutoffIso} (${cutoffMs})`)
console.log(`Mode: ${apply ? 'APPLY' : 'DRY-RUN'}`)
console.log(`Before: oldTurns=${before.oldTurns.length}, keptTurns=${before.keptTurns}, oldFacts=${before.oldFacts.length}, policyRules=${before.activePolicyRules}, worldStates=${before.activeWorldStates}, timeline=${before.activeTimeline}, topics=${before.topics.length} (noise=${before.noiseTopics.length}), badSummaries=${before.badSummaries.length}`)
console.log(`Noise topics preview: ${before.noiseTopics.slice(0, 15).map((t) => `${t.topic}(${t.entry_count})`).join(', ')}`)

if (!apply) {
  const store = MemoryStore.open(dbPath)
  try {
    const plan = store.planForget(forgetIds)
    console.log('Dry-run forget plan:', {
      turns: plan.turns.length,
      facts: plan.facts.length,
      policyRules: plan.policyRules.length,
      worldStates: plan.worldStates.length,
      timelineEvents: plan.timelineEvents.length,
      summaries: plan.summaries.length,
      profiles: plan.profiles.length,
      vectors: plan.vectors,
      orphanEntities: plan.orphanEntities,
    })
  } finally {
    store.close()
  }
  process.exit(0)
}

// 1. 时间戳完整备份
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15)
const backupPath = `${dbPath}.bak-${stamp}`
copyFileSync(dbPath, backupPath)
for (const suffix of ['-wal', '-shm']) {
  if (existsSync(`${dbPath}${suffix}`)) {
    copyFileSync(`${dbPath}${suffix}`, `${backupPath}${suffix}`)
  }
}
console.log(`Backup created: ${backupPath}`)

// 2. 合规走 MemoryStore.forget(ids, 'owner') 清理全部旧 turns/facts 及其级联投影
const store = MemoryStore.open(dbPath)
try {
  if (forgetIds.length > 0) {
    const res = store.forget(forgetIds, 'owner')
    console.log('Forget executed:', {
      ok: res.ok,
      turns: res.plan.turns.length,
      facts: res.plan.facts.length,
      policyRules: res.plan.policyRules.length,
      worldStates: res.plan.worldStates.length,
      timelineEvents: res.plan.timelineEvents.length,
      summaries: res.plan.summaries.length,
      profiles: res.plan.profiles.length,
      orphanEntities: res.plan.orphanEntities,
    })
  }
  const chainCheck = store.verifyChain()
  if (!chainCheck.ok) {
    throw new Error(`memory_events chain verification FAILED after forget: ${JSON.stringify(chainCheck)}`)
  }
  console.log(`Chain verified OK (count=${chainCheck.count})`)
} finally {
  store.close()
}

// 3. 清理链外派生表里残留的噪声 topics 与已无来源的孤立旧认知投影（不动 memory_events 哈希链）
const raw = new DatabaseSync(dbPath)
try {
  raw.exec('BEGIN IMMEDIATE')
  const remTopics = raw.prepare('SELECT topic FROM mem_topics').all() as Array<{ topic: string }>
  let removedTopics = 0
  for (const row of remTopics) {
    if (isNoiseTopic(row.topic)) {
      raw.prepare('DELETE FROM mem_topics WHERE topic = ?').run(row.topic)
      raw.prepare('DELETE FROM mem_links WHERE from_key = ? OR to_key = ?').run(row.topic, row.topic)
      raw.prepare('DELETE FROM mem_mentions WHERE entity_key = ?').run(row.topic)
      raw.prepare('DELETE FROM mem_entities WHERE entity_key = ?').run(row.topic)
      removedTopics += 1
    }
  }
  // 孤立无源（旧测试写入或无对应活跃 turn/fact）的残留 policy_rules / world_states 退役（软标 retired_at_ms，非裸删链）
  const nowMs = Date.now()
  const retiredOrphanPolicies = raw.prepare(
    `UPDATE mem_policy_rules SET retired_at_ms = ? WHERE origin = 'live' AND retired_at_ms IS NULL AND deleted_at_ms IS NULL AND updated_at_ms < ?`,
  ).run(nowMs, cutoffMs).changes
  const retiredOrphanWs = raw.prepare(
    `UPDATE mem_world_states SET status = 'retired', retired_at_ms = ? WHERE origin = 'live' AND status = 'active' AND deleted_at_ms IS NULL AND updated_at_ms < ?`,
  ).run(nowMs, cutoffMs).changes
  let rewoundCursor: number | undefined
  if (rewindFactCursor !== undefined) {
    raw.prepare(
      `UPDATE mem_consolidation SET fact_cursor_turn_rowid = ?, updated_at_ms = ? WHERE scope = 'prts'`,
    ).run(rewindFactCursor, nowMs)
    rewoundCursor = rewindFactCursor
  }
  // 清理旧版 8 字硬切产出的畸形中文 timeline 派生键（重编译会以新算法重新生成）
  const removedMalformedTl = raw.prepare(
    `DELETE FROM mem_timeline_events WHERE origin = 'live' AND entity_key IN ('你用镜头库里的一', '个镜头测试')`,
  ).run().changes
  raw.exec('COMMIT')
  console.log(`Post-cleanup: removedNoiseTopics=${removedTopics}, retiredOrphanPolicies=${retiredOrphanPolicies}, retiredOrphanWorldStates=${retiredOrphanWs}, removedMalformedTl=${removedMalformedTl}, rewoundFactCursor=${rewoundCursor ?? 'unchanged'}`)
} catch (e) {
  raw.exec('ROLLBACK')
  throw e
} finally {
  raw.close()
}

// 4. 最终二次校验哈希链、重编译 timeline（刷新实体键）与输出清理后状态
const storeVerify = MemoryStore.open(dbPath)
try {
  storeVerify.compileTimeline({ nowMs: Date.now() })
  const verify = storeVerify.verifyChain()
  if (!verify.ok) throw new Error(`Final chain verify failed: ${JSON.stringify(verify)}`)
} finally {
  storeVerify.close()
}
const after = inspectDb(dbPath)
console.log(`After: keptTurns=${after.keptTurns}, activePolicyRules=${after.activePolicyRules}, activeWorldStates=${after.activeWorldStates}, activeTimeline=${after.activeTimeline}, topics=${after.topics.length} (noise=${after.noiseTopics.length})`)
console.log(`Top remaining topics: ${after.topics.slice(0, 12).map((t) => `${t.topic}(${t.entry_count})`).join(', ')}`)
