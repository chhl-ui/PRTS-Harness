/**
 * T0-b 基线：60 题分层 QA（全库 24.6 万 turn，生产装配路径）。
 *
 * 与 V1-17 检索线的区别：这里量的是**端到端答对率**，并把两种故障分开：
 *   ① 检索没捞到（gold turn 不在本轮实际注入的 hit_ids 里）→ 检索层的问题；
 *   ② 捞到了却答错（gold 注入了但判分 no）→ 生成/推理层的问题（答旧值、漏偏好）。
 * 「捞到了没有」不靠猜：`memory-inject` 的装配清单落在 `memory_events` 的
 * `injection.recorded` 里（payload.hit_ids 就是正文里那几条），本脚本按 session 读回。
 *
 * 口径（与 `bench/qa-60-frozen.json` 绑定）：
 * - 题：冻结 60 题，六题型各 10；冻结文件哈希写进 summary，事后可对账。
 * - 库：`C:/prts-benchmark/memory-s.sqlite` 的**临时副本**，把 origin 从 benchmark
 *   改成 live（生产检索只读 live；这是既有探针口径，原库一个字节不动）。
 * - 装配：`startRuntime` + `runChat`，memory-inject 默认参数（limit=5，含 summaryQuota=2）。
 * - 作答：DeepSeek 官方 `deepseek-chat`；判分：`scripts/eval-longmemeval.py`
 *   的官方模板 + `deepseek-reasoner`（与被测模型不同）。
 *
 * 断点续跑：每题完成即追加 `<RUN_DIR>/progress.jsonl`；中断后用同一 RUN_DIR 重跑会
 * 跳过已完成题（带 error 的题重试）。判分对**全部已完成题**重跑一次，结果写
 * `<RUN_DIR>/summary.json`。
 *
 * 用法：
 *   LIMIT=6 RUN_DIR=C:/prts-benchmark/qa-60-smoke node --disable-warning=ExperimentalWarning scripts/eval-qa-60-baseline.mjs
 *   RUN_DIR=C:/prts-benchmark/qa-60-baseline-2026-11-23 node --disable-warning=ExperimentalWarning scripts/eval-qa-60-baseline.mjs
 *
 * 环境变量：LIMIT（只跑前 N 题，0=全部）、RUN_DIR、FRESH=1（忽略既有 progress 重跑）、
 * PRTS_TURN_TIMEOUT_MS（默认 180000）。
 */
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { startRuntime } from 'file:///C:/prts-system/src/runtime/start.ts'
import { runChat } from 'file:///C:/prts-system/src/cli/chat.ts'

const PROJECT = 'C:/prts-system'
const FROZEN = `${PROJECT}/bench/qa-60-frozen.json`
const SRC = 'C:/prts-benchmark/longmemeval/longmemeval_s_cleaned.json'
const FULL_DB = process.env.SOURCE_DB ?? 'C:/prts-benchmark/memory-s.sqlite'
const CONFIG = `${PROJECT}/config/prts.yml`
const KEY_FILE = 'C:/prts-data/secrets/deepseek.key'

const LIMIT = Number(process.env.LIMIT ?? '0')
const ONLY_QIDS_RAW = (process.env.ONLY_QIDS ?? '').trim()
const ONLY_QIDS = ONLY_QIDS_RAW === ''
  ? null
  : new Set(ONLY_QIDS_RAW.split(',').map((s) => s.trim()).filter(Boolean))
