/**
 * C 第二步探针：在**基准库副本**上生成摘要，回答「写入侧能不能补回漏检」。
 *
 * 为什么必须真生成：P1 已用四条路线证明「在现有 turn 文本上调排序」收益为零，
 * 漏检的 gold 在字面 FTS 层没有信号。唯一没被证伪的是「把证据重写成另一种表示」——
 * 那需要模型生成，不能靠调参模拟。
 *
 * 隔离：只在副本上写（`C:/tmp/c2/bench.sqlite`，复制 2.5s，见 K2）。**绝不碰**
 * `C:/prts-benchmark/memory-s.sqlite`——那是 45.09% 基线的可复现锚。
 *
 * 口径：
 * - 只对指定题型的 haystack session 生成（默认 multi-session，漏检最重 29.6%/all@8 6.4%）
 * - `origin='benchmark'`：检索按 `includeOrigin` 过滤，标错就拉不到
 * - 摘要 prompt 与 `src/memory/summarize.ts` 的 buildPrompt 同源（那函数未导出，
 *   这里复制一份；漂移风险由注释标注，改那边记得同步）
 * - 跳过已有摘要的 session（可中断续跑）
 *
 * 用法：
 *   N=8 TYPE=multi-session node scripts/build-summaries-probe.mjs
 *   N=0（默认 8）；TYPE=all 生成全部题型
 */
import { readFileSync, existsSync, copyFileSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { MemoryStore } from '../src/memory/store.ts'
import { loadApiKey } from '../src/cli/secret.ts'

const SRC = process.env.SRC ?? 'C:/prts-benchmark/longmemeval/longmemeval_s_cleaned.json'
const SRC_DB = 'C:/prts-benchmark/memory-s.sqlite'
const DB = process.env.DB ?? 'C:/tmp/c2/bench.sqlite'
const N = Number(process.env.N ?? '8')
const TYPE = process.env.TYPE ?? 'multi-session'
const CONC = Number(process.env.CONC ?? '8')
const MODEL = process.env.MODEL ?? 'deepseek-chat'
const API_BASE = (process.env.API_BASE ?? 'https://api.deepseek.com/v1').replace(/\/+$/, '')

mkdirSync('C:/tmp/c2', { recursive: true })
if (!existsSync(DB)) {
  console.error(`复制基准库 → ${DB}`)
  copyFileSync(SRC_DB, DB)
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(SRC_DB + suffix)) copyFileSync(SRC_DB + suffix, DB + suffix)
  }
}
if (process.env.RESET === '1' && existsSync(DB)) {
  console.error('RESET=1：删除副本后需重新复制，退出')
  process.exit(1)
}

const key = loadApiKey({
  target: 'PRTS/DeepSeek',
  keyFile: 'C:/prts-data/secrets/deepseek.key',
  envName: 'DEEPSEEK_API_KEY',
})
if (key.key === undefined) {
  console.error('没有可用的 DeepSeek key（凭据管理器 / secrets/deepseek.key / env）')
  process.exit(2)
}

const turnId = (qid, sid, ti) =>
  `turn-${createHash('sha256').update(`${qid}|${sid}|${ti}`).digest('hex').slice(0, 32)}`

/** 与 `src/memory/summarize.ts:buildPrompt` 同源（那边未导出）。改那边记得同步这里。 */
function buildPrompt(turns) {
  const dialogue = turns.map((t) => `${t.speaker}: ${t.text}`).join('\n')
  return [
    '把下面这段对话压成一条情景摘要，供以后冷启动时快速接上进度。',
    '必须保留：任务 id、产物文件路径、当前状态、下一步待办。',
    '删掉寒暄、重复和自我重复的解释。',
    '只输出摘要正文，不要标题，不要解释，不要加引号。',
    '',
    dialogue,
  ].join('\n')
}

async function generate(prompt) {
  const res = await fetch(`${API_BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key.key}` },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.2,
      max_tokens: 400,
    }),
    signal: AbortSignal.timeout(120_000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const json = await res.json()
  const text = json?.choices?.[0]?.message?.content ?? ''
  return { text: String(text).trim(), usage: json?.usage }
}

const data = JSON.parse(readFileSync(SRC, 'utf8'))
const questions = TYPE === 'all' ? data : data.filter((q) => q.question_type === TYPE)
const picked = N > 0 ? questions.slice(0, N) : questions

const store = MemoryStore.open(DB)
const sessions = new Map() // sessionId -> { qid, turnIds, turns }
for (const q of picked) {
  ;(q.haystack_sessions ?? []).forEach((list, si) => {
    const sid = q.haystack_session_ids?.[si] ?? si
    if (sessions.has(sid)) return
    const turns = []
    const turnIds = []
    list.forEach((t, ti) => {
      const id = turnId(q.question_id, sid, ti)
      turnIds.push(id)
      turns.push({ speaker: t.role ?? 'user', text: String(t.content ?? '') })
    })
    sessions.set(sid, { qid: q.question_id, turnIds, turns })
  })
}

console.error(`题 ${picked.length}（${TYPE}）→ session ${sessions.size}，模型 ${MODEL}，并发 ${CONC}`)

let done = 0
let skipped = 0
let failed = 0
let inTok = 0
let outTok = 0
const t0 = Date.now()
const queue = [...sessions.entries()]

async function worker() {
  for (;;) {
    const item = queue.shift()
    if (item === undefined) return
    const [sid, info] = item
    const prompt = buildPrompt(info.turns)
    try {
      const { text, usage } = await generate(prompt)
      if (text === '') {
        failed += 1
        continue
      }
      store.putSummary({
        subjectKind: 'session',
        subjectId: sid,
        text,
        sourceTurnIds: info.turnIds,
        origin: 'benchmark',
      })
      inTok += usage?.prompt_tokens ?? 0
      outTok += usage?.completion_tokens ?? 0
      done += 1
      if (done % 25 === 0) {
        const s = ((Date.now() - t0) / 1000).toFixed(0)
        console.error(`  ${done} 完成 / ${failed} 失败 / ${s}s`)
      }
    } catch (e) {
      failed += 1
      if (failed <= 5) console.error(`  失败 ${sid}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

await Promise.all(Array.from({ length: CONC }, () => worker()))
store.close()

const secs = (Date.now() - t0) / 1000
console.log(JSON.stringify({
  type: TYPE,
  questions: picked.length,
  sessions: sessions.size,
  written: done,
  skipped,
  failed,
  seconds: Number(secs.toFixed(1)),
  tokens: { input: inTok, output: outTok },
  db: DB,
}, null, 2))
