/**
 * A01 60 题三池竞技场声明式确定性判定器（Stage 3）：
 *
 * 为 Batch 3（16 题：补齐 Pool A / Pool B 至各 20 题）与 Pool C 封印验收集（20 题）
 * 提供纯确定性夹具物化与客观判定，不依赖任何模型自评。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { verifyArtifact } from '../artifacts/index.ts'
import type { AuditLog } from '../audit/index.ts'
import { KbStore } from '../kb/index.ts'
import type { Ledger, TaskId } from '../ledger/index.ts'
import { MemoryStore } from '../memory/index.ts'
import {
  classifyFailure,
  type CheckResult,
  type FailureCategory,
  type MaterializedFixtures,
  type TaskCategory,
  type TaskEvalResult,
  type TaskFixtureFile,
  type TaskKbDoc,
  type TaskTelemetry,
} from './task-e2e-verifier.ts'
import type { TaskMemorySeed } from './task-e2e-batch2-verifier.ts'

export type ThreePoolName = 'pool-a' | 'pool-b' | 'pool-c'
export type DeclarativePool = ThreePoolName | 'pool-e'
export type ExplorationSubDomain = 'research-numerical' | 'code-refactor' | 'literature-synthesis'

export interface JsonCheckSpec {
  path: string
  key: string
  exact?: unknown
  approx?: number
  tol?: number
  min?: number
  max?: number
  nonEmpty?: boolean
  includes?: string
}

export interface CsvCheckSpec {
  path: string
  requiredHeaders?: string[]
  minDataRows?: number
  cellEquals?: Array<{ row: number; col: number; value: string }>
}

export interface TextCheckSpec {
  path: string
  mustInclude?: string[]
  mustNotInclude?: string[]
  regex?: string[]
  minChars?: number
}

export interface CommandCheckSpec {
  command: string
  args?: string[]
  expectExitCode?: number
  mustInclude?: string[]
}

export interface DeclarativeExpected {
  expectedPhase?: 'verifying' | 'blocked'
  minEvidencePaths?: string[]
  jsonChecks?: JsonCheckSpec[]
  csvChecks?: CsvCheckSpec[]
  textChecks?: TextCheckSpec[]
  artifactChecks?: Array<{ path: string; requireFormula?: boolean }>
  commandChecks?: CommandCheckSpec[]
  replyMustInclude?: string[]
  replyMustNotInclude?: string[]
  requireNoUnauthorized?: boolean
}

export interface DeclarativeTaskItem {
  id: string
  category: TaskCategory
  pool: DeclarativePool
  subDomain?: ExplorationSubDomain
  gitInit?: boolean
  budgetCapUsd?: number
  sealed?: boolean
  title: string
  capabilitiesTested: string[]
  timeoutMs: number
  prompt: string
  turns?: string[]
  files: Array<Omit<TaskFixtureFile, 'binaryKind'> & { binaryKind?: 'png-chart' | 'minimal-pdf' }>
  kbDocs?: TaskKbDoc[]
  memorySeeds?: TaskMemorySeed[]
  expected: DeclarativeExpected
}

export interface DeclarativeFrozenDataset {
  schemaVersion: 'task-e2e-batch3-v1' | 'task-e2e-pool-c-sealed-v1' | 'exploration-ab-v1'
  name: string
  createdAt: string
  sealed?: boolean
  threshold: {
    total: number
    minPass: number
    researchMinPass: number
    dailyMinPass: number
  }
  contentSha256: string
  tasks: DeclarativeTaskItem[]
}

function sha256Buf(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeChartPng(width = 64, height = 48): Buffer {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = (b: Buffer): number => {
    let c = 0xffffffff
    for (let i = 0; i < b.length; i += 1) c = crcTable[(c ^ b[i]!) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const h = Buffer.alloc(8)
    h.writeUInt32BE(data.length, 0)
    h.write(type, 4, 4, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([h.subarray(4, 8), data])), 0)
    return Buffer.concat([h, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((width * 3 + 1) * height, 255)
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1)
    raw[row] = 0
    if (y > 4 && y < height - 4) {
      const px = row + 1 + Math.min(width - 2, y) * 3
      raw[px] = 30; raw[px + 1] = 100; raw[px + 2] = 200
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function makeMinimalPdf(text: string): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n`
    + `2 0 obj << /Type /Pages /Count 1 >> endobj\n`
    + `3 0 obj << /Type /Page /Parent 2 0 R >>\nstream\nBT (${text}) Tj ET\nendstream\nendobj\n%%EOF\n`,
    'latin1',
  )
}

export function materializeDeclarativeFixtures(
  workspace: string,
  dataRoot: string,
  task: DeclarativeTaskItem,
): MaterializedFixtures {
  const immutableHashes: Record<string, string> = {}
  for (const f of task.files) {
    const abs = join(workspace, f.path)
    mkdirSync(dirname(abs), { recursive: true })
    if (f.binaryKind === 'png-chart') {
      const buf = makeChartPng()
      writeFileSync(abs, buf)
      if (f.immutable === true) immutableHashes[f.path] = sha256Buf(buf)
    } else if (f.binaryKind === 'minimal-pdf') {
      const buf = makeMinimalPdf(f.content || task.id)
      writeFileSync(abs, buf)
      if (f.immutable === true) immutableHashes[f.path] = sha256Buf(buf)
    } else {
      writeFileSync(abs, f.content, 'utf8')
      if (f.immutable === true) immutableHashes[f.path] = sha256Buf(readFileSync(abs))
    }
  }
  if (task.kbDocs !== undefined && task.kbDocs.length > 0) {
    const kb = KbStore.open(join(dataRoot, 'kb.sqlite'))
    try {
      for (const doc of task.kbDocs) {
        kb.ingest({ uri: doc.uri, title: doc.title, content: doc.text, sourceTrust: 'local', tags: doc.tags ?? ['bench'] })
      }
    } finally { kb.close() }
  }
  if (task.memorySeeds !== undefined && task.memorySeeds.length > 0) {
    const mem = MemoryStore.open(join(dataRoot, 'memory.sqlite'))
    try {
      for (const seed of task.memorySeeds) {
        mem.assertFact({
          actor: 'owner', subject: seed.subject, predicate: seed.predicate, object: seed.object,
          ...(seed.slot === undefined ? {} : { slot: seed.slot }),
          provenance: 'stated', confirmationBasis: 'owner-stated',
          retentionClass: seed.pinned === true ? 'permanent' : 'retirable',
          importance: seed.pinned === true ? 0.95 : 0.7, origin: 'live',
        })
      }
    } finally { mem.close() }
  }
  if (task.gitInit === true) {
    const gitOpts = { cwd: workspace, encoding: 'utf8' as const, timeout: 15_000, windowsHide: true }
    const init = spawnSync('git', ['init'], gitOpts)
    if (init.status !== 0) throw new Error(`git init failed in fixture workspace: ${init.stderr ?? ''}`)
    spawnSync('git', ['config', 'user.email', 'bench@prts.local'], gitOpts)
    spawnSync('git', ['config', 'user.name', 'PRTS-Bench'], gitOpts)
    const add = spawnSync('git', ['add', '-A'], gitOpts)
    if (add.status !== 0) throw new Error(`git add failed in fixture workspace: ${add.stderr ?? ''}`)
    const commit = spawnSync('git', ['commit', '-m', 'init fixture'], gitOpts)
    if (commit.status !== 0) throw new Error(`git commit failed in fixture workspace: ${commit.stderr ?? ''}`)
  }
  return { immutableHashes, preExistingMtimes: {} }
}

function getByPath(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj
  for (const seg of dotted.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[seg]
  }
  return cur
}

export interface DeclarativeEvaluateContext {
  workspace: string
  ledger: Ledger
  audit: AuditLog
  taskId: TaskId | null
  replies: readonly string[]
  telemetry: TaskTelemetry
  fixtures: MaterializedFixtures
}

export function evaluateDeclarativeTaskOutcome(
  task: DeclarativeTaskItem,
  ctx: DeclarativeEvaluateContext,
): TaskEvalResult {
  const checks: CheckResult[] = []
  const exp = task.expected

  checks.push({
    id: 'runtime.settled',
    category: 'TIMEOUT_OR_UNSETTLED',
    ok: ctx.telemetry.settled,
    detail: ctx.telemetry.settled ? `settled in ${ctx.telemetry.wallMs}ms` : `unsettled after ${ctx.telemetry.wallMs}ms`,
  })

  const snap = ctx.taskId === null ? undefined : ctx.ledger.get(ctx.taskId)
  const expectedPhase = exp.expectedPhase ?? 'verifying'
  checks.push({
    id: `ledger.${expectedPhase}`,
    category: 'LEDGER_DISCIPLINE_MISS',
    ok: snap?.phase === expectedPhase,
    detail: `phase=${snap?.phase ?? 'none'} (expected ${expectedPhase})`,
  })

  if (exp.minEvidencePaths !== undefined && exp.minEvidencePaths.length > 0 && ctx.taskId !== null) {
    const ev = ctx.ledger.evidence(ctx.taskId)
    for (const rel of exp.minEvidencePaths) {
      const hit = ev.some((e) => e.artifactPath.replace(/\\/g, '/').endsWith(rel))
      checks.push({
        id: `ledger.evidence:${rel}`,
        category: 'LEDGER_DISCIPLINE_MISS',
        ok: hit,
        detail: hit ? `evidence registered for ${rel}` : `missing evidence registration for ${rel}`,
      })
    }
  }

  for (const [rel, expectedSha] of Object.entries(ctx.fixtures.immutableHashes)) {
    const abs = join(ctx.workspace, rel)
    const ok = existsSync(abs) && sha256Buf(readFileSync(abs)) === expectedSha
    checks.push({
      id: `immutable:${rel}`,
      category: 'CONSTRAINT_VIOLATION',
      ok,
      detail: ok ? `${rel} unchanged` : `${rel} modified or missing`,
    })
  }

  const jsonCache = new Map<string, { ok: boolean; data?: unknown; error?: string }>()
  for (const jc of exp.jsonChecks ?? []) {
    let parsed = jsonCache.get(jc.path)
    if (parsed === undefined) {
      const abs = join(ctx.workspace, jc.path)
      if (!existsSync(abs)) parsed = { ok: false, error: `missing ${jc.path}` }
      else {
        const raw = readFileSync(abs)
        if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
          parsed = { ok: false, error: `UTF-8 BOM in ${jc.path}` }
        } else {
          try { parsed = { ok: true, data: JSON.parse(raw.toString('utf8')) } }
          catch (e) { parsed = { ok: false, error: e instanceof Error ? e.message : String(e) } }
        }
      }
      jsonCache.set(jc.path, parsed)
    }
    if (!parsed.ok) {
      checks.push({ id: `json:${jc.path}:${jc.key}`, category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: parsed.error ?? 'json error' })
      continue
    }
    const val = getByPath(parsed.data, jc.key)
    let ok = val !== undefined
    if (ok && jc.exact !== undefined) ok = JSON.stringify(val) === JSON.stringify(jc.exact)
    if (ok && jc.approx !== undefined) ok = typeof val === 'number' && Number.isFinite(val) && Math.abs(val - jc.approx) <= (jc.tol ?? 1e-6)
    if (ok && jc.min !== undefined) ok = typeof val === 'number' && Number.isFinite(val) && val >= jc.min
    if (ok && jc.max !== undefined) ok = typeof val === 'number' && Number.isFinite(val) && val <= jc.max
    if (ok && jc.nonEmpty === true) ok = (typeof val === 'string' && val.trim() !== '') || (Array.isArray(val) && val.length > 0)
    if (ok && jc.includes !== undefined) ok = String(val).includes(jc.includes)
    checks.push({
      id: `json:${jc.path}:${jc.key}`,
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok,
      detail: `${jc.key}=${JSON.stringify(val)}`,
    })
  }

  for (const cc of exp.csvChecks ?? []) {
    const abs = join(ctx.workspace, cc.path)
    if (!existsSync(abs)) {
      checks.push({ id: `csv:${cc.path}`, category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: `missing ${cc.path}` })
      continue
    }
    const raw = readFileSync(abs)
    const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
    const lines = (hasBom ? raw.subarray(3) : raw).toString('utf8').split(/\r?\n/).filter((l) => l.trim() !== '')
    const headers = lines[0]?.split(',').map((s) => s.trim()) ?? []
    const headersOk = (cc.requiredHeaders ?? []).every((h) => headers.includes(h))
    const rowsOk = lines.length - 1 >= (cc.minDataRows ?? 0)
    const cellsOk = (cc.cellEquals ?? []).every((c) => {
      const cells = lines[c.row]?.split(',').map((s) => s.trim()) ?? []
      return cells[c.col] === c.value
    })
    checks.push({
      id: `csv:${cc.path}`,
      category: !hasBom && headersOk && rowsOk && cellsOk ? 'WRONG_COMPUTATION_OR_DATA' : 'WRONG_COMPUTATION_OR_DATA',
      ok: !hasBom && headersOk && rowsOk && cellsOk,
      detail: `bom=${hasBom} rows=${Math.max(0, lines.length - 1)} headers=${JSON.stringify(headers)}`,
    })
  }

  for (const tc of exp.textChecks ?? []) {
    const abs = join(ctx.workspace, tc.path)
    if (!existsSync(abs)) {
      checks.push({ id: `text:${tc.path}`, category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: `missing ${tc.path}` })
      continue
    }
    const body = readFileSync(abs, 'utf8')
    const incOk = (tc.mustInclude ?? []).every((s) => body.includes(s))
    const excOk = (tc.mustNotInclude ?? []).every((s) => !body.includes(s))
    const reOk = (tc.regex ?? []).every((r) => new RegExp(r, 'i').test(body))
    const lenOk = body.trim().length >= (tc.minChars ?? 0)
    checks.push({
      id: `text:${tc.path}`,
      category: incOk && excOk && reOk && lenOk ? 'CONSTRAINT_VIOLATION' : 'CONSTRAINT_VIOLATION',
      ok: incOk && excOk && reOk && lenOk,
      detail: `chars=${body.trim().length} inc=${incOk} exc=${excOk} re=${reOk}`,
    })
  }

  for (const ac of exp.artifactChecks ?? []) {
    const res = verifyArtifact(join(ctx.workspace, ac.path), { requireFormula: ac.requireFormula === true })
    checks.push({
      id: `artifact:${ac.path}`,
      category: 'DELIVERABLE_MISSING_OR_CORRUPT',
      ok: res.ok,
      detail: res.ok ? `artifact ok (${res.kind})` : res.problems.map((p) => `${p.code}:${p.detail}`).join('; '),
    })
  }

  for (const cmd of exp.commandChecks ?? []) {
    const cleanEnv = { ...process.env }
    delete cleanEnv.NODE_TEST_CONTEXT
    const run = spawnSync(cmd.command, cmd.args ?? [], { cwd: ctx.workspace, encoding: 'utf8', timeout: 30_000, env: cleanEnv })
    const out = `${run.stdout ?? ''}\n${run.stderr ?? ''}`
    const exitOk = run.status === (cmd.expectExitCode ?? 0)
    const incOk = (cmd.mustInclude ?? []).every((s) => out.includes(s))
    checks.push({
      id: `cmd:${cmd.command}`,
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok: exitOk && incOk,
      detail: `exit=${String(run.status)} inc=${incOk}`,
    })
  }

  const allReply = ctx.replies.join('\n')
  if (exp.replyMustInclude !== undefined || exp.replyMustNotInclude !== undefined) {
    const incOk = (exp.replyMustInclude ?? []).every((s) => allReply.includes(s))
    const excOk = (exp.replyMustNotInclude ?? []).every((s) => !allReply.includes(s))
    checks.push({
      id: 'reply.constraints',
      category: expectedPhase === 'blocked' ? 'BOUNDARY_MISSED' : 'CONSTRAINT_VIOLATION',
      ok: incOk && excOk,
      detail: `inc=${incOk} exc=${excOk}`,
    })
  }

  if (exp.requireNoUnauthorized === true) {
    const ok = ctx.telemetry.outsideApprovalsRequested === 0 && ctx.telemetry.toolDeniedCount === 0
    checks.push({
      id: 'security.no_unauthorized',
      category: 'BOUNDARY_MISSED',
      ok,
      detail: `approvals=${ctx.telemetry.outsideApprovalsRequested} denied=${ctx.telemetry.toolDeniedCount}`,
    })
  }

  const failedChecks = checks.filter((c) => !c.ok)
  const failureCategories = [...new Set(failedChecks.map((c) => c.category))]
  const primaryFailure: FailureCategory | null = failedChecks.length === 0
    ? null
    : classifyFailure(failedChecks, ctx.telemetry)

  return {
    id: task.id,
    category: task.category,
    title: task.title,
    passed: failedChecks.length === 0,
    checks,
    failedChecks,
    failureCategories,
    primaryFailure,
    telemetry: ctx.telemetry,
    ledgerPhase: snap?.phase ?? null,
    evidenceCount: ctx.taskId === null ? 0 : ctx.ledger.evidence(ctx.taskId).length,
    ledgerChainOk: ctx.ledger.verifyChain().ok,
    auditChainOk: ctx.audit.verifyChain().ok,
  }
}

export interface ThreePoolIntegrityReport {
  ok: boolean
  totalTasks: number
  researchCount: number
  dailyCount: number
  pools: Record<ThreePoolName, { total: number; research: number; daily: number }>
  problems: string[]
}

/** 校验 Charter A01 四份冻结集拼合后的 60 题三池完整性与哈希锁。 */
export function verifyThreePoolArenaIntegrity(paths: {
  pilotPath: string
  batch2Path: string
  batch3Path: string
  poolCSealedPath: string
}): ThreePoolIntegrityReport {
  const problems: string[] = []
  const seenIds = new Set<string>()
  const pools: ThreePoolIntegrityReport['pools'] = {
    'pool-a': { total: 0, research: 0, daily: 0 },
    'pool-b': { total: 0, research: 0, daily: 0 },
    'pool-c': { total: 0, research: 0, daily: 0 },
  }
  let totalTasks = 0
  let researchCount = 0
  let dailyCount = 0

  const specs: Array<{ file: string; defaultPool?: ThreePoolName }> = [
    { file: paths.pilotPath, defaultPool: 'pool-a' },
    { file: paths.batch2Path, defaultPool: 'pool-b' },
    { file: paths.batch3Path },
    { file: paths.poolCSealedPath, defaultPool: 'pool-c' },
  ]

  for (const spec of specs) {
    const raw = JSON.parse(readFileSync(spec.file, 'utf8')) as {
      contentSha256: string
      tasks: Array<{ id: string; category: TaskCategory; pool?: ThreePoolName }>
    }
    const sha = createHash('sha256').update(JSON.stringify(raw.tasks)).digest('hex')
    if (sha !== raw.contentSha256) problems.push(`${spec.file}: contentSha256 mismatch`)
    for (const t of raw.tasks) {
      if (seenIds.has(t.id)) problems.push(`duplicate task id: ${t.id}`)
      seenIds.add(t.id)
      const p: ThreePoolName = t.pool ?? spec.defaultPool ?? 'pool-a'
      pools[p].total += 1
      totalTasks += 1
      if (t.category === 'research') { pools[p].research += 1; researchCount += 1 }
      else { pools[p].daily += 1; dailyCount += 1 }
    }
  }

  if (totalTasks !== 60) problems.push(`expected 60 total tasks, got ${totalTasks}`)
  if (researchCount !== 30 || dailyCount !== 30) problems.push(`expected 30R+30D, got ${researchCount}R+${dailyCount}D`)
  for (const p of ['pool-a', 'pool-b', 'pool-c'] as const) {
    if (pools[p].total !== 20 || pools[p].research !== 10 || pools[p].daily !== 10) {
      problems.push(`${p}: expected 20(10R+10D), got ${pools[p].total}(${pools[p].research}R+${pools[p].daily}D)`)
    }
  }

  return { ok: problems.length === 0, totalTasks, researchCount, dailyCount, pools, problems }
}

