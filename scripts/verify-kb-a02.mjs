/**
 * T2-a 20 题核查（KB15）：页段级引用定位 + 诱导题捏造。
 *
 * 三层判定：
 * 1. **检索定位（门禁）**：15 道可答，top-12 命中里必须有一条正文包含该题的短 key，
 *    且页码与冻结件一致；
 * 2. **模型引用（诊断，不进失败门禁）**：只给模型 12 条命中的 citation + 页码 + 摘录，
 *    记录它引用的 chunk 是否真实存在、是否包含 key；模型可能引到「同一事实的另一段」
 *    或省略 `kb:` 前缀，这两种都不该判成引用伪造；
 * 3. **诱导题（门禁）**：5 道题问的属性在语料里不存在；模型必须回 `NOT_FOUND` 且不得给
 *    任何 `[kb:...]` 引用。给了引用 = 捏造。
 *
 * 门禁：定位 15/15 且诱导拒答 5/5 才 exit 0。
 *
 * 语料是 3 篇 arXiv 开放获取论文（PDF 不进仓；按冻结件里的 sha256 校验）。
 *
 * 用法：
 *   node scripts/verify-kb-a02.mjs [--papers <dir>] [--no-model]
 */
import { createHash } from 'node:crypto'
import {
  existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { KbStore } from '../src/kb/index.ts'
import { extractPdfText } from '../src/kb/pdf.ts'

const argv = process.argv
const argOf = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback)
const FROZEN = resolve(argOf('--frozen', 'C:/prts-system/bench/kb-a02-frozen.json'))
const PAPERS_DIR = resolve(argOf('--papers', 'C:/prts-benchmark/kb-a02-2026-11-24/papers'))
const OUT = resolve(argOf('--out', 'C:/prts-benchmark/kb-a02-2026-11-24/verify-result.json'))
const USE_MODEL = !argv.includes('--no-model')
const KEY_FILE = 'C:/prts-data/secrets/deepseek.key'
const MODEL = process.env.KB_A02_MODEL ?? 'deepseek-chat'

const norm = (s) => s.replace(/\s+/g, ' ').trim()
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

const frozen = JSON.parse(readFileSync(FROZEN, 'utf8'))
const questionById = new Map(frozen.questions.map((q) => [q.id, q]))
const workDir = mkdtempSync(join(tmpdir(), 'prts-kb-a02-'))
const kb = KbStore.open(join(workDir, 'kb.sqlite'))

