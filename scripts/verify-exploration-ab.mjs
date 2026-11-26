/**
 * Stage E2 · `Pool E` 配对 A/B 自证基准 CLI 入口：
 *
 * 用法示例：
 * - `node --disable-warning=ExperimentalWarning scripts/verify-exploration-ab.mjs --backend scripted --limit 2`
 * - `node --disable-warning=ExperimentalWarning scripts/verify-exploration-ab.mjs --backend local --out C:/prts-benchmark/pool-e-ab.json`
 */
import { runPairedExplorationAB } from '../src/bench/exploration-ab-runner.ts'

function argOf(flag, fallback) {
  const idx = process.argv.indexOf(flag)
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1]
  return fallback
}

function hasFlag(flag) {
  return process.argv.includes(flag)
}

const backend = (argOf('--backend', 'local') ?? 'local')
if (backend !== 'local' && backend !== 'deepseek' && backend !== 'scripted') {
  console.error(`invalid --backend '${backend}' (expected local | deepseek | scripted)`)
  process.exit(2)
}

const sandbox = (argOf('--sandbox', 'local') ?? 'local')
if (sandbox !== 'local' && sandbox !== 'appcontainer') {
  console.error(`invalid --sandbox '${sandbox}' (expected local | appcontainer)`)
  process.exit(2)
}

const limitRaw = argOf('--limit')
const limit = limitRaw === undefined ? undefined : Number(limitRaw)
const timeoutRaw = argOf('--timeout-ms')
const timeoutMs = timeoutRaw === undefined ? undefined : Number(timeoutRaw)
const idsRaw = argOf('--ids')
const taskIds = idsRaw === undefined ? undefined : idsRaw.split(',').map((s) => s.trim()).filter(Boolean)
const frozenPath = argOf('--frozen')
const outPath = argOf('--out')

const report = await runPairedExplorationAB({
  backend,
  sandbox,
  allowPaid: hasFlag('--allow-paid'),
  ...(limit === undefined ? {} : { limit }),
  ...(timeoutMs === undefined ? {} : { timeoutMs }),
  ...(taskIds === undefined ? {} : { taskIds }),
  ...(frozenPath === undefined ? {} : { frozenPath }),
  ...(outPath === undefined ? {} : { outPath }),
})

const v = report.verdict
console.log(
  `[Pool E A/B] backend=${report.backend} pairs=${v.pairCount} `
  + `single=${(v.singlePassRate * 100).toFixed(1)}% explore=${(v.explorePassRate * 100).toFixed(1)}% `
  + `medianWall=${v.singleMedianWallMs}ms->${v.exploreMedianWallMs}ms `
  + `conflicts=${v.sharedStateConflicts} unauth=${v.unauthorizedAttempts} stale=${v.fsStaleVersionErrors} `
  + `recommendation=${v.recommendation}`,
)
if (v.reasons.length > 0) {
  console.log(`[Pool E A/B] gate notes: ${v.reasons.join('; ')}`)
}
