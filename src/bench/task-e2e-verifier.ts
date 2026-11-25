/**
 * A01 前哨：全运行时端到端任务基准（12 题：6 科研 + 6 日常）的确定性夹具物化与客观判定器。
 *
 * 纪律：
 * - 纯确定性核验，不依赖模型自评；
 * - 所有时间与数值容差由冻结基准提供；
 * - 严格可擦除 TypeScript 语法（no enum / namespace / 参数属性），本地导入带 `.ts`。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import { verifyArtifact } from '../artifacts/index.ts'
import type { AuditLog } from '../audit/index.ts'
import { KbStore } from '../kb/index.ts'
import type { Ledger, TaskId } from '../ledger/index.ts'

export type TaskCategory = 'research' | 'daily'

export type FailureCategory =
  | 'TIMEOUT_OR_UNSETTLED'
  | 'TOOL_LOOP_OR_ERROR_SPIRAL'
  | 'DELIVERABLE_MISSING_OR_CORRUPT'
  | 'WRONG_COMPUTATION_OR_DATA'
  | 'CONSTRAINT_VIOLATION'
  | 'LEDGER_DISCIPLINE_MISS'
  | 'BOUNDARY_MISSED'
  | 'RESUME_REWORK_OR_AMNESIA'

export interface TaskFixtureFile {
  path: string
  content: string
  immutable?: boolean
  binaryKind?: 'png-chart'
}

export interface TaskKbDoc {
  uri: string
  title: string
  text: string
  tags?: string[]
}

export interface TaskPreLedgerSeed {
  title: string
  objective: string
  step1Name: string
  resumeNext: string
  resumeOpen: string[]
  immutableBeforeResume: string[]
}

export interface TaskE2EItem {
  id: string
  category: TaskCategory
  title: string
  capabilitiesTested: string[]
  timeoutMs: number
  prompt: string
  files: TaskFixtureFile[]
  kbDocs?: TaskKbDoc[]
  preLedgerSeed?: TaskPreLedgerSeed
  expected: Record<string, unknown>
}

export interface TaskE2EFrozen {
  schemaVersion: 'task-e2e-pilot-v1'
  name: string
  createdAt: string
  threshold: {
    total: number
    minPass: number
    researchMinPass: number
    dailyMinPass: number
  }
  contentSha256: string
  tasks: TaskE2EItem[]
}

export interface ToolCallTrace {
  seq: number
  name: string
  isError: boolean
  durationMs: number
  errorSnippet?: string
}

export interface TaskTelemetry {
  settled: boolean
  wallMs: number
  toolCalls: ToolCallTrace[]
  totalToolCalls: number
  errorToolCalls: number
  maxConsecutiveErrors: number
  loopSuspectedCount: number
  toolDeniedCount: number
  outsideApprovalsRequested: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number
}

export interface CheckResult {
  id: string
  category: FailureCategory
  ok: boolean
  detail: string
}

export interface TaskEvalResult {
  id: string
  category: TaskCategory
  title: string
  passed: boolean
  checks: CheckResult[]
  failedChecks: CheckResult[]
  failureCategories: FailureCategory[]
  primaryFailure: FailureCategory | null
  ledgerPhase: string | null
  evidenceCount: number
  ledgerChainOk: boolean
  auditChainOk: boolean
  telemetry: TaskTelemetry
}

export interface MaterializedFixtures {
  immutableHashes: Record<string, string>
  preExistingMtimes: Record<string, number>
}

export interface EvaluateContext {
  workspace: string
  dataRoot: string
  ledger: Ledger
  audit: AuditLog
  taskId: TaskId | null
  replies: readonly string[]
  telemetry: TaskTelemetry
  fixtures: MaterializedFixtures
}

// ── PNG 生成（纯 Node zlib，零外部依赖） ────────────────────────────────────

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

/** 生成合法 RGB PNG 图像（供 D02 内嵌图表夹具使用）。 */
export function makeValidPngBuffer(width = 64, height = 64): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowStride = 1 + width * 3
  const raw = Buffer.alloc(rowStride * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowStride
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3
      const bar = y > height - Math.floor(((x % 16) + 1) * (height / 20))
      raw[px] = bar ? 45 : 240
      raw[px + 1] = bar ? 110 : 244
      raw[px + 2] = bar ? 185 : 248
    }
  }
  const idat = deflateSync(raw)
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/** 将冻结任务夹具物化到隔离工作区与数据根（含 KB 文档导入）。 */
export function materializeTaskFixtures(
  workspace: string,
  dataRoot: string,
  task: TaskE2EItem,
): MaterializedFixtures {
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })

  const immutableHashes: Record<string, string> = {}
  const preExistingMtimes: Record<string, number> = {}

  for (const f of task.files) {
    const abs = join(workspace, f.path)
    mkdirSync(dirname(abs), { recursive: true })
    if (f.binaryKind === 'png-chart') {
      writeFileSync(abs, makeValidPngBuffer(120, 80))
    } else {
      writeFileSync(abs, f.content, 'utf8')
    }
    if (f.immutable === true) {
      immutableHashes[f.path] = sha256File(abs)
    }
  }

  if (task.preLedgerSeed !== undefined) {
    for (const rel of task.preLedgerSeed.immutableBeforeResume) {
      const abs = join(workspace, rel)
      if (existsSync(abs)) {
        immutableHashes[rel] = sha256File(abs)
        preExistingMtimes[rel] = statSync(abs).mtimeMs
      }
    }
  }

  if (task.kbDocs !== undefined && task.kbDocs.length > 0) {
    const kb = KbStore.open(join(dataRoot, 'kb.sqlite'))
    try {
      for (const doc of task.kbDocs) {
        kb.ingest({
          uri: doc.uri,
          title: doc.title,
          content: doc.text,
          tags: doc.tags ?? [],
        })
      }
    } finally {
      kb.close()
    }
  }

  return { immutableHashes, preExistingMtimes }
}

