/**
 * T0-b：冻结 60 题分层 QA 基准（`bench/qa-60-frozen.json`）。
 *
 * 为什么需要它：仓里只有 479 题**检索**口径（any@8 / MRR）与 30 题对照（±18pp），
 * 没有可比的端到端 QA 标尺。「检索没捞到」与「捞到了但模型答旧值 / 漏偏好」是两种
 * 故障，检索指标分不开。本脚本冻结一份可比、可追溯、事后不可静默改动的 60 题集。
 *
 * 抽样规则（确定性，不用 RNG）：
 * - 候选 = `s_cleaned` 中该题型且**至少有一条 gold turn**的题（无 gold 的 21 题不进
 *   QA 集：切分「命中 / 未命中」必须有 gold）；
 * - 每题按 `sha256('prts-qa-60-v1|' + question_id)` 的十六进制升序排名，取前 10；
 * - 六题型各 10 题后按题型**轮转交错**写入 `questions`——于是 `LIMIT=6` 的冒烟恰好
 *   覆盖六个题型，任何前缀都保持均衡。
 *
 * 冻结方式：`contentSha256 = sha256(JSON.stringify(questions))`，由单测重算比对。
 * 对题目、答案或 gold 的任何改动都会让哈希变化——要改就先明说「解冻 v2」。
 *
 * 用法：
 *   node scripts/freeze-qa-60.mjs
 *   SRC=... OUT=... node scripts/freeze-qa-60.mjs
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const SRC = process.env.SRC ?? 'C:/prts-benchmark/longmemeval/longmemeval_s_cleaned.json'
const OUT = process.env.OUT ?? 'C:/prts-system/bench/qa-60-frozen.json'
const SALT = process.env.SALT ?? 'prts-qa-60-v1'
const PER_TYPE = 10
const TYPES = [
  'knowledge-update',
  'multi-session',
  'single-session-assistant',
  'single-session-preference',
  'single-session-user',
  'temporal-reasoning',
]

const sha256 = (text) => createHash('sha256').update(text).digest('hex')
/** 与 `scripts/eval-longmemeval-retrieval.mjs` 同一构造：qid|sid|ti 的 sha256 前 32 位。 */
const turnId = (qid, sid, ti) => `turn-${sha256(`${qid}|${sid}|${ti}`).slice(0, 32)}`

function goldTurnIds(q) {
  const ids = []
  ;(q.haystack_sessions ?? []).forEach((list, si) => {
    const sid = q.haystack_session_ids?.[si] ?? si
    list.forEach((turn, ti) => {
      if (turn.has_answer === true) ids.push(turnId(q.question_id, sid, ti))
    })
  })
  return ids
}

const raw = readFileSync(SRC)
const sourceSha256 = createHash('sha256').update(raw).digest('hex')
const data = JSON.parse(raw.toString('utf8'))
if (!Array.isArray(data) || data.length === 0) throw new Error(`数据集为空或格式不对：${SRC}`)

const byType = new Map(TYPES.map((t) => [t, []]))
const unknownTypes = new Map()
let noGold = 0
for (const q of data) {
  const type = q.question_type
  if (!byType.has(type)) {
    unknownTypes.set(type, (unknownTypes.get(type) ?? 0) + 1)
    continue
  }
  const gold = goldTurnIds(q)
  if (gold.length === 0) {
    noGold += 1
    continue
  }
  byType.get(type).push({ q, gold })
}
if (unknownTypes.size > 0) {
  throw new Error(`出现未登记题型：${[...unknownTypes.keys()].join(', ')}——先确认分层口径再冻结`)
}

const picked = new Map()
const eligible = {}
for (const type of TYPES) {
  const list = byType.get(type)
  eligible[type] = list.length
  if (list.length < PER_TYPE) throw new Error(`题型 ${type} 只有 ${list.length} 题可选，不足 ${PER_TYPE}`)
  const ranked = [...list]
    .sort((a, b) => (sha256(`${SALT}|${a.q.question_id}`) < sha256(`${SALT}|${b.q.question_id}`) ? -1 : 1))
  picked.set(type, ranked.slice(0, PER_TYPE))
}

// 轮转交错：第 1 轮每类第 1 名，第 2 轮每类第 2 名……
const ordered = []
for (let round = 0; round < PER_TYPE; round += 1) {
  for (const type of TYPES) ordered.push(picked.get(type)[round])
}

const questions = ordered.map(({ q, gold }) => ({
  questionId: q.question_id,
  questionType: q.question_type,
  question: q.question,
  questionDate: q.question_date,
  // 原始数据里有 32 题答案是数字（如「3」「99」），判分 prompt 只吃文本——统一字符串化，
  // 下游不必按类型分支。答案语义不变。
  answer: String(q.answer),
  goldTurnIds: gold,
  answerSessionIds: q.answer_session_ids ?? [],
  sessionCount: (q.haystack_sessions ?? []).length,
}))

const ids = new Set(questions.map((q) => q.questionId))
if (ids.size !== questions.length) throw new Error('抽到重复 question_id')
if (questions.length !== TYPES.length * PER_TYPE) {
  throw new Error(`题数不对：${questions.length} != ${TYPES.length * PER_TYPE}`)
}

const payload = {
  schemaVersion: 'qa-60-v1',
  name: 'PRTS T0-b 60 题分层 QA 冻结基准',
  createdAt: new Date().toISOString(),
  purpose: '把「检索没捞到」与「捞到了却答错」分开计量的端到端 QA 标尺；只读，改动即解冻 v2。',
  source: {
    path: SRC.replaceAll('\\', '/'),
    sha256: sourceSha256,
    totalQuestions: data.length,
  },
  sampling: {
    salt: SALT,
    method: 'sha256(salt|question_id) 升序取前 10；仅取有 gold 的题；六题型轮转交错写入',
    perType: PER_TYPE,
    types: TYPES,
    eligible,
    skippedNoGold: noGold,
  },
  questions,
  contentSha256: sha256(JSON.stringify(questions)),
}

writeFileSync(OUT, `${JSON.stringify(payload, null, 2)}\n`)

console.log(`源：${SRC}`)
console.log(`  源 sha256 ${sourceSha256}`)
console.log(`  总题 ${data.length}，无 gold 跳过 ${noGold}`)
console.log('题型'.padEnd(32) + '候选'.padStart(6) + '抽中'.padStart(6))
for (const type of TYPES) {
  console.log(type.padEnd(32) + String(eligible[type]).padStart(6) + String(PER_TYPE).padStart(6))
}
console.log(`冻结 ${questions.length} 题 → ${OUT}`)
console.log(`contentSha256 ${payload.contentSha256}`)
