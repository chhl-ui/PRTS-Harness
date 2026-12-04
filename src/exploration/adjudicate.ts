/**
 * Stage E2 · 多分支 Clean-Room 对抗式交叉盲验对比矩阵（§2.3 ③ / §6）：
 *
 * 在 Phase C Converge 汇总多路探索分支的候选交付物，使用同基准、源码读隔离的
 * `runCleanRoomVerification` 独立核验，生成结构化评分对比矩阵并选出（或全部拒批）胜出分支：
 *
 * 关键安全不变量（对照 `authority.ts:192` 优先级 `denyReadPaths > workDir > allowReadPaths`）：
 * - 推导单个分支的 `workerSourcePaths` 时，**绝不**将待验 `artifactPaths` 或其所在目录整体放入 `denyReadPaths`；
 * - 自动扫描分支工作区内除候选产物外的所有文件（求解脚本/草稿），连同**同运行全部其他兄弟分支的 `workDir`**
 *   一并放进 `denyReadPaths` 实施跨分支源码盲验隔离；
 * - 盲验 `'fail'` 分支自动回写分支级负样本归因（`metaAssetInjection.recordBranchOutcome(taskId, branchId, false)`）；
 * - 若所有候选均未通过 `cleanRoomVerdict === 'pass' && allArtifactsOk`，`recommendedBranchId` 保持 `undefined`（绝不矮子里拔高）。
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { verifyArtifact } from '../artifacts/index.ts'
import { isWithin, realpathBestEffort, type Authority } from '../authority/index.ts'
import type { Ledger, TaskId } from '../ledger/index.ts'
import {
  runCleanRoomVerification,
  type CleanRoomVerdict,
  type CleanRoomVerifyResult,
} from '../runtime/clean-room-verifier.ts'
import type { MetaAssetInjection } from '../runtime/meta-asset-inject.ts'
import type { WorkerRouteResolver } from '../runtime/worker-routing.ts'
import type { ExplorationBlackboard } from './blackboard.ts'
import { clampAutoRepairRounds, shouldTriggerAutoRepair } from './orchestrator.ts'
import type { ExplorationStore } from './store.ts'
import type { ExplorationBranch, ExplorationRole } from './types.ts'

export interface BranchCandidateInput {
  branchId: string
  artifactPaths?: readonly string[]
  workerSourcePaths?: readonly string[]
  metricValue?: number
}

export interface AdjudicateRunInput {
  runId: string
  problemSpec: string
  candidates?: readonly BranchCandidateInput[]
  benchmarkPaths?: readonly string[]
  tolerance?: string | number
  requireFormula?: boolean
  requireReproCapsule?: boolean
  lowerIsBetter?: boolean
  postToBoard?: boolean
  parentSessionId?: string
  /** 宿主托管自纠轮数（L0 裁剪为 0 | 1，默认 0）。 */
  autoRepairRounds?: number
}

export interface AdjudicationArtifactCheck {
  path: string
  ok: boolean
  kind: string
  problems: string[]
}

export interface AdjudicationRow {
  branchId: string
  role: ExplorationRole
  angle: string
  status: ExplorationBranch['status']
  workDir: string
  worktreePath?: string
  wallMs: number
  artifactPaths: string[]
  artifactChecks: AdjudicationArtifactCheck[]
  allArtifactsOk: boolean
  cleanRoomVerdict: CleanRoomVerdict | 'skipped'
  cleanRoomSummary: string
  verifierSessionId?: string
  metricValue?: number
  rank: number
}

export interface AdjudicationMatrix {
  runId: string
  taskId: TaskId
  problemSpec: string
  evaluatedAtMs: number
  rows: AdjudicationRow[]
  recommendedBranchId?: string
  tie: boolean
  summaryMarkdown: string
  repairAttempted?: boolean
  repairBranchId?: string
  repairOutcome?: 'pass' | 'fail' | 'skipped'
}