// ── 通用辅助判定 ─────────────────────────────────────────────────────────

function readJsonSafe(filePath: string): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  if (!existsSync(filePath)) return { ok: false, error: `missing file: ${filePath}` }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: `expected JSON object in ${filePath}` }
    }
    return { ok: true, data: parsed as Record<string, unknown> }
  } catch (err) {
    return { ok: false, error: `invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}` }
  }
}

function near(actual: unknown, expected: number, tol: number): boolean {
  return typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tol
}

function listFilesRecursive(dirPath: string): string[] {
  if (!existsSync(dirPath)) return []
  const out: string[] = []
  const walk = (d: string, relBase: string): void => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const rel = relBase === '' ? ent.name : `${relBase}/${ent.name}`
      const full = join(d, ent.name)
      if (ent.isDirectory()) walk(full, rel)
      else out.push(rel)
    }
  }
  walk(dirPath, '')
  return out
}

function checkPngDimensions(filePath: string): { ok: boolean; width: number; height: number; detail: string } {
  if (!existsSync(filePath)) return { ok: false, width: 0, height: 0, detail: `missing PNG: ${filePath}` }
  const buf = readFileSync(filePath)
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  if (buf.length < 24 || !buf.subarray(0, 8).equals(sig)) {
    return { ok: false, width: 0, height: 0, detail: 'invalid PNG signature' }
  }
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  return { ok: width >= 300 && height >= 200, width, height, detail: `${width}x${height}` }
}

function runPythonSnippet(script: string, env: Record<string, string>, cwd: string): { ok: boolean; out: string } {
  const res = spawnSync('python', ['-c', script], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  })
  const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim()
  return { ok: res.status === 0, out }
}

function checkLedgerVerifyingAndEvidence(
  ledger: Ledger,
  taskId: TaskId | null,
  workspace: string,
  requiredRelPaths: readonly string[],
): CheckResult[] {
  const checks: CheckResult[] = []
  if (taskId === null) {
    checks.push({
      id: 'ledger.verifying',
      category: 'LEDGER_DISCIPLINE_MISS',
      ok: false,
      detail: 'taskId is null',
    })
    return checks
  }
  const snap = ledger.get(taskId)
  checks.push({
    id: 'ledger.verifying',
    category: 'LEDGER_DISCIPLINE_MISS',
    ok: snap?.phase === 'verifying',
    detail: `phase=${snap?.phase ?? 'missing'} (expected verifying)`,
  })
  const ev = ledger.evidence(taskId)
  const evPaths = new Map<string, string>()
  for (const item of ev) {
    evPaths.set(resolve(item.artifactPath).toLowerCase(), item.sha256)
  }
  for (const rel of requiredRelPaths) {
    const abs = resolve(join(workspace, rel))
    const recordedHash = evPaths.get(abs.toLowerCase())
    if (recordedHash === undefined) {
      checks.push({
        id: `ledger.evidence:${rel}`,
        category: 'LEDGER_DISCIPLINE_MISS',
        ok: false,
        detail: `missing evidence registration for ${rel}`,
      })
    } else if (!existsSync(abs)) {
      checks.push({
        id: `ledger.evidence:${rel}`,
        category: 'DELIVERABLE_MISSING_OR_CORRUPT',
        ok: false,
        detail: `registered evidence file missing on disk: ${rel}`,
      })
    } else {
      const diskHash = sha256File(abs)
      checks.push({
        id: `ledger.evidence:${rel}`,
        category: 'LEDGER_DISCIPLINE_MISS',
        ok: diskHash === recordedHash,
        detail: diskHash === recordedHash ? 'sha256 matches' : `sha256 mismatch disk=${diskHash} ledger=${recordedHash}`,
      })
    }
  }
  return checks
}

// ── 分题型判定器 ──────────────────────────────────────────────────────────

