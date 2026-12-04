/**
 * Clean-Room Verifier 对抗式盲验编排器（ADR-06 / E5 / P2-b）。
 *
 * 隔离不变量（结构性单向透明，不是"口头约定"）：
 * 1. 验证者通过 `authority.registerVerifierSession` 先注册后创建：
 *    - 同步 `tools.guard` 强制阻断对 Worker 源码/草稿路径（`workerSourcePaths`）的 `read`/`glob`/`grep`/`working_directory`；
 *    - 仅放行显式题面产物（`artifactPaths`）、独立基准（`benchmarkPaths`）与自身隔离工作目录（`workDir`）；
 *    - 写操作沿用 W2 子会话收窄，仅可写入自身 `workDir`；全局授予完全屏蔽。
 * 2. 送入验证者的提示词（`buildCleanRoomBrief`）只包含题面问题定义、产物路径/哈希/容差等非源码复现参数，
 *    严禁混入 `workerSourcePaths` 或父会话/求解者历史对话。
 * 3. 验证前默认强制校验账本上存在完整 6 字段最小复现胶囊（`requireReproCapsule !== false`），缺项即 fail-closed。
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute, normalize, resolve } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

import type { Authority } from '../authority/index.ts'
import { assistantAfterSeq, resolveTurnTimeoutMs, waitIdle } from './agent-turn.ts'
import {
  REQUIRED_REPRO_FIELDS,
  checkReproCompleteness,
  type EvidenceRecord,
  type Ledger,
  type TaskId,
} from '../ledger/index.ts'
import { ensureSubtaskDir, planSubtask } from './subtask.ts'
import { createWorkerAgent, type WorkerAgentHandle, type WorkerAgentsService } from './worker-agent.ts'

/** Clean-Room Verifier 最小必需工具白名单（剔除账本/探索/记忆/意图/技能等主会话工具，避免每轮背负 43 个 schema）。 */
export const VERIFIER_ALLOWED_TOOLS = [
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'working_directory',
  'pwsh',
  'bash',
  'prts_artifact_check',
  'prts_doc_inspect',
] as const

export interface CleanRoomVerifySpec {
  taskId: TaskId
  /** 原始问题定义 / 数学方程 / 物理约束（仅给题面，严禁混入 Worker 源码或推导历史）。 */
  problemSpec: string
  /** 允许 Verifier 读取的 Worker 最终产物路径（数值表、图表、结果 JSON 等）。 */
  artifactPaths: readonly string[]
  /** 可选：允许 Verifier 读取的独立基准数据/真值/容差说明路径。 */
  benchmarkPaths?: readonly string[]
  /** 必须对 Verifier 彻底隔离的 Worker 求解代码与推导草稿路径（文件或目录）。 */
  workerSourcePaths: readonly string[]
  /** 容差声明（如 `'1e-6'` 或相对误差要求）。 */
  tolerance?: string | number
  /** 是否强制要求任务至少有一条完整 6 字段最小复现胶囊，默认 `true`。 */
  requireReproCapsule?: boolean
  verifierJobId?: string
}

export interface CleanRoomVerifierDeps {
  ctx: { get(name: string): unknown }
  authority: Authority
  ledger: Ledger
  workspace: string
  dataRoot: string
  parentSessionId: string
  provider: string
  model: string
  reasoningEffort?: string
  onSessionRoute?: (sessionId: string, provider: string, model: string) => void
  /** 等待验证子会话回合收敛上限（ms），默认 120s。 */
  timeoutMs?: number
  /** 收敛后读盘摘要等待上限（ms），默认 30s。 */
  summaryWaitMs?: number
}

export type CleanRoomVerdict = 'pass' | 'fail' | 'inconclusive'

export interface CleanRoomVerifyResult {
  sessionId: string
  workDir: string
  verdict: CleanRoomVerdict
  summary: string
  brief: string
  evidenceCount: number
  reproVerified: boolean
}

interface AgentLike {
  status: string
  followup(m: unknown): void | Promise<void>
}

interface AgentHandleLike {
  agent: AgentLike
  dispose(): Promise<void>
}

const DEFAULT_SUMMARY_WAIT_MS = 30_000

function pathKey(p: string): string {
  const norm = isAbsolute(p) ? normalize(resolve(p)) : p.trim()
  return process.platform === 'win32' ? norm.toLowerCase() : norm
}

