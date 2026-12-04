/**
 * 子任务派生（设计见 `docs/design-session-identity.md` §3.2）。
 *
 * 分两层：
 * 1. **纯函数**（`planSubtask` / `ensureSubtaskDir`）——taskId 白名单、派生目录、
 *    realpath 越界复验。安全面，可独立测。
 * 2. **编排**（`spawnSubtask`）——先注册会话再 create、等收敛、取摘要、dispose 后释放。
 *    顺序写死：先注册后创建，消除「已创建但未注册」的窗口（那窗口里子会话会以主会话
 *    权限运行）。
 *
 * 不碰账本、不碰模型工具面；`prts_subtask` 工具由 `createSubtaskTool` 单独给出，
 * 派生闸（子会话不可再开）也在那里。
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

import { isWithin, realpathBestEffort, resolveWorkspacePath } from '../authority/index.ts'
import type { Authority } from '../authority/index.ts'
import { assistantAfterSeq, resolveTurnTimeoutMs, waitIdle } from './agent-turn.ts'
import { prematerializeLocalWriteGrant } from '../sandbox/workspace-acl.ts'
import { isLocalLoopbackBaseUrl } from './anthropic-sse-compat.ts'
import type { LocalGpuMutex } from './gpu-mutex.ts'
import { createWorkerAgent, type WorkerAgentsService } from './worker-agent.ts'
import type { WorkerRouteResolver } from './worker-routing.ts'

export interface SubtaskPlan {
  /** 规范化后的 taskId（已过白名单）。 */
  taskId: string
  /** 注册键 = agent 会话 id。 */
  sessionId: string
  /** 子会话的工作目录（已 realpath 归一）。 */
  dir: string
}

export const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/

const SUBTASK_BASE = '.prts-subtask'

/**
 * 计算子任务的会话 id、工作目录与注册键。**纯计算，不建目录**。
 *
 * 校验顺序刻意写死：先白名单（拦 `..` / 绝对路径 / 分隔符），再归一复验
 * （拦符号链接等白名单拦不住的形态）。两步都在写入或创建 agent 之前。
 */
export function planSubtask(workspace: string, rawTaskId: string): SubtaskPlan {
  if (typeof rawTaskId !== 'string' || !TASK_ID.test(rawTaskId)) {
    throw new Error(`subtask: invalid taskId ${JSON.stringify(rawTaskId)}`)
  }
  const root = realpathBestEffort(workspace)
  const base = join(root, SUBTASK_BASE)
  const dir = join(base, rawTaskId)
  const real = realpathBestEffort(dir)
  // 归一后必须在 base 下，且不越出 workspace 根——两道都查，防止 base 本身被替换成链接。
  if (!isWithin(real, base) || !isWithin(real, root)) {
    throw new Error(`subtask: derived dir escapes workspace: ${dir}`)
  }
  return { taskId: rawTaskId, sessionId: `subtask-${rawTaskId}`, dir: real }
}

/** 建派生目录（幂等）。只应在 `planSubtask` 通过后调用。 */
export function ensureSubtaskDir(plan: SubtaskPlan): void {
  mkdirSync(plan.dir, { recursive: true })
  if (process.platform === 'win32' && process.env.PRTS_SANDBOX_BACKEND !== 'appcontainer') {
    try {
      prematerializeLocalWriteGrant(plan.dir)
    } catch { /* 缺少 WO 或测试受限目录时不阻断建目录 */ }
  }
}

export const DEFAULT_SUBTASK_ALLOWED_TOOLS = [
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
  'prts_board_post',
  'prts_board_read',
] as const

type SubtaskScopedTools = {
  restrict?: (filter: { allow: readonly string[] }) => unknown
  definitions?: () => Array<{ name?: unknown }>
}

/**
 * 收窄子会话工具面，剔除账本/技能/意图/派生等仅属主会话的工具。
 * 与已注册工具名取交集，避免 win32 缺 `bash`、非 win32 缺 `pwsh` 或精简桩抛 `ToolNotFoundError`。
 */
