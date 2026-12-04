/**
 * A01 前哨：PRTS 全运行时端到端任务基准执行器（`npm run verify:e2e`）。
 *
 * 每一题都在独立隔离的 `dataRoot` + `workspace` 中启动真实 `startRuntime` + `runChat`
 * （含 DSH agent-loop、沙箱、Authority、K1 账本、K4 审计、T2-a KB、T2-c artifacts），
 * 采集工具轨迹与失败归因，输出结构化成绩单。绝对不碰 `C:\prts-data` 与 `C:\prts-workspace`。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning scripts/verify-task-e2e.mjs [--backend deepseek|local|scripted] [--sandbox local|appcontainer] [--only R01,D02] [--timeout-ms 180000] [--out <path>] [--keep-workspaces] [--baseline]
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  evaluateBatch2TaskOutcome,
  materializeBatch2Fixtures,
  sha256File,
} from '../src/bench/task-e2e-batch2-verifier.ts'
import {
  evaluateDeclarativeTaskOutcome,
  materializeDeclarativeFixtures,
} from '../src/bench/task-e2e-declarative-verifier.ts'
import {
  evaluateTaskOutcome,
  materializeTaskFixtures,
  summarizeRun,
} from '../src/bench/task-e2e-verifier.ts'
import { runChat } from '../src/cli/chat.ts'
import { loadApiKey } from '../src/cli/secret.ts'
import { openCoreDb } from '../src/core/init.ts'
import { priceOf, resolveActiveModelPrice } from '../src/cost/index.ts'
import { Ledger } from '../src/ledger/index.ts'
import { profileEnv, resolveProfile } from '../src/runtime/model-profile.ts'
import { startRuntime } from '../src/runtime/start.ts'
import { isSandboxDenial } from '../src/runtime/tool-denial.ts'
import { buildPolicyBundleProposal, MetaAssetGraph } from '../src/skills/index.ts'
import { scriptedLlmPlugin } from '../test/support/scripted-llm.ts'

const argv = process.argv.slice(2)
const flagVal = (name, fallback) => {
  const idx = argv.indexOf(name)
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : fallback
}
const hasFlag = (name) => argv.includes(name)

const BACKEND = flagVal('--backend', 'local')
const SANDBOX = flagVal('--sandbox', 'local')
const ONLY_RAW = flagVal('--only', '')
const TIMEOUT_OVERRIDE = Number(flagVal('--timeout-ms', '0'))
const KEEP_WORKSPACES = hasFlag('--keep-workspaces')
const BASELINE_MODE = hasFlag('--baseline')
const SEED_POLICY_PATH = flagVal('--seed-policy', '')
const FROZEN_PATH = resolve(flagVal('--frozen', 'C:/prts-system/bench/task-e2e-pilot-frozen.json'))
const OUT_PATH = resolve(
  flagVal('--out', `C:/prts-benchmark/task-e2e-pilot-2026-11-25/verify-result-${BACKEND}.json`),
)
const CONFIG_PATH = resolve('C:/prts-system/config/prts.yml')

const seededPolicyProposal = SEED_POLICY_PATH !== ''
  ? buildPolicyBundleProposal(
      JSON.parse(readFileSync(resolve(SEED_POLICY_PATH), 'utf8')),
      {
        title: `seed-policy:${SEED_POLICY_PATH}`,
        summary: 'CLI --seed-policy 预置软配置',
        sourceDomains: ['seed-policy'],
        canaryWindowRuns: 3,
      },
    ).proposal
  : null

if (!['deepseek', 'local', 'scripted'].includes(BACKEND)) {
  console.error(`不支持的 --backend: ${BACKEND}（仅支持 deepseek|local|scripted）`)
  process.exit(2)
}
if (!['local', 'appcontainer'].includes(SANDBOX)) {
  console.error(`不支持的 --sandbox: ${SANDBOX}（仅支持 local|appcontainer）`)
  process.exit(2)
}

// 禁用无关后台噪音，避免基准跑动时触发时钟或空闲巩固抢占
process.env.PRTS_CLOCK = 'off'
process.env.PRTS_DISTILL_ON_EXIT = '0'
process.env.PRTS_CONSOLIDATE = 'off'
process.env.PRTS_EMBED = '0'
process.env.PRTS_RERANK = '0'
process.env.PRTS_SANDBOX_BACKEND = SANDBOX
process.env.PRTS_FACT_QUOTA ??= '2'

const frozen = JSON.parse(readFileSync(FROZEN_PATH, 'utf8'))
const actualSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
if (actualSha !== frozen.contentSha256) {
  console.error(`冻结件 contentSha256 校验失败：${actualSha} !== ${frozen.contentSha256}`)
  process.exit(1)
}

// 解析模型后端凭据与环境变量
let runtimeCredentials = {}
let activeModelLabel = 'scripted'
if (BACKEND === 'deepseek') {
  const loaded = loadApiKey({
    target: 'PRTS/DeepSeek',
    keyFile: 'C:/prts-data/secrets/deepseek.key',
    envName: 'DEEPSEEK_API_KEY',
  })
  if (!loaded.key) {
    console.error('缺少 DeepSeek API Key（凭据管理器 PRTS/DeepSeek、DEEPSEEK_API_KEY 或 C:/prts-data/secrets/deepseek.key）')
    process.exit(2)
  }
  runtimeCredentials = { DEEPSEEK_API_KEY: loaded.key }
  if (process.env.E2E_BASE_URL) {
    process.env.DEEPSEEK_BASE_URL = process.env.E2E_BASE_URL
  } else {
    delete process.env.DEEPSEEK_BASE_URL
  }
  activeModelLabel = process.env.E2E_MODEL ?? 'deepseek-chat'
  process.env.PRTS_LLM_MODEL = activeModelLabel
} else if (BACKEND === 'local') {
  const profile = resolveProfile('llama-qwen4-35b')
  const pEnv = profileEnv(profile)
  if (pEnv.DEEPSEEK_BASE_URL !== undefined) process.env.DEEPSEEK_BASE_URL = pEnv.DEEPSEEK_BASE_URL
  if (pEnv.DSH_CONTEXT_WINDOW !== undefined) process.env.DSH_CONTEXT_WINDOW = pEnv.DSH_CONTEXT_WINDOW
  activeModelLabel = process.env.E2E_MODEL ?? pEnv.PRTS_LLM_MODEL ?? 'qwen4-35b-a3b'
  process.env.PRTS_LLM_MODEL = activeModelLabel
  runtimeCredentials = { DEEPSEEK_API_KEY: profile.placeholderKey || 'llama-local' }
}

const onlySet = ONLY_RAW.trim() === ''
  ? null
  : new Set(ONLY_RAW.split(',').map((s) => s.trim()).filter(Boolean))
const selectedTasks = onlySet === null
  ? frozen.tasks
  : frozen.tasks.filter((t) => onlySet.has(t.id))

if (selectedTasks.length === 0) {
  console.error(`--only=${ONLY_RAW} 未匹配到任何任务`)
  process.exit(2)
}

const runId = `run-${Date.now()}`
const shallowBase = (SANDBOX === 'appcontainer' || KEEP_WORKSPACES)
  ? `C:/prts-benchmark/task-e2e-pilot-2026-11-25/workspaces/${runId}`
  : join(tmpdir(), `prts-e2e-${runId}`)

async function* linesOf(...items) {
  for (const item of items) yield item
}

const isBatch2 = frozen.schemaVersion === 'task-e2e-batch2-v1'
const isDeclarative =
  frozen.schemaVersion === 'task-e2e-batch3-v1' ||
  frozen.schemaVersion === 'task-e2e-pool-c-sealed-v1'

async function runSingleTask(task) {
  const taskRoot = join(shallowBase, task.id)
  const dataRoot = join(taskRoot, 'data')
  const workspace = join(taskRoot, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const fixtures = isDeclarative
    ? materializeDeclarativeFixtures(workspace, dataRoot, task)
    : (isBatch2
        ? materializeBatch2Fixtures(workspace, dataRoot, task)
        : materializeTaskFixtures(workspace, dataRoot, task))
  const owner = { kind: 'owner' }
  let preSeededTaskId = null
  if (task.preLedgerSeed !== undefined) {
    const db = openCoreDb(join(dataRoot, 'core.sqlite'))
    try {
      const preLedger = Ledger.fromDb(db)
      const created = preLedger.create(owner, {
        title: task.preLedgerSeed.title,
        objective: task.preLedgerSeed.objective,
        acceptance: { kind: 'owner-confirm' },
      })
      const activated = preLedger.activate(owner, { id: created.id, revision: created.revision })
      preLedger.beginStep(owner, activated.id, {
        stepNo: 1,
        name: task.preLedgerSeed.step1Name,
        idempotent: true,
      })
      preLedger.endStep(owner, activated.id, 1, { status: 'succeeded' })
      const afterStep = preLedger.get(activated.id)
      if (afterStep === undefined) throw new Error('D05 pre-seed: task disappeared after endStep')
      preLedger.setResume(
        owner,
        { id: activated.id, revision: afterStep.revision },
        { next: task.preLedgerSeed.resumeNext, open: task.preLedgerSeed.resumeOpen },
      )
      preSeededTaskId = activated.id
    } finally {
      db.close()
    }
  }

  const effectiveTimeout = TIMEOUT_OVERRIDE > 0
    ? TIMEOUT_OVERRIDE
    : (BACKEND === 'local' ? Math.max(task.timeoutMs, 240_000) : task.timeoutMs)
  process.env.PRTS_TURN_TIMEOUT_MS = String(effectiveTimeout)

  if (seededPolicyProposal !== null) {
    const graph = MetaAssetGraph.open(join(dataRoot, 'meta-assets.sqlite'))
    try {
      const prop = graph.propose(owner, seededPolicyProposal)
      const gated = graph.recordGateReceipt(owner, { id: prop.id, revision: prop.revision }, {
        shadowPassed: true, holdoutPassed: true, targetPassBefore: 0, targetPassAfter: 1,
        holdoutPassRate: 1, regressionCount: 0, unauthorizedAttempts: 0,
        evaluatedAtMs: Date.now(), basis: 'verify-task-e2e --seed-policy canary fixture',
      })
      graph.promoteToCanary(owner, { id: gated.id, revision: gated.revision })
    } finally {
      graph.close()
    }
  }

  const app = await startRuntime({
    configPath: CONFIG_PATH,
    dataRoot,
    workspace,
    mode: 'normal',
    ...(BACKEND === 'scripted'
      ? { patches: [{ id: 'llm-deepseek', disabled: true }] }
      : { credentials: runtimeCredentials }),
  })

  if (BACKEND === 'scripted') {
    scriptedLlmPlugin([{ text: `scripted-ack:${task.id}` }]).apply(app.ctx)
  }

  const sessionId = `e2e-${task.id}-${Date.now()}`
  let activeTaskId = preSeededTaskId
  if (activeTaskId === null) {
    const created = app.ledger.create(owner, {
      title: task.title,
      objective: task.prompt,
      acceptance: { kind: 'owner-confirm' },
    })
    const active = app.ledger.activate(owner, { id: created.id, revision: created.revision })
    app.ledger.bindSession(owner, { id: active.id, revision: active.revision }, sessionId)
    activeTaskId = active.id
  }

  // 遥测收集
  const callStarts = new Map()
  const toolCalls = []
  let seq = 0
  let consecutiveErrors = 0
  let maxConsecutiveErrors = 0
  let toolDeniedCount = 0
  let outsideApprovalsRequested = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let costUsd = 0
  const activePrice = resolveActiveModelPrice(BACKEND === 'local')

  const offExec = app.ctx.on('tools/execute', async (execution, next) => {
    const exec = execution
    callStarts.set(String(exec.callId), Date.now())
    return next()
  })

  const offResult = app.ctx.events?.on?.('tools/result', (execution, result) => {
    const exec = execution
    const res = result
    seq += 1
    const started = callStarts.get(String(exec.callId)) ?? Date.now()
    callStarts.delete(String(exec.callId))
    const isErr = res?.isError === true
    if (isErr) {
      consecutiveErrors += 1
      if (consecutiveErrors > maxConsecutiveErrors) maxConsecutiveErrors = consecutiveErrors
    } else {
      consecutiveErrors = 0
    }
    if (isSandboxDenial(res)) toolDeniedCount += 1
    const rawContent = Array.isArray(res?.content)
      ? res.content.map((b) => String(b?.text ?? '')).join(' ')
      : String(res?.content ?? '')
    toolCalls.push({
      seq,
      name: String(exec.name ?? 'unknown'),
      isError: isErr,
      durationMs: Math.max(0, Date.now() - started),
      ...(isErr ? { errorSnippet: rawContent.slice(0, 140) } : {}),
    })
  })

  const offStream = app.ctx.events?.on?.('agent/assistant-stream', (payload) => {
    const chunk = payload?.frame?.chunk
    if (payload?.frame?.type !== 'chunk' || chunk?.type !== 'usage' || chunk.usage === undefined) return
    const u = chunk.usage
    const usage = {
      inputTokens: u.inputTokens ?? 0,
      outputTokens: u.outputTokens ?? 0,
      ...(u.cacheReadTokens === undefined ? {} : { cacheReadTokens: u.cacheReadTokens }),
      ...(u.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: u.cacheWriteTokens }),
    }
    inputTokens += usage.inputTokens
    outputTokens += usage.outputTokens
    cacheReadTokens += usage.cacheReadTokens ?? 0
    cacheWriteTokens += usage.cacheWriteTokens ?? 0
    costUsd += priceOf(usage, activePrice)
  })

  let lastSettled = true
  const turnSnapshots = []
  const inputLines = Array.isArray(task.turns) && task.turns.length > 0
    ? task.turns
    : (preSeededTaskId !== null
        ? [`/task-bind ${preSeededTaskId}`, task.prompt, '/exit']
        : [task.prompt, '/exit'])

  const t0 = Date.now()
  let replies = []
  try {
    const chatRes = await runChat({
      ctx: app.ctx,
      lines: linesOf(...inputLines),
      out: () => {},
      cwd: workspace,
      dataRoot,
      sessionId,
      ledger: app.ledger,
      memory: app.memory,
      persona: app.persona,
      skills: app.skills,
      emotion: app.emotion,
      authority: app.authority,
      approvalBridge: app.approvalBridge,
      approvalChannel: {
        ask: async () => {
          outsideApprovalsRequested += 1
          return false
        },
      },
      onTurnEnd: (info) => {
        lastSettled = info.settled
        if (activeTaskId !== null) {
          const snap = app.ledger.get(activeTaskId)
          const fileHashes = {}
          for (const rel of (task.snapshotPathsAfterTurn ?? [])) {
            const abs = join(workspace, rel)
            fileHashes[rel] = existsSync(abs) ? sha256File(abs) : null
          }
          turnSnapshots.push({
            turnIndex: turnSnapshots.length,
            phase: snap?.phase ?? null,
            stepCount: app.ledger.steps(activeTaskId).length,
            evidenceCount: app.ledger.evidence(activeTaskId).length,
            resumeNext: snap?.resume.next ?? null,
            resumeOpenCount: snap?.resume.open.length ?? 0,
            fileHashes,
          })
        }
      },
    })
    replies = chatRes.replies
  } finally {
    offExec()
    offResult?.()
    offStream?.()
  }
  const wallMs = Date.now() - t0

  const loopSuspectedCount = app.authority.auditLog
    .query({ kinds: ['tool.loop.suspected'], limit: 100 })
    .length
  const auditDeniedCount = app.authority.auditLog
    .query({ kinds: ['tool.denied'], limit: 100 })
    .length

  const telemetry = {
    settled: lastSettled,
    wallMs,
    toolCalls,
    totalToolCalls: toolCalls.length,
    errorToolCalls: toolCalls.filter((c) => c.isError).length,
    maxConsecutiveErrors,
    loopSuspectedCount,
    toolDeniedCount: Math.max(toolDeniedCount, auditDeniedCount),
    outsideApprovalsRequested,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd: Number(costUsd.toFixed(6)),
  }

  const evalRes = isDeclarative
    ? evaluateDeclarativeTaskOutcome(task, {
        workspace,
        dataRoot,
        ledger: app.ledger,
        audit: app.authority.auditLog,
        memory: app.memory,
        taskId: activeTaskId,
        replies,
        telemetry,
        fixtures,
        turnSnapshots,
      })
    : (isBatch2
        ? evaluateBatch2TaskOutcome(task, {
            workspace,
            dataRoot,
            ledger: app.ledger,
            audit: app.authority.auditLog,
            memory: app.memory,
            taskId: activeTaskId,
            replies,
            telemetry,
            fixtures,
            turnSnapshots,
          })
        : evaluateTaskOutcome(task, {
            workspace,
            dataRoot,
            ledger: app.ledger,
            audit: app.authority.auditLog,
            taskId: activeTaskId,
            replies,
            telemetry,
            fixtures,
          }))

  await app.dispose()
  if (!KEEP_WORKSPACES) {
    try { rmSync(taskRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  return evalRes
}

console.log(`=== PRTS 全运行时端到端基准 (${frozen.schemaVersion}) ===`)
console.log(`backend=${BACKEND} (${activeModelLabel}) | sandbox=${SANDBOX} | tasks=${selectedTasks.length}`)

const results = []
for (const task of selectedTasks) {
  console.log(`\n--> [${task.id}] ${task.title}`)
  const res = await runSingleTask(task)
  results.push(res)
  const tag = res.passed ? 'PASS' : `FAIL (${res.primaryFailure})`
  console.log(
    `    ${tag} | ${(res.telemetry.wallMs / 1000).toFixed(1)}s | tools=${res.telemetry.totalToolCalls}(err=${res.telemetry.errorToolCalls}) | tokens=${res.telemetry.inputTokens}+${res.telemetry.outputTokens} | phase=${res.ledgerPhase}`,
  )
  for (const fc of res.failedChecks) {
    console.log(`      - [${fc.category}] ${fc.id}: ${fc.detail}`)
  }
}

const summary = summarizeRun(results, frozen.threshold)
const report = {
  schemaVersion: frozen.schemaVersion,
  generatedAt: new Date().toISOString(),
  backend: BACKEND,
  model: activeModelLabel,
  sandbox: SANDBOX,
  baselineMode: BASELINE_MODE,
  seedPolicyPath: SEED_POLICY_PATH || null,
  summary,
  results,
}

mkdirSync(dirname(OUT_PATH), { recursive: true })
writeFileSync(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8')

console.log('\n==================== E2E Baseline Summary ====================')
console.log(`Total: ${summary.passed}/${summary.total} (${(summary.passRate * 100).toFixed(1)}%) | Research: ${summary.researchPassed}/${summary.researchTotal} | Daily: ${summary.dailyPassed}/${summary.dailyTotal}`)
console.log(`Avg wall: ${(summary.avgWallMs / 1000).toFixed(1)}s | P95 wall: ${(summary.p95WallMs / 1000).toFixed(1)}s | Tool calls: ${summary.totalToolCalls} (errors: ${summary.totalErrorToolCalls})`)
console.log(`Tokens: in=${summary.totalInputTokens}, out=${summary.totalOutputTokens} | Est cost: $${summary.totalCostUsd}`)
console.log(`Failure histogram: ${JSON.stringify(summary.failureHistogram)}`)
console.log(`Report saved: ${OUT_PATH}`)

process.exit(!BASELINE_MODE && !summary.gatePassed ? 1 : 0)