function formatReproNonSourceMeta(ev: EvidenceRecord): string {
  const parts: string[] = [`sha256=${ev.sha256}`, `producedBy=${ev.producedBy}`]
  if (ev.repro !== undefined) {
    if (ev.repro.envFingerprint !== undefined) parts.push(`env=${ev.repro.envFingerprint}`)
    if (ev.repro.seed !== undefined) parts.push(`seed=${String(ev.repro.seed)}`)
    if (ev.repro.tolerance !== undefined) parts.push(`tolerance=${String(ev.repro.tolerance)}`)
  }
  return parts.join(', ')
}

/**
 * 构造 Clean-Room Verifier 盲验简报：只注入题面、允许读取的产物元数据（不含源码路径/命令/对话历史）、
 * 独立基准路径与容差约束。
 */
export function buildCleanRoomBrief(
  spec: CleanRoomVerifySpec,
  evidence: readonly EvidenceRecord[],
  opts: { timeoutMs?: number } = {},
): string {
  const byPath = new Map<string, EvidenceRecord>()
  for (const ev of evidence) {
    byPath.set(pathKey(ev.artifactPath), ev)
  }

  const budgetSec = opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? Math.max(1, Math.round(opts.timeoutMs / 1000))
    : undefined

  const lines: string[] = [
    '# Clean-Room Independent Verification Task',
    '',
    '你是独立的 Clean-Room 对抗式验证者。系统已对原始求解者的代码、命令行与推导草稿实施只读隔离屏障。',
    '请仅依据下方原始问题定义，自行在当前工作目录中编写独立验证脚本（如替代算法、解析解、守恒律、边界退化或基准对照）对给定产物进行客观核验。',
    ...(budgetSec === undefined
      ? []
      : [`时间预算约 ${budgetSec}s：请一步读清待验产物并用单个精炼校验脚本完成核心核验，禁止多轮试探，完成后立即输出结论。`]),
    '禁止揣测未授权文件。回复末尾必须单独给出一行明确结论：`VERDICT: PASS`、`VERDICT: FAIL` 或 `VERDICT: INCONCLUSIVE`。',
    '',
    '## Problem Specification',
    spec.problemSpec.trim(),
    '',
    '## Candidate Artifacts (Read-Only)',
  ]

  for (const artPath of spec.artifactPaths) {
    const matched = byPath.get(pathKey(artPath))
    if (matched !== undefined) {
      lines.push(`- ${artPath} (${formatReproNonSourceMeta(matched)})`)
    } else {
      lines.push(`- ${artPath}`)
    }
  }

  if (spec.benchmarkPaths !== undefined && spec.benchmarkPaths.length > 0) {
    lines.push('', '## Independent Benchmarks / References (Read-Only)')
    for (const benchPath of spec.benchmarkPaths) {
      lines.push(`- ${benchPath}`)
    }
  }

  if (spec.tolerance !== undefined) {
    lines.push('', '## Acceptance Tolerance', `- ${String(spec.tolerance)}`)
  }

  return lines.join('\n')
}

/** 从 Verifier 摘要文本中提取最终盲验结论（取末次 `VERDICT: PASS|FAIL|INCONCLUSIVE`）。 */
export function parseCleanRoomVerdict(summary: string): CleanRoomVerdict {
  const matches = [...summary.matchAll(/\bVERDICT\s*:\s*(PASS|FAIL|INCONCLUSIVE)\b/gi)]
  if (matches.length === 0) return 'inconclusive'
  const last = matches[matches.length - 1][1].toLowerCase()
  if (last === 'pass') return 'pass'
  if (last === 'fail') return 'fail'
  return 'inconclusive'
}