export interface AdjudicateRunDeps {
  ctx: { get(name: string): unknown }
  store: ExplorationStore
  blackboard?: ExplorationBlackboard
  authority: Authority
  ledger: Ledger
  workspace: string
  dataRoot: string
  provider: string
  model: string
  resolveWorkerRoute?: WorkerRouteResolver
  onSessionRoute?: (sessionId: string, provider: string, model: string) => void
  metaAssetInjection?: Pick<MetaAssetInjection, 'recordBranchOutcome'>
  /**
   * 单候选 Clean-Room verifier 超时上限（ms）。整合阶段父会话阻塞在本调用内，
   * verifier 继承整回合超时（可达 240s+）会让收尾预算结构性破产；
   * 缺省 90s，显式配置优先于 `timeoutMs`。
   */
  verifierTimeoutMs?: number
  timeoutMs?: number
  /** 候选并行盲验并发上限，默认 2（本地单卡显存已实测三路重叠无 OOM）。 */
  verifyConcurrency?: number
  summaryWaitMs?: number
  verifyFn?: typeof runCleanRoomVerification
  repairBranch?: (
    runId: string,
    branchId: string,
    feedback: string,
    timeoutMs: number,
  ) => Promise<{ ok: boolean; summary: string; artifactPaths?: string[] }>
}

const VERIFIABLE_EXTS = new Set(['.xlsx', '.docx', '.md', '.markdown', '.json', '.csv', '.png', '.pdf'])
const SKIP_SCAN_DIRS = new Set(['.git', 'node_modules', '.prts-cache'])
/** 单候选盲验缺省超时：整合阶段父会话阻塞在 adjudicate 内，必须远离整回合超时的量级。 */
export const DEFAULT_VERIFIER_TIMEOUT_MS = 90_000
/** 候选并行盲验缺省并发上限（本地单卡已实测三路会话重叠无 OOM）。 */
export const DEFAULT_VERIFY_CONCURRENCY = 2
/** 整合阶段为父会话保留的收尾窗（promote + claim_done）。 */
export const DEFAULT_ADJUDICATE_CLOSING_RESERVE_MS = 25_000
/** 墙钟极紧时给单个 verifier 的保底执行时间。 */
export const MIN_ADJUDICATE_VERIFIER_TIMEOUT_MS = 15_000

/**
 * 墙钟自适应压缩单候选 Clean-Room Verifier 超时：
 * 在剩余墙钟充裕时保持配置上限；临近截止时主动扣出收尾预留窗（默认 25s），
 * 防止父会话死锁在 `adjudicate` 内来不及 `promote` + `claim_done`。
 */
export function resolveEffectiveVerifierTimeoutMs(opts: {
  configuredTimeoutMs: number
  remainingWallMs?: number
  closingReserveMs?: number
  minTimeoutMs?: number
}): number {
  const configured = Math.max(5_000, Math.floor(opts.configuredTimeoutMs))
  if (opts.remainingWallMs === undefined || !Number.isFinite(opts.remainingWallMs)) {
    return configured
  }
  const reserve = Math.max(0, Math.floor(opts.closingReserveMs ?? DEFAULT_ADJUDICATE_CLOSING_RESERVE_MS))
  const minFloor = Math.min(configured, Math.max(5_000, Math.floor(opts.minTimeoutMs ?? MIN_ADJUDICATE_VERIFIER_TIMEOUT_MS)))
  const available = Math.floor(opts.remainingWallMs) - reserve
  return Math.min(configured, Math.max(minFloor, available))
}

function pathKey(p: string): string {
  const real = realpathBestEffort(p)
  return process.platform === 'win32' ? real.toLowerCase() : real
}

function scanNonArtifactFiles(rootDir: string, artifactKeys: ReadonlySet<string>, out: Set<string>): void {
  if (!existsSync(rootDir)) return
  let entries
  try {
    entries = readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (SKIP_SCAN_DIRS.has(entry.name)) continue
    const full = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      scanNonArtifactFiles(full, artifactKeys, out)
    } else if (entry.isFile()) {
      const k = pathKey(full)
      if (!artifactKeys.has(k)) {
        out.add(resolve(full))
      }
    }
  }
}