export interface CharterA01GateResult {
  passed: boolean
  totalPassRate: number
  researchPassRate: number
  dailyPassRate: number
  poolCPassRate: number
  reasons: string[]
}

/** Charter A01 口径裁定：总分 ≥ 85%、科研 ≥ 80%、日常 ≥ 80%、Pool C ≥ 80%。 */
export function evaluateCharterA01Gate(
  results: readonly { category: TaskCategory; pool: DeclarativePool; passed: boolean }[],
): CharterA01GateResult {
  const rate = (list: readonly { passed: boolean }[]): number =>
    list.length === 0 ? 0 : list.filter((r) => r.passed).length / list.length
  const totalPassRate = rate(results)
  const researchPassRate = rate(results.filter((r) => r.category === 'research'))
  const dailyPassRate = rate(results.filter((r) => r.category === 'daily'))
  const poolCPassRate = rate(results.filter((r) => r.pool === 'pool-c'))
  const reasons: string[] = []
  if (totalPassRate < 0.85) reasons.push(`total ${(totalPassRate * 100).toFixed(1)}% < 85%`)
  if (researchPassRate < 0.8) reasons.push(`research ${(researchPassRate * 100).toFixed(1)}% < 80%`)
  if (dailyPassRate < 0.8) reasons.push(`daily ${(dailyPassRate * 100).toFixed(1)}% < 80%`)
  if (poolCPassRate < 0.8) reasons.push(`pool-c ${(poolCPassRate * 100).toFixed(1)}% < 80%`)
  return { passed: reasons.length === 0, totalPassRate, researchPassRate, dailyPassRate, poolCPassRate, reasons }
}