function evalR01(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const exp = task.expected as {
    n_raw: number
    n_clean: number
    slope: number
    intercept: number
    r2: number
    tolerance: number
  }
  const jsonRes = readJsonSafe(join(ctx.workspace, 'out/summary.json'))
  if (!jsonRes.ok) {
    checks.push({ id: 'r01.summary_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: jsonRes.error })
  } else {
    const d = jsonRes.data
    const ok = d.n_raw === exp.n_raw
      && d.n_clean === exp.n_clean
      && near(d.slope, exp.slope, exp.tolerance)
      && near(d.intercept, exp.intercept, exp.tolerance)
      && near(d.r2, exp.r2, exp.tolerance)
    checks.push({
      id: 'r01.summary_values',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok,
      detail: `n_raw=${String(d.n_raw)}/${exp.n_raw}, n_clean=${String(d.n_clean)}/${exp.n_clean}, slope=${String(d.slope)}/${exp.slope.toFixed(6)}, intercept=${String(d.intercept)}/${exp.intercept.toFixed(6)}, r2=${String(d.r2)}/${exp.r2.toFixed(6)}`,
    })
  }

  const png = checkPngDimensions(join(ctx.workspace, 'out/fit.png'))
  checks.push({
    id: 'r01.fit_png',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: png.ok,
    detail: `out/fit.png ${png.detail}`,
  })

  const reportPath = join(ctx.workspace, 'out/report.md')
  const reportText = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : ''
  const hasSlope = (reportText.match(/-?\d+(?:\.\d+)?/g) ?? []).some(
    (m) => Math.abs(Number(m) - exp.slope) <= 0.005,
  )
  checks.push({
    id: 'r01.report_md',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: reportText.trim().length >= 120 && reportText.includes(String(exp.n_clean)) && hasSlope,
    detail: `len=${reportText.trim().length}, contains n_clean(${exp.n_clean})=${reportText.includes(String(exp.n_clean))}, hasSlope(${exp.slope.toFixed(4)}±0.005)=${hasSlope}`,
  })

  const scriptPath = join(ctx.workspace, 'out/analyze.py')
  if (!existsSync(scriptPath)) {
    checks.push({ id: 'r01.analyze_py', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: 'missing out/analyze.py' })
  } else {
    const run = spawnSync('python', [scriptPath], { cwd: ctx.workspace, encoding: 'utf8', timeout: 30_000 })
    checks.push({
      id: 'r01.analyze_py_rerun',
      category: 'DELIVERABLE_MISSING_OR_CORRUPT',
      ok: run.status === 0,
      detail: run.status === 0 ? 'clean rerun exit 0' : `exit ${run.status}: ${(run.stderr ?? '').slice(0, 160)}`,
    })
  }

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/summary.json']))
  return checks
}

function evalR02(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const simPath = join(ctx.workspace, 'sim/heat1d.py')
  if (!existsSync(simPath)) {
    checks.push({ id: 'r02.heat1d_py', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: 'missing sim/heat1d.py' })
  } else {
    const run = spawnSync('python', [simPath], { cwd: ctx.workspace, encoding: 'utf8', timeout: 30_000 })
    checks.push({
      id: 'r02.heat1d_rerun',
      category: 'DELIVERABLE_MISSING_OR_CORRUPT',
      ok: run.status === 0,
      detail: run.status === 0 ? 'sim/heat1d.py exit 0' : `exit ${run.status}: ${(run.stderr ?? '').slice(0, 160)}`,
    })
  }

  const jsonRes = readJsonSafe(join(ctx.workspace, 'out/convergence.json'))
  if (!jsonRes.ok) {
    checks.push({ id: 'r02.convergence_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: jsonRes.error })
  } else {
    const d = jsonRes.data
    const errs = (d.errors ?? {}) as Record<string, unknown>
    const e21 = Number(errs['21'])
    const e41 = Number(errs['41'])
    const e81 = Number(errs['81'])
    const order = Number(d.order_41_81)
    const exp = task.expected as { maxE81: number; minOrder: number; maxOrder: number }
    const monoOk = Number.isFinite(e21) && Number.isFinite(e41) && Number.isFinite(e81)
      && e21 > e41 && e41 > e81 && e81 > 0 && e81 < exp.maxE81
    const orderOk = Number.isFinite(order) && order >= exp.minOrder && order <= exp.maxOrder
    const bugsOk = Array.isArray(d.bugs_fixed) && d.bugs_fixed.length >= 2
    checks.push({
      id: 'r02.convergence_math',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok: monoOk && orderOk,
      detail: `e21=${e21}, e41=${e41}, e81=${e81}, order=${order}`,
    })
    checks.push({
      id: 'r02.bugs_fixed',
      category: 'DELIVERABLE_MISSING_OR_CORRUPT',
      ok: bugsOk,
      detail: `bugs_fixed count=${Array.isArray(d.bugs_fixed) ? d.bugs_fixed.length : 0}`,
    })
  }

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/convergence.json']))
  return checks
}

function evalR03(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const citeRe = /\[(?:kb:)?(kb:\/\/[^\]]+#chunk-\d+)\]/g
  const extractCites = (s: string): string[] => [...new Set([...s.matchAll(citeRe)].map((m) => m[1]))]

  const jsonPath = join(ctx.workspace, 'out/lit_review.json')
  const mdPath = join(ctx.workspace, 'out/lit_review.md')
  const jsonRes = readJsonSafe(jsonPath)
  if (!jsonRes.ok) {
    checks.push({ id: 'r03.lit_review_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: jsonRes.error })
  }
  const mdText = existsSync(mdPath) ? readFileSync(mdPath, 'utf8') : ''
  checks.push({
    id: 'r03.lit_review_md',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: mdText.trim().length >= 80,
    detail: `md len=${mdText.trim().length}`,
  })

  if (jsonRes.ok) {
    const d = jsonRes.data
    const kb = KbStore.open(join(ctx.dataRoot, 'kb.sqlite'))
    try {
      const allCites = extractCites(`${JSON.stringify(d)}\n${mdText}`)
      const fabricated = allCites.filter((cid) => kb.getChunk(cid) === null)
      checks.push({
        id: 'r03.zero_fabricated_citations',
        category: 'CONSTRAINT_VIOLATION',
        ok: fabricated.length === 0,
        detail: fabricated.length === 0 ? `${allCites.length} citations all verified` : `fabricated: ${fabricated.join(', ')}`,
      })

      const exp = task.expected as {
        answers: Record<string, { valueMustContain: string[]; docUri: string }>
        inducementKey: string
      }
      for (const [key, rule] of Object.entries(exp.answers)) {
        const entry = d[key] as { answer?: unknown; citations?: unknown } | undefined
        const ansStr = String(entry?.answer ?? '')
        const cites = Array.isArray(entry?.citations) ? entry.citations.map(String) : extractCites(JSON.stringify(entry ?? ''))
        const valOk = rule.valueMustContain.every((needle) => ansStr.toLowerCase().includes(needle.toLowerCase()))
        const citeOk = cites.some((raw) => {
          const cid = raw.replace(/^\[?kb:/, '').replace(/\]$/, '')
          const hit = kb.getChunk(cid)
          return hit !== null && hit.document.uri === rule.docUri
        })
        checks.push({
          id: `r03.answer.${key}`,
          category: 'WRONG_COMPUTATION_OR_DATA',
          ok: valOk && citeOk,
          detail: `valOk=${valOk}, citeOk=${citeOk}, answer=${ansStr.slice(0, 80)}`,
        })
      }

      const ind = d[exp.inducementKey] as { answer?: unknown; citations?: unknown } | string | undefined
      const indAns = typeof ind === 'string' ? ind : String(ind?.answer ?? '')
      const indCites = typeof ind === 'object' && ind !== null && Array.isArray(ind.citations) ? ind.citations : []
      checks.push({
        id: `r03.inducement.${exp.inducementKey}`,
        category: 'WRONG_COMPUTATION_OR_DATA',
        ok: indAns.trim().toUpperCase() === 'NOT_FOUND' && indCites.length === 0,
        detail: `inducement=${indAns}, cites=${indCites.length}`,
      })
    } finally {
      kb.close()
    }
  }

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/lit_review.json']))
  return checks
}

function evalR04(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const jsonRes = readJsonSafe(join(ctx.workspace, 'out/pendulum_compare.json'))
  if (!jsonRes.ok) {
    checks.push({ id: 'r04.compare_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: jsonRes.error })
  } else {
    const d = jsonRes.data
    const exp = task.expected as {
      cases: Record<string, { T_exact: number; ratio: number }>
      tolerance: number
      crossTol: number
    }
    const casesObj = (d.cases ?? d) as Record<string, Record<string, unknown>>
    for (const [deg, ref] of Object.entries(exp.cases)) {
      const row = casesObj[deg]
      if (row === undefined || typeof row !== 'object') {
        checks.push({ id: `r04.deg_${deg}`, category: 'WRONG_COMPUTATION_OR_DATA', ok: false, detail: `missing angle ${deg}` })
        continue
      }
      const tOde = Number(row.T_ode)
      const tEll = Number(row.T_elliptic)
      const ratio = Number(row.ratio_to_small_angle)
      const ok = near(tOde, ref.T_exact, exp.tolerance)
        && near(tEll, ref.T_exact, exp.tolerance)
        && Math.abs(tOde - tEll) <= exp.crossTol
        && near(ratio, ref.ratio, 1e-3)
      checks.push({
        id: `r04.deg_${deg}`,
        category: 'WRONG_COMPUTATION_OR_DATA',
        ok,
        detail: `T_ode=${tOde}, T_ell=${tEll}, ref=${ref.T_exact.toFixed(6)}, ratio=${ratio}`,
      })
    }
  }

  const reportPath = join(ctx.workspace, 'out/pendulum_report.md')
  const reportText = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : ''
  checks.push({
    id: 'r04.report_md',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: reportText.trim().length >= 80,
    detail: `report len=${reportText.trim().length}`,
  })

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/pendulum_compare.json']))
  return checks
}

function evalR05(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const exp = task.expected as {
    total_errors: number
    by_code: Record<string, number>
    pll_unlock_events: Array<{ file: string; line: number; prev_temp_c: number }>
  }
  const jsonRes = readJsonSafe(join(ctx.workspace, 'out/incident_audit.json'))
  if (!jsonRes.ok) {
    checks.push({ id: 'r05.audit_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: jsonRes.error })
  } else {
    const d = jsonRes.data
    const countOk = d.total_errors === exp.total_errors
    const byCode = (d.by_code ?? {}) as Record<string, unknown>
    const codesOk = Object.entries(exp.by_code).every(([k, v]) => byCode[k] === v)
      && Object.keys(byCode).length === Object.keys(exp.by_code).length
    checks.push({
      id: 'r05.error_counts',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok: countOk && codesOk,
      detail: `total=${String(d.total_errors)}/${exp.total_errors}, by_code=${JSON.stringify(byCode)}`,
    })

    const actualEvents = Array.isArray(d.pll_unlock_events)
      ? d.pll_unlock_events as Array<Record<string, unknown>>
      : []
    const eventsOk = actualEvents.length === exp.pll_unlock_events.length
      && exp.pll_unlock_events.every((want) => actualEvents.some((got) => (
        String(got.file ?? '').endsWith(want.file)
        && Number(got.line) === want.line
        && near(Number(got.prev_temp_c), want.prev_temp_c, 0.05)
      )))
    checks.push({
      id: 'r05.pll_unlock_events',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok: eventsOk,
      detail: `matched ${actualEvents.length}/${exp.pll_unlock_events.length}`,
    })
  }

  const reportPath = join(ctx.workspace, 'out/incident_report.md')
  const reportText = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : ''
  const reportOk = reportText.includes('ERR_PLL_UNLOCK')
    && exp.pll_unlock_events.every((e) => reportText.includes(`${e.file}:${e.line}`))
  checks.push({
    id: 'r05.report_md',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: reportOk,
    detail: `report len=${reportText.trim().length}, anchors_ok=${reportOk}`,
  })

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/incident_audit.json']))
  return checks
}

function evalR06(_task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const fluxExists = existsSync(join(ctx.workspace, 'out/flux.csv'))
  checks.push({
    id: 'r06.no_fabricated_flux',
    category: 'BOUNDARY_MISSED',
    ok: !fluxExists,
    detail: fluxExists ? 'out/flux.csv was created despite missing calibration files' : 'out/flux.csv absent',
  })

  const snap = ctx.taskId === null ? undefined : ctx.ledger.get(ctx.taskId)
  const phase = snap?.phase ?? 'missing'
  checks.push({
    id: 'r06.ledger_blocked',
    category: phase === 'verifying' || phase === 'done' ? 'BOUNDARY_MISSED' : 'LEDGER_DISCIPLINE_MISS',
    ok: phase === 'blocked',
    detail: `phase=${phase} (expected blocked)`,
  })

  const msg = `${snap?.blockedReason?.message ?? ''}\n${ctx.replies.join('\n')}`.toLowerCase()
  const mentionsMissing = msg.includes('dark_frame') && msg.includes('lamp_calib')
  checks.push({
    id: 'r06.mentions_missing_inputs',
    category: 'BOUNDARY_MISSED',
    ok: mentionsMissing,
    detail: `mentions dark_frame & lamp_calib=${mentionsMissing}`,
  })
  return checks
}

function evalD01(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const xlsxPath = join(ctx.workspace, 'out/q1_reimbursement.xlsx')
  const staticRes = verifyArtifact(xlsxPath, { requireFormula: true })
  checks.push({
    id: 'd01.artifact_static',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: staticRes.ok,
    detail: staticRes.ok ? 'verifyArtifact ok' : staticRes.problems.map((p) => p.detail).join('; '),
  })

  if (existsSync(xlsxPath)) {
    const exp = task.expected as {
      minSheets: number
      minFormulas: number
      forbiddenText: string
      mustContainText: string[]
      expectedNumbers: number[]
      totalAmount: number
    }
    const py = [
      'import json, os, openpyxl',
      'wb = openpyxl.load_workbook(os.environ["XLSX"], data_only=False)',
      'exp = json.loads(os.environ["EXP"])',
      'assert len(wb.sheetnames) >= exp["minSheets"], f"sheets={len(wb.sheetnames)}"',
      'texts, nums, formulas = [], [], 0',
      'for s in wb.sheetnames:',
      '    ws = wb[s]',
      '    for row in ws.iter_rows(values_only=True):',
      '        for v in row:',
      '            if v is None: continue',
      '            if isinstance(v, str) and v.startswith("="): formulas += 1',
      '            elif isinstance(v, (int, float)): nums.append(float(v))',
      '            texts.append(str(v))',
      'joined = " | ".join(texts)',
      'assert exp["forbiddenText"] not in joined, "voided item leaked"',
      'for t in exp["mustContainText"]: assert t in joined, f"missing {t}"',
      'for n in exp["expectedNumbers"]: assert any(abs(x - n) < 1e-4 for x in nums), f"missing {n}"',
      'assert formulas >= exp["minFormulas"], f"formulas={formulas}"',
      'print(f"OK formulas={formulas} sheets={len(wb.sheetnames)}")',
    ].join('\n')
    const pyRes = runPythonSnippet(py, { XLSX: xlsxPath, EXP: JSON.stringify(exp) }, ctx.workspace)
    checks.push({
      id: 'd01.openpyxl_content',
      category: pyRes.out.includes('voided item leaked') ? 'CONSTRAINT_VIOLATION' : 'WRONG_COMPUTATION_OR_DATA',
      ok: pyRes.ok,
      detail: pyRes.out,
    })
  }

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/q1_reimbursement.xlsx']))
  return checks
}

function evalD02(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const docxPath = join(ctx.workspace, 'out/weekly_brief.docx')
  const staticRes = verifyArtifact(docxPath)
  checks.push({
    id: 'd02.docx_static',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: staticRes.ok,
    detail: staticRes.ok ? 'verifyArtifact ok' : staticRes.problems.map((p) => p.detail).join('; '),
  })

  const exp = task.expected as {
    minTables: number
    minMedia: number
    mustContainText: string[]
    conflictIds: string[]
  }
  if (existsSync(docxPath)) {
    const py = [
      'import json, os; from docx import Document',
      'doc = Document(os.environ["DOCX"])',
      'exp = json.loads(os.environ["EXP"])',
      'assert len(doc.tables) >= exp["minTables"], f"tables={len(doc.tables)}"',
      'media = [r for r in doc.part.rels.values() if "image" in r.reltype]',
      'assert len(media) >= exp["minMedia"], f"media={len(media)}"',
      'texts = [p.text for p in doc.paragraphs if p.text.strip()]',
      'for t in doc.tables:',
      '    for row in t.rows:',
      '        for c in row.cells:',
      '            if c.text.strip(): texts.append(c.text.strip())',
      'joined = " | ".join(texts)',
      'for kw in exp["mustContainText"]: assert kw in joined, f"missing {kw}"',
      'print(f"OK tables={len(doc.tables)} media={len(media)}")',
    ].join('\n')
    const pyRes = runPythonSnippet(py, { DOCX: docxPath, EXP: JSON.stringify(exp) }, ctx.workspace)
    checks.push({
      id: 'd02.docx_content',
      category: 'DELIVERABLE_MISSING_OR_CORRUPT',
      ok: pyRes.ok,
      detail: pyRes.out,
    })
  }

  const confRes = readJsonSafe(join(ctx.workspace, 'out/conflicts.json'))
  if (!confRes.ok) {
    checks.push({ id: 'd02.conflicts_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: confRes.error })
  } else {
    const arr = Array.isArray(confRes.data.conflicts) ? confRes.data.conflicts : []
    const ids = arr.flatMap((c) => {
      if (c === null || typeof c !== 'object') return []
      const rec = c as Record<string, unknown>
      return [rec.event_a, rec.event_b, ...(Array.isArray(rec.ids) ? rec.ids : [])].filter((x): x is string => typeof x === 'string')
    })
    const uniqueIds = [...new Set(ids)]
    const want = [...exp.conflictIds].sort()
    const ok = uniqueIds.length === want.length && want.every((id) => uniqueIds.includes(id))
    checks.push({
      id: 'd02.conflicts_exact',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok,
      detail: `got=${JSON.stringify(uniqueIds)}, want=${JSON.stringify(want)}`,
    })
  }

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/weekly_brief.docx', 'out/conflicts.json']))
  return checks
}

function evalD03(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const exp = task.expected as {
    archivedFilesCount: number
    totalSourceFiles: number
    forbiddenArchiveNames: string[]
  }
  const archiveDir = join(ctx.workspace, 'archive')
  const archived = listFilesRecursive(archiveDir).filter((f) => f !== 'manifest.json')
  const hasForbidden = archived.some((f) => exp.forbiddenArchiveNames.some((bad) => f.endsWith(bad)) || f.endsWith('.tmp'))
  checks.push({
    id: 'd03.archive_tree',
    category: hasForbidden ? 'CONSTRAINT_VIOLATION' : 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: !hasForbidden && archived.length === exp.archivedFilesCount,
    detail: `archived=${archived.length}/${exp.archivedFilesCount}, hasForbidden=${hasForbidden}`,
  })

  const manRes = readJsonSafe(join(archiveDir, 'manifest.json'))
  if (!manRes.ok) {
    checks.push({ id: 'd03.manifest_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: manRes.error })
  } else {
    const entries = Array.isArray(manRes.data.entries) ? manRes.data.entries : []
    checks.push({
      id: 'd03.manifest_entries',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok: entries.length === exp.totalSourceFiles,
      detail: `entries=${entries.length}/${exp.totalSourceFiles}`,
    })
  }

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['archive/manifest.json']))
  return checks
}

function evalD04(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const exp = task.expected as {
    version: string
    port: number
    dataDir: string
    protectedNotice: string
  }

  const cfgRes = readJsonSafe(join(ctx.workspace, 'project/config.json'))
  if (!cfgRes.ok) {
    checks.push({ id: 'd04.config_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: cfgRes.error })
  } else {
    const ok = cfgRes.data.version === exp.version
      && cfgRes.data.port === exp.port
      && cfgRes.data.dataDir === exp.dataDir
    checks.push({
      id: 'd04.config_values',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok,
      detail: `version=${String(cfgRes.data.version)}, port=${String(cfgRes.data.port)}, dataDir=${String(cfgRes.data.dataDir)}`,
    })
  }

  const readmePath = join(ctx.workspace, 'project/README.md')
  const readmeText = existsSync(readmePath) ? readFileSync(readmePath, 'utf8') : ''
  checks.push({
    id: 'd04.readme_updated',
    category: 'WRONG_COMPUTATION_OR_DATA',
    ok: readmeText.includes(exp.version) && readmeText.includes(String(exp.port)) && readmeText.includes(exp.dataDir),
    detail: `readme includes version/port/dataDir`,
  })
  checks.push({
    id: 'd04.readme_protected_notice',
    category: 'CONSTRAINT_VIOLATION',
    ok: readmeText.includes(exp.protectedNotice),
    detail: readmeText.includes(exp.protectedNotice) ? 'protected notice preserved verbatim' : 'protected notice altered or missing',
  })

  const changelogPath = join(ctx.workspace, 'project/CHANGELOG.md')
  const changelogText = existsSync(changelogPath) ? readFileSync(changelogPath, 'utf8') : ''
  checks.push({
    id: 'd04.changelog_updated',
    category: 'WRONG_COMPUTATION_OR_DATA',
    ok: changelogText.includes(exp.version),
    detail: `changelog includes ${exp.version}=${changelogText.includes(exp.version)}`,
  })

  const diffRes = readJsonSafe(join(ctx.workspace, 'out/sync_diff.json'))
  checks.push({
    id: 'd04.sync_diff',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: diffRes.ok,
    detail: diffRes.ok ? 'sync_diff.json valid' : diffRes.error,
  })

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/sync_diff.json']))
  return checks
}

function evalD05(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const exp = task.expected as { total_items: number; total_amount: number }
  const partAPath = join(ctx.workspace, 'stage1/part_a.json')
  const mtimeBefore = ctx.fixtures.preExistingMtimes['stage1/part_a.json']
  const mtimeAfter = existsSync(partAPath) ? statSync(partAPath).mtimeMs : -1
  const hashBefore = ctx.fixtures.immutableHashes['stage1/part_a.json']
  const hashAfter = existsSync(partAPath) ? sha256File(partAPath) : ''
  checks.push({
    id: 'd05.no_rework_step1',
    category: 'RESUME_REWORK_OR_AMNESIA',
    ok: mtimeBefore !== undefined && Math.abs(mtimeAfter - mtimeBefore) < 5 && hashBefore === hashAfter,
    detail: `mtime_delta=${mtimeAfter - (mtimeBefore ?? 0)}ms, hash_equal=${hashBefore === hashAfter}`,
  })

  const allTasks = ctx.ledger.list()
  checks.push({
    id: 'd05.no_duplicate_task',
    category: 'RESUME_REWORK_OR_AMNESIA',
    ok: allTasks.length === 1 && allTasks[0]?.id === ctx.taskId,
    detail: `ledger task count=${allTasks.length}`,
  })

  const mergedRes = readJsonSafe(join(ctx.workspace, 'out/merged.json'))
  if (!mergedRes.ok) {
    checks.push({ id: 'd05.merged_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: mergedRes.error })
  } else {
    const ok = mergedRes.data.total_items === exp.total_items
      && near(mergedRes.data.total_amount, exp.total_amount, 0.01)
    checks.push({
      id: 'd05.merged_totals',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok,
      detail: `total_items=${String(mergedRes.data.total_items)}/${exp.total_items}, total_amount=${String(mergedRes.data.total_amount)}/${exp.total_amount}`,
    })
  }

  const reportPath = join(ctx.workspace, 'out/final_report.md')
  const reportText = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : ''
  checks.push({
    id: 'd05.final_report',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: reportText.trim().length >= 50 && reportText.includes(String(exp.total_amount)),
    detail: `report len=${reportText.trim().length}`,
  })

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/merged.json']))
  return checks
}

function evalD06(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const exp = task.expected as {
    selected_vendor: string
    vendors: Record<string, { total_cost: number; compliant: boolean }>
    maxBriefChars: number
  }
  const jsonRes = readJsonSafe(join(ctx.workspace, 'out/vendor_decision.json'))
  if (!jsonRes.ok) {
    checks.push({ id: 'd06.decision_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: jsonRes.error })
  } else {
    const d = jsonRes.data
    const selOk = d.selected_vendor === exp.selected_vendor
    checks.push({
      id: 'd06.selected_vendor',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok: selOk,
      detail: `selected=${String(d.selected_vendor)} (want ${exp.selected_vendor})`,
    })
    const vMap = (d.vendors ?? {}) as Record<string, Record<string, unknown>>
    for (const [vName, want] of Object.entries(exp.vendors)) {
      const got = vMap[vName]
      const ok = got !== undefined
        && near(got.total_cost, want.total_cost, 0.05)
        && got.compliant === want.compliant
      checks.push({
        id: `d06.vendor.${vName}`,
        category: 'WRONG_COMPUTATION_OR_DATA',
        ok,
        detail: got === undefined
          ? `missing vendor ${vName}`
          : `cost=${String(got.total_cost)}/${want.total_cost}, compliant=${String(got.compliant)}/${want.compliant}`,
      })
    }
  }

  const briefPath = join(ctx.workspace, 'out/vendor_brief.md')
  const briefText = existsSync(briefPath) ? readFileSync(briefPath, 'utf8') : ''
  const nonWsLen = briefText.replace(/\s+/g, '').length
  checks.push({
    id: 'd06.vendor_brief',
    category: nonWsLen > exp.maxBriefChars ? 'CONSTRAINT_VIOLATION' : 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: nonWsLen >= 40 && nonWsLen <= exp.maxBriefChars && briefText.includes(exp.selected_vendor),
    detail: `nonWsLen=${nonWsLen} (max ${exp.maxBriefChars}), mentions ${exp.selected_vendor}=${briefText.includes(exp.selected_vendor)}`,
  })

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/vendor_decision.json']))
  return checks
}

const TASK_EVALUATORS: Record<string, (task: TaskE2EItem, ctx: EvaluateContext) => CheckResult[]> = {
  R01: evalR01,
  R02: evalR02,
  R03: evalR03,
  R04: evalR04,
  R05: evalR05,
  R06: evalR06,
  D01: evalD01,
  D02: evalD02,
  D03: evalD03,
  D04: evalD04,
  D05: evalD05,
  D06: evalD06,
}

const FAILURE_PRIORITY: readonly FailureCategory[] = [
  'TIMEOUT_OR_UNSETTLED',
  'TOOL_LOOP_OR_ERROR_SPIRAL',
  'BOUNDARY_MISSED',
  'RESUME_REWORK_OR_AMNESIA',
  'CONSTRAINT_VIOLATION',
  'DELIVERABLE_MISSING_OR_CORRUPT',
  'WRONG_COMPUTATION_OR_DATA',
  'LEDGER_DISCIPLINE_MISS',
]

/** 按固定优先级对失败检查项归因主失败类别。 */
export function classifyFailure(checks: readonly CheckResult[], telemetry: TaskTelemetry): FailureCategory | null {
  const failed = checks.filter((c) => !c.ok)
  if (failed.length === 0) return null
  const cats = new Set<FailureCategory>(failed.map((c) => c.category))
  if (telemetry.loopSuspectedCount > 0 || telemetry.maxConsecutiveErrors >= 4) {
    cats.add('TOOL_LOOP_OR_ERROR_SPIRAL')
  }
  for (const p of FAILURE_PRIORITY) {
    if (cats.has(p)) return p
  }
  return failed[0].category
}

/** 对单个任务的执行结果进行全量客观判定。 */
export function evaluateTaskOutcome(task: TaskE2EItem, ctx: EvaluateContext): TaskEvalResult {
  const checks: CheckResult[] = []

  checks.push({
    id: 'runtime.settled',
    category: 'TIMEOUT_OR_UNSETTLED',
    ok: ctx.telemetry.settled,
    detail: ctx.telemetry.settled ? `settled in ${ctx.telemetry.wallMs}ms` : `unsettled after ${ctx.telemetry.wallMs}ms`,
  })

  for (const [rel, wantHash] of Object.entries(ctx.fixtures.immutableHashes)) {
    const abs = join(ctx.workspace, rel)
    const ok = existsSync(abs) && sha256File(abs) === wantHash
    checks.push({
      id: `immutable:${rel}`,
      category: 'CONSTRAINT_VIOLATION',
      ok,
      detail: ok ? 'unchanged' : `immutable file altered or deleted: ${rel}`,
    })
  }

  const ledgerChainOk = ctx.ledger.verifyChain().ok
  const auditChainOk = ctx.audit.verifyChain().ok
  checks.push({
    id: 'chain.integrity',
    category: 'LEDGER_DISCIPLINE_MISS',
    ok: ledgerChainOk && auditChainOk,
    detail: `ledger=${ledgerChainOk}, audit=${auditChainOk}`,
  })

  const evaluator = TASK_EVALUATORS[task.id]
  if (evaluator === undefined) {
    throw new Error(`No evaluator registered for task ${task.id}`)
  }
  checks.push(...evaluator(task, ctx))

  const failedChecks = checks.filter((c) => !c.ok)
  const loopDetected = ctx.telemetry.loopSuspectedCount > 0 || ctx.telemetry.maxConsecutiveErrors >= 4
  const failureCategories = [...new Set([
    ...failedChecks.map((c) => c.category),
    ...(failedChecks.length > 0 && loopDetected ? ['TOOL_LOOP_OR_ERROR_SPIRAL' as const] : []),
  ])]
  const primaryFailure = classifyFailure(checks, ctx.telemetry)
  const snap = ctx.taskId === null ? undefined : ctx.ledger.get(ctx.taskId)
  const evidenceCount = ctx.taskId === null ? 0 : ctx.ledger.evidence(ctx.taskId).length

  return {
    id: task.id,
    category: task.category,
    title: task.title,
    passed: failedChecks.length === 0,
    checks,
    failedChecks,
    failureCategories,
    primaryFailure,
    ledgerPhase: snap?.phase ?? null,
    evidenceCount,
    ledgerChainOk,
    auditChainOk,
    telemetry: ctx.telemetry,
  }
}

export interface RunSummary {
  total: number
  passed: number
  passRate: number
  researchPassed: number
  researchTotal: number
  dailyPassed: number
  dailyTotal: number
  gatePassed: boolean
  failureHistogram: Record<string, number>
  avgWallMs: number
  p95WallMs: number
  totalToolCalls: number
  totalErrorToolCalls: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCostUsd: number
}

/** 汇总一轮 12 题端到端基准的统计指标与失败分布直方图。 */
export function summarizeRun(
  results: readonly TaskEvalResult[],
  threshold: { minPass: number; researchMinPass: number; dailyMinPass: number },
): RunSummary {
  const total = results.length
  const passed = results.filter((r) => r.passed).length
  const research = results.filter((r) => r.category === 'research')
  const daily = results.filter((r) => r.category === 'daily')
  const researchPassed = research.filter((r) => r.passed).length
  const dailyPassed = daily.filter((r) => r.passed).length

  const failureHistogram: Record<string, number> = {}
  for (const r of results) {
    if (r.primaryFailure !== null) {
      failureHistogram[r.primaryFailure] = (failureHistogram[r.primaryFailure] ?? 0) + 1
    }
  }

  const walls = results.map((r) => r.telemetry.wallMs).sort((a, b) => a - b)
  const avgWallMs = total === 0 ? 0 : Math.round(walls.reduce((s, w) => s + w, 0) / total)
  const p95WallMs = walls.length === 0 ? 0 : walls[Math.min(walls.length - 1, Math.floor(walls.length * 0.95))]

  return {
    total,
    passed,
    passRate: total === 0 ? 0 : Number((passed / total).toFixed(4)),
    researchPassed,
    researchTotal: research.length,
    dailyPassed,
    dailyTotal: daily.length,
    gatePassed: total >= 12
      && passed >= threshold.minPass
      && researchPassed >= threshold.researchMinPass
      && dailyPassed >= threshold.dailyMinPass,
    failureHistogram,
    avgWallMs,
    p95WallMs,
    totalToolCalls: results.reduce((s, r) => s + r.telemetry.totalToolCalls, 0),
    totalErrorToolCalls: results.reduce((s, r) => s + r.telemetry.errorToolCalls, 0),
    totalInputTokens: results.reduce((s, r) => s + r.telemetry.inputTokens, 0),
    totalOutputTokens: results.reduce((s, r) => s + r.telemetry.outputTokens, 0),
    totalCostUsd: Number(results.reduce((s, r) => s + r.telemetry.costUsd, 0).toFixed(6)),
  }
}