export function applySubtaskToolPolicy(scoped: unknown, allowed?: readonly string[]): void {
  const service = scoped as SubtaskScopedTools | null | undefined
  if (typeof service?.restrict !== 'function') return
  const candidate = allowed ?? DEFAULT_SUBTASK_ALLOWED_TOOLS
  let allow: string[]
  if (typeof service.definitions === 'function') {
    const registered = new Set(
      service.definitions()
        .map((d) => (typeof d?.name === 'string' ? d.name : ''))
        .filter((n) => n !== ''),
    )
    allow = candidate.filter((name) => registered.has(name))
  } else {
    allow = [...candidate]
  }
  try {
    service.restrict({ allow })
  } catch (error) {
    console.error(`[prts] subtask: tools.restrict failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export interface SubtaskTimeoutOptions {
  explicitTimeoutMs?: number
  parentTurnStartedAtMs?: number
  parentTurnTimeoutMs?: number
  nowMs?: number
  env?: NodeJS.ProcessEnv
}

/**
 * 计算子任务等待收敛超时：优先显式覆盖，其次受父回合剩余时间（预留收尾窗口）与本地 75s 上限约束。
 */
export function resolveSubtaskTimeoutMs(opts: SubtaskTimeoutOptions = {}): number {
  if (opts.explicitTimeoutMs !== undefined) return opts.explicitTimeoutMs
  const env = opts.env ?? process.env
  const rawTurn = opts.env?.PRTS_TURN_TIMEOUT_MS
  const parsedTurn = rawTurn === undefined ? Number.NaN : Number(rawTurn)
  const parentBudget = opts.parentTurnTimeoutMs
    ?? (Number.isFinite(parsedTurn) && parsedTurn > 0 ? Math.floor(parsedTurn) : resolveTurnTimeoutMs())
  const rawOverride = env.PRTS_SUBTASK_TIMEOUT_MS
  const override = rawOverride === undefined ? Number.NaN : Number(rawOverride)
  const baseCap = Number.isFinite(override) && override > 0
    ? Math.floor(override)
    : (isLocalLoopbackBaseUrl(env.DEEPSEEK_BASE_URL) ? Math.min(parentBudget, 75_000) : parentBudget)
  if (opts.parentTurnStartedAtMs === undefined) return baseCap
  const elapsed = Math.max(0, (opts.nowMs ?? Date.now()) - opts.parentTurnStartedAtMs)
  const reserve = Math.min(25_000, Math.floor(parentBudget * 0.2))
  const remaining = parentBudget - elapsed - reserve
  return Math.max(15_000, Math.min(baseCap, remaining))
}

// ── 编排层 ─────────────────────────────────────────────────────────────

export interface SpawnSubtaskDeps {
  /** 只用到 `get('agents')`——与 chat.ts 同一取法。 */
  ctx: { get(name: string): unknown }
  authority: Authority
  workspace: string
  dataRoot: string
  parentSessionId: string
  provider: string
  model: string
  resolveWorkerRoute?: WorkerRouteResolver
  onSessionRoute?: (sessionId: string, provider: string, model: string) => void
  /** 可选本机 GPU 后台容量锁：本地路由子任务受其串行保护，避免与前台/其他后台叠槽。 */
  gpuMutex?: LocalGpuMutex
  /** 等子会话收敛的上限，默认由 `resolveSubtaskTimeoutMs` 计算。 */
  timeoutMs?: number
  /** 读取父会话当前回合起点，用于按剩余预算裁剪子任务超时。 */
  parentTurnStartedAtMs?: (sessionId: string) => number | undefined
  /** 子会话允许的工具白名单；缺省使用 `DEFAULT_SUBTASK_ALLOWED_TOOLS`。 */
  allowedTools?: readonly string[]
  /**
   * 等摘要正文落盘的上限，默认 30s。
   *
   * 与 `timeoutMs` 分开是因为两者等的东西不同：前者等回合收敛，后者等**日志落盘**。
   * 实测子会话日志的正文可能比 waitIdle 返回晚 3.6 秒（2026-11-07 真机：
   * createdAt 1794029664762，含正文的 assistant/message 在 1794029668387 落盘，
   * 而旧实现只有 30×100ms 固定窗口，必然读到空串）。
   */
  summaryWaitMs?: number
}

export interface SubtaskResult {
  sessionId: string
  summary: string
  workDir: string
}

export type SubtaskMode = 'general' | 'verify'

export interface SpawnSubtaskOptions {
  /** 交给子会话只读参考的主工作区文件路径（绝对或相对主工作区）。 */
  contextFiles?: readonly string[]
  /** `'general'` 普通分工；`'verify'` 启用 Clean-Room 读隔离核验模式。 */
  mode?: SubtaskMode
  /** 仅 `mode='verify'` 有效：禁止子会话读取的主工作区源码/草稿路径。 */
  denyReadPaths?: readonly string[]
}

function buildSubtaskPrompt(
  workspace: string,
  workDir: string,
  task: string,
  contextFiles: readonly string[],
  mode: SubtaskMode,
): string {
  const header: string[] = [
    '[子任务上下文]',
    `主工作区(只读参考): ${workspace}`,
    `你的可写目录(cwd): ${workDir}`,
  ]
  if (contextFiles.length > 0) {
    header.push('参考文件(只读):')
    for (const f of contextFiles) header.push(`- ${f}`)
  }
  if (mode === 'verify') {
    header.push(
      '独立核验纪律: 系统已启用 Clean-Room 读隔离，不得依赖被隔离的求解源码；'
      + '请用独立算法/解析式/守恒律复算给定产物并给出明确结论与误差数据。',
      '输出格式: 最终回复不超过 15 行，首行必须为 VERDICT: PASS 或 VERDICT: FAIL，'
      + '随后仅列独立复算关键数值、误差与差异项。',
    )
  }
  header.push(
    '执行纪律: 保持简洁高效，直接用 1-2 个脚本完成核验并立刻返回精炼结论（无需额外建账本步骤或冗长推演）。'
    + '一次写全验证脚本并运行出结论；覆写已有文件前先 read 或直接新建脚本文件，不要反复试错。',
  )
  return `${header.join('\n')}\n\n[任务要求]\n${task}`
}

/**
 * 本地回环推理后端下，子会话默认采用 `'low'` 思考强度（`thinking.budget_tokens=384`），
 * 避免父+子会话串联超过单轮总时限；支持 `PRTS_SUBTASK_EFFORT=low|high|max|default|inherit` 覆盖。
 */
export function resolveSubtaskReasoningEffort(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.PRTS_SUBTASK_EFFORT?.trim().toLowerCase()
  if (raw === 'default' || raw === 'inherit') return undefined
  if (raw === 'low' || raw === 'high' || raw === 'max') return raw
  return isLocalLoopbackBaseUrl(env.DEEPSEEK_BASE_URL) ? 'low' : undefined
}

interface AgentLike {
  status: string
  followup(m: unknown): void
  cancel?(c: unknown): void
}

interface AgentHandleLike {
  agent: AgentLike
  dispose(): Promise<void>
}

/**
 * 派生子会话并拿回摘要。
 *
 * 失败方向全是 fail-closed：agents 服务缺失 / create 失败 / 超时不收敛——都会
 * 释放已注册的会话身份（不留下「幽灵子会话」），并把错误抛给调用方。
 */
export async function spawnSubtask(
  deps: SpawnSubtaskDeps,
  task: string,
  rawTaskId?: string,
  opts?: SpawnSubtaskOptions,
): Promise<SubtaskResult> {
  if (typeof task !== 'string' || task.trim() === '') {
    throw new Error('subtask: task 必须是非空字符串')
  }
  const mode: SubtaskMode = opts?.mode ?? 'general'
  if (mode !== 'general' && mode !== 'verify') {
    throw new Error(`subtask: 非法 mode ${String(mode)}（仅支持 general | verify）`)
  }
  if (opts?.denyReadPaths !== undefined && opts.denyReadPaths.length > 0 && mode !== 'verify') {
    throw new Error("subtask: denyReadPaths 仅在 mode='verify' 时可用")
  }

  const protectedRoots = deps.authority.protectedRootPaths()
  const resolvedContextFiles = (opts?.contextFiles ?? []).map((p) =>
    resolveWorkspacePath(p, {
      workspace: deps.workspace,
      protectedRoots,
      paramName: 'contextFiles',
      label: '子任务参考文件',
    }),
  )
  const resolvedDenyPaths = (opts?.denyReadPaths ?? []).map((p) =>
    resolveWorkspacePath(p, {
      workspace: deps.workspace,
      protectedRoots,
      paramName: 'denyReadPaths',
      label: '隔离源码路径',
    }),
  )

  const taskId = rawTaskId ?? randomUUID().replace(/-/g, '').slice(0, 12)
  let plan = planSubtask(deps.workspace, taskId)
  const existingSessions = deps.authority.auditLog?.listSessions?.()
  if (existingSessions !== undefined && existingSessions.some((s) => s.sessionId === plan.sessionId)) {
    const retryId = `${taskId.slice(0, 57)}-${randomUUID().replace(/-/g, '').slice(0, 6)}`
    plan = planSubtask(deps.workspace, retryId)
  }
  ensureSubtaskDir(plan)

  const agents = deps.ctx.get('agents') as WorkerAgentsService | undefined
  if (agents === undefined) throw new Error('subtask: agents service unavailable')

  // 先注册后创建：反过来会留一个「已创建但未注册」的窗口。
  if (mode === 'verify') {
    deps.authority.registerVerifierSession(plan.sessionId, {
      workDir: plan.dir,
      allowReadPaths: resolvedContextFiles,
      denyReadPaths: resolvedDenyPaths,
      parentSession: deps.parentSessionId,
    })
  } else {
    deps.authority.registerSessionRoots(plan.sessionId, [plan.dir], deps.parentSessionId)
  }
  let handle: AgentHandleLike
  let resolvedIsLocal = isLocalLoopbackBaseUrl(process.env.DEEPSEEK_BASE_URL)
  try {
    const resolvedRoute = deps.resolveWorkerRoute?.({
      profile: mode === 'verify' ? 'verifier' : 'analyst',
      role: mode === 'verify' ? 'verify' : 'general',
    })
    if (resolvedRoute !== undefined) resolvedIsLocal = resolvedRoute.isLocal
    handle = await createWorkerAgent({
      agents,
      sessionId: plan.sessionId,
      cwd: plan.dir,
      parentSessionId: deps.parentSessionId,
      provider: resolvedRoute?.provider ?? deps.provider,
      model: resolvedRoute?.model ?? deps.model,
      allowedTools: deps.allowedTools,
      role: mode === 'verify' ? 'verify' : 'general',
      profile: mode === 'verify' ? 'verifier' : 'analyst',
      ...(resolvedRoute?.reasoningEffort === undefined ? {} : { reasoningEffort: resolvedRoute.reasoningEffort }),
      ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
    })
  } catch (error) {
    deps.authority.releaseSession(plan.sessionId)
    throw error
  }

  const promptText = (resolvedContextFiles.length > 0 || mode === 'verify')
    ? buildSubtaskPrompt(deps.workspace, plan.dir, task, resolvedContextFiles, mode)
    : task

  let gpuRelease: (() => void) | undefined
  try {
    const timeoutMs = resolveSubtaskTimeoutMs({
      explicitTimeoutMs: deps.timeoutMs,
      parentTurnStartedAtMs: deps.parentTurnStartedAtMs?.(deps.parentSessionId),
    })
    const startedAt = Date.now()
    if (resolvedIsLocal && deps.gpuMutex !== undefined && deps.gpuMutex.enabled) {
      const waitCtrl = new AbortController()
      const waitTimer = setTimeout(() => waitCtrl.abort(new Error('subtask: 等待本机 GPU 槽位超时')), timeoutMs)
      try {
        gpuRelease = await deps.gpuMutex.acquireBackground(`subtask:${plan.taskId}`, waitCtrl.signal)
      } finally {
        clearTimeout(waitTimer)
      }
    }
    const remainingMs = Math.max(1_000, timeoutMs - (Date.now() - startedAt))
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: promptText }],
      source: { kind: 'user' },
    }))
    const settled = await waitIdle(handle.agent, remainingMs)
    if (!settled) {
      try { handle.agent.cancel?.({ kind: 'system' }) } catch { /* 超时取消失败不掩盖主错误 */ }
      throw new Error('subtask: 子会话未在时限内收敛')
    }
    // 摘要落盘晚于回合收敛，而且**晚多久不确定**：实测健康检查子会话的正文比
    // waitIdle 返回晚 3.6 秒。旧实现是固定 30×100ms 窗口，到点即放弃——晚到就返回
    // 空串，父会话看到「回执缺正文」。
    //
    // 现在的退出条件是「日志停止增长」而不是「时间到」：
    //   - 出现正文 → 立刻收；
    //   - 已有事件但 seq 连续 10 秒不变 → 子会话合法地没产出文本，返回空串（不造假摘要）。
    //     阈值不能小：模型在两个 step 之间停顿数秒是常态（实测 0.9s/步，但推理步可能更久），
    //     判太早会把还在跑的子会话当成"没话说"。
    let summary = ''
    let lastSeq = -1
    let quietTicks = 0
    const deadline = Date.now() + (deps.summaryWaitMs ?? 30_000)
    while (Date.now() < deadline) {
      const read = assistantAfterSeq(deps.dataRoot, plan.sessionId, 0)
      if (read.text.trim() !== '') { summary = read.text; break }
      if (read.seq > 0) {
        if (read.seq === lastSeq) quietTicks += 1
        else { quietTicks = 0; lastSeq = read.seq }
        if (quietTicks >= 100) break
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    return { sessionId: plan.sessionId, summary, workDir: plan.dir }
  } finally {
    gpuRelease?.()
    try { await handle.dispose() } catch { /* dispose 失败不掩盖主错误 */ }
    deps.authority.releaseSession(plan.sessionId)
  }
}

// ── 模型工具面 ─────────────────────────────────────────────────────────

/** 只用到 register 一个方法（与 task-tools.ts 的 ToolRegistry 同构）。 */
export interface SubtaskToolRegistry {
  register(definition: unknown): () => void
}

export interface SubtaskTool {
  /**
   * 注册回执：`startRuntime().toolNames` 用它保持工具面清单完整。
   * 2026-11-14 审计发现这里没有 names，于是 `prts_subtask` 注册了却不在回执里，
   * 而 `toolNames` 自己的注释写着「漏一个工具集，相关断言会静默变绿」。
   */
  names: readonly string[]
  dispose(): void
}

/**
 * 工具面 deps：`parentSessionId` **不是固定入参**——每次 execute 从调用方会话取，
 * 否则一个工具实例只能服务一个父会话。
 */
export type SubtaskToolDeps = Omit<SpawnSubtaskDeps, 'parentSessionId'>

/**
 * 注册 `prts_subtask`。派生闸：
 * - 只有主会话可调（`authority.isSubagentSession` 为真 → 拒）——子会话不能再开子会话，
 *   深度上限因此恒为 1，不依赖 `delegationDepth`（框架没有上限逻辑）。
 * - taskId 由 `planSubtask` 白名单校验；不传则用随机 12 位。
 * - 取不到调用方 sessionId → 拒（fail-closed，不猜父会话）。
 */
export function createSubtaskTool(
  tools: SubtaskToolRegistry,
  deps: SubtaskToolDeps,
): SubtaskTool {
  const off = tools.register({
    name: 'prts_subtask',
    description:
      '把一件独立工作交给子会话执行，只拿回摘要。子会话有自己受限的工作目录（'
      + deps.workspace + ' 下的 .prts-subtask/），看不到主会话的对话上下文；'
      + '可通过 contextFiles 传入主工作区参考文件（只读），或传 mode="verify" + denyReadPaths 启用 Clean-Room 独立核验模式。'
      + '它跑完只回一段文本，不把中间过程带回来。',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '交给子会话的任务，写清楚要产出什么' },
        taskId: { type: 'string', description: '可选短标识（字母数字下划线连字符，≤64）' },
        contextFiles: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：主工作区内供子会话只读参考的文件路径列表（绝对或相对工作区）',
        },
        mode: {
          type: 'string',
          enum: ['general', 'verify'],
          description: "可选：'general' 普通分工（默认），'verify' Clean-Room 独立核验模式",
        },
        denyReadPaths: {
          type: 'array',
          items: { type: 'string' },
          description: "可选（仅 mode='verify' 有效）：禁止核验子会话读取的求解源码/草稿路径",
        },
      },
      required: ['task'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          summary: { type: 'string' },
          workDir: { type: 'string' },
        },
        required: ['sessionId', 'summary'],
      },
      // DSH 的 render 契约是 (args, value)。写成单参数时收到的是 **args**，
      // `v?.summary` 永远 undefined，回执会退化成入参 JSON——模型只能看到
      // 自己传的 task/taskId，拿不到子会话的正文（2026-11-07 真机复现）。
      render: (_args: unknown, value: unknown): { type: 'text'; text: string }[] => {
        const v = value as { summary?: unknown }
        return [{ type: 'text', text: typeof v?.summary === 'string' ? v.summary : JSON.stringify(value) }]
      },
    },
    execute: async (args: unknown, exec: unknown): Promise<unknown> => {
      const a = (args ?? {}) as {
        task?: unknown
        taskId?: unknown
        contextFiles?: unknown
        mode?: unknown
        denyReadPaths?: unknown
      }
      if (typeof a.task !== 'string' || a.task.trim() === '') {
        throw new Error('prts: task 必须是非空字符串')
      }
      if (a.taskId !== undefined && typeof a.taskId !== 'string') {
        throw new Error('prts: taskId 必须是字符串')
      }
      const parseStringArray = (raw: unknown, field: string): string[] | undefined => {
        if (raw === undefined) return undefined
        if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string' || item.trim() === '')) {
          throw new Error(`prts: ${field} 必须是非空字符串数组`)
        }
        return raw as string[]
      }
      const contextFiles = parseStringArray(a.contextFiles, 'contextFiles')
      const denyReadPaths = parseStringArray(a.denyReadPaths, 'denyReadPaths')
      let mode: SubtaskMode | undefined
      if (a.mode !== undefined) {
        if (a.mode !== 'general' && a.mode !== 'verify') {
          throw new Error("prts: mode 必须是 'general' 或 'verify'")
        }
        mode = a.mode
      }
      const sessionId = (exec as { agent?: { session?: { id?: string } } })?.agent?.session?.id ?? ''
      if (sessionId === '') throw new Error('prts: 无法确定当前会话，拒绝派生')
      if (deps.authority.isSubagentSession(sessionId)) {
        throw new Error('prts: 子会话不能再开子会话（深度上限 1）')
      }
      return spawnSubtask(
        { ...deps, parentSessionId: sessionId },
        a.task,
        a.taskId,
        { contextFiles, mode, denyReadPaths },
      )
    },
  })
  return { names: ['prts_subtask'], dispose: off }
}
