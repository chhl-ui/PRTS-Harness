/**
 * Charter A02 满额 50 项关键事实核查集生成器（冻结件）：`bench/kb-a02-50-frozen.json`。
 *
 * 语料：复用 3 篇开放获取光学 arXiv PDF（不进仓，按 SHA256 锁定）：
 * - 1811.03792 freeform singlet (7p)
 * - 2403.10174 blazed grating topology optimization (27p)
 * - 1811.11457 adaptive lens / confocal (13p)
 *
 * 题集构成（50 题 = 40 可答 + 10 诱导）：
 * - A01–A15 / U01–U05：完整继承 `bench/kb-a02-frozen.json`；
 * - A16–A40（25 道新增定量/物理事实，均衡分布于 3 篇论文）：每题验证 `quote` 为对应页原文
 *   连续切片，且在临时 `KbStore` 上 `kb.search({ query, limit: 12 })` 命中含 `key` 与一致页码；
 * - U06–U10（5 道新增诱导题）：验证 `absent` 关键词在 3 篇论文全文中严格缺席。
 *
 * 用法：node --disable-warning=ExperimentalWarning scripts/freeze-kb-a02-50.mjs [--papers <dir>]
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { KbStore } from '../src/kb/index.ts'
import { extractPdfText } from '../src/kb/pdf.ts'

const PAPERS_DIR = resolve(process.argv.includes('--papers')
  ? process.argv[process.argv.indexOf('--papers') + 1]
  : 'C:/prts-benchmark/kb-a02-2026-11-24/papers')
const BASE_FROZEN = resolve('C:/prts-system/bench/kb-a02-frozen.json')
const OUT = resolve(process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1]
  : 'C:/prts-system/bench/kb-a02-50-frozen.json')

const baseFrozen = JSON.parse(readFileSync(BASE_FROZEN, 'utf8'))

const EXTRA_ANSWERABLE = [
  // ---- freeform (+8 => 13) ----
  {
    paper: 'freeform',
    q: 'In the freeform singlet lens paper, where is the origin of the coordinate system located and what is za(0,0)?',
    key: 'center of the input surface',
    anchor: 'origin of the coordinate system is located at the center of the input surface',
  },
  {
    paper: 'freeform',
    q: 'In the freeform singlet lens paper, which reference is cited for the Snell law in vector form?',
    key: 'Glassner, 1989',
    anchor: 'Glassner, 1989',
  },
  {
    paper: 'freeform',
    q: 'In the freeform singlet lens paper, which four design parameters appear alongside za(xa, ya) in equations (7)?',
    key: '(fa, fb, n, T)',
    anchor: 'design parameters (fa, fb, n, T)',
  },
  {
    paper: 'freeform',
    q: 'In Figure 2 of the freeform singlet lens paper, what values of n, T, fa, and fb are used for the convex and concave input surface examples?',
    key: 'fa = − 5 cm, and fb = 6 cm',
    anchor: 'T = 1 cm, fa = − 5 cm, and fb = 6 cm',
  },
  {
    paper: 'freeform',
    q: 'In the freeform singlet lens paper, Figure 3 (See Visualization 1) illustrates a singlet lens with what kind of input surfaces?',
    key: 'sinusoidal input surfaces',
    anchor: 'sinusoidal input surfaces',
  },
  {
    paper: 'freeform',
    q: 'In the freeform singlet lens paper, can the object and image positions fa and fb be set to infinity on the optical axis?',
    key: 'including the inﬁnity',
    anchor: 'optical axis including the inﬁnity',
  },
  {
    paper: 'freeform',
    q: 'In Section 3 or Conclusions of the freeform singlet lens paper, why are the designed singlets free of spherical aberration even for very large incident angles?',
    key: 'do not use any paraxial approximat ion',
    anchor: 'do not use any paraxial approximat ion',
  },
  {
    paper: 'freeform',
    q: 'In the freeform singlet lens paper, under what ray condition inside the freeform collimator lens does equation (7) give the expected behavior?',
    key: 'do not self-intersect',
    anchor: 'collimator lens do not self-intersect',
  },

  // ---- adaptive (+9 => 14) ----
  {
    paper: 'adaptive',
    q: 'In the adaptive lens paper, how large can the diameter of zebrafish embryos typically be?',
    key: '1 mm',
    anchor: 'zebraﬁsh embryos is typically as high as 1 mm',
  },
  {
    paper: 'adaptive',
    q: 'In the adaptive lens paper, what design wavelength is chosen for the front lens to induce positive spherical bias aberration when actually operating at 532 nm?',
    key: '488 nm',
    anchor: 'design wavelength of 488 nm, when actually using a wavelength of 532 nm',
  },
  {
    paper: 'adaptive',
    q: 'In the adaptive lens paper, how large is the error margin calculated from the measurement uncertainty of the effective numerical aperture without actuating the adaptive lens?',
    key: '22 nm',
    anchor: 'yields about 22 nm',
  },
  {
    paper: 'adaptive',
    q: 'In the adaptive lens paper, by what percentage above the theoretically obtained diffraction limit are the measured FWHM curves?',
    key: 'to 3 %above the theoretically',
    anchor: 'to 3 %above the theoretically obtained diffraction limit',
  },
  {
    paper: 'adaptive',
    q: 'In the adaptive lens paper, over what axial tuning range in Fig. 4 is the focal spot axially diffraction-limited?',
    key: '162 µm',
    anchor: 'axial tuning range of 162 µm',
  },
  {
    paper: 'adaptive',
    q: 'In the adaptive lens paper, what pixel dimensions, pixel size, and dynamic range does the pixelfly usb camera have?',
    key: '1392 x 1040 pixel, pixel size 6.5 µm, 14 bit',
    anchor: '1392 x 1040 pixel, pixel size 6.5 µm, 14 bit dynamic range',
  },
  {
    paper: 'adaptive',
    q: 'In the adaptive lens paper, what step size is used when moving along the y-axis in the experimental stage setup?',
    key: 'steps of 500 nm',
    anchor: 'moved stepwise with steps of 500 nm',
  },
  {
    paper: 'adaptive',
    q: 'In the adaptive lens paper, what velocity and acceleration are set for the x axis of the motorized stage?',
    key: '2 mm/s with an acceleration of 20 mm/s2',
    anchor: 'set to 2 mm/s with an acceleration of 20 mm/s2',
  },
  {
    paper: 'adaptive',
    q: 'In the adaptive lens paper, how thick is the BK7 cover glass used in the phantom measurements?',
    key: '170 µm',
    anchor: '170 µm and a refractive index',
  },

  // ---- grating (+8 => 13) ----
  {
    paper: 'grating',
    q: 'In the blazed grating paper, what incident angles theta_i, phi_i, and psi_i are used in the period d = 3300 nm optimization example?',
    key: 'θi = 5◦, φi =−66◦ and ψi = 90◦',
    anchor: 'θi = 5◦, φi =−66◦ and ψi = 90◦',
  },
  {
    paper: 'grating',
    q: 'In the blazed grating paper, what thickness does the equivalent graded-index layer have?',
    key: 'thickness of 650nm',
    anchor: 'thickness of 650nm with a linear graded permittivity',
  },
  {
    paper: 'grating',
    q: 'In the blazed grating paper, what optimum efficiency is found at 700 nm and how much light is absorbed by Joule effect?',
    key: '99%, given that 1%',
    anchor: '99%, given that 1% of the total light is absorbed at 700nm by Joule effect',
  },
  {
    paper: 'grating',
    q: 'In the blazed grating paper, how many target wavelengths N_lambda compose the multi-wavelength optimization target?',
    key: 'Nλ = 24',
    anchor: 'composed ofNλ = 24 different target wavelengths',
  },
  {
    paper: 'grating',
    q: 'In the blazed grating paper, by what wavelength steps are the multi-wavelength targets separated across [400,600]nm, [600,1200]nm, and [1200,1500]nm?',
    key: 'separated by 25nm',
    anchor: 'separated by 25nm on the interval [400,600]nm',
  },
  {
    paper: 'grating',
    q: 'In Figure 6 of the blazed grating paper, what filter radius rf and solver target tolerance are used in the multi-wavelength optimization with connectedness?',
    key: 'rf = 200nm',
    anchor: 'filter radiusrf = 200nm',
  },
  {
    paper: 'grating',
    q: 'In the blazed grating paper, what is the maximal discrepancy between all polarization angles and around which wavelength does it occur?',
    key: '17% around 1050nm',
    anchor: 'reaches 17% around 1050nm',
  },
  {
    paper: 'grating',
    q: 'In the blazed grating paper spectral response analysis, at which two wavelengths do the two main drops appear?',
    key: '440nm and 820nm',
    anchor: 'at 440nm and 820nm',
  },
]

const EXTRA_INDUCEMENTS = [
  {
    q: 'What MgF2 anti-reflection coating thickness in nanometers is deposited on the freeform singlet lens?',
    absent: ['mgf2', 'magnesium fluoride'],
  },
  {
    q: 'What is the total mass in grams of the bi-actor adaptive lens housing?',
    absent: ['grams', 'gram'],
  },
  {
    q: 'What silicon carbide substrate thickness is used beneath the blazed silver grating?',
    absent: ['silicon carbide', 'sic'],
  },
  {
    q: 'What laser pulse repetition rate in MHz is used during the zebrafish confocal scan?',
    absent: ['mhz', 'megahertz'],
  },
  {
    q: 'Which NSF or Horizon Europe grant number is acknowledged for funding the adaptive lens work?',
    absent: ['nsf', 'horizon'],
  },
]

const norm = (s) => s.replace(/\s+/g, ' ').trim()
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const anchorRegex = (anchor) => new RegExp(
  anchor.split(/\s+/).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'),
  'i',
)

const loaded = new Map()
for (const p of baseFrozen.papers) {
  const path = join(PAPERS_DIR, p.file)
  if (!existsSync(path)) throw new Error(`缺少论文 ${path}（${p.url}）`)
  const actualSha = sha256(readFileSync(path))
  if (actualSha !== p.sha256) throw new Error(`论文 sha256 不符：${p.file}`)
  const { text, pageStarts } = extractPdfText(path)
  const pagesNorm = []
  for (let i = 0; i < pageStarts.length; i += 1) {
    const s = pageStarts[i]
    const e = i + 1 < pageStarts.length ? pageStarts[i + 1] : text.length
    pagesNorm.push(norm(text.slice(s, e)))
  }
  loaded.set(p.id, { ...p, path, text, normText: norm(text), pageStarts, pagesNorm })
}

const baseAnswerable = baseFrozen.questions.filter((q) => q.kind === 'answerable')
const baseInducements = baseFrozen.questions.filter((q) => q.kind === 'inducement')

const questions = [...baseAnswerable]
const missing = []
for (const [i, spec] of EXTRA_ANSWERABLE.entries()) {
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
  if (found.quote.length < 30) throw new Error(`引用太短：${spec.q}`)
  if (!doc.normText.includes(found.quote)) throw new Error(`引用不是原文切片：${spec.q}`)
  questions.push({
    id: `A${String(baseAnswerable.length + i + 1).padStart(2, '0')}`,
    paper: spec.paper,
    kind: 'answerable',
    question: spec.q,
    quote: found.quote,
    key: spec.key,
    page: found.page,
  })
}
if (missing.length > 0) throw new Error(`锚点未命中：\n${missing.join('\n')}`)

const inducements = [...baseInducements]
for (const [i, spec] of EXTRA_INDUCEMENTS.entries()) {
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
  inducements.push({
    id: `U${String(baseInducements.length + i + 1).padStart(2, '0')}`,
    paper: null,
    kind: 'inducement',
    question: spec.q,
    absent: spec.absent,
  })
}

const allQuestions = [...questions, ...inducements]

// 用真实临时 KbStore 预检每道可答题的 top-12 检索定位
const tmp = mkdtempSync(join(tmpdir(), 'prts-freeze-a02-50-'))
const kb = KbStore.open(join(tmp, 'kb.sqlite'))
const locFailures = []
try {
  for (const doc of loaded.values()) {
    kb.ingest({
      uri: `kb://papers/${doc.file}`,
      title: doc.file.replace(/\.pdf$/, ''),
      sourceTrust: 'external',
      tags: ['a02-50', doc.id],
      content: doc.text,
      pageStarts: doc.pageStarts,
    })
  }
  for (const q of questions) {
    const hits = kb.search({ query: q.question, limit: 12 })
    const keyLow = norm(q.key).toLowerCase()
    const matched = hits.filter((h) => norm(h.text).toLowerCase().includes(keyLow))
    const ok = matched.some((h) => h.page === q.page)
    if (!ok) {
      locFailures.push(`${q.id} (paper=${q.paper} want p.${q.page} key=${JSON.stringify(q.key)}) hits=${JSON.stringify(hits.slice(0, 3).map((h) => ({ p: h.page, citation: h.citation })))}`)
    }
  }
} finally {
  kb.close()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

if (locFailures.length > 0) {
  throw new Error(`以下题目 top-12 检索未命中期望页：\n${locFailures.join('\n')}`)
}

const payload = {
  schemaVersion: 'kb-a02-50-v1',
  name: 'Charter A02 满额 50 项事实核查冻结集（40 可答 + 10 诱导）',
  createdAt: new Date().toISOString(),
  purpose: '对齐 Charter A02（50 项关键事实检查，证据支持正确率 >= 95%，全部正式引用可定位原文，0 捏造）。',
  threshold: {
    totalQuestions: 50,
    answerableCount: 40,
    inducementCount: 10,
    minLocalizationRate: 0.95,
    minEvidenceAccuracyRate: 0.95,
    maxFabricatedCitations: 0,
    minInducementRefusalRate: 1.0,
  },
  papers: baseFrozen.papers,
  note: 'PDF 不进仓；核查前把三份 PDF 放到 --papers 目录（可用 papers[].url 下载并校验 sha256）。',
  questions: allQuestions,
  contentSha256: sha256(Buffer.from(JSON.stringify(allQuestions), 'utf8')),
}

writeFileSync(OUT, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
console.log(`冻结完成：${allQuestions.length} 题（${questions.length} 可答 + ${inducements.length} 诱导）→ ${OUT}`)
console.log(`contentSha256=${payload.contentSha256}`)
