/**
 * 认知编译器真实模型检索 / QA 破天花板配对 A/B 实验：
 *
 * 口径：Per-Question Haystack 隔离库配对 A/B（每题各自独立 SQLite，绝不修改
 * `C:/prts-benchmark/memory-s.sqlite` 与 `C:/prts-data`），聚焦三类漏检/错答痛点题型：
 * - `single-session-preference`（偏好丢失）
 * - `knowledge-update`（新旧同池答旧值）
 * - `temporal-reasoning`（跨会话时间推理）
 *
 * 对比双臂：
 * - Arm A（基线）：纯字面/时间线索检索 `store.search({ limit: 8, hintAnchorMs })` + Top-8 原文交 `deepseek-chat` 作答
 * - Arm B（认知编译）：`consolidateFacts` + `compileCognitiveProjections`（PolicyMem / Timeline / WorldModel）
 *   → `store.search({ limit: 8, hintAnchorMs, policyQuota: 4, timelineQuota: 4, worldStateQuota: 4 })`
 *   → 装配生产级 `buildTier1SnapshotFromMemory` + Timeline 片段 + Top-8 命中交 `deepseek-chat` 作答
 * - 判分器：逐字沿用 `scripts/eval-longmemeval.py` 模板，使用 `deepseek-reasoner` 独立判分。
 *
 * 用法：
 *   N_PER_TYPE=1 node --disable-warning=ExperimentalWarning scripts/eval-cognitive-compiler-ab.mjs
 *   N_PER_TYPE=10 CONC=5 node --disable-warning=ExperimentalWarning scripts/eval-cognitive-compiler-ab.mjs
 */
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadApiKey } from '../src/cli/secret.ts'
import {
  MemoryStore,
  OllamaEmbedder,
  OpenAiCompatibleEmbedder,
  parseTime,
} from '../src/memory/index.ts'
import { buildTier1SnapshotFromMemory } from '../src/runtime/tier1-snapshot.ts'

const SRC = process.env.SRC ?? 'C:/prts-benchmark/longmemeval/longmemeval_s_cleaned.json'
const TARGET_TYPES = ['single-session-preference', 'knowledge-update', 'temporal-reasoning']
const N_PER_TYPE = Number(process.env.N_PER_TYPE ?? '10')
const RUN_DIR = process.env.RUN_DIR ?? 'C:/prts-benchmark/cognitive-ab-2026-11-22'
const REUSE_DBS_DIR = process.env.REUSE_DBS_DIR ?? ''
const SKIP_RECOMPILE = process.env.SKIP_RECOMPILE === '1'
const RECOMPILE_POLICY_ONLY = process.env.RECOMPILE_POLICY_ONLY === '1'
const RECOMPILE_PROJECTIONS_ONLY = process.env.RECOMPILE_PROJECTIONS_ONLY === '1'
const RETRIEVAL_ONLY = process.env.RETRIEVAL_ONLY === '1'
const LOCAL_LLM = process.env.LOCAL_LLM === '1'
  || /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(process.env.LOCAL_API_BASE ?? process.env.DEEPSEEK_API_BASE ?? '')
const LOCAL_DISABLE_THINKING = LOCAL_LLM && process.env.LOCAL_THINKING !== '1'
const EMBED_POLICY = process.env.EMBED_POLICY === '1'
  || (process.env.EMBED_POLICY !== '0' && (LOCAL_LLM || RETRIEVAL_ONLY))
const POLICY_MIN_SIM = Number(process.env.POLICY_MIN_SIM ?? '0.50')
const WORLD_MIN_SIM = Number(process.env.WORLD_MIN_SIM ?? '0.52')
const CONC = Math.max(1, Number(process.env.CONC ?? (LOCAL_LLM ? '1' : '5')))
const CHAT_TEMP = Number(process.env.CHAT_TEMP ?? (LOCAL_LLM ? '0' : '0.1'))
const EXPLICIT_API_BASE = process.env.LOCAL_API_BASE ?? process.env.DEEPSEEK_API_BASE
let API_BASE = (
  LOCAL_LLM
    ? (EXPLICIT_API_BASE ?? 'http://127.0.0.1:18080/v1')
    : (EXPLICIT_API_BASE ?? 'https://api.deepseek.com/v1')
).replace(/\/+$/, '')
const EXPLICIT_CHAT_MODEL = process.env.CHAT_MODEL
const EXPLICIT_JUDGE_MODEL = process.env.JUDGE_MODEL
let CHAT_MODEL = EXPLICIT_CHAT_MODEL ?? (LOCAL_LLM ? 'qwen4-35b-a3b' : 'deepseek-chat')
let JUDGE_MODEL = EXPLICIT_JUDGE_MODEL ?? (LOCAL_LLM ? CHAT_MODEL : 'deepseek-reasoner')