/**
 * 为单个分支构造 Clean-Room `workerSourcePaths`（源码与兄弟分支目录彻底盲区），
 * 同时严防 `denyReadPaths > allowReadPaths` 误拦截待验产物本身。
 */
export function collectIsolatedWorkerSourcePaths(
  branch: ExplorationBranch,
  allBranches: readonly ExplorationBranch[],
  artifactRealPaths: readonly string[],
  explicitSourcePaths: readonly string[] = [],
): string[] {
  const artifactKeys = new Set(artifactRealPaths.map(pathKey))
  const denySet = new Set<string>()

  for (const exp of explicitSourcePaths) {
    const abs = isAbsolute(exp) ? resolve(exp) : resolve(branch.workDir, exp)
    const absReal = realpathBestEffort(abs)
    const expKey = pathKey(absReal)
    for (const artReal of artifactRealPaths) {
      if (expKey === pathKey(artReal) || isWithin(artReal, absReal)) {
        throw new Error(
          `adjudicate: workerSourcePath ${exp} overlaps candidate artifact ${artReal} (denyReadPaths takes precedence over allowReadPaths)`,
        )
      }
    }
    denySet.add(abs)
  }

  scanNonArtifactFiles(branch.workDir, artifactKeys, denySet)

  for (const other of allBranches) {
    if (other.branchId === branch.branchId) continue
    if (existsSync(other.workDir)) {
      denySet.add(resolve(other.workDir))
    }
  }

  return [...denySet]
}

function resolveCandidateSpecsFromBoard(
  store: ExplorationStore,
  runId: string,
  allBranches: readonly ExplorationBranch[],
): BranchCandidateInput[] {
  const byBranch = new Map<string, Set<string>>()
  const entries = store.listBoardEntries(runId, { kind: 'artifact_candidate', limit: 200 })
  for (const e of entries) {
    if (e.evidenceRefs.length === 0) continue
    let set = byBranch.get(e.branchId)
    if (set === undefined) {
      set = new Set<string>()
      byBranch.set(e.branchId, set)
    }
    for (const ref of e.evidenceRefs) set.add(ref)
  }
  const out: BranchCandidateInput[] = []
  for (const b of allBranches) {
    const refs = byBranch.get(b.branchId)
    if (refs !== undefined && refs.size > 0) {
      out.push({ branchId: b.branchId, artifactPaths: [...refs] })
    }
  }
  return out
}

function verdictRank(v: CleanRoomVerdict | 'skipped'): number {
  switch (v) {
    case 'pass': return 3
    case 'inconclusive': return 2
    case 'skipped': return 1
    case 'fail': return 0
  }
}

function compareRows(a: AdjudicationRow, b: AdjudicationRow, lowerIsBetter: boolean): number {
  const vr = verdictRank(b.cleanRoomVerdict) - verdictRank(a.cleanRoomVerdict)
  if (vr !== 0) return vr
  if (a.allArtifactsOk !== b.allArtifactsOk) return a.allArtifactsOk ? -1 : 1
  if (a.metricValue !== undefined && b.metricValue !== undefined && a.metricValue !== b.metricValue) {
    return lowerIsBetter ? a.metricValue - b.metricValue : b.metricValue - a.metricValue
  }
  if (a.wallMs !== b.wallMs) return a.wallMs - b.wallMs
  return a.branchId.localeCompare(b.branchId)
}