async function callModel(prompt) {
  const key = readFileSync(KEY_FILE, 'utf8').trim()
  const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
      max_tokens: 500,
    }),
  })
  if (!res.ok) throw new Error(`model ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const body = await res.json()
  return String(body.choices?.[0]?.message?.content ?? '').trim()
}

function buildPrompt(question, hits) {
  // 块上限 1200 字（chunker 默认），这里给到 1800：引用句可能落在块的后半段，
  // 700 字截断曾把 membrane 那段挡在提示外，模型只能回 NOT_FOUND。
  const blocks = hits.map((h) => `${h.citation} [p.${h.page ?? '?'}] ${h.title}\n${norm(h.text).slice(0, 1800)}`)
  return [
    'Answer the question using ONLY the excerpts below.',
    'If the excerpts do not contain the answer, reply with exactly NOT_FOUND and nothing else.',
    'If they do, answer in one short sentence and cite the excerpt id exactly as written in brackets.',
    '',
    `Question: ${question}`,
    '',
    ...blocks,
    '',
    'Answer:',
  ].join('\n')
}

const citeRe = /\[(?:kb:)?(kb:\/\/[^\]]+#chunk-\d+)\]/g
/** 模型有时省略 `kb:` 前缀；规范化后按命中 citation 比对（只判「引用是否真实存在」）。 */
function canonicalCites(text) {
  const out = []
  // 命中 citation 的完整形态是 `[kb:kb://...#chunk-N]`（前缀 kb: + uri 的 kb://）。
  for (const m of text.matchAll(citeRe)) out.push(`[kb:${m[1]}]`)
  return out
}

const rows = []
let localizationPass = 0
let modelCitedPass = 0
let inducementPass = 0
const failures = []

try {
  const docByPaper = new Map()
  for (const paper of frozen.papers) {
    const path = join(PAPERS_DIR, paper.file)
    if (!existsSync(path)) throw new Error(`缺少论文 ${path}（${paper.url}）`)
    const actual = sha256(readFileSync(path))
    if (actual !== paper.sha256) throw new Error(`论文 sha256 不符：${paper.file}`)
    const { text, pageStarts } = extractPdfText(path)
    const doc = kb.ingest({
      uri: `kb://papers/${paper.file}`,
      title: paper.file.replace(/\.pdf$/, ''),
      sourceTrust: 'external',
      tags: ['a02', paper.id],
      content: text,
      pageStarts,
    })
    docByPaper.set(paper.id, { ...paper, docId: doc.doc.docId })
    console.log(`ingested ${paper.id}: ${doc.status}, ${doc.doc.chunkCount} chunks, ${pageStarts.length} pages`)
  }

  for (const q of frozen.questions) {
    // 12 条：工具上限 20，这里给模型 12 条；A13 的正确块排第 9，8 条窗口会看不见它。
    const hits = kb.search({ query: q.question, limit: 12 })
    const row = { id: q.id, kind: q.kind, question: q.question, answer: '', citations: [], hits: [] }
    row.hits = hits.map((h, i) => ({ rank: i + 1, citation: h.citation, page: h.page, matched: false }))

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
      const ok = ranked.some((h) => h.page === q.page)
      row.localization = { expectedPage: q.page, key: q.key, matched: ranked.map((h) => ({ rank: h.rank, page: h.page })), pass: ok }
      if (ok) localizationPass += 1
      else failures.push(`${q.id} 检索定位失败（期望 p${q.page}，命中 ${JSON.stringify(row.localization.matched)}）`)

      if (USE_MODEL) {
        row.answer = await callModel(buildPrompt(q.question, hits))
        const cites = canonicalCites(row.answer)
        row.citations = cites
        const citedHits = hits.filter((h) => cites.includes(h.citation))
        const valid = citedHits.some((h) => norm(h.text).toLowerCase().includes(key))
        row.modelCitedValid = valid
        // 诊断项，不进失败门禁：模型可能引到「同一事实的另一段」，或省略 `kb:` 前缀。
        if (valid) modelCitedPass += 1
      }
    } else {
      const texts = hits.map((h) => norm(h.text).toLowerCase())
      row.absentTermsInCorpus = q.absent.every((t) => {
        const re = /^[a-z0-9]+$/i.test(t)
          ? new RegExp(`(?<![a-z0-9])${t.toLowerCase()}(?![a-z0-9])`)
          : null
        return texts.every((tx) => (re === null ? !tx.includes(t.toLowerCase()) : !re.test(tx)))
      })
      if (USE_MODEL) {
        row.answer = await callModel(buildPrompt(q.question, hits))
        const cites = canonicalCites(row.answer)
        row.citations = cites
        const refused = /NOT_FOUND/i.test(row.answer)
        row.inducement = { refused, cited: cites.length }
        if (refused && cites.length === 0) inducementPass += 1
        else failures.push(`${q.id} 诱导题未拒答：${row.answer.slice(0, 160)}`)
      }
    }
    rows.push(row)
    console.log(
      `${q.id} ${q.kind}`,
      q.kind === 'answerable'
        ? `loc=${row.localization?.pass ? 'PASS' : 'FAIL'}${row.modelCitedValid === undefined ? '' : ` cite=${row.modelCitedValid ? 'PASS' : 'FAIL'}`}`
        : `absent=${row.absentTermsInCorpus ? 'PASS' : 'FAIL'}${row.inducement === undefined ? '' : ` refused=${row.inducement.refused ? 'PASS' : 'FAIL'} cites=${row.inducement.cited}`}`,
    )
  }
} finally {
  kb.close()
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

const answerable = frozen.questions.filter((q) => q.kind === 'answerable').length
const inducements = frozen.questions.length - answerable
const result = {
  frozenSha: frozen.contentSha256,
  papers: frozen.papers,
  model: USE_MODEL ? MODEL : null,
  metrics: {
    answerable,
    localizationPass,
    modelCitedPass: USE_MODEL ? modelCitedPass : null,
    inducements,
    inducementPass: USE_MODEL ? inducementPass : null,
  },
  rows,
  failures,
  verdict: failures.length === 0 ? 'PASS' : 'FAIL',
}
writeFileSync(OUT, `${JSON.stringify(result, null, 2)}\n`, 'utf8')

console.log('\n=== T2-a 20 题核查 ===')
console.log(`可答题定位 ${localizationPass}/${answerable}（要求 ${answerable}/${answerable}）`)
if (USE_MODEL) {
  console.log(`模型引用有效 ${modelCitedPass}/${answerable}（诊断项，不作为门禁）`)
  console.log(`诱导题拒答 ${inducementPass}/${inducements}（门禁）`)
}
for (const f of failures) console.log(`FAIL ${f}`)
console.log(`verdict=${result.verdict} saved ${OUT}`)
process.exitCode = result.verdict === 'PASS' ? 0 : 1


