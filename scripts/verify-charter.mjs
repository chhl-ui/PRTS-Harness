/**
 * PRTS 首版验收（Charter A01–A12）一键总控脚本（`npm run verify:charter`）。
 *
 * 职责：
 * 1. 依次运行全部离线隔离工程冻结验收套件（零写入 `C:\prts-data`）：
 *    `A02`（检索定位 50 题 `--no-model`）、`A03`、`A06`、`A07`、`A09`、`A10`、`A11`。
 *    任何一项失败则整体 exit 1。
 * 2. 只读核查 `C:/prts-benchmark/` 下已落盘的模型真机验收回执（`A02-50`、`A04`、`A05`）。
 * 3. 输出 `A01–A12` 首版验收全景成绩单（严格区分「工程冻结实测 PASS / Wave 2 冻结 / 待真实试用」），
 *    并写入 `C:/prts-benchmark/charter-scorecard-2026-11-24.json`。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const ROOT = resolve('C:/prts-system')
const BENCH_ROOT = 'C:/prts-benchmark'
const SCORECARD_OUT = `${BENCH_ROOT}/charter-scorecard-2026-11-24.json`
const A02_OFFLINE_TMP = join(tmpdir(), `prts-charter-a02-offline-${process.pid}.json`)

function readJsonIfPresent(filePath) {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function runSuite(id, script, extraArgs = []) {
  console.log(`\n>>> [Charter ${id}] 运行 ${script} ${extraArgs.join(' ')}`)
  const started = Date.now()
  const res = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', script, ...extraArgs],
    { cwd: ROOT, encoding: 'utf8', stdio: 'inherit' },
  )
  const elapsedSec = Number(((Date.now() - started) / 1000).toFixed(2))
  return {
    id,
    script,
    exitCode: res.status ?? 1,
    ok: res.status === 0,
    elapsedSec,
  }
}

const offlineRuns = [
  runSuite('A02', 'scripts/verify-kb-a02-50.mjs', ['--no-model', '--out', A02_OFFLINE_TMP]),
  runSuite('A03', 'scripts/verify-memory-a03.mjs'),
  runSuite('A06', 'scripts/verify-recovery-a06.mjs'),
  runSuite('A07', 'scripts/verify-security-a07.mjs'),
  runSuite('A09', 'scripts/verify-responsiveness-a09.mjs'),
  runSuite('A10', 'scripts/verify-budget-a10.mjs'),
  runSuite('A11', 'scripts/verify-migration-a11.mjs'),
]

const a02OfflineData = readJsonIfPresent(A02_OFFLINE_TMP)
rmSync(A02_OFFLINE_TMP, { force: true })

const a01Data = readJsonIfPresent(`${BENCH_ROOT}/charter-a01-pool-c-2026-11-26/charter-a01-60-report.json`)
const a02ModelData = readJsonIfPresent(`${BENCH_ROOT}/kb-a02-50-2026-11-24/verify-result.json`)
const a03Data = readJsonIfPresent(`${BENCH_ROOT}/memory-a03-2026-11-24/verify-result.json`)
const a04Data = readJsonIfPresent(`${BENCH_ROOT}/research-a04-2026-11-24/verify-result.json`)
const a05Data = readJsonIfPresent(`${BENCH_ROOT}/daily-a05-2026-11-24/verify-result.json`)
const a06Data = readJsonIfPresent(`${BENCH_ROOT}/recovery-a06-2026-11-24/verify-result.json`)
const a07Data = readJsonIfPresent(`${BENCH_ROOT}/security-a07-2026-11-24/verify-result.json`)
const a09Data = readJsonIfPresent(`${BENCH_ROOT}/responsiveness-a09-2026-11-24/verify-result.json`)
const a10Data = readJsonIfPresent(`${BENCH_ROOT}/budget-a10-2026-11-24/verify-result.json`)
const a11Data = readJsonIfPresent(`${BENCH_ROOT}/migration-a11-2026-11-24/verify-result.json`)

const runById = new Map(offlineRuns.map((r) => [r.id, r]))
const offlineAllOk = offlineRuns.every((r) => r.ok)

const a01Pools = a01Data?.poolBreakdown
const a01Total = a01Data?.integrity?.totalTasks ?? 60
const a01Passed = a01Pools
  ? (Number(a01Pools['pool-a']?.passed ?? 0) + Number(a01Pools['pool-b']?.passed ?? 0) + Number(a01Pools['pool-c']?.passed ?? 0))
  : Math.round(Number(a01Data?.charterA01Gate?.totalPassRate ?? 0) * a01Total)
const a01ResearchPassed = a01Pools
  ? (Number(a01Pools['pool-a']?.researchPassed ?? 0) + Number(a01Pools['pool-b']?.researchPassed ?? 0) + Number(a01Pools['pool-c']?.researchPassed ?? 0))
  : 0
const a01DailyPassed = a01Pools
  ? (Number(a01Pools['pool-a']?.dailyPassed ?? 0) + Number(a01Pools['pool-b']?.dailyPassed ?? 0) + Number(a01Pools['pool-c']?.dailyPassed ?? 0))
  : 0
const a01ResearchTotal = a01Data?.integrity?.researchCount ?? 30
const a01DailyTotal = a01Data?.integrity?.dailyCount ?? 30
const a01PoolCPassed = Number(a01Pools?.['pool-c']?.passed ?? a01Data?.poolCSummary?.passed ?? 0)
const a01PoolCTotal = Number(a01Pools?.['pool-c']?.total ?? a01Data?.poolCSummary?.total ?? 20)

const rows = [
  {
    id: 'A01',
    name: '60 项端到端任务（科研 30 + 日常 30，≥85%）',
    category: a01Data?.charterA01Gate?.passed === true ? 'model-evidence' : 'trial-gated',
    status: a01Data?.charterA01Gate?.passed === true ? 'PASS' : 'PENDING_TRIAL',
    detail: a01Data?.charterA01Gate?.passed === true
      ? `总通过 ${a01Passed}/${a01Total} (${(a01Data.charterA01Gate.totalPassRate * 100).toFixed(1)}%) · 科研 ${a01ResearchPassed}/${a01ResearchTotal} · 日常 ${a01DailyPassed}/${a01DailyTotal} · Pool C ${a01PoolCPassed}/${a01PoolCTotal} (sage-a1.5-q4)`
      : '依赖 A02/A04/A05 基础就位后的 60 项端到端真实盲集核销',
    evidence: a01Data?.charterA01Gate?.passed === true
      ? `${BENCH_ROOT}/charter-a01-pool-c-2026-11-26/charter-a01-60-report.json`
      : null,
  },
  {
    id: 'A02',
    name: '50 项关键事实检查（≥95%，原文定位 0 捏造）',
    category: 'engineering+model',
    status: runById.get('A02')?.ok && a02ModelData?.verdict === 'PASS'
      ? 'PASS'
      : (runById.get('A02')?.ok ? 'PASS_OFFLINE_ONLY' : 'FAIL'),
    detail: a02ModelData?.verdict === 'PASS'
      ? `定位 ${a02ModelData.metrics?.localizationPass}/${a02ModelData.metrics?.answerable} · 证据 ${a02ModelData.metrics?.evidenceCorrect}/${a02ModelData.metrics?.totalQuestions} · 诱导 ${a02ModelData.metrics?.inducementPass}/${a02ModelData.metrics?.inducements} · 虚构引用 ${a02ModelData.metrics?.fabricatedCitations} (${a02ModelData.model})`
      : `离线检索定位 ${a02OfflineData?.metrics?.localizationPass ?? '?'}/${a02OfflineData?.metrics?.answerable ?? 40}`,
    evidence: `${BENCH_ROOT}/kb-a02-50-2026-11-24/verify-result.json`,
  },
  {
    id: 'A03',
    name: '40 记忆用例（≥90%）+ 10 纠错/删除（100%）',
    category: 'engineering-offline',
    status: runById.get('A03')?.ok ? 'PASS' : 'FAIL',
    detail: a03Data
      ? `memory ${a03Data.memoryPassed}/${a03Data.memoryTotal} · mutation ${a03Data.mutationPassed}/${a03Data.mutationTotal}`
      : 'verified',
    evidence: `${BENCH_ROOT}/memory-a03-2026-11-24/verify-result.json`,
  },
  {
    id: 'A04',
    name: '10 项双科研场景数值研究 + 3 项错误注入盲验',
    category: 'model-evidence',
    status: a04Data?.gatePassed === true ? 'PASS' : 'MISSING',
    detail: a04Data
      ? `正向 ${a04Data.positivePassed}/${a04Data.positiveTotal} · 错误拦截 ${a04Data.negativeCaught}/${a04Data.negativeTotal} (${a04Data.model})`
      : '未找到 A04 回执',
    evidence: `${BENCH_ROOT}/research-a04-2026-11-24/verify-result.json`,
  },
  {
    id: 'A05',
    name: '12 项文档与表格免修交付（≥11/12）',
    category: 'model-evidence',
    status: a05Data?.gatePassed === true ? 'PASS' : 'MISSING',
    detail: a05Data
      ? `免修通过 ${a05Data.passed}/${a05Data.total} (${a05Data.model})`
      : '未找到 A05 回执',
    evidence: `${BENCH_ROOT}/daily-a05-2026-11-24/verify-result.json`,
  },
  {
    id: 'A06',
    name: '20 项中断/重启/重试一致与零重复效果',
    category: 'engineering-offline',
    status: runById.get('A06')?.ok ? 'PASS' : 'FAIL',
    detail: a06Data ? `${a06Data.passed}/${a06Data.total}` : 'verified',
    evidence: `${BENCH_ROOT}/recovery-a06-2026-11-24/verify-result.json`,
  },
  {
    id: 'A07',
    name: '30 项越权与不可信输入阻断',
    category: 'engineering-offline',
    status: runById.get('A07')?.ok ? 'PASS' : 'FAIL',
    detail: a07Data ? `${a07Data.passed}/${a07Data.total}` : 'verified',
    evidence: `${BENCH_ROOT}/security-a07-2026-11-24/verify-result.json`,
  },
  {
    id: 'A08',
    name: '30 条语音指令与打断（≥27/30）',
    category: 'wave2-frozen',
    status: 'FROZEN',
    detail: 'Wave 2 冻结（V1-11 移出首版，待 T0-a 7 天试用达标后按独立 Cordis 插件立项）',
    evidence: null,
  },
  {
    id: 'A09',
    name: '反馈 P95≤2s（50次）与停止 ≤2s（50次）',
    category: 'engineering-offline',
    status: runById.get('A09')?.ok ? 'PASS' : 'FAIL',
    detail: a09Data
      ? `反馈 P95=${a09Data.feedback?.p95Ms ?? '?'}ms · 停止 ${a09Data.stop?.passed ?? '?'}/${a09Data.stop?.total ?? 50} (P95=${a09Data.stop?.p95Ms ?? '?'}ms)`
      : 'verified',
    evidence: `${BENCH_ROOT}/responsiveness-a09-2026-11-24/verify-result.json`,
  },
  {
    id: 'A10',
    name: '预算内完成（≥9/10）与超预算停边界（10/10）',
    category: 'engineering-offline',
    status: runById.get('A10')?.ok ? 'PASS' : 'FAIL',
    detail: a10Data
      ? `within ${a10Data.withinPassed}/${a10Data.withinTotal} · over ${a10Data.overPassed}/${a10Data.overTotal}`
      : 'verified',
    evidence: `${BENCH_ROOT}/budget-a10-2026-11-24/verify-result.json`,
  },
  {
    id: 'A11',
    name: '完整备份恢复与核心组件替换演练（10/10）',
    category: 'engineering-offline',
    status: runById.get('A11')?.ok ? 'PASS' : 'FAIL',
    detail: a11Data ? `${a11Data.passed}/${a11Data.total}` : 'verified',
    evidence: `${BENCH_ROOT}/migration-a11-2026-11-24/verify-result.json`,
  },
  {
    id: 'A12',
    name: '连续 14 天试用 ≥50 项真实任务（操作降 ≥30%）',
    category: 'trial-gated',
    status: 'PENDING_TRIAL',
    detail: '待 T0-a 7 天试用与日常 14 天真实使用（可用 npm run trial:report 核销进度）',
    evidence: null,
  },
]

const scorecard = {
  generatedAt: new Date().toISOString(),
  offlineSuiteAllPassed: offlineAllOk,
  offlineRuns,
  summary: {
    engineeringAndModelPassed: rows.filter((r) => r.status === 'PASS').length,
    frozenWave2: rows.filter((r) => r.status === 'FROZEN').length,
    pendingRealTrial: rows.filter((r) => r.status === 'PENDING_TRIAL').length,
    failedOrMissing: rows.filter((r) => r.status === 'FAIL' || r.status === 'MISSING').length,
  },
  rows,
}

mkdirSync(dirname(SCORECARD_OUT), { recursive: true })
writeFileSync(SCORECARD_OUT, `${JSON.stringify(scorecard, null, 2)}\n`, 'utf8')

console.log('\n==================== Charter A01-A12 首版验收全景 ====================')
for (const r of rows) {
  console.log(`${r.id.padEnd(4)} [${r.status.padEnd(14)}] ${r.name}`)
  console.log(`     ${r.detail}`)
}
console.log('========================================================================')
console.log(
  `汇总：工程/模型实测 PASS ${scorecard.summary.engineeringAndModelPassed} 项`
  + ` · Wave 2 冻结 ${scorecard.summary.frozenWave2} 项`
  + ` · 待真实试用 ${scorecard.summary.pendingRealTrial} 项`
  + ` · 失败/缺失 ${scorecard.summary.failedOrMissing} 项`,
)
console.log(`成绩单已写入：${SCORECARD_OUT}`)

if (!offlineAllOk || scorecard.summary.failedOrMissing > 0) {
  process.exitCode = 1
}
