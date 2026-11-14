/**
 * session 级阶段一（两阶段检索的粗筛）能力探针——只读，不改 `src/`。
 *
 * **为什么需要它**：`docs/design-memory-v1.md` §五 记的「session any@3 = 85.6%」
 * 曾被当成阶段一的修复目标，但那个数字的口径是「每题中位 48 个候选里选 3 个」，
 * 即**题目自带 haystack 内部**检索；生产门禁是全库 23,854 个 session 竞争。
 * 本脚本把三种口径放在同一个库、同一批题上量一次，让这个差别变成可复跑的数字。
 *
 * 三个探针（共用一次候选查询）：
 * - A：bm25 直接排序时 gold session 的 any@K 覆盖率（答案：召回够不够）
 * - B：bm25 只当召回（top-CAND_B）+ JS「重叠词数 / sqrt(长度)」重排（离线方法的实现形态）
 * - C：候选放开到 top-CAND_C ≈ 全部命中，同一打分器（答案：是否被 bm25 截断所致）
 *
 * 口径：
 * - 库 `C:/prts-benchmark/memory-s.sqlite`（只读打开），题 `longmemeval_s_cleaned.json`
 * - 查询分词直接 import `src/memory/tokenize.ts`，与生产路径同一份规则
 * - gold session 由 gold turnId 反查 `mem_turns.session_id` 得到（不猜 session_id 格式）
 * - 长度归一化的分母用 `length(body)`（英文字符数与词数同调，不改变排序）
 * - 打分器是「离线方法的最直接实现」，不是生产代码；它的分数不代表已上线行为
 *
 * 用法：`node scripts/probe-session-stage1.mjs`（`LIMIT_Q=0` 跑全量 479 题）
 * 实测（2026-11-14，100 题）：见 `docs/design-unbounded-context-2026-11-14.md` §11.5。
 */
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tokenize } from '../src/memory/tokenize.ts'

const SRC = process.env.SRC ?? 'C:/prts-benchmark/longmemeval/longmemeval_s_cleaned.json'
const DB = process.env.DB ?? 'C:/prts-benchmark/memory-s.sqlite'
const LIMIT_Q = Number(process.env.LIMIT_Q ?? '100') // 0 = 全量
const CAND_B = Number(process.env.CAND_B ?? '600') // 诊断 B：bm25 召回上限
const CAND_C = Number(process.env.CAND_C ?? '6000') // 诊断 C：≈ 全量命中
const KS = [3, 10, 50, 200, 1000] // 诊断 A 的 K 档

const data = JSON.parse(readFileSync(SRC, 'utf8'))
const db = new DatabaseSync(DB, { readOnly: true })
const turnId = (qid, sid, ti) =>
  `turn-${createHash('sha256').update(`${qid}|${sid}|${ti}`).digest('hex').slice(0, 32)}`

const a = Object.fromEntries(KS.map((k) => [k, 0]))
let b = { any3: 0, any5: 0, any10: 0, all10: 0 }
let c = { any1: 0, any3: 0, any10: 0, all10: 0 }
const cRanks = []
let n = 0
let noGoldSession = 0
let matchedTotal = 0

for (const q of data) {
  if (LIMIT_Q > 0 && n >= LIMIT_Q) break

  const goldTurnIds = []
  ;(q.haystack_sessions ?? []).forEach((list, si) => {
    const sid = q.haystack_session_ids?.[si] ?? si
    list.forEach((t, ti) => {
      if (t.has_answer === true) goldTurnIds.push(turnId(q.question_id, sid, ti))
    })
  })
  if (goldTurnIds.length === 0) continue

  const ph = goldTurnIds.map(() => '?').join(',')
  const goldSessions = new Set(
    db.prepare(`SELECT DISTINCT session_id s FROM mem_turns WHERE turn_id IN (${ph})`)
      .all(...goldTurnIds)
      .map((r) => String(r.s)),
  )
  if (goldSessions.size === 0) {
    noGoldSession += 1
    continue
  }

  // 与 `MemoryStore.search` 的 ftsMatch 构造一致：只取 >=3 字符的 token，引号 OR。
  const toks = tokenize(q.question).filter((t) => [...t].length >= 3)
  if (toks.length === 0) continue
  const match = toks.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')

  const cand = db.prepare(
    `SELECT s.session_id AS sid, s.body AS body, length(s.body) AS L
       FROM mem_fts_sessions
       JOIN mem_sessions s ON s.rowid = mem_fts_sessions.rowid
      WHERE mem_fts_sessions MATCH ? AND s.scope = 'prts' AND s.origin IN ('benchmark')
      ORDER BY bm25(mem_fts_sessions)
      LIMIT ?`,
  ).all(match, CAND_C)
  n += 1
  matchedTotal += cand.length

  const ids = cand.map((r) => String(r.sid))
  for (const k of KS) if (ids.slice(0, k).some((s) => goldSessions.has(s))) a[k] += 1

  const score = (rows) => rows
    .map((r) => {
      const body = r.body.toLowerCase()
      let ov = 0
      for (const t of toks) if (body.includes(t)) ov += 1
      return { sid: String(r.sid), s: ov / Math.sqrt(Math.max(1, r.L || 1)) }
    })
    .sort((x, y) => y.s - x.s)
    .map((x) => x.sid)

  const rankedB = score(cand.slice(0, CAND_B))
  const hitB = (k) => rankedB.slice(0, k).some((s) => goldSessions.has(s))
  if (hitB(3)) b.any3 += 1
  if (hitB(5)) b.any5 += 1
  if (hitB(10)) b.any10 += 1
  if ([...goldSessions].every((s) => rankedB.slice(0, 10).includes(s))) b.all10 += 1

  const rankedC = score(cand)
  const firstGold = rankedC.findIndex((s) => goldSessions.has(s))
  cRanks.push(firstGold < 0 ? rankedC.length : firstGold + 1)
  if (firstGold === 0) c.any1 += 1
  if (firstGold >= 0 && firstGold < 3) c.any3 += 1
  if (firstGold >= 0 && firstGold < 10) c.any10 += 1
  if ([...goldSessions].every((s) => rankedC.slice(0, 10).includes(s))) c.all10 += 1
}
db.close()

cRanks.sort((x, y) => x - y)
const pct = (x) => `${((100 * x) / n).toFixed(1)}%`
const q_ = (arr, p) => arr[Math.min(arr.length - 1, Math.floor(arr.length * p))]

console.log(`题 ${n}（gold session 反查失败 ${noGoldSession}），题均 FTS 命中 ${(matchedTotal / n).toFixed(0)} 个 session`)
console.log('\n— 诊断 A：bm25 直接排序的 gold session 覆盖率 —')
console.log(KS.map((k) => `any@${k} ${pct(a[k])}`).join('  '))
console.log(`\n— 诊断 B：bm25 top-${CAND_B} + JS 重叠/sqrt(长度) 重排 —`)
console.log(`any@3 ${pct(b.any3)}  any@5 ${pct(b.any5)}  any@10 ${pct(b.any10)}  all@10 ${pct(b.all10)}`)
console.log(`\n— 诊断 C：top-${CAND_C}（≈全量）+ 同一重排 —`)
console.log(`any@1 ${pct(c.any1)}  any@3 ${pct(c.any3)}  any@10 ${pct(c.any10)}  all@10 ${pct(c.all10)}`)
console.log(`gold 首个位次：中位 ${q_(cRanks, 0.5)}  p90 ${q_(cRanks, 0.9)}  最差 ${cRanks[cRanks.length - 1]}`)