const BACKEND = (process.env.BACKEND ?? 'cloud').trim().toLowerCase()
const IS_LOCAL = BACKEND === 'local'
const FRESH = process.env.FRESH === '1'
const today = new Date()
const stamp = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`
  + `-${String(today.getDate()).padStart(2, '0')}`
const RUN_DIR = process.env.RUN_DIR ?? `C:/prts-benchmark/qa-60-baseline-${stamp}`
const PROGRESS = join(RUN_DIR, 'progress.jsonl')
process.env.PRTS_TURN_TIMEOUT_MS = process.env.PRTS_TURN_TIMEOUT_MS ?? (IS_LOCAL ? '240000' : '180000')
if (IS_LOCAL) {
  process.env.DEEPSEEK_BASE_URL = process.env.DEEPSEEK_BASE_URL ?? 'http://127.0.0.1:18080'
  process.env.PRTS_LLM_MODEL = process.env.PRTS_LLM_MODEL ?? 'qwen4-35b-a3b'
  process.env.DSH_CONTEXT_WINDOW = process.env.DSH_CONTEXT_WINDOW ?? '262144'
  process.env.PRTS_EMBED = process.env.PRTS_EMBED ?? '0'
}

const judgeApiKey = process.env.PRTS_JUDGE_API_KEY
  ?? (existsSync(KEY_FILE) ? readFileSync(KEY_FILE, 'utf8').trim() : '')
  ?? process.env.DEEPSEEK_API_KEY
  ?? ''
const apiKey = IS_LOCAL
  ? (process.env.PRTS_LOCAL_API_KEY ?? 'llama-local')
  : (process.env.DEEPSEEK_API_KEY ?? judgeApiKey)
if (judgeApiKey === '' || (!IS_LOCAL && apiKey === '')) {
  console.error('需要 DEEPSEEK_API_KEY 或 C:/prts-data/secrets/deepseek.key（判分用 deepseek-reasoner）')
  process.exit(2)
}

const frozen = JSON.parse(readFileSync(FROZEN, 'utf8'))
const frozenQuestions = frozen.questions
const filtered = ONLY_QIDS === null
  ? frozenQuestions
  : frozenQuestions.filter((q) => ONLY_QIDS.has(q.questionId))
const picks = LIMIT > 0 ? filtered.slice(0, LIMIT) : filtered
mkdirSync(RUN_DIR, { recursive: true })
console.log(`RUN_DIR=${RUN_DIR}`)
console.log(`冻结集 ${frozenQuestions.length} 题（contentSha256 ${frozen.contentSha256.slice(0, 16)}…），本次 ${picks.length} 题`)

async function* lines(...xs) {
  for (const x of xs) yield x
}

/** 读回某 session 的装配清单：hit_ids 就是正文里真正注入的那几条。 */
function injectionsOf(dbPath, sessionId) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare(
      `SELECT payload_json AS p FROM memory_events
        WHERE kind = 'injection.recorded'
          AND json_extract(payload_json, '$.session_id') = ?
        ORDER BY seq ASC`,
    ).all(sessionId)
    return rows.map((r) => JSON.parse(r.p))
  } finally {
    db.close()
  }
}

/** 清理某测试 session 写进基准库副本的临时 turn/session，避免前题问答污染后续题目检索。 */
function purgeTestSessionTurns(dbPath, sessionId) {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('BEGIN')
    db.prepare('DELETE FROM mem_fts_turns WHERE rowid IN (SELECT rowid FROM mem_turns WHERE session_id = ?)').run(sessionId)
    db.prepare('DELETE FROM mem_turns WHERE session_id = ?').run(sessionId)
    db.prepare('DELETE FROM mem_fts_sessions WHERE rowid IN (SELECT rowid FROM mem_sessions WHERE session_id = ?)').run(sessionId)
    db.prepare('DELETE FROM mem_sessions WHERE session_id = ?').run(sessionId)
    db.exec('COMMIT')
  } catch {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
  } finally {
    db.close()
  }
}

function loadProgress() {
  const done = new Map()
  if (FRESH || !existsSync(PROGRESS)) return done
  for (const line of readFileSync(PROGRESS, 'utf8').split('\n')) {
    if (!line.trim()) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (typeof row?.qid === 'string') done.set(row.qid, row)
  }
  return done
}

// ---- 库副本：翻 origin 为 live（原库不动）----
const dataRoot = mkdtempSync(join(tmpdir(), 'prts-qa60-'))
const dbCopy = join(dataRoot, 'memory.sqlite')
console.log('复制基准库（3.1 GB）…')
copyFileSync(FULL_DB, dbCopy)
{
  const db = new DatabaseSync(dbCopy)
  db.exec("UPDATE mem_turns SET origin = 'live' WHERE origin = 'benchmark'")
  const live = db.prepare("SELECT count(*) c FROM mem_turns WHERE origin = 'live'").get().c
  const total = db.prepare('SELECT count(*) c FROM mem_turns').get().c
  console.log(`live turn = ${live}/${total}`)
  db.close()
}

const done = loadProgress()
const pending = picks.filter((q) => {
  const row = done.get(q.questionId)
  return row === undefined || row.error !== undefined
})
console.log(`已完成 ${picks.length - pending.length}/${picks.length}，本次跑 ${pending.length} 题`)

const app = await startRuntime({
  configPath: CONFIG,
  dataRoot,
  workspace: dataRoot,
  mode: 'normal',
  memoryDbPath: dbCopy,
  credentials: { DEEPSEEK_API_KEY: apiKey },
})

let usageIn = 0
let usageOut = 0
const offUsage = app.ctx.events?.on?.('agent/assistant-stream', (payload) => {
  const chunk = payload?.frame?.chunk
  if (payload?.frame?.type !== 'chunk' || chunk?.type !== 'usage' || chunk.usage === undefined) return
  const u = chunk.usage
  usageIn += (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
  usageOut += u.outputTokens ?? 0
})

// 计划口径：作答端 temperature=0。DSH 把温度放在 `agent/request` 瀑布的
// `LlmCallConfig` 上；loop 只禁改 provider/model/reasoningEffort，温度可以钉。
// 只固定采样参数，不动消息、装配与工具面——这是计划里「deepseek-chat temperature=0
// 作答」的落地方式。不钉的话 deepseek-chat 默认温度让同一题在「直接回答」与
// 「先翻工具再回答」之间漂移，60 题的分差会被采样噪声吃掉。
const bus = typeof app.ctx.on === 'function' ? app.ctx : app.ctx.events
let samplingLogged = false
const offTemp = bus?.on?.('agent/request', async (_payload, next) => {
  const cfg = await next()
  if (!samplingLogged) {
    samplingLogged = true
    console.log(`[qa60] sampling 已钉：${cfg.provider}/${cfg.model} temperature=${cfg.temperature}`
      + `（钩子返回值覆盖为 0；下一行起以实际请求为准）`)
  }
  return { ...cfg, temperature: 0 }
})

let consecutiveErrors = 0
const startedAt = new Date().toISOString()
try {
  for (const q of pending) {
    const sessionId = `qa60-${q.questionId}`
    const t0 = Date.now()
    const inBefore = usageIn
    const outBefore = usageOut
    let row
    try {
      const r = await runChat({
        ctx: app.ctx,
        lines: lines(q.question, '/exit'),
        out: () => {},
        cwd: dataRoot,
        dataRoot,
        sessionId,
        authority: app.authority,
        approvalBridge: app.approvalBridge,
      })
      const hypothesis = r.replies.join('\n').trim()
      const records = injectionsOf(dbCopy, sessionId)
      const hitIds = new Set()
      let injectedCount = 0
      let usedChars = 0
      for (const rec of records) {
        if (rec.outcome === 'skipped') continue
        injectedCount += rec.injected ?? 0
        usedChars += rec.used_chars ?? 0
        for (const id of rec.hit_ids ?? []) hitIds.add(id)
      }
      const goldHitIds = q.goldTurnIds.filter((id) => hitIds.has(id))
      row = {
        qid: q.questionId,
        type: q.questionType,
        question: q.question,
        hypothesis,
        injectedCount,
        usedChars,
        hitIds: [...hitIds],
        goldTotal: q.goldTurnIds.length,
        goldInjected: goldHitIds.length,
        goldHit: goldHitIds.length > 0,
        inputTokens: usageIn - inBefore,
        outputTokens: usageOut - outBefore,
        ms: Date.now() - t0,
        ...(hypothesis === '' ? { error: 'empty reply' } : {}),
      }
    } catch (error) {
      row = {
        qid: q.questionId,
        type: q.questionType,
        question: q.question,
        hypothesis: '',
        injectedCount: 0,
        usedChars: 0,
        hitIds: [],
        goldTotal: q.goldTurnIds.length,
        goldInjected: 0,
        goldHit: false,
        inputTokens: usageIn - inBefore,
        outputTokens: usageOut - outBefore,
        ms: Date.now() - t0,
        error: String(error instanceof Error ? error.message : error),
      }
    } finally {
      // 每题完成后立刻清理该测试 session 写入副本库的问答，杜绝前题（2026-12）污染后题（2023）检索
      purgeTestSessionTurns(dbCopy, sessionId)
    }
    done.set(row.qid, row)
    appendFileSync(PROGRESS, `${JSON.stringify(row)}\n`)
    consecutiveErrors = row.error === undefined ? 0 : consecutiveErrors + 1
    console.log(
      `[${done.size}/${picks.length}] ${row.qid} ${row.type}`
      + ` gold=${row.goldInjected}/${row.goldTotal}${row.goldHit ? ' HIT' : ' miss'}`
      + ` in=${row.inputTokens} out=${row.outputTokens} ${row.ms}ms`
      + (row.error === undefined ? '' : ` ERROR=${row.error}`),
    )
    if (consecutiveErrors >= 3) {
      throw new Error('连续 3 题无回复（端点不可达？）——已完成的题在 progress.jsonl，重启后续跑')
    }
  }
} finally {
  offTemp?.()
  offUsage?.()
  await app.dispose()
}

const finishedAt = new Date().toISOString()

// ---- 判分：官方模板 + deepseek-reasoner ----
const rows = picks.map((q) => done.get(q.questionId)).filter((r) => r !== undefined)
const hypPath = join(RUN_DIR, 'hyp-qa60.jsonl')
writeFileSync(hypPath, rows.map((r) => JSON.stringify({
  question_id: r.qid, hypothesis: r.hypothesis,
})).join('\n') + '\n')

console.log(`\n判分 ${rows.length} 题（deepseek-reasoner）…`)
const judgeRes = spawnSync('python', ['scripts/eval-longmemeval.py', '--hyp', hypPath, '--ref', SRC], {
  cwd: PROJECT,
  encoding: 'utf8',
  env: { ...process.env, DEEPSEEK_API_KEY: judgeApiKey },
  timeout: Math.max(1800000, rows.length * 60000),
})
const judgeOut = `${judgeRes.stdout ?? ''}${judgeRes.stderr ?? ''}`
console.log(judgeOut.trim().split('\n').slice(-12).join('\n'))
if (judgeRes.status !== 0) {
  console.error(`判分器退出码 ${judgeRes.status}——summary 只写逐题，不给总分`)
}

let evalResults = null
try {
  for (const name of readdirSync(RUN_DIR)) {
    if (name.startsWith('hyp-qa60.jsonl.eval-results-')) evalResults = join(RUN_DIR, name)
  }
} catch { /* RUN_DIR 必然存在 */ }

const labels = new Map()
if (evalResults !== null && existsSync(evalResults)) {
  for (const line of readFileSync(evalResults, 'utf8').split('\n')) {
    if (!line.trim()) continue
    const entry = JSON.parse(line)
    labels.set(entry.question_id, entry.autoeval_label ?? null)
  }
}

// ---- 汇总：总体 / 分题型 / 命中-答对切分 ----
const valid = rows.filter((r) => r.error === undefined && labels.get(r.qid)?.label !== undefined && labels.get(r.qid)?.label !== null)
const correctOf = (r) => labels.get(r.qid).label === true
const byType = {}
for (const r of valid) {
  byType[r.type] ??= { n: 0, correct: 0, hit: 0, hitCorrect: 0 }
  const b = byType[r.type]
  b.n += 1
  b.correct += correctOf(r) ? 1 : 0
  b.hit += r.goldHit ? 1 : 0
  b.hitCorrect += r.goldHit && correctOf(r) ? 1 : 0
}
const split = {
  n: valid.length,
  hitCount: valid.filter((r) => r.goldHit).length,
  hitCorrect: valid.filter((r) => r.goldHit && correctOf(r)).length,
  hitWrong: valid.filter((r) => r.goldHit && !correctOf(r)).length,
  missCount: valid.filter((r) => !r.goldHit).length,
  missCorrect: valid.filter((r) => !r.goldHit && correctOf(r)).length,
  missWrong: valid.filter((r) => !r.goldHit && !correctOf(r)).length,
}
const accuracy = valid.length === 0 ? null : valid.filter(correctOf).length / valid.length
const summary = {
  benchmark: {
    file: FROZEN,
    schemaVersion: frozen.schemaVersion,
    contentSha256: frozen.contentSha256,
    frozenCount: frozenQuestions.length,
    usedCount: picks.length,
  },
  run: {
    startedAt,
    finishedAt,
    route: IS_LOCAL
      ? `local:${process.env.PRTS_LLM_MODEL} (${process.env.DEEPSEEK_BASE_URL}, $0)`
      : 'deepseek-official:deepseek-chat',
    judge: 'deepseek-reasoner',
    sampling: 'temperature=0（agent/request 瀑布钉住；默认温度会让工具使用在题间漂移）',
    assembly: 'startRuntime + runChat, memory-inject 默认参数（limit=5, summaryQuota=2）',
    corpus: `${FULL_DB}（副本翻 origin=live）`,
    runDir: RUN_DIR,
    onlyQids: ONLY_QIDS === null ? null : [...ONLY_QIDS],
    turnTimeoutMs: Number(process.env.PRTS_TURN_TIMEOUT_MS),
    recallTools: '可用——生产装配路径未禁用 prts_memory_recall / prts_session_recall，'
      + '所以「注入未覆盖 gold」不等于「系统检索失败」',
    engine: 'PRTS_EMBED=0 纯无向量（M0-M3 + multi-session 精准修复）',
  },
  metrics: {
    accuracy,
    valid: valid.length,
    errors: rows.filter((r) => r.error !== undefined).length,
    invalidJudge: rows.length - valid.length - rows.filter((r) => r.error !== undefined).length,
    byType: Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, {
      n: v.n,
      accuracy: v.correct / v.n,
      retrievalHitRate: v.hit / v.n,
      hitAccuracy: v.hit === 0 ? null : v.hitCorrect / v.hit,
    }])),
    split: {
      ...split,
      retrievalHitRate: split.n === 0 ? null : split.hitCount / split.n,
      missRate: split.n === 0 ? null : split.missCount / split.n,
      accuracyGivenHit: split.hitCount === 0 ? null : split.hitCorrect / split.hitCount,
    },
  },
  judgeLogTail: judgeOut.trim().split('\n').slice(-20),
  evalResults,
  rows,
}
const summaryPath = join(RUN_DIR, 'summary.json')
writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)

console.log('\n=== 60 题 QA 基线（全库口径）===')
console.log(`有效 ${valid.length} 题，错误 ${summary.metrics.errors}，判分无效 ${summary.metrics.invalidJudge}`)
console.log(`准确率 ${accuracy === null ? 'n/a' : (accuracy * 100).toFixed(1) + '%'}`)
console.log(`检索命中 ${split.hitCount}/${split.n}`
  + `（命中后答对 ${split.hitCorrect}/${split.hitCount}；未命中 ${split.missCount} 题，其中答对 ${split.missCorrect} 题）`)
for (const [type, v] of Object.entries(summary.metrics.byType)) {
  console.log(`  ${type.padEnd(30)} n=${v.n} acc=${(v.accuracy * 100).toFixed(1)}%`
    + ` 命中=${(v.retrievalHitRate * 100).toFixed(1)}%`
    + ` 命中后答对=${v.hitAccuracy === null ? 'n/a' : (v.hitAccuracy * 100).toFixed(1) + '%'}`)
}
console.log(`saved ${summaryPath}`)

rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
