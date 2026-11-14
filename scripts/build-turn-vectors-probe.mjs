/**
 * 向量腿探针：给**基准库副本**里的 turn 建向量，回答「语义表示能不能补回漏检」。
 *
 * 为什么是这一条（2026-11-14 结论链）：
 * - P1 四条排序路线全负（§11.4/§11.5）——字面层调排序收益为零
 * - 摘要腿实测负结果（§11.7）：摘要换的是**措辞**不是**表示**，5/8 题的 gold
 *   连摘要都命中不了，any@8 一动不动
 * - 剩下的只有**语义表示**：bge-m3 本地嵌入，零 API 成本（`/v1/embeddings` 走 11434）
 *
 * 隔离：只在副本上写（`C:/tmp/c3/bench.sqlite`），绝不碰 45.09% 基线的锚库。
 *
 * 口径：
 * - 只为指定题型的 haystack turn 建向量（小样本；全量 24.6 万条约 200 分钟 @48.7ms/条 CPU）
 * - `owner_kind='turn'`、`model='bge-m3'`、`dim=1024`，BLOB 与 `encodeVector` 同格式
 * - 可重复跑（`INSERT OR REPLACE` 按 (owner_kind, owner_id) 主键）
 *
 * 用法：`N=8 TYPE=multi-session node scripts/build-turn-vectors-probe.mjs`
 */
import { readFileSync, existsSync, copyFileSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { OllamaEmbedder, encodeVector } from '../src/memory/embedding.ts'

const SRC = process.env.SRC ?? 'C:/prts-benchmark/longmemeval/longmemeval_s_cleaned.json'
const SRC_DB = 'C:/prts-benchmark/memory-s.sqlite'
const DB = process.env.DB ?? 'C:/tmp/c3/bench.sqlite'
const N = Number(process.env.N ?? '8')
const TYPE = process.env.TYPE ?? 'multi-session'
const BATCH = Number(process.env.BATCH ?? '32')
const MODEL = process.env.MODEL ?? 'bge-m3'

mkdirSync('C:/tmp/c3', { recursive: true })
if (!existsSync(DB)) {
  console.error(`复制基准库 → ${DB}`)
  copyFileSync(SRC_DB, DB)
  for (const s of ['-wal', '-shm']) if (existsSync(SRC_DB + s)) copyFileSync(SRC_DB + s, DB + s)
}

const turnId = (qid, sid, ti) =>
  `turn-${createHash('sha256').update(`${qid}|${sid}|${ti}`).digest('hex').slice(0, 32)}`

const data = JSON.parse(readFileSync(SRC, 'utf8'))
const questions = TYPE === 'all' ? data : data.filter((q) => q.question_type === TYPE)
const picked = N > 0 ? questions.slice(0, N) : questions

const ids = new Set()
for (const q of picked) {
  ;(q.haystack_sessions ?? []).forEach((list, si) => {
    const sid = q.haystack_session_ids?.[si] ?? si
    list.forEach((_t, ti) => ids.add(turnId(q.question_id, sid, ti)))
  })
}
console.error(`题 ${picked.length}（${TYPE}）→ turn ${ids.size}，模型 ${MODEL}，批 ${BATCH}`)

const db = new DatabaseSync(DB)
const idList = [...ids]
const texts = new Map()
for (let i = 0; i < idList.length; i += 500) {
  const chunk = idList.slice(i, i + 500)
  const rows = db.prepare(
    `SELECT t.turn_id AS id, b.body AS body
       FROM mem_turns t JOIN mem_bodies b ON b.body_ref = t.body_ref
      WHERE t.turn_id IN (${chunk.map(() => '?').join(',')})`,
  ).all(...chunk)
  for (const r of rows) if (typeof r.body === 'string' && r.body !== '') texts.set(String(r.id), r.body)
}

const embedder = new OllamaEmbedder({ model: MODEL })
const ins = db.prepare(
  `INSERT OR REPLACE INTO mem_vectors (owner_kind, owner_id, model, dim, vector, updated_at_ms)
   VALUES (?,?,?,?,?,?)`,
)
const entries = [...texts.entries()]
let written = 0
const t0 = Date.now()
for (let i = 0; i < entries.length; i += BATCH) {
  const chunk = entries.slice(i, i + BATCH)
  const vecs = await embedder.embed(chunk.map(([, t]) => t))
  db.exec('BEGIN IMMEDIATE')
  try {
    for (let j = 0; j < chunk.length; j += 1) {
      const v = vecs[j]
      if (v === undefined || v.length === 0) continue
      ins.run('turn', chunk[j][0], MODEL, v.length, encodeVector(Float32Array.from(v)), Date.now())
      written += 1
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  if (written % 640 === 0) {
    const s = ((Date.now() - t0) / 1000).toFixed(0)
    console.error(`  ${written}/${entries.length} / ${s}s`)
  }
}
db.close()
console.log(JSON.stringify({
  type: TYPE, questions: picked.length, turnsWithText: entries.length, written,
  missingText: ids.size - texts.size,
  seconds: Number(((Date.now() - t0) / 1000).toFixed(1)), db: DB, model: MODEL,
}, null, 2))
