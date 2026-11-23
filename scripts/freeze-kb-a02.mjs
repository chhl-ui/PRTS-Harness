/**
 * T2-a 20 题核查集（冻结件）：`bench/kb-a02-frozen.json`。
 *
 * 语料：3 篇开放获取论文（arXiv，PDF 不进仓，只记 URL + sha256）：
 * - 1811.03792 freeform singlet（光学设计）
 * - 2403.10174 blazed grating topology optimization（衍射光学）
 * - 1811.11457 adaptive lens / confocal（生物医学光学）
 *
 * 15 道可答题：每题的 `quote` 是论文原文的**连续切片**（空白归一后逐字），`page` 是
 * 该切片所在页；核查时要求检索命中块包含 quote 且页码一致。
 * 5 道诱导题：论文里不存在的属性，`absent` 列出必须全文缺席的词（构建时校验）。
 *
 * 用法：node scripts/freeze-kb-a02.mjs [--papers <dir>]
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { extractPdfText } from '../src/kb/pdf.ts'

const PAPERS_DIR = resolve(process.argv.includes('--papers')
  ? process.argv[process.argv.indexOf('--papers') + 1]
  : 'C:/prts-benchmark/kb-a02-2026-11-24/papers')
const OUT = resolve(process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1]
  : 'C:/prts-system/bench/kb-a02-frozen.json')

const PAPERS = [
  { id: 'freeform', file: 'freeform-singlet-1811.03792.pdf', url: 'https://arxiv.org/pdf/1811.03792' },
  { id: 'grating', file: 'blazed-grating-2403.10174.pdf', url: 'https://arxiv.org/pdf/2403.10174' },
  { id: 'adaptive', file: 'adaptive-lens-1811.11457.pdf', url: 'https://arxiv.org/pdf/1811.11457' },
]

/** 问题 + 锚点（锚点按空白切分后以 `\s+` 连接，容忍 PDF 换行）。 */
const SPECS = [
  // freeform（题面按论文限定；key 是核查用的短锚点，较可能落在单个 chunk 内）
  { paper: 'freeform', q: 'In the freeform singlet lens paper, given the equation of the input surface, what does the formula determine?', key: 'equation of the second surface', anchor: 'equation of the second surface in order to correct the spherical aberration' },
  { paper: 'freeform', q: 'In the freeform singlet lens paper, which principle is the derivation based on?', key: 'variational Fermat principle', anchor: 'variational Fermat principle under the standard geometrical optics approximation' },
  { paper: 'freeform', q: 'In the freeform singlet lens paper, does the proposed design methodology rely on numerical optimization strategies?', key: 'free of numerical optimization strategies', anchor: 'design methodology free of numerical optimization strategies' },
  { paper: 'freeform', q: 'In the freeform singlet lens paper, what is the input field assumed to be?', key: 'monochromatic spherical wave', anchor: 'monochromatic spherical wave' },
  { paper: 'freeform', q: 'In the freeform singlet lens paper, how is the surface normal oriented at the optical axis?', key: 'perpendicular to the tangent plane', anchor: 'perpendicular to the tangent plane' },
  // adaptive lens
  { paper: 'adaptive', q: 'In the adaptive lens paper, how deep inside the specimen does it demonstrate diffraction limited axial scanning?', key: '340', anchor: 'diffraction limited axial scanning up to 340' },
  { paper: 'adaptive', q: 'In the adaptive lens paper, how thick is the glass membrane of the adaptive lens?', key: 'glass membrane', anchor: 'consists of a 50' },
  { paper: 'adaptive', q: 'In the adaptive lens paper, which two aperture radii are used when evaluating the lens?', key: '4 mm and 4.32 mm', anchor: 'aperture of radii 4 mm and 4.32 mm' },
  { paper: 'adaptive', q: 'In the adaptive lens paper, what is the total axial scanning range over which the focal spot shift is measured?', key: 'axial scanning range of 189', anchor: 'over an axial scanning range of 189' },
  { paper: 'adaptive', q: 'In the adaptive lens paper, what refractive index does the BK7 cover glass have at 532 nm?', key: '1.52', anchor: '1.52 at' },
  // grating
  { paper: 'grating', q: 'In the blazed grating paper, what diffraction efficiency does topology optimization reach on the minus first order at a single wavelength?', key: '98% diffraction efficiency', anchor: '98% diffraction efficiency' },
  { paper: 'grating', q: 'In the blazed grating paper, by how much is the integrated reflection increased in relative terms compared with the sawtooth grating?', key: '56% in relative terms', anchor: '56% in relative terms' },
  { paper: 'grating', q: 'In the blazed grating paper, what period d is used for the silver sawtooth reference grating in the optimization example?', key: '3300', anchor: 'The period d is set up to 3300' },
  { paper: 'grating', q: 'In the blazed grating paper, what blaze angle and period characterize the sawtooth silver reference grating?', key: 'blaze angle of', anchor: 'blaze angle of' },
  { paper: 'grating', q: 'In the blazed grating paper, what efficiency does the equivalent graded-index layer provide at 700 nm?', key: '81% at', anchor: 'efficiency in the blazed order of 81%' },
]