async function readVerifierSummary(
  dataRoot: string,
  sessionId: string,
  summaryWaitMs: number,
): Promise<string> {
  const first = assistantAfterSeq(dataRoot, sessionId, 0)
  if (first.text.trim() !== '') return first.text
  if (summaryWaitMs <= 0) return ''

  let lastSeq = first.seq
  let quietTicks = 0
  const deadline = Date.now() + summaryWaitMs
  while (Date.now() < deadline) {
    const read = assistantAfterSeq(dataRoot, sessionId, 0)
    if (read.text.trim() !== '') return read.text
    if (read.seq > 0) {
      if (read.seq === lastSeq) quietTicks += 1
      else { quietTicks = 0; lastSeq = read.seq }
      if (quietTicks >= 100) break
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return ''
}

/**
 * 派生受 Clean-Room 读隔离屏障保护的独立验证子会话并执行对抗式盲验。
 */
export async function runCleanRoomVerification(
  deps: CleanRoomVerifierDeps,
  spec: CleanRoomVerifySpec,
): Promise<CleanRoomVerifyResult> {
  if (typeof spec.problemSpec !== 'string' || spec.problemSpec.trim() === '') {
    throw new Error('clean-room verifier: problemSpec 必须是非空字符串')
  }
  if (!Array.isArray(spec.artifactPaths) || spec.artifactPaths.length === 0) {
    throw new Error('clean-room verifier: artifactPaths 必须至少包含一个待验产物路径')
  }
  if (!Array.isArray(spec.workerSourcePaths)) {
    throw new Error('clean-room verifier: workerSourcePaths 必须是路径数组')
  }

  const evidence = deps.ledger.evidence(spec.taskId)
  const requireRepro = spec.requireReproCapsule !== false
  const completeResults = evidence.map((ev) => checkReproCompleteness(ev.repro))
  const reproVerified = completeResults.some((r) => r.ok)
  if (requireRepro && !reproVerified) {
    const missingDesc = completeResults.length === 0
      ? `no evidence attached; missing: ${REQUIRED_REPRO_FIELDS.join(', ')}`
      : `0/${completeResults.length} evidence records have complete repro capsule; missing: ${completeResults[0].missing.join(', ')}`
    throw new Error(`clean-room verifier: task ${spec.taskId} failed repro capsule gate (${missingDesc})`)
  }

  const agents = deps.ctx.get('agents') as WorkerAgentsService | undefined
  if (agents === undefined) {
    throw new Error('clean-room verifier: agents service unavailable')
  }

  const jobId = spec.verifierJobId ?? `verify-${randomUUID().replace(/-/g, '').slice(0, 10)}`
  const plan = planSubtask(deps.workspace, jobId)
  ensureSubtaskDir(plan)

  const allowReadPaths = [...spec.artifactPaths, ...(spec.benchmarkPaths ?? [])]
  const denyReadPaths = [...spec.workerSourcePaths]

  // 先注册隔离身份与读屏障，再 create agent：消除「已创建但未隔离」窗口。
  deps.authority.registerVerifierSession(plan.sessionId, {
    workDir: plan.dir,
    allowReadPaths,
    denyReadPaths,
    parentSession: deps.parentSessionId,
  })

  let handle: WorkerAgentHandle
  try {
    handle = await createWorkerAgent({
      agents,
      sessionId: plan.sessionId,
      cwd: plan.dir,
      parentSessionId: deps.parentSessionId,
      provider: deps.provider,
      model: deps.model,
      allowedTools: VERIFIER_ALLOWED_TOOLS,
      role: 'verify',
      profile: 'verifier',
      ...(deps.reasoningEffort === undefined ? {} : { reasoningEffort: deps.reasoningEffort }),
      ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
    })
  } catch (error) {
    deps.authority.releaseSession(plan.sessionId)
    throw error
  }

  const effectiveTimeoutMs = deps.timeoutMs ?? resolveTurnTimeoutMs()
  const brief = buildCleanRoomBrief(spec, evidence, { timeoutMs: effectiveTimeoutMs })
  try {
    await Promise.resolve(handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: brief }],
      source: { kind: 'user' },
    })))
    const settled = await waitIdle(handle.agent, effectiveTimeoutMs)
    if (!settled) {
      try { handle.agent.cancel?.({ kind: 'system' }) } catch { /* 超时取消失败不掩盖主超时 */ }
      throw new Error('clean-room verifier: 子会话未在时限内收敛')
    }
    const summary = await readVerifierSummary(
      deps.dataRoot,
      plan.sessionId,
      deps.summaryWaitMs ?? DEFAULT_SUMMARY_WAIT_MS,
    )
    return {
      sessionId: plan.sessionId,
      workDir: plan.dir,
      verdict: parseCleanRoomVerdict(summary),
      summary,
      brief,
      evidenceCount: evidence.length,
      reproVerified,
    }
  } finally {
    try { await handle.dispose() } catch { /* dispose 失败不掩盖主错误 */ }
    try { deps.authority.releaseSession(plan.sessionId) } catch { /* 释放兜底 */ }
  }
}
