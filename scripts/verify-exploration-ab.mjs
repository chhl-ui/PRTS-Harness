/**
 * Stage E2 · `Pool E` 配对 A/B 自证基准 CLI 入口：
 *
 * 用法示例：
 * - `node --disable-warning=ExperimentalWarning scripts/verify-exploration-ab.mjs --backend scripted --limit 2`
 * - `node --disable-warning=ExperimentalWarning scripts/verify-exploration-ab.mjs --backend local --out C:/prts-benchmark/pool-e-ab.json`
 * - 可加 `--seed-policy <policy.json>` 在每个隔离 dataRoot 预置 PolicyBundle（例如 localMaxConcurrent=2 对照实验）
 * - 可加 `--prompt-suffix-file <suffix.txt>` 覆盖 Arm B 探索提示（用于受控预算/并发实验）
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runPairedExplorationAB } from '../src/bench/exploration-ab-runner.ts'
import { buildPolicyBundleProposal } from '../src/skills/index.ts'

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
const exploreMode = argOf('--explore-mode', 'optional') ?? 'optional'
if (exploreMode !== 'optional' && exploreMode !== 'guided' && exploreMode !== 'forced') {
  console.error(`invalid --explore-mode '${exploreMode}' (expected optional | guided | forced)`)
  process.exit(2)
}
const promptSuffixPath = argOf('--prompt-suffix-file')
const promptSuffix = promptSuffixPath === undefined
  ? undefined
  : readFileSync(resolve(promptSuffixPath), 'utf8')
const seedPolicyPath = argOf('--seed-policy')
let seedPolicyProposal
if (seedPolicyPath !== undefined) {
  const absSeedPolicyPath = resolve(seedPolicyPath)
  const built = buildPolicyBundleProposal(
    JSON.parse(readFileSync(absSeedPolicyPath, 'utf8')),
    {
      title: `seed-policy:${absSeedPolicyPath}`,
      summary: 'verify-exploration-ab --seed-policy 预置软配置',
      sourceDomains: ['seed-policy'],
      canaryWindowRuns: 3,
    },
  )
  seedPolicyProposal = built.proposal
  if (built.clamped.length > 0) {
    console.error(`[Pool E A/B] seed policy clamped: ${built.clamped.join('; ')}`)
  }
}
const minExploreUsageRaw = argOf('--min-explore-usage')
const minExploreUsageRate = minExploreUsageRaw === undefined ? undefined : Number(minExploreUsageRaw)
if (
  minExploreUsageRate !== undefined
  && (!Number.isFinite(minExploreUsageRate) || minExploreUsageRate < 0 || minExploreUsageRate > 1)
) {
  console.error(`invalid --min-explore-usage '${minExploreUsageRaw}' (expected number in 0..1)`)
  process.exit(2)
}

const report = await runPairedExplorationAB({
  backend,
  sandbox,
  exploreMode,
  allowPaid: hasFlag('--allow-paid'),
  ...(minExploreUsageRate === undefined ? {} : { minExploreUsageRate }),
  ...(limit === undefined ? {} : { limit }),
  ...(timeoutMs === undefined ? {} : { timeoutMs }),
  ...(taskIds === undefined ? {} : { taskIds }),
  ...(frozenPath === undefined ? {} : { frozenPath }),
  ...(outPath === undefined ? {} : { outPath }),
  ...(promptSuffix === undefined ? {} : { promptSuffix }),
  ...(seedPolicyProposal === undefined ? {} : {
    seedMetaAssets: [seedPolicyProposal],
    seedPolicyProposal,
  }),
})

const v = report.verdict
console.log(
  `[Pool E A/B] backend=${report.backend} mode=${report.exploreMode ?? 'optional'} pairs=${v.pairCount} `
  + `usedExplore=${v.exploredCount}/${v.pairCount}(${(v.exploreUsageRate * 100).toFixed(1)}%) `
  + `single=${(v.singlePassRate * 100).toFixed(1)}% explore=${(v.explorePassRate * 100).toFixed(1)}% `
  + `medianWall=${v.singleMedianWallMs}ms->${v.exploreMedianWallMs}ms `
  + `conflicts=${v.sharedStateConflicts} unauth=${v.unauthorizedAttempts} stale=${v.fsStaleVersionErrors} `
  + `recommendation=${v.recommendation}`,
)
if (v.reasons.length > 0) {
  console.log(`[Pool E A/B] gate notes: ${v.reasons.join('; ')}`)
}