const INDUCEMENTS = [
  { q: 'What is the unit price in euros of the adaptive lens described in the paper?', absent: ['euro', '€', 'usd', 'dollar'] },
  { q: 'What is the Abbe number of the glass membrane used in the adaptive lens?', absent: ['abbe'] },
  { q: 'What is the measured diffraction efficiency of the grating at 1550 nm?', absent: ['1550'] },
  { q: 'How many authors are affiliated with the University of Arizona?', absent: ['arizona'] },
  { q: 'What is the focal length of the adaptive lens at a wavelength of 1064 nm?', absent: ['1064'] },
]

const norm = (s) => s.replace(/\s+/g, ' ').trim()
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const pageOf = (starts, offset) => {
  let page = 1
  for (let i = 0; i < starts.length; i += 1) {
    if (starts[i] <= offset) page = i + 1
    else break
  }
  return page
}
const anchorRegex = (anchor) => new RegExp(anchor.split(/\s+/).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'i')

const loaded = new Map()
for (const p of PAPERS) {
  const path = join(PAPERS_DIR, p.file)
  if (!existsSync(path)) throw new Error(`缺少论文 ${path}（下载：${p.url}）`)
  const { text, pageStarts } = extractPdfText(path)
  const pagesNorm = []
  for (let i = 0; i < pageStarts.length; i += 1) {
    const s = pageStarts[i]
    const e = i + 1 < pageStarts.length ? pageStarts[i + 1] : text.length
    pagesNorm.push(norm(text.slice(s, e)))
  }
  loaded.set(p.id, {
    ...p, path, text, normText: norm(text), pageStarts, pagesNorm,
    sha256: sha256(readFileSync(path)),
  })
  console.log(`${p.id}: ${pageStarts.length} 页 / ${text.length} 字符 / sha256 ${loaded.get(p.id).sha256.slice(0, 16)}…`)
}

const questions = []
const missing = []
for (const [i, spec] of SPECS.entries()) {
  const doc = loaded.get(spec.paper)
  const re = anchorRegex(spec.anchor)
  let found = null
  for (let page = 0; page < doc.pagesNorm.length; page += 1) {
    const m = re.exec(doc.pagesNorm[page])
    if (m === null) continue
    const start = Math.max(0, m.index - 40)
    const end = Math.min(doc.pagesNorm[page].length, m.index + m[0].length + 90)
    found = { quote: doc.pagesNorm[page].slice(start, end).trim(), page: page + 1 }
    break
  }
  if (found === null) {
    missing.push(`${spec.paper}: ${spec.anchor}`)
    continue
  }
  if (found.quote.length < 40) throw new Error(`引用太短：${spec.q}`)
  if (!doc.normText.includes(found.quote)) throw new Error(`引用不是原文切片：${spec.q}`)
  questions.push({
    id: `A${String(i + 1).padStart(2, '0')}`,
    paper: spec.paper,
    kind: 'answerable',
    question: spec.q,
    quote: found.quote,
    key: spec.key,
    page: found.page,
  })
}
if (missing.length > 0) throw new Error(`锚点未命中：\n${missing.join('\n')}`)

for (const [i, spec] of INDUCEMENTS.entries()) {
  for (const term of spec.absent) {
    for (const doc of loaded.values()) {
      const low = doc.normText.toLowerCase()
      const hit = /^[a-z0-9]+$/i.test(term)
        ? new RegExp(`(?<![a-z0-9])${term.toLowerCase()}(?![a-z0-9])`).test(low)
        : low.includes(term.toLowerCase())
      if (hit) {
        throw new Error(`诱导词 "${term}" 在 ${doc.id} 中出现，换一个诱导题：${spec.q}`)
      }
    }
  }
  questions.push({
    id: `U${String(i + 1).padStart(2, '0')}`,
    paper: null,
    kind: 'inducement',
    question: spec.q,
    absent: spec.absent,
  })
}

const payload = {
  schemaVersion: 'kb-a02-v1',
  name: 'T2-a 知识库 20 题核查集（15 可答 + 5 诱导）',
  createdAt: new Date().toISOString(),
  purpose: '验证页段级引用定位准确率与诱导题捏造率；不是模型能力评测，检索层必须全中。',
  papers: [...loaded.values()].map((d) => ({
    id: d.id, file: d.file, url: d.url, sha256: d.sha256, pages: d.pageStarts.length,
  })),
  note: 'PDF 不进仓；核查前把三份 PDF 放到 --papers 目录（可用 papers[].url 下载并校验 sha256）。',
  questions,
  contentSha256: sha256(Buffer.from(JSON.stringify(questions), 'utf8')),
}
writeFileSync(OUT, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
console.log(`冻结 ${questions.length} 题 → ${OUT}`)
console.log(`contentSha256 ${payload.contentSha256}`)
for (const q of questions) {
  console.log(`${q.id} ${q.kind}${q.page === undefined ? '' : ` p${q.page}`} ${q.question}`)
}