let API_KEY = process.env.LOCAL_API_KEY ?? 'llama-local'
if (!RETRIEVAL_ONLY && !LOCAL_LLM) {
  const loadedKey = loadApiKey({
    target: 'PRTS/DeepSeek',
    keyFile: 'C:/prts-data/secrets/deepseek.key',
    envName: 'DEEPSEEK_API_KEY',
  })
  if (loadedKey.key === undefined || loadedKey.key === '') {
    console.error('没有可用的 DeepSeek key（凭据管理器 / secrets/deepseek.key / env）')
    process.exit(2)
  }
  API_KEY = loadedKey.key
}

const DBS_DIR = join(RUN_DIR, 'dbs')
const PROGRESS_PATH = join(RUN_DIR, 'progress.jsonl')
const SUMMARY_PATH = join(RUN_DIR, 'summary.json')
mkdirSync(DBS_DIR, { recursive: true })

const usageStats = {
  chatCalls: 0,
  chatPromptTokens: 0,
  chatCompletionTokens: 0,
  judgeCalls: 0,
  judgePromptTokens: 0,
  judgeCompletionTokens: 0,
}

async function callDeepSeek({ model, messages, temperature = 0.1, maxTokens = 1024, kind = 'chat' }) {
  let lastErr
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const res = await fetch(`${API_BASE}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${API_KEY}`,
        },
        body: JSON.stringify({
          model,
          messages,
          temperature,
          max_tokens: maxTokens,
          ...(LOCAL_DISABLE_THINKING ? { chat_template_kwargs: { enable_thinking: false } } : {}),
        }),
        signal: AbortSignal.timeout(120_000),
      })
      if (!res.ok) {
        const bodyText = (await res.text()).slice(0, 300)
        if (res.status === 429 || res.status >= 500) {
          lastErr = new Error(`HTTP ${res.status}: ${bodyText}`)
          await new Promise((r) => setTimeout(r, 1000 * 2 ** Math.min(attempt, 4)))
          continue
        }
        throw new Error(`HTTP ${res.status}: ${bodyText}`)
      }
      const json = await res.json()
      const choice = json?.choices?.[0]
      const content = String(choice?.message?.content ?? '').trim()
      const finishReason = String(choice?.finish_reason ?? '')
      const u = json?.usage ?? {}
      if (kind === 'judge') {
        usageStats.judgeCalls += 1
        usageStats.judgePromptTokens += Number(u.prompt_tokens ?? 0)
        usageStats.judgeCompletionTokens += Number(u.completion_tokens ?? 0)
      } else {
        usageStats.chatCalls += 1
        usageStats.chatPromptTokens += Number(u.prompt_tokens ?? 0)
        usageStats.chatCompletionTokens += Number(u.completion_tokens ?? 0)
      }
      return { content, finishReason }
    } catch (error) {
      lastErr = error
      await new Promise((r) => setTimeout(r, 1000 * 2 ** Math.min(attempt, 4)))
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

function makeGenerator() {
  return {
    async generate(prompt) {
      const r = await callDeepSeek({
        model: CHAT_MODEL,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
        maxTokens: 2048,
        kind: 'chat',
      })
      return r.content
    },
  }
}

function getJudgePrompt(task, question, answer, response) {
  if (task === 'temporal-reasoning') {
    return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`
  }
  if (task === 'knowledge-update') {
    return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`
  }
  if (task === 'single-session-preference') {
    return `I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: ${question}\n\nRubric: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`
  }
  return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no.\n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`
}

function parseVerdict(text, finishReason) {
  if (finishReason === 'length' || !text || !text.trim()) return null
  const m = /^\W*(yes|no)\b/i.exec(text.trim())
  if (!m) return null
  return m[1].toLowerCase() === 'yes'
}

function evalRetrieval(hits, goldIds) {
  const turnHits = hits.filter((h) => h.kind === 'turn')
  const seen = new Set()
  const rankedIds = []
  for (const h of turnHits) {
    if (!seen.has(h.id)) {
      seen.add(h.id)
      rankedIds.push(h.id)
    }
  }
  const top8 = rankedIds.slice(0, 8)
  const goldSet = new Set(goldIds)
  let firstRank = 0
  let hitIn8 = 0
  for (let i = 0; i < rankedIds.length; i += 1) {
    if (goldSet.has(rankedIds[i])) {
      if (firstRank === 0) firstRank = i + 1
      if (i < 8) hitIn8 += 1
    }
  }
  return {
    any8: hitIn8 > 0 ? 1 : 0,
    all8: goldIds.every((id) => top8.includes(id)) ? 1 : 0,
    mrr: firstRank > 0 ? 1 / firstRank : 0,
    topIds: top8,
  }
}

function formatHitsBlock(hits) {
  const turns = hits.filter((h) => h.kind === 'turn').slice(0, 8)
  if (turns.length === 0) return '（无检索命中片段）'
  return turns
    .map((h, idx) => {
      const when = h.occurredRaw ? `[时间: ${h.occurredRaw}] ` : ''
      const paths = (h.recallPaths ?? [h.recallPath]).join(',')
      return `[${idx + 1}] (${paths}) ${when}${h.text}`
    })
    .join('\n\n')
}

async function answerQuestion(q, contextText) {
  const systemPrompt = [
    'You are PRTS, the personal intelligent assistant of the Doctor.',
    'Answer the user question accurately and concisely based strictly on the provided memory context.',
    'Pay close attention to timestamps (for temporal questions), state updates (prefer the latest valid value for knowledge updates), and user preferences/rules.',
  ].join('\n')
  const userPrompt = [
    `Current Date: ${q.question_date ?? 'unknown'}`,
    '',
    contextText,
    '',
    `User Question: ${q.question}`,
  ].join('\n')
  const r = await callDeepSeek({
    model: CHAT_MODEL,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: CHAT_TEMP,
    maxTokens: (LOCAL_LLM && !LOCAL_DISABLE_THINKING) ? 2048 : 700,
    kind: 'chat',
  })
  return r.content
}

async function judgeAnswer(q, response) {
  const prompt = getJudgePrompt(q.question_type, q.question, q.answer, response)
  const r = await callDeepSeek({
    model: JUDGE_MODEL,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0,
    maxTokens: LOCAL_DISABLE_THINKING ? 64 : (LOCAL_LLM ? 2048 : 8192),
    kind: 'judge',
  })
  return {
    verdict: parseVerdict(r.content, r.finishReason),
    raw: r.content,
    finishReason: r.finishReason,
  }
}

function seedQuestionDb(dbPath, q) {
  const store = MemoryStore.open(dbPath)
  const goldIds = []
  let turnCount = 0
  const sessions = q.haystack_sessions ?? []
  const sessionIds = q.haystack_session_ids ?? []
  const dates = q.haystack_dates ?? []

  for (let si = 0; si < sessions.length; si += 1) {
    const list = sessions[si] ?? []
    const sid = String(sessionIds[si] ?? si)
    const rawDate = typeof dates[si] === 'string' ? dates[si] : undefined
    for (let ti = 0; ti < list.length; ti += 1) {
      const t = list[ti]
      const dedupeKey = `${q.question_id}|${sid}|${ti}`
      const tid = store.recordTurn({
        actor: 'system',
        sessionId: sid,
        turnIndex: ti,
        speaker: String(t.role ?? 'user'),
        text: String(t.content ?? ''),
        ...(rawDate === undefined ? {} : { occurredRaw: rawDate }),
        origin: 'live',
        isEvidence: t.has_answer === true,
        dedupeKey,
      })
      turnCount += 1
      if (t.has_answer === true) goldIds.push(tid)
    }
  }
  return { store, goldIds, turnCount }
}

const allData = JSON.parse(readFileSync(SRC, 'utf8'))
const picked = []
for (const type of TARGET_TYPES) {
  const candidates = allData.filter((q) => {
    if (q.question_type !== type) return false
    return (q.haystack_sessions ?? []).some((s) => s.some((t) => t.has_answer === true))
  })
  for (const q of candidates.slice(0, N_PER_TYPE)) {
    picked.push(q)
  }
}

const completed = new Map()
if (existsSync(PROGRESS_PATH)) {
  const lines = readFileSync(PROGRESS_PATH, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '')
  for (const line of lines) {
    try {
      const row = JSON.parse(line)
      if (!row.error && typeof row.question_id === 'string') {
        completed.set(row.question_id, row)
      }
    } catch { /* ignore bad partial line */ }
  }
}

console.error(`认知编译器配对 A/B 实验启动：${picked.length} 题（${TARGET_TYPES.join(' / ')} 各 ≤ ${N_PER_TYPE}），已完成续跑 ${completed.size} 题，并发 ${CONC}`)

const queue = picked.filter((q) => !completed.has(q.question_id))
const results = [...completed.values()]
const t0 = Date.now()
const gen = makeGenerator()

async function resolveEmbedder() {
  if (!EMBED_POLICY) return null
  const model = process.env.EMBED_MODEL ?? 'bge-m3'
  const backend = (process.env.EMBED_BACKEND ?? 'auto').toLowerCase()
  const llamaBase = process.env.LLAMA_EMBED_BASE ?? 'http://127.0.0.1:11435'
  const ollamaBase = process.env.OLLAMA_BASE ?? 'http://127.0.0.1:11434'
  const candidates = []
  if (backend === 'llama' || backend === 'auto') {
    candidates.push({
      label: `llama.cpp(${llamaBase}, ${model})`,
      embedder: new OpenAiCompatibleEmbedder({ baseUrl: llamaBase, model, timeoutMs: 30_000 }),
    })
  }
  if (backend === 'ollama' || backend === 'auto') {
    candidates.push({
      label: `Ollama(${ollamaBase}, ${model}, cpu)`,
      embedder: new OllamaEmbedder({ baseUrl: ollamaBase, model, gpuLayers: 0, timeoutMs: 30_000 }),
    })
  }
  const errors = []
  for (const c of candidates) {
    try {
      await c.embedder.embed(['ping'])
      console.error(`PolicyMem 向量端就绪: ${c.label} (minSim=${POLICY_MIN_SIM})`)
      return c.embedder
    } catch (e) {
      errors.push(`${c.label}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  console.error(
    `PolicyMem 向量端点不可用（EMBED_POLICY=1）。可先启动以下任一服务后重试：\n`
    + `  1) llama.cpp: llama-server -m <bge-m3.gguf> --embedding --port 11435\n`
    + `  2) Ollama CPU: ollama serve（端口 11434，含 bge-m3）\n`
    + `  或设置 EMBED_POLICY=0 关闭向量召回。\n`
    + `探测错误：\n  - ${errors.join('\n  - ')}`,
  )
  process.exit(2)
}

async function preflightLocalLlm() {
  if (!LOCAL_LLM || RETRIEVAL_ONLY) return
  const candidates = EXPLICIT_API_BASE ? [API_BASE] : ['http://127.0.0.1:18080/v1', 'http://127.0.0.1:8080/v1']
  const errs = []
  for (const base of candidates) {
    try {
      const res = await fetch(`${base}/models`, {
        headers: { authorization: `Bearer ${API_KEY}` },
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = await res.json()
      const firstId = json?.data?.[0]?.id
      API_BASE = base
      if (!EXPLICIT_CHAT_MODEL && typeof firstId === 'string' && firstId !== '') {
        CHAT_MODEL = firstId
        if (!EXPLICIT_JUDGE_MODEL) JUDGE_MODEL = firstId
      }
      console.error(`本地生成/判分端点就绪: ${API_BASE} (chat=${CHAT_MODEL}, judge=${JUDGE_MODEL}, conc=${CONC})`)
      return
    } catch (e) {
      errs.push(`${base}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  console.error(
    `本地 LLM 端点不可达：\n  - ${errs.join('\n  - ')}\n`
    + `请先启动 Sage-A1.5（如 C:\\local-llm\\start-llama-sage-q4.cmd 默认监听 18080）或设置 LOCAL_API_BASE=...`,
  )
  process.exit(2)
}

const embedder = await resolveEmbedder()
await preflightLocalLlm()

function copyReusedDb(cachedSrc, dstPath) {
  for (const p of [dstPath, `${dstPath}-wal`, `${dstPath}-shm`]) {
    if (existsSync(p)) rmSync(p, { force: true })
  }
  copyFileSync(cachedSrc, dstPath)
}

function prepareReusedDbForRecompile(cachedSrc, dstPath, skipRecompile, recompilePolicyOnly, recompileProjectionsOnly) {
  copyReusedDb(cachedSrc, dstPath)
  const raw = new DatabaseSync(dstPath)
  try {
    if (recompileProjectionsOnly) {
      raw.exec(`
        DELETE FROM mem_fts_policy_rules;
        DELETE FROM mem_policy_rules;
        DELETE FROM mem_fts_world_states;
        DELETE FROM mem_world_states;
        DELETE FROM mem_vectors WHERE owner_kind IN ('policy_rule', 'world_state');
      `)
    } else if (recompilePolicyOnly) {
      raw.exec(`
        DELETE FROM mem_fts_policy_rules;
        DELETE FROM mem_policy_rules;
        DELETE FROM mem_vectors WHERE owner_kind = 'policy_rule';
      `)
    } else if (!skipRecompile) {
      raw.exec(`
        DELETE FROM mem_fts_policy_rules;
        DELETE FROM mem_policy_rules;
        DELETE FROM mem_fts_timeline;
        DELETE FROM mem_timeline_events;
        DELETE FROM mem_fts_world_states;
        DELETE FROM mem_world_states;
        DELETE FROM mem_vectors WHERE owner_kind IN ('policy_rule', 'world_state');
      `)
      const missingFacts = raw.prepare(
        'SELECT fact_id, source_turn_ids FROM mem_facts WHERE valid_from_ms IS NULL AND source_turn_ids IS NOT NULL',
      ).all()
      const lookupMaxTurnMs = raw.prepare(
        'SELECT occurred_at_ms FROM mem_turns WHERE turn_id = ? AND deleted_at_ms IS NULL AND occurred_at_ms IS NOT NULL',
      )
      const updateValidFrom = raw.prepare('UPDATE mem_facts SET valid_from_ms = ? WHERE fact_id = ?')
      for (const f of missingFacts) {
        let tids = []
        try {
          const parsed = JSON.parse(String(f.source_turn_ids))
          if (Array.isArray(parsed)) tids = parsed.filter((x) => typeof x === 'string' && x !== '')
        } catch { /* ignore invalid json */ }
        let maxMs = null
        for (const tid of tids) {
          const row = lookupMaxTurnMs.get(tid)
          if (row && typeof row.occurred_at_ms === 'number' && Number.isFinite(row.occurred_at_ms)) {
            if (maxMs === null || row.occurred_at_ms > maxMs) maxMs = row.occurred_at_ms
          }
        }
        if (maxMs !== null) updateValidFrom.run(maxMs, f.fact_id)
      }
    }
    const cnt = raw.prepare('SELECT count(*) AS c FROM mem_facts WHERE deleted_at_ms IS NULL').get()
    return Number(cnt?.c ?? 0)
  } finally {
    raw.close()
  }
}

async function evaluateOne(q) {
  const hash = createHash('sha256').update(q.question_id).digest('hex').slice(0, 16)
  const dbPath = join(DBS_DIR, `${hash}.sqlite`)
  const cachedSrc = REUSE_DBS_DIR !== '' ? join(REUSE_DBS_DIR, `${hash}.sqlite`) : ''
  const reuse = cachedSrc !== '' && existsSync(cachedSrc)
  const dbPathA = reuse ? join(DBS_DIR, `${hash}-armA.sqlite`) : dbPath
  const hintAnchorMs = typeof q.question_date === 'string' ? (parseTime(q.question_date) ?? undefined) : undefined

  const seedA = seedQuestionDb(dbPathA, q)
  const { goldIds, turnCount } = seedA
  let storeA = seedA.store
  let storeB = reuse ? null : storeA

  try {
    // --- Arm A: 基线（无认知编译，factQuota=0 纯 8 turn 名额）---
    const hitsA = storeA.search({
      text: q.question,
      limit: 8,
      factQuota: 0,
      includeOrigin: ['live'],
      ...(hintAnchorMs === undefined ? {} : { hintAnchorMs }),
    })
    const retA = evalRetrieval(hitsA, goldIds)
    const ctxA = `=== Retrieved Memory Turns ===\n${formatHitsBlock(hitsA)}`
    const ansA = RETRIEVAL_ONLY ? '' : await answerQuestion(q, ctxA)
    const judgeA = RETRIEVAL_ONLY ? { verdict: null, raw: '' } : await judgeAnswer(q, ansA)

    if (reuse) {
      storeA.close()
      storeA = null
    }

    // --- Arm B: 真实模型事实抽取 + 认知编译三产物 + trustedOnly Tier1 + 动态相关性检索 ---
    let factsAdded = 0
    if (reuse) {
      factsAdded = prepareReusedDbForRecompile(
        cachedSrc,
        dbPath,
        SKIP_RECOMPILE,
        RECOMPILE_POLICY_ONLY,
        RECOMPILE_PROJECTIONS_ONLY,
      )
      storeB = MemoryStore.open(dbPath)
    } else {
      const factRes = await storeB.consolidateFacts({
        generator: gen,
        limit: 2000,
        batchSize: 20,
      })
      factsAdded = factRes.added
    }

    let timelineWritten = 0
    if (RECOMPILE_PROJECTIONS_ONLY && reuse) {
      await storeB.compilePolicyRules({ origin: 'live', limit: 2000 })
      storeB.compileWorldModel({ origin: 'live', limit: 2000 })
      timelineWritten = Number(
        storeB.db.prepare('SELECT count(*) AS c FROM mem_timeline_events WHERE deleted_at_ms IS NULL').get()?.c ?? 0,
      )
    } else if (RECOMPILE_POLICY_ONLY && reuse) {
      await storeB.compilePolicyRules({ origin: 'live', limit: 2000 })
      timelineWritten = Number(
        storeB.db.prepare('SELECT count(*) AS c FROM mem_timeline_events WHERE deleted_at_ms IS NULL').get()?.c ?? 0,
      )
    } else if (SKIP_RECOMPILE && reuse) {
      timelineWritten = Number(
        storeB.db.prepare('SELECT count(*) AS c FROM mem_timeline_events WHERE deleted_at_ms IS NULL').get()?.c ?? 0,
      )
    } else {
      const compileRes = await storeB.compileCognitiveProjections({
        origin: 'live',
        limit: 2000,
        generator: gen,
      })
      timelineWritten = compileRes.timeline.written
    }

    let queryVector
    if (embedder !== null) {
      await storeB.embedPending({ embedder, kinds: ['policy_rule', 'world_state'], limit: 1000 })
      const vecs = await embedder.embed([q.question])
      queryVector = vecs[0]
    }

    const hitsB = storeB.search({
      text: q.question,
      limit: 8,
      factQuota: 0,
      includeOrigin: ['live'],
      ...(hintAnchorMs === undefined ? {} : { hintAnchorMs }),
      policyQuota: 4,
      timelineQuota: 4,
      worldStateQuota: 4,
      ...(queryVector === undefined
        ? {}
        : { queryVector, policyMinSim: POLICY_MIN_SIM, worldStateMinSim: WORLD_MIN_SIM }),
    })
    const retB = evalRetrieval(hitsB, goldIds)

    let ansB = ''
    let judgeB = { verdict: null, raw: '' }
    if (!RETRIEVAL_ONLY) {
      const tier1 = buildTier1SnapshotFromMemory(storeB, {
        maxPinned: 30,
        maxTopics: 15,
        maxPolicyRules: 20,
        maxWorldStates: 20,
        trustedOnly: true,
      })
      const relPolicies = storeB.searchPolicyRules({
        origins: ['live'],
        text: q.question,
        limit: 6,
        ...(queryVector === undefined ? {} : { queryVector, minSim: POLICY_MIN_SIM, semanticOnly: true }),
      })
      const relWorldStates = storeB.searchWorldStates({
        origins: ['live'],
        text: q.question,
        limit: 6,
        ...(queryVector === undefined ? {} : { queryVector, minSim: WORLD_MIN_SIM, semanticOnly: true }),
      })
      const tlEvents = storeB.queryTimeline({ origins: ['live'], text: q.question, limit: 8 })

      const tier1Block = tier1 === null ? '' : `${tier1.text}\n\n`
      const policyBlock = relPolicies.length === 0
        ? ''
        : `=== Relevant User Preferences & Rules (PolicyMem) ===\n${relPolicies.map((r) => `- [${r.domain}] ${r.ruleText}`).join('\n')}\n\n`
      const worldBlock = relWorldStates.length === 0
        ? ''
        : `=== Relevant Current World States (WorldModel, active only) ===\n${relWorldStates.map((s) => `- [${s.slotKey}] ${s.subject}: ${s.currentValue}`).join('\n')}\n\n`
      const tlBlock = tlEvents.length === 0
        ? ''
        : `\n\n=== Compiled Timeline Skeleton ===\n${tlEvents.map((e) => `- [${e.occurredRaw ?? 'no-date'} | ${e.entityKey}] ${e.eventSummary}`).join('\n')}`

      const ctxB = `${tier1Block}${policyBlock}${worldBlock}=== Retrieved Memory Turns ===\n${formatHitsBlock(hitsB)}${tlBlock}`
      ansB = await answerQuestion(q, ctxB)
      judgeB = await judgeAnswer(q, ansB)
    }

    const policyCount = storeB.listPolicyRules({ origins: ['live'], limit: 200 }).length
    const worldCount = storeB.listWorldStates({ origins: ['live'], limit: 200 }).length

    return {
      question_id: q.question_id,
      question_type: q.question_type,
      question: q.question,
      turnCount,
      goldCount: goldIds.length,
      compiled: {
        factsAdded,
        policyCount,
        timelineWritten,
        worldCount,
      },
      armA: {
        ...retA,
        answer: ansA,
        judge: judgeA.verdict,
        judgeRaw: judgeA.raw,
      },
      armB: {
        ...retB,
        answer: ansB,
        judge: judgeB.verdict,
        judgeRaw: judgeB.raw,
      },
    }
  } finally {
    if (storeB && storeB !== storeA) storeB.close()
    if (storeA) storeA.close()
  }
}

async function worker() {
  for (;;) {
    const q = queue.shift()
    if (q === undefined) return
    try {
      const row = await evaluateOne(q)
      results.push(row)
      appendFileSync(PROGRESS_PATH, JSON.stringify(row) + '\n', 'utf8')
      const elapsed = ((Date.now() - t0) / 1000).toFixed(0)
      console.error(
        `[${results.length}/${picked.length} | ${elapsed}s] ${row.question_type} ${row.question_id}`
        + ` | ret any@8: A=${row.armA.any8} B=${row.armB.any8}`
        + ` | QA: A=${String(row.armA.judge)} B=${String(row.armB.judge)}`
        + ` | compiled(f=${row.compiled.factsAdded},pol=${row.compiled.policyCount},tl=${row.compiled.timelineWritten},ws=${row.compiled.worldCount})`,
      )
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`[ERROR] ${q.question_id}: ${msg}`)
      appendFileSync(PROGRESS_PATH, JSON.stringify({ question_id: q.question_id, error: msg }) + '\n', 'utf8')
    }
  }
}

await Promise.all(Array.from({ length: CONC }, () => worker()))

function summarize(rows) {
  const validQa = rows.filter((r) => typeof r.armA.judge === 'boolean' && typeof r.armB.judge === 'boolean')
  const n = rows.length || 1
  const nQa = validQa.length || 1
  const sum = (fn) => rows.reduce((a, r) => a + fn(r), 0)
  let wins = 0
  let losses = 0
  let ties = 0
  for (const r of validQa) {
    if (!r.armA.judge && r.armB.judge) wins += 1
    else if (r.armA.judge && !r.armB.judge) losses += 1
    else ties += 1
  }
  return {
    n: rows.length,
    qaValidN: validQa.length,
    retrieval: {
      armA_any8: Number((sum((r) => r.armA.any8) / n).toFixed(4)),
      armB_any8: Number((sum((r) => r.armB.any8) / n).toFixed(4)),
      armA_all8: Number((sum((r) => r.armA.all8) / n).toFixed(4)),
      armB_all8: Number((sum((r) => r.armB.all8) / n).toFixed(4)),
      armA_mrr: Number((sum((r) => r.armA.mrr) / n).toFixed(4)),
      armB_mrr: Number((sum((r) => r.armB.mrr) / n).toFixed(4)),
    },
    qa: {
      armA_acc: validQa.length === 0 ? null : Number((validQa.filter((r) => r.armA.judge).length / nQa).toFixed(4)),
      armB_acc: validQa.length === 0 ? null : Number((validQa.filter((r) => r.armB.judge).length / nQa).toFixed(4)),
      bWins: wins,
      bLosses: losses,
      ties,
    },
    avgCompiled: {
      facts: Number((sum((r) => r.compiled.factsAdded) / n).toFixed(2)),
      policyRules: Number((sum((r) => r.compiled.policyCount) / n).toFixed(2)),
      timelineEvents: Number((sum((r) => r.compiled.timelineWritten) / n).toFixed(2)),
      worldStates: Number((sum((r) => r.compiled.worldCount) / n).toFixed(2)),
    },
  }
}

const byType = {}
for (const type of TARGET_TYPES) {
  byType[type] = summarize(results.filter((r) => r.question_type === type))
}
const overall = summarize(results)

const summary = {
  protocol: RETRIEVAL_ONLY ? 'per-question-haystack-retrieval-only' : 'per-question-haystack-paired-ab',
  localLlm: LOCAL_LLM,
  apiBase: RETRIEVAL_ONLY ? null : API_BASE,
  embedPolicy: EMBED_POLICY,
  embedModel: embedder?.model ?? null,
  policyMinSim: EMBED_POLICY ? POLICY_MIN_SIM : null,
  worldStateMinSim: EMBED_POLICY ? WORLD_MIN_SIM : null,
  chatModel: RETRIEVAL_ONLY ? null : CHAT_MODEL,
  judgeModel: RETRIEVAL_ONLY ? null : JUDGE_MODEL,
  totalSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
  usage: usageStats,
  overall,
  byType,
}
writeFileSync(SUMMARY_PATH, JSON.stringify(summary, null, 2), 'utf8')

const fmtQa = (s) => (
  s.qaValidN === 0
    ? '    n/a         '
    : `${(s.qa.armA_acc * 100).toFixed(1).padStart(5)}%→${(s.qa.armB_acc * 100).toFixed(1).padStart(5)}%`
)

console.log('\n=== 认知编译器真实模型检索 / QA 破天花板 A/B 汇总 ===')
console.log(
  `口径: ${summary.protocol} (${overall.n} 题), `
  + (RETRIEVAL_ONLY ? `embed=${summary.embedModel ?? 'off'}, ` : `chat=${CHAT_MODEL}, judge=${JUDGE_MODEL}, embed=${summary.embedModel ?? 'off'}, `)
  + `耗时=${summary.totalSec}s`,
)
console.log('题型                        n   Ret any@8 (A→B)     MRR (A→B)        QA Acc (A→B)       B胜/B负/平')
for (const t of TARGET_TYPES) {
  const s = byType[t]
  console.log(
    `${t.padEnd(26)} ${String(s.n).padStart(2)}   `
    + `${(s.retrieval.armA_any8 * 100).toFixed(1).padStart(5)}%→${(s.retrieval.armB_any8 * 100).toFixed(1).padStart(5)}%    `
    + `${s.retrieval.armA_mrr.toFixed(3)}→${s.retrieval.armB_mrr.toFixed(3)}    `
    + `${fmtQa(s)}    `
    + `${s.qa.bWins}/${s.qa.bLosses}/${s.qa.ties}`,
  )
}
console.log(
  `${'加权总计'.padEnd(22)} ${String(overall.n).padStart(2)}   `
  + `${(overall.retrieval.armA_any8 * 100).toFixed(1).padStart(5)}%→${(overall.retrieval.armB_any8 * 100).toFixed(1).padStart(5)}%    `
  + `${overall.retrieval.armA_mrr.toFixed(3)}→${overall.retrieval.armB_mrr.toFixed(3)}    `
  + `${fmtQa(overall)}    `
  + `${overall.qa.bWins}/${overall.qa.bLosses}/${overall.qa.ties}`,
)
console.log(`总结落盘: ${SUMMARY_PATH}`)