function formatMatrixMarkdown(runId: string, rows: readonly AdjudicationRow[], recommended?: string): string {
  const lines = [
    `### Clean-Room 交叉盲验对比矩阵 (${runId})`,
    '',
    '| Rank | 分支 | Angle | 产物校验 | 盲验结论 | 指标 | 耗时(ms) |',
    '|---:|---|---|---:|---|---:|---:|',
  ]
  for (const r of rows) {
    const art = r.artifactPaths.length === 0 ? 'none' : (r.allArtifactsOk ? 'PASS' : 'FAIL')
    const metric = r.metricValue === undefined ? '-' : String(r.metricValue)
    lines.push(`| ${r.rank} | ${r.branchId} | ${r.angle} | ${art} | ${r.cleanRoomVerdict.toUpperCase()} | ${metric} | ${r.wallMs} |`)
  }
  lines.push('', recommended === undefined
    ? '结论：无同时通过结构核验与 Clean-Room 盲验的候选分支，不自动推荐胜出。'
    : `推荐胜出分支：\`${recommended}\``)
  return lines.join('\n')
}

/** 对多路探索候选产物执行结构自检 + 同基准 Clean-Room 盲验并产出排序对比矩阵。 */
export async function adjudicateExplorationRun(
  deps: AdjudicateRunDeps,
  input: AdjudicateRunInput,
): Promise<AdjudicationMatrix> {
  const run = deps.store.getRun(input.runId)
  if (run === undefined) {
    throw new Error(`adjudicate: exploration run ${input.runId} does not exist`)
  }
  if (typeof input.problemSpec !== 'string' || input.problemSpec.trim() === '') {
    throw new Error('adjudicate: problemSpec must be non-empty')
  }

  const allBranches = deps.store.listBranches(run.runId)
  const branchMap = new Map(allBranches.map((b) => [b.branchId, b]))

  const rawCandidates = (input.candidates !== undefined && input.candidates.length > 0)
    ? input.candidates
    : resolveCandidateSpecsFromBoard(deps.store, run.runId, allBranches)

  if (rawCandidates.length === 0) {
    throw new Error(`adjudicate: no candidate branches or artifact_candidate board entries found for run ${run.runId}`)
  }

  const verify = deps.verifyFn ?? runCleanRoomVerification
  const parentSessionId = input.parentSessionId ?? run.parentSessionId
  const evaluatedAtMs = Date.now()
  const remainingWallMs = run.createdAtMs + run.budget.maxWallMs - evaluatedAtMs
  const verifierTimeoutMs = deps.verifierTimeoutMs !== undefined
    ? Math.max(5_000, Math.floor(deps.verifierTimeoutMs))
    : resolveEffectiveVerifierTimeoutMs({
        configuredTimeoutMs: deps.timeoutMs ?? DEFAULT_VERIFIER_TIMEOUT_MS,
        remainingWallMs,
      })
  const verifyConcurrency = Math.max(1, Math.floor(deps.verifyConcurrency ?? DEFAULT_VERIFY_CONCURRENCY))

  // Phase 1：逐候选做输入校验与结构自检（输入错误仍然 throw，不进入盲验阶段）。
  interface PreparedCandidate {
    cand: BranchCandidateInput
    branch: ExplorationBranch
    artifactAbs: string[]
    artifactChecks: AdjudicationArtifactCheck[]
    allArtifactsOk: boolean
    workerSourcePaths: string[]
    wallMs: number
  }
  const prepared: PreparedCandidate[] = []
  for (const cand of rawCandidates) {
    const branch = branchMap.get(cand.branchId)
    if (branch === undefined || branch.runId !== run.runId) {
      throw new Error(`adjudicate: branch ${cand.branchId} does not belong to run ${run.runId}`)
    }

    const branchRoot = realpathBestEffort(branch.workDir)
    const rawArtPaths = cand.artifactPaths ?? []
    const artifactAbs: string[] = []
    const artifactReal: string[] = []
    for (const rawPath of rawArtPaths) {
      const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(branch.workDir, rawPath)
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        throw new Error(`adjudicate: artifact not found for branch ${branch.branchId}: ${abs}`)
      }
      const real = realpathBestEffort(abs)
      if (!isWithin(real, branchRoot)) {
        throw new Error(`adjudicate: artifact ${rawPath} must stay inside branch workDir (${branch.workDir})`)
      }
      artifactAbs.push(abs)
      artifactReal.push(real)
    }

    const artifactChecks: AdjudicationArtifactCheck[] = []
    for (const abs of artifactAbs) {
      const ext = extname(abs).toLowerCase()
      if (!VERIFIABLE_EXTS.has(ext)) {
        artifactChecks.push({ path: abs, ok: true, kind: 'raw', problems: [] })
        continue
      }
      const res = verifyArtifact(abs, { requireFormula: input.requireFormula === true })
      artifactChecks.push({
        path: abs,
        ok: res.ok,
        kind: res.kind,
        problems: res.problems.map((p) => `[${p.code}] ${p.detail}`),
      })
    }
    const allArtifactsOk = artifactAbs.length > 0 && artifactChecks.every((c) => c.ok)

    const wallMs = branch.startedAtMs !== undefined && branch.finishedAtMs !== undefined
      ? Math.max(0, branch.finishedAtMs - branch.startedAtMs)
      : 0

    prepared.push({
      cand,
      branch,
      artifactAbs,
      artifactChecks,
      allArtifactsOk,
      workerSourcePaths: artifactAbs.length > 0
        ? collectIsolatedWorkerSourcePaths(branch, allBranches, artifactReal, cand.workerSourcePaths ?? [])
        : [],
      wallMs,
    })
  }

  // Phase 2：候选并行盲验（有界并发）。verifier 自身异常（如超时未收敛）降级为该候选
  // inconclusive，绝不连坐整份对比矩阵——父会话在整合阶段阻塞于本调用，毁矩阵等于
  // 把全部候选的已付成本与收尾预算一起丢弃。
  interface VerifyOutcome {
    verdict: CleanRoomVerdict | 'skipped'
    summary: string
    verifierSessionId?: string
  }
  const outcomes: VerifyOutcome[] = new Array(prepared.length) as VerifyOutcome[]
  let cursor = 0
  const verifyWorker = async (): Promise<void> => {
    while (cursor < prepared.length) {
      const idx = cursor
      cursor += 1
      const p = prepared[idx]!
      if (p.artifactAbs.length === 0) {
        outcomes[idx] = { verdict: 'skipped', summary: 'no candidate artifacts supplied for clean-room verification' }
        continue
      }
      if (!p.allArtifactsOk) {
        const failedDetails = p.artifactChecks
          .filter((c) => !c.ok)
          .map((c) => `${basename(c.path)}: ${c.problems.join('; ')}`)
          .join(' | ')
        outcomes[idx] = {
          verdict: 'fail',
          summary: `结构校验失败，已跳过 Clean-Room 盲验：${failedDetails || 'artifact check failed'}`.slice(0, 400),
        }
        if (deps.metaAssetInjection?.recordBranchOutcome !== undefined) {
          deps.metaAssetInjection.recordBranchOutcome(run.taskId, p.branch.branchId, false, parentSessionId)
        }
        continue
      }
      try {
        const verifierRoute = deps.resolveWorkerRoute !== undefined
          ? deps.resolveWorkerRoute({ profile: 'verifier', role: 'verify' })
          : undefined
        const verifyRes: CleanRoomVerifyResult = await verify(
          {
            ctx: deps.ctx,
            authority: deps.authority,
            ledger: deps.ledger,
            workspace: deps.workspace,
            dataRoot: deps.dataRoot,
            parentSessionId,
            provider: verifierRoute?.provider ?? deps.provider,
            model: verifierRoute?.model ?? deps.model,
            ...(verifierRoute?.reasoningEffort === undefined ? {} : { reasoningEffort: verifierRoute.reasoningEffort }),
            ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
            timeoutMs: verifierTimeoutMs,
            ...(deps.summaryWaitMs === undefined ? {} : { summaryWaitMs: deps.summaryWaitMs }),
          },
          {
            taskId: run.taskId,
            problemSpec: input.problemSpec,
            artifactPaths: p.artifactAbs,
            ...(input.benchmarkPaths === undefined ? {} : { benchmarkPaths: input.benchmarkPaths }),
            workerSourcePaths: p.workerSourcePaths,
            ...(input.tolerance === undefined ? {} : { tolerance: input.tolerance }),
            requireReproCapsule: input.requireReproCapsule === true,
            verifierJobId: `verify-${run.runId}-${p.branch.branchId}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64),
          },
        )
        outcomes[idx] = {
          verdict: verifyRes.verdict,
          summary: verifyRes.summary,
          verifierSessionId: verifyRes.sessionId,
        }
        if (verifyRes.verdict === 'fail' && deps.metaAssetInjection?.recordBranchOutcome !== undefined) {
          deps.metaAssetInjection.recordBranchOutcome(run.taskId, p.branch.branchId, false, parentSessionId)
        }
      } catch (error) {
        outcomes[idx] = {
          verdict: 'inconclusive',
          summary: `verifier 异常降级 inconclusive：${error instanceof Error ? error.message : String(error)}`.slice(0, 400),
        }
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(verifyConcurrency, prepared.length) }, () => verifyWorker()),
  )

  // Phase 3：汇总行、排序与推荐。
  const rows: AdjudicationRow[] = prepared.map((p, idx) => {
    const outcome = outcomes[idx] ?? { verdict: 'inconclusive' as const, summary: 'verifier outcome missing' }
    return {
      branchId: p.branch.branchId,
      role: p.branch.role,
      angle: p.branch.angle,
      status: p.branch.status,
      workDir: p.branch.workDir,
      ...(p.branch.worktreePath === undefined ? {} : { worktreePath: p.branch.worktreePath }),
      wallMs: p.wallMs,
      artifactPaths: p.artifactAbs,
      artifactChecks: p.artifactChecks,
      allArtifactsOk: p.allArtifactsOk,
      cleanRoomVerdict: outcome.verdict,
      cleanRoomSummary: outcome.summary,
      ...(outcome.verifierSessionId === undefined ? {} : { verifierSessionId: outcome.verifierSessionId }),
      ...(p.cand.metricValue === undefined ? {} : { metricValue: p.cand.metricValue }),
      rank: 0,
    }
  })

  const lowerIsBetter = input.lowerIsBetter !== false
  rows.sort((a, b) => compareRows(a, b, lowerIsBetter))
  for (let i = 0; i < rows.length; i += 1) {
    rows[i]!.rank = i + 1
  }

  let repairAttempted = false
  let repairBranchId: string | undefined
  let repairOutcome: 'pass' | 'fail' | 'skipped' | undefined
  const repairRounds = clampAutoRepairRounds(input.autoRepairRounds)
  const hasPassingRow = rows.some((r) => r.cleanRoomVerdict === 'pass' && r.allArtifactsOk)
  const repairTargetRow = rows.find((r) => r.allArtifactsOk && r.cleanRoomVerdict === 'fail')
  const remAfterFirstPass = run.createdAtMs + run.budget.maxWallMs - Date.now()
  if (
    deps.repairBranch !== undefined
    && shouldTriggerAutoRepair({
      autoRepairRounds: repairRounds,
      hasPassingRow,
      remainingWallMs: remAfterFirstPass,
      ...(repairTargetRow === undefined
        ? {}
        : {
            repairableCandidate: {
              branchId: repairTargetRow.branchId,
              feedback: repairTargetRow.cleanRoomSummary,
              artifactPaths: repairTargetRow.artifactPaths,
            },
          }),
    })
    && repairTargetRow !== undefined
  ) {
    repairAttempted = true
    repairBranchId = repairTargetRow.branchId
    try {
      const repairBudgetMs = Math.min(verifierTimeoutMs, Math.max(15_000, Math.floor(remAfterFirstPass / 2)))
      const repRes = await deps.repairBranch(
        run.runId,
        repairTargetRow.branchId,
        repairTargetRow.cleanRoomSummary,
        repairBudgetMs,
      )
      if (!repRes.ok) {
        repairOutcome = 'fail'
      } else {
        const nextArtifacts = (repRes.artifactPaths !== undefined && repRes.artifactPaths.length > 0)
          ? repRes.artifactPaths
          : repairTargetRow.artifactPaths
        const prep = prepared.find((p) => p.branch.branchId === repairTargetRow.branchId)
        const reVerifyRes = await verify(
          {
            ctx: deps.ctx,
            authority: deps.authority,
            ledger: deps.ledger,
            workspace: deps.workspace,
            dataRoot: deps.dataRoot,
            parentSessionId,
            provider: deps.provider,
            model: deps.model,
            timeoutMs: verifierTimeoutMs,
            ...(deps.summaryWaitMs === undefined ? {} : { summaryWaitMs: deps.summaryWaitMs }),
          },
          {
            taskId: run.taskId,
            problemSpec: input.problemSpec,
            artifactPaths: nextArtifacts,
            ...(input.benchmarkPaths === undefined ? {} : { benchmarkPaths: input.benchmarkPaths }),
            workerSourcePaths: prep?.workerSourcePaths ?? [],
            ...(input.tolerance === undefined ? {} : { tolerance: input.tolerance }),
            requireReproCapsule: input.requireReproCapsule === true,
            verifierJobId: `verify-${run.runId}-${repairTargetRow.branchId}-r1`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64),
          },
        )
        repairTargetRow.artifactPaths = nextArtifacts
        repairTargetRow.cleanRoomVerdict = reVerifyRes.verdict
        repairTargetRow.cleanRoomSummary = reVerifyRes.summary
        repairTargetRow.verifierSessionId = reVerifyRes.sessionId
        repairOutcome = reVerifyRes.verdict === 'pass' ? 'pass' : 'fail'
        rows.sort((a, b) => compareRows(a, b, lowerIsBetter))
        for (let i = 0; i < rows.length; i += 1) rows[i]!.rank = i + 1
      }
    } catch {
      repairOutcome = 'fail'
    }
  }

  const top = rows[0]
  const recommendedBranchId = top !== undefined && top.cleanRoomVerdict === 'pass' && top.allArtifactsOk
    ? top.branchId
    : undefined

  const tie = rows.length >= 2
    && recommendedBranchId !== undefined
    && rows[1]!.cleanRoomVerdict === 'pass'
    && rows[1]!.allArtifactsOk
    && rows[0]!.metricValue === rows[1]!.metricValue

  const summaryMarkdown = formatMatrixMarkdown(run.runId, rows, recommendedBranchId)

  if (input.postToBoard !== false && deps.blackboard !== undefined) {
    const compact = rows
      .map((r) => `#${r.rank} ${r.branchId}:${r.cleanRoomVerdict.toUpperCase()}(art=${r.allArtifactsOk ? 'ok' : 'fail'})`)
      .join(' | ')
    const verdictLine = recommendedBranchId === undefined ? '推荐=无' : `推荐=${recommendedBranchId}`
    const content = `${verdictLine}; ${compact}`.slice(0, 500)
    try {
      deps.blackboard.post({
        runId: run.runId,
        branchId: 'verifier',
        sessionId: parentSessionId,
        kind: 'finding',
        title: `Clean-Room 盲验结论 (${rows.length} 路候选)`,
        content,
        evidenceRefs: top?.artifactPaths ?? [],
      })
    } catch { /* 黑板摘要写入失败不影响矩阵返回 */ }
  }

  return {
    runId: run.runId,
    taskId: run.taskId,
    problemSpec: input.problemSpec,
    evaluatedAtMs,
    rows,
    ...(recommendedBranchId === undefined ? {} : { recommendedBranchId }),
    tie,
    summaryMarkdown,
    ...(repairAttempted ? { repairAttempted: true, repairBranchId, repairOutcome } : {}),
  }
}
