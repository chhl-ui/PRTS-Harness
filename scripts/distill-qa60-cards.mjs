/**
 * T1-a：对 qa-60 涉及的会话跑「心智卡」蒸馏（写入副本库，不动原基准库）。
 *
 * 会话来源：`bench/qa-60-frozen.json` 的 `answerSessionIds`（每题 2–5 段答案会话），
 * 基准库里 session_id = `<questionId>/<haystackSessionId>`。
 *
 * 生成器：本机 llama.cpp OpenAI 兼容端点（默认 127.0.0.1:18080，model sage-a1.5-q4）。
 * `OpenAIGenerator` 已带 `temperature=0` 与 `chat_template_kwargs.enable_thinking=false`
 * ——不关思考时输出预算会被 reasoning 吃光（2026-11-24 实测）。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning scripts/distill-qa60-cards.mjs --limit 10
 *   node --disable-warning=ExperimentalWarning scripts/distill-qa60-cards.mjs
 * 产物：`<runDir>/memory.sqlite`、`progress.jsonl`、`summary.json`。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { MemoryStore, OpenAIGenerator, distillSessions } from '../src/memory/index.ts'

const argv = process.argv
const argOf = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback)
const FROZEN = resolve(argOf('--frozen', 'C:/prts-system/bench/qa-60-frozen.json'))
const SOURCE = resolve(argOf('--source', 'C:/prts-benchmark/memory-s.sqlite'))
const LIMIT = Number(argOf('--limit', '0'))
const stamp = new Date().toISOString().slice(0, 10)
const RUN_DIR = resolve(argOf('--run-dir', `C:/prts-benchmark/qa60-cards-${stamp}`))
const BASE = argOf('--base', 'http://127.0.0.1:18080/v1')
const MODEL = argOf('--model', 'qwen4-35b-a3b')
// qa-60 是多个虚构用户共用一库：加 --isolate 后状态卡 slot 以题号做前缀，
// 避免 `project-status` 这类同名 slot 跨题互相退役（2026-11-24 实测 11 组冲突）。
const ISOLATE = argv.includes('--isolate')
const DB = join(RUN_DIR, 'memory.sqlite')

mkdirSync(RUN_DIR, { recursive: true })
if (!existsSync(DB)) {
  const srcStat = statSync(SOURCE)
  console.log(`复制基准库 ${(srcStat.size / 1024 ** 3).toFixed(2)} GB → ${DB}`)
  copyFileSync(SOURCE, DB)
}
if (existsSync(`${SOURCE}-wal`) && statSync(`${SOURCE}-wal`).size > 0) {
  console.warn('警告：源库有非空 WAL，副本可能缺最新写入')
}

const frozen = JSON.parse(readFileSync(FROZEN, 'utf8'))
const sessionIds = []
for (const q of frozen.questions) {
  // qa-60 冻结件没有 `kind` 字段（六题型都算可答）；取 answerSessionIds 即可。
  for (const sid of q.answerSessionIds ?? []) sessionIds.push(`${q.questionId}/${sid}`)
}
const unique = [...new Set(sessionIds)]
const PROGRESS = join(RUN_DIR, 'progress.jsonl')
const doneSessions = new Set()
if (existsSync(PROGRESS)) {
  for (const line of readFileSync(PROGRESS, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    try {
      const row = JSON.parse(line)
      if (typeof row.sessionId === 'string' && row.error === undefined) doneSessions.add(row.sessionId)
    } catch { /* 跳过坏行 */ }
  }
}
const pending = unique.filter((sid) => !doneSessions.has(sid))
const picked = LIMIT > 0 ? pending.slice(0, LIMIT) : pending
console.log(`会话 ${unique.length} 段（已完成 ${doneSessions.size}），本次 ${picked.length} 段；端点 ${BASE} model=${MODEL}`)

const store = MemoryStore.open(DB)
const gen = new OpenAIGenerator({ baseUrl: BASE, model: MODEL, timeoutMs: 45_000, maxTokens: 640 })
const started = Date.now()
let processed = 0

try {
  const { rows, totals } = await distillSessions(store, {
    generator: gen,
    sessionIds: picked,
    maxTurns: 60,
    ...(ISOLATE ? { slotPrefixOfSession: (sessionId) => String(sessionId).split('/')[0] } : {}),
    onProgress: (row) => {
      processed += 1
      appendFileSync(PROGRESS, `${JSON.stringify(row)}\n`)
      const err = row.error === undefined ? '' : ` error=${row.error}`
      console.log(
        `[${processed}/${picked.length}] ${row.sessionId} turns=${row.turns}`
        + ` pref=${row.preferencesAdded} state=${row.statesAdded} dropped=${row.dropped} skipped=${row.skipped}${err}`,
      )
    },
  })
  const summary = {
    runDir: RUN_DIR,
    source: SOURCE,
    db: DB,
    endpoint: BASE,
    model: MODEL,
    isolateQuestions: ISOLATE,
    requested: picked.length,
    elapsedMs: Date.now() - started,
    totals,
    rows,
  }
  writeFileSync(join(RUN_DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  console.log(`\n完成：${JSON.stringify(totals)}`)
  console.log(`saved ${join(RUN_DIR, 'summary.json')}`)
} finally {
  store.close()
}
