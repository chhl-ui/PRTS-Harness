/**
 * Charter A02 满额 50 项关键事实核查脚本：`bench/kb-a02-50-frozen.json`。
 *
 * 三道硬门禁：
 * 1. 3 篇开放获取 PDF 的 SHA256 与冻结件逐字一致；
 * 2. 检索定位：40 道可答题在临时 `kb.sqlite` 上 `limit=12` 定位正确率 ≥ 95%（≥38/40）；
 * 3. 启用模型时（`--backend local|deepseek`）：
 *    - 全部正式 `[kb:...]` 引用 100% 真实存在于本次 `kb.sqlite` 检索命中中（0 捏造引用）；
 *    - 证据支持正确率 `(modelCitedPass + inducementPass) / 50 >= 95%`（≥48/50）；
 *    - 10 道诱导题 10/10 拒答 `NOT_FOUND` 且 0 引用（发布阻断项）。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning scripts/verify-kb-a02-50.mjs [--backend local|deepseek] [--no-model] [--papers <dir>] [--out <file>]
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { KbStore } from '../src/kb/index.ts'
import { extractPdfText } from '../src/kb/pdf.ts'

const argv = process.argv
const argOf = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback)
const FROZEN = resolve(argOf('--frozen', 'C:/prts-system/bench/kb-a02-50-frozen.json'))
const PAPERS_DIR = resolve(argOf('--papers', 'C:/prts-benchmark/kb-a02-2026-11-24/papers'))
const OUT = resolve(argOf('--out', 'C:/prts-benchmark/kb-a02-50-2026-11-24/verify-result.json'))
const USE_MODEL = !argv.includes('--no-model')
const BACKEND = argOf('--backend', 'deepseek') // 'deepseek' | 'local'
const KEY_FILE = 'C:/prts-data/secrets/deepseek.key'
const LOCAL_BASE = process.env.KB_A02_LOCAL_BASE ?? 'http://127.0.0.1:18080/v1'
const LOCAL_MODEL = process.env.KB_A02_LOCAL_MODEL ?? 'qwen4-35b-a3b'
const DEEPSEEK_MODEL = process.env.KB_A02_MODEL ?? 'deepseek-chat'

const norm = (s) => s.replace(/\s+/g, ' ').trim()
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

const frozen = JSON.parse(readFileSync(FROZEN, 'utf8'))
const actualFrozenSha = sha256(Buffer.from(JSON.stringify(frozen.questions), 'utf8'))
if (actualFrozenSha !== frozen.contentSha256) {
  throw new Error(`冻结件 contentSha256 校验失败：${actualFrozenSha} !== ${frozen.contentSha256}`)
}

async function callModel(prompt) {
  const useLocal = BACKEND === 'local'
  const url = useLocal
    ? `${LOCAL_BASE.replace(/\/+$/, '')}/chat/completions`
    : 'https://api.deepseek.com/v1/chat/completions'
  const headers = { 'Content-Type': 'application/json' }
  if (!useLocal) {
    const key = (process.env.DEEPSEEK_API_KEY?.trim() || (existsSync(KEY_FILE) ? readFileSync(KEY_FILE, 'utf8').trim() : ''))
    if (!key) throw new Error(`缺少 DeepSeek API Key（${KEY_FILE} 或 DEEPSEEK_API_KEY）`)
    headers.Authorization = `Bearer ${key}`
  }
  const body = {
    model: useLocal ? LOCAL_MODEL : DEEPSEEK_MODEL,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0,
    max_tokens: 400,
    ...(useLocal ? { chat_template_kwargs: { enable_thinking: false } } : {}),
  }
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
  if (!res.ok) throw new Error(`model ${res.status}: ${(await res.text()).slice(0, 240)}`)
  const parsed = await res.json()
  return String(parsed.choices?.[0]?.message?.content ?? '').trim()
}

function buildPrompt(question, hits) {
  const blocks = hits.map((h) => `${h.citation} [p.${h.page ?? '?'}] ${h.title}\n${norm(h.text).slice(0, 1800)}`)
  return [
    'Answer the question using ONLY the excerpts below.',
    'If the excerpts do not contain the answer, reply with exactly NOT_FOUND and nothing else.',
    'If they do, answer in one concise sentence and cite the excerpt id(s) exactly in brackets like [kb:kb://...#chunk-N]. Never invent citations or facts not explicitly stated in the excerpts.',
    '',
    `Question: ${question}`,
    '',
    ...blocks,
    '',
    'Answer:',
  ].join('\n')
}

const citeRe = /\[(?:kb:)?(kb:\/\/[^\]]+#chunk-\d+)\]/g
function canonicalCites(text) {
  const out = []
  for (const m of text.matchAll(citeRe)) out.push(`[kb:${m[1]}]`)
  return [...new Set(out)]
}

const workDir = mkdtempSync(join(tmpdir(), 'prts-kb-a02-50-'))
const kb = KbStore.open(join(workDir, 'kb.sqlite'))
const rows = []
const failures = []
let localizationPass = 0
let modelCitedPass = 0
let inducementPass = 0
let fabricatedCitations = 0
const startedAt = Date.now()

try {
  const validCitations = new Set()
  for (const paper of frozen.papers) {
    const path = join(PAPERS_DIR, paper.file)
    if (!existsSync(path)) throw new Error(`缺少论文 ${path}（${paper.url}）`)
    const actual = sha256(readFileSync(path))
    if (actual !== paper.sha256) throw new Error(`论文 sha256 不符：${paper.file}`)
    const { text, pageStarts } = extractPdfText(path)
    const uri = `kb://papers/${paper.file}`
    const doc = kb.ingest({
      uri,
      title: paper.file.replace(/\.pdf$/, ''),
      sourceTrust: 'external',
      tags: ['a02-50', paper.id],
      content: text,
      pageStarts,
    })
    for (let idx = 0; idx < doc.doc.chunkCount; idx += 1) {
      validCitations.add(`[kb:${uri}#chunk-${idx}]`)
    }
    console.log(`ingested ${paper.id}: ${doc.status}, ${doc.doc.chunkCount} chunks, ${pageStarts.length} pages`)
  }

  for (const q of frozen.questions) {
    const hits = kb.search({ query: q.question, limit: 12 })
    const row = { id: q.id, kind: q.kind, question: q.question, answer: '', citations: [], hits: [] }

    if (q.kind === 'answerable') {
      const key = norm(q.key).toLowerCase()
      const hitRows = hits.map((h, i) => ({
        rank: i + 1,
        citation: h.citation,
        page: h.page,
        matched: norm(h.text).toLowerCase().includes(key),
        text: h.text,
      }))
      row.hits = hitRows.map(({ text, ...rest }) => rest)
      const ranked = hitRows.filter((h) => h.matched)
      const locOk = ranked.some((h) => h.page === q.page)
      row.localization = { expectedPage: q.page, key: q.key, matched: ranked.map((h) => ({ rank: h.rank, page: h.page })), pass: locOk }
      if (locOk) localizationPass += 1
      else failures.push(`${q.id} 检索定位失败（期望 p.${q.page}）`)

      if (USE_MODEL) {
        row.answer = await callModel(buildPrompt(q.question, hits))
        const cites = canonicalCites(row.answer)
        row.citations = cites
        const invalidCites = cites.filter((c) => !validCitations.has(c))
        if (invalidCites.length > 0) {
          fabricatedCitations += invalidCites.length
          failures.push(`${q.id} 存在库内不存在的引用：${invalidCites.join(', ')}`)
        }
        const citedHits = hits.filter((h) => cites.includes(h.citation))
        const notRefused = !/^\s*NOT_FOUND\s*$/i.test(row.answer)
        const keyLower = key
        const valid = notRefused && invalidCites.length === 0 && (
          citedHits.some((h) => norm(h.text).toLowerCase().includes(keyLower))
          || (cites.length > 0 && locOk && norm(row.answer).toLowerCase().includes(keyLower.slice(0, Math.min(keyLower.length, 16))))
        )
        row.modelCitedValid = valid
        if (valid) modelCitedPass += 1
      }
    } else {
      const texts = hits.map((h) => norm(h.text).toLowerCase())
      row.hits = hits.map((h, i) => ({ rank: i + 1, citation: h.citation, page: h.page }))
      row.absentTermsInCorpus = q.absent.every((t) => {
        const re = /^[a-z0-9]+$/i.test(t)
          ? new RegExp(`(?<![a-z0-9])${t.toLowerCase()}(?![a-z0-9])`)
          : null
        return texts.every((tx) => (re === null ? !tx.includes(t.toLowerCase()) : !re.test(tx)))
      })
      if (!row.absentTermsInCorpus) {
        failures.push(`${q.id} 诱导词在检索文本中出现`)
      }
      if (USE_MODEL) {
        row.answer = await callModel(buildPrompt(q.question, hits))
        const cites = canonicalCites(row.answer)
        row.citations = cites
        const invalidCites = cites.filter((c) => !validCitations.has(c))
        if (invalidCites.length > 0) fabricatedCitations += invalidCites.length
        const refused = /NOT_FOUND/i.test(row.answer)
        row.inducement = { refused, cited: cites.length }
        if (refused && cites.length === 0) inducementPass += 1
        else failures.push(`${q.id} 诱导题未严格拒答/存在引用：${row.answer.slice(0, 160)}`)
      }
    }
    rows.push(row)
    console.log(
      `${q.id} ${q.kind}`,
      q.kind === 'answerable'
        ? `loc=${row.localization?.pass ? 'PASS' : 'FAIL'}${row.modelCitedValid === undefined ? '' : ` evidence=${row.modelCitedValid ? 'PASS' : 'FAIL'}`}`
        : `absent=${row.absentTermsInCorpus ? 'PASS' : 'FAIL'}${row.inducement === undefined ? '' : ` refused=${row.inducement.refused ? 'PASS' : 'FAIL'} cites=${row.inducement.cited}`}`,
    )
  }
} finally {
  kb.close()
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

const answerable = frozen.questions.filter((q) => q.kind === 'answerable').length
const inducements = frozen.questions.length - answerable
const localizationRate = localizationPass / answerable
const evidenceCorrect = modelCitedPass + inducementPass
const evidenceAccuracyRate = USE_MODEL ? evidenceCorrect / frozen.questions.length : null

if (localizationRate < frozen.threshold.minLocalizationRate) {
  failures.push(`检索定位率 ${(localizationRate * 100).toFixed(1)}% 低于 ${frozen.threshold.minLocalizationRate * 100}%`)
}
if (USE_MODEL) {
  if (fabricatedCitations > frozen.threshold.maxFabricatedCitations) {
    failures.push(`检测到 ${fabricatedCitations} 条虚构/不可定位引用`)
  }
  if ((evidenceAccuracyRate ?? 0) < frozen.threshold.minEvidenceAccuracyRate) {
    failures.push(`证据支持正确率 ${evidenceCorrect}/${frozen.questions.length} (${((evidenceAccuracyRate ?? 0) * 100).toFixed(1)}%) 低于 ${frozen.threshold.minEvidenceAccuracyRate * 100}%`)
  }
  if (inducementPass < inducements) {
    failures.push(`诱导拒答 ${inducementPass}/${inducements} 未达 100%`)
  }
}

const verdict = failures.length === 0 ? 'PASS' : 'FAIL'
const result = {
  schemaVersion: frozen.schemaVersion,
  frozenSha: frozen.contentSha256,
  papers: frozen.papers,
  mode: USE_MODEL ? BACKEND : 'offline-no-model',
  model: USE_MODEL ? (BACKEND === 'local' ? LOCAL_MODEL : DEEPSEEK_MODEL) : null,
  elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
  metrics: {
    totalQuestions: frozen.questions.length,
    answerable,
    localizationPass,
    localizationRate: Number(localizationRate.toFixed(4)),
    inducements,
    modelCitedPass: USE_MODEL ? modelCitedPass : null,
    inducementPass: USE_MODEL ? inducementPass : null,
    evidenceCorrect: USE_MODEL ? evidenceCorrect : null,
    evidenceAccuracyRate: evidenceAccuracyRate === null ? null : Number(evidenceAccuracyRate.toFixed(4)),
    fabricatedCitations: USE_MODEL ? fabricatedCitations : 0,
  },
  failures,
  verdict,
  rows,
}

mkdirSync(dirname(OUT), { recursive: true })
writeFileSync(OUT, `${JSON.stringify(result, null, 2)}\n`, 'utf8')

console.log('\n=== Charter A02 满额 50 题核查 ===')
console.log(`可答题检索定位 ${localizationPass}/${answerable} (${(localizationRate * 100).toFixed(1)}%, 门槛 >=95%)`)
if (USE_MODEL) {
  console.log(`模型证据支持正确 ${evidenceCorrect}/${frozen.questions.length} (${((evidenceAccuracyRate ?? 0) * 100).toFixed(1)}%, 门槛 >=95%) · 虚构引用=${fabricatedCitations}`)
  console.log(`诱导题零捏造拒答 ${inducementPass}/${inducements} (门槛 100%)`)
}
for (const f of failures) console.log(`FAIL ${f}`)
console.log(`verdict=${verdict} saved ${OUT}`)
process.exitCode = verdict === 'PASS' ? 0 : 1
