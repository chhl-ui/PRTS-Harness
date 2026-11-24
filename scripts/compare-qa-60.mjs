/**
 * qa-60 配对比较（T1-a 门禁）：同题集、同口径两次跑分的 McNemar 检验。
 *
 * 读两个 RUN_DIR 的 progress.jsonl（题目/命中）与 eval-results（判分标签），
 * 统计「只 A 对 / 只 B 对」的 discordant pairs，给出净胜与精确二项检验 p 值。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning scripts/compare-qa-60.mjs \
 *     --a C:/prts-benchmark/qa-60-baseline-2026-11-23 \
 *     --b C:/prts-benchmark/qa60-cards-run-2026-11-24
 *
 * 判据（PLAN-10 T1-a）：B 相对 A 净胜 ≥6 题且 A 独赢 ≤1 题。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const argv = process.argv
const argOf = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback)
const A = resolve(argOf('--a', ''))
const B = resolve(argOf('--b', ''))
if (!A || !B) {
  console.error('用法：node scripts/compare-qa-60.mjs --a <runA> --b <runB>')
  process.exit(2)
}

function loadRun(dir) {
  const progress = join(dir, 'progress.jsonl')
  if (!existsSync(progress)) throw new Error(`缺 progress.jsonl：${dir}`)
  const rows = readFileSync(progress, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
  let evalFile = null
  for (const name of readdirSync(dir)) if (name.includes('.eval-results-')) evalFile = join(dir, name)
  if (evalFile === null) throw new Error(`缺 eval-results：${dir}`)
  const labels = new Map()
  for (const line of readFileSync(evalFile, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    const e = JSON.parse(line)
    labels.set(e.question_id, e.autoeval_label?.label ?? null)
  }
  return { rows, labels, evalFile }
}

const runA = loadRun(A)
const runB = loadRun(B)
const qids = runA.rows.map((r) => r.qid).filter((q) => runB.labels.has(q))
if (runB.rows.length !== runA.rows.length) {
  console.warn(`题数不同：A=${runA.rows.length} B=${runB.rows.length}`)
}

let bothCorrect = 0
let onlyA = 0
let onlyB = 0
let bothWrong = 0
let invalid = 0
const pairs = []
for (const qid of qids) {
  const la = runA.labels.get(qid)
  const lb = runB.labels.get(qid)
  if (la === null || lb === null || la === undefined || lb === undefined) { invalid += 1; continue }
  if (la && lb) bothCorrect += 1
  else if (la && !lb) onlyA += 1
  else if (!la && lb) onlyB += 1
  else bothWrong += 1
  pairs.push({ qid, a: la, b: lb })
}

function binomTwoSided(k, n, p = 0.5) {
  if (n === 0) return 1
  const logC = (n, kk) => {
    let s = 0
    for (let i = 1; i <= kk; i += 1) s += Math.log(n - kk + i) - Math.log(i)
    return s
  }
  let tail = 0
  const kk = Math.min(k, n - k)
  for (let i = 0; i <= kk; i += 1) tail += Math.exp(logC(n, i) + n * Math.log(p) + (n - i) * Math.log(1 - p))
  return Math.min(1, 2 * tail)
}

const discordant = onlyA + onlyB
const p = binomTwoSided(onlyB, discordant)
const result = {
  a: A, b: B,
  n: qids.length,
  invalid,
  bothCorrect, bothWrong, onlyA, onlyB,
  netWin: onlyB - onlyA,
  mcnemarP: p,
  verdict: onlyB - onlyA >= 6 && onlyA <= 1 ? 'PASS' : 'FAIL',
  pairs,
}
const out = join(B, 'compare-vs-baseline.json')
writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`, 'utf8')

console.log(`A（基线）=${A}`)
console.log(`B（实验）=${B}`)
console.log(`有效 ${qids.length} 题（invalid ${invalid}）`)
console.log(`both-correct ${bothCorrect} / both-wrong ${bothWrong}`)
console.log(`只 A 对 ${onlyA} / 只 B 对 ${onlyB} → 净胜 ${onlyB - onlyA}`)
console.log(`McNemar 精确二项 p=${p.toFixed(4)}（discordant n=${discordant}）`)
console.log(`verdict=${result.verdict}（门禁：净胜 ≥6 且 A 独赢 ≤1）`)
console.log(`saved ${out}`)
process.exitCode = result.verdict === 'PASS' ? 0 : 1
