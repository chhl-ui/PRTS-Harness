/**
 * Stage E1 · 探索与共享黑板模型侧工具面（§4.3）：
 *
 * 注册 7 个工具，严格分层授权：
 * - 仅主会话可用（5 个，子会话调用一律 `FORBIDDEN` — 深度上限恒为 1）：
 *   1. `prts_explore_start`
 *   2. `prts_explore_status`
 *   3. `prts_explore_board`
 *   4. `prts_explore_prune`
 *   5. `prts_explore_promote`
 * - 主会话 + 探索分支共享（2 个，探索分支强制锁定所属 `runId` / `branchId` 且继承污点）：
 *   6. `prts_board_post`
 *   7. `prts_board_read`
 */
import { existsSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { resolveTurnTimeoutMs } from '../runtime/agent-turn.ts'
import { realpathBestEffort, resolveWorkspacePath, type Authority } from '../authority/index.ts'
import type { KbStore } from '../kb/index.ts'
import type { WorkerRouteResolver } from '../runtime/worker-routing.ts'
import type { Ledger, ReproCapsule, TaskId } from '../ledger/index.ts'
import type { runCleanRoomVerification } from '../runtime/clean-room-verifier.ts'
import type { MetaAssetInjection } from '../runtime/meta-asset-inject.ts'
import type { ToolRegistry } from '../runtime/task-tools.ts'
import { adjudicateExplorationRun, type BranchCandidateInput } from './adjudicate.ts'
import type { ExplorationBlackboard } from './blackboard.ts'
import { promoteBranchArtifact } from './promote.ts'
import type { ExplorationRunner } from './runner.ts'
import type { ExplorationStore } from './store.ts'
import {
  BOARD_ENTRY_KINDS,
  type BoardEntryKind,
  type BranchSpec,
  type ExplorationBudgetEnvelope,
} from './types.ts'

export interface ExplorationToolsDeps {
  runner: ExplorationRunner
  blackboard: ExplorationBlackboard
  store: ExplorationStore
  ledger: Ledger
  authority: Pick<Authority, 'isSubagentSession' | 'protectedRootPaths'>
  workspace: string
  kb?: Pick<KbStore, 'getChunk'>
  metaAssetInjection?: Pick<MetaAssetInjection, 'recordBranchOutcome'>
  ctx?: { get(name: string): unknown }
  dataRoot?: string
  provider?: string
  model?: string
  resolveWorkerRoute?: WorkerRouteResolver
  onSessionRoute?: (sessionId: string, provider: string, model: string) => void
  adjudicateVerifyFn?: typeof runCleanRoomVerification
}

export interface ExplorationTools {
  names: readonly string[]
  dispose(): void
}

function sessionOf(exec: unknown): string {
  const sid = (exec as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id
  return typeof sid === 'string' ? sid.trim() : ''
}

function requirePrimarySession(
  authority: Pick<Authority, 'isSubagentSession'>,
  exec: unknown,
  toolName: string,
): string {
  const sid = sessionOf(exec)
  if (sid === '') throw new Error(`prts: ${toolName} 无法确定当前会话，拒绝执行`)
  if (authority.isSubagentSession(sid)) {
    throw new Error(`FORBIDDEN: 子会话不能调用 ${toolName}（探索派生深度上限为 1）`)
  }
  return sid
}

function requireNonEmptyStr(v: unknown, label: string): string {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new Error(`prts: ${label} 必须是非空字符串`)
  }
  return v.trim()
}

const KB_CHUNK_REF_RE = /^(?:\[kb:[^\]]+#chunk-\d+\]|kb(?:-dir)?:\/\/[^\s#]+#chunk-\d+)$/i

function validateHighConfidenceEvidenceRefs(
  kind: BoardEntryKind,
  evidenceRefs: readonly string[] | undefined,
  workspace: string,
  protectedRoots: readonly string[],
  kb?: Pick<KbStore, 'getChunk'>,
): void {
  if (kind !== 'finding' && kind !== 'artifact_candidate') return
  if (evidenceRefs === undefined || evidenceRefs.length === 0) {
    throw new Error('prts: evidenceRefs 至少包含一个工作区内已存在文件的绝对路径（finding 亦支持已核实的 [kb:kb://...#chunk-N] 引用）；无法提供可复核证据时请改用 hypothesis/dead_end')
  }
  for (const [index, ref] of evidenceRefs.entries()) {
    if (kind === 'finding' && KB_CHUNK_REF_RE.test(ref)) {
      const hit = kb?.getChunk(ref) ?? null
      if (hit === null) {
        throw new Error(`prts: evidenceRefs[${index}] 引用的 KB 分片不存在或未挂载知识库：${ref}`)
      }
      continue
    }
    if (!isAbsolute(ref)) {
      throw new Error(`prts: evidenceRefs[${index}] 必须是绝对路径：${ref}；相对路径在分支目录/主工作区之间存在解析歧义`)
    }
    const abs = resolveWorkspacePath(ref, {
      workspace,
      protectedRoots,
      paramName: `evidenceRefs[${index}]`,
      label: '黑板证据',
    })
    const real = realpathBestEffort(abs)
    let isFile = false
    try {
      isFile = existsSync(real) && statSync(real).isFile()
    } catch {
      isFile = false
    }
    if (!isFile) {
      throw new Error(`prts: evidenceRefs[${index}] 必须引用工作区内已存在文件：${ref}；先创建产物再写 finding/artifact_candidate，否则改用 dead_end`)
    }
  }
}

function genericOutput() {
  return {
    schema: { type: 'object', additionalProperties: true },
    render: (_args: unknown, value: unknown): { type: 'text'; text: string }[] => [
      { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) },
    ],
  }
}

export function resolveExplorationWaitTimeoutMs(explicit?: unknown, turnTimeoutMs = resolveTurnTimeoutMs()): number {
  if (explicit !== undefined) {
    if (typeof explicit !== 'number' || !Number.isFinite(explicit) || explicit < 1) {
      throw new Error('prts: waitTimeoutMs 必须是 >= 1 的毫秒数')
    }
    return Math.min(1_800_000, Math.floor(explicit))
  }
  return Math.min(120_000, Math.max(5_000, Math.floor(turnTimeoutMs / 2)))
}

export function createExplorationTools(
  tools: ToolRegistry,
  deps: ExplorationToolsDeps,
): ExplorationTools {
  const names: string[] = []
  const disposers: Array<() => void> = []

  const reg = (def: Record<string, unknown> & { name: string }): void => {
    disposers.push(tools.register({
      output: genericOutput(),
      ...def,
    }))
    names.push(def.name)
  }

  reg({
    name: 'prts_explore_start',
    description:
      '对 active 任务启动或追加多分支探索（scout 只读侦察 / deep 深潜，git 仓可用 isolation="worktree"）。'
      + '推荐：phase="scout", wait=true, 2 个互斥 angle 分支；maxWallMs/branchTimeoutMs 需自洽。'
      + 'wait=true 有界等待返回快照（超时分支继续后台运行）；整合期先看 integration.artifactManifest，禁 Start-Sleep 或空等轮询，落盘复核后调 prts_task_add_evidence→prts_task_claim_done。',
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: '探索目标（新建 runId 时必填）' },
        taskId: { type: 'string', description: '可选：active 任务 ID（缺省取绑定任务）' },
        runId: { type: 'string', description: '可选：向已有 runId 追加分支' },
        phase: { type: 'string', enum: ['scout', 'deep'], description: '可选：探索阶段' },
        strategy: { type: 'string', enum: ['funnel', 'race'], description: 'funnel=漏斗收敛（默认）；race=竞速，首个有效候选完成即剪枝其余兄弟分支' },
        branches: {
          type: 'array',
          description: '分支列表（含 role/angle/falsificationCriterion/prompt）',
          items: {
            type: 'object',
            properties: {
              branchId: { type: 'string' },
              role: { type: 'string', enum: ['scout', 'deep'] },
              angle: { type: 'string' },
              falsificationCriterion: { type: 'string' },
              prompt: { type: 'string' },
              contextFiles: { type: 'array', items: { type: 'string' } },
              isolation: {
                type: 'string',
                enum: ['subtask-dir', 'worktree'],
                description: '仅 role=deep 在 git 仓可用 worktree',
              },
            },
            required: ['role', 'angle', 'falsificationCriterion', 'prompt'],
          },
        },
        budget: {
          type: 'object',
          properties: {
            maxBranches: { type: 'number' },
            maxConcurrent: { type: 'number' },
            maxRoundsPerBranch: { type: 'number' },
            maxTotalCostUsd: { type: 'number' },
            maxWallMs: { type: 'number', description: '整次探索硬墙钟（须覆盖串行波次）' },
            branchTimeoutMs: { type: 'number', description: '单分支上限 ms（默认 90000）' },
          },
        },
        wait: { type: 'boolean', description: 'true 时有界等待并返回快照；默认 false' },
        waitTimeoutMs: { type: 'number', description: 'wait=true 最长等待 ms（超时分支继续后台运行）' },
      },
      required: ['branches'],
      additionalProperties: false,
    },
    execute: async (args: unknown, exec: unknown): Promise<unknown> => {
      const sessionId = requirePrimarySession(deps.authority, exec, 'prts_explore_start')
      const a = (args ?? {}) as {
        goal?: unknown
        taskId?: unknown
        runId?: unknown
        phase?: unknown
        strategy?: unknown
        branches?: unknown
        budget?: unknown
        wait?: unknown
        waitTimeoutMs?: unknown
      }
      if (!Array.isArray(a.branches) || a.branches.length === 0) {
        throw new Error('prts: branches 必须是非空分支数组')
      }
      const branches = a.branches as BranchSpec[]
      const existingRunId = typeof a.runId === 'string' && a.runId.trim() !== '' ? a.runId.trim() : undefined

      let runId: string
      if (existingRunId !== undefined) {
        const nextPhase = a.phase === 'scout' || a.phase === 'deep' ? a.phase : undefined
        const added = deps.runner.addBranches(existingRunId, branches, nextPhase)
        runId = existingRunId
        if (a.wait === true) {
          return deps.runner.waitForRun(runId, { timeoutMs: resolveExplorationWaitTimeoutMs(a.waitTimeoutMs) })
        }
        return { runId, addedBranches: added }
      }

      const goal = requireNonEmptyStr(a.goal, 'goal')
      let resolvedTaskId: TaskId
      if (typeof a.taskId === 'string' && a.taskId.trim() !== '') {
        resolvedTaskId = a.taskId.trim() as TaskId
      } else {
        const bound = deps.ledger.taskForSession(sessionId)
        if (bound === undefined) {
          throw new Error('prts: 当前会话未绑定任务，请先创建/激活并绑定任务，或显式传 taskId')
        }
        resolvedTaskId = bound.id
      }
      const phase = a.phase === 'scout' || a.phase === 'deep' ? a.phase : undefined
      const strategy = a.strategy === 'race' || a.strategy === 'funnel' ? a.strategy : undefined
      const res = deps.runner.startRun({
        taskId: resolvedTaskId,
        parentSessionId: sessionId,
        goal,
        ...(phase === undefined ? {} : { phase }),
        ...(strategy === undefined ? {} : { strategy }),
        branches,
        ...(a.budget !== undefined && typeof a.budget === 'object' ? { budget: a.budget as Partial<ExplorationBudgetEnvelope> } : {}),
      })
      runId = res.run.runId
      if (a.wait === true) {
        return deps.runner.waitForRun(runId, { timeoutMs: resolveExplorationWaitTimeoutMs(a.waitTimeoutMs) })
      }
      return res
    },
  })

  reg({
    name: 'prts_explore_status',
    description: '只读查询某次多分支探索的阶段、预算花费、全部分支状态与 integration 整合清单（产物 manifest / 终态禁 prune / 收尾契约）。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '探索主单 runId' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    execute: async (args: unknown, exec: unknown): Promise<unknown> => {
      requirePrimarySession(deps.authority, exec, 'prts_explore_status')
      const a = (args ?? {}) as { runId?: unknown }
      const runId = requireNonEmptyStr(a.runId, 'runId')
      const snap = deps.runner.getRunStatus(runId)
      if (snap === undefined) {
        throw new Error(`prts: exploration run ${runId} does not exist`)
      }
      return snap
    },
  })

  reg({
    name: 'prts_explore_board',
    description: '主会话只读读取指定探索单的共享黑板条目（含 findings / dead_ends / artifact_candidates）；若命中外部不可信来源条目将自动标记会话污点。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        afterSeq: { type: 'number' },
        kind: { type: 'string', enum: [...BOARD_ENTRY_KINDS] },
        limit: { type: 'number' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    execute: async (args: unknown, exec: unknown): Promise<unknown> => {
      const sessionId = requirePrimarySession(deps.authority, exec, 'prts_explore_board')
      const a = (args ?? {}) as { runId?: unknown; afterSeq?: unknown; kind?: unknown; limit?: unknown }
      const runId = requireNonEmptyStr(a.runId, 'runId')
      return deps.blackboard.read({
        runId,
        readerSessionId: sessionId,
        ...(typeof a.afterSeq === 'number' ? { afterSeq: a.afterSeq } : {}),
        ...(typeof a.kind === 'string' ? { kind: a.kind as BoardEntryKind } : {}),
        ...(typeof a.limit === 'number' ? { limit: a.limit } : {}),
      })
    },
  })

  reg({
    name: 'prts_explore_prune',
    description: '剪枝终止一条探索分支并保留其状态（不删除历史样本）。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        branchId: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['runId', 'branchId'],
      additionalProperties: false,
    },
    execute: async (args: unknown, exec: unknown): Promise<unknown> => {
      requirePrimarySession(deps.authority, exec, 'prts_explore_prune')
      const a = (args ?? {}) as { runId?: unknown; branchId?: unknown; reason?: unknown }
      const runId = requireNonEmptyStr(a.runId, 'runId')
      const branchId = requireNonEmptyStr(a.branchId, 'branchId')
      const reason = typeof a.reason === 'string' && a.reason.trim() !== '' ? a.reason.trim() : undefined
      return deps.runner.pruneBranch(runId, branchId, reason)
    },
  })

  reg({
    name: 'prts_explore_promote',
    description: '对核验通过且与最终 schema 一致的分支产物执行边界/结构校验，原子晋升至主工作区并自动登记 K1 证据（勿重复调 prts_task_add_evidence）；需合并/改写时改写主工作区后走 prts_task_add_evidence。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        branchId: { type: 'string' },
        sourcePath: { type: 'string', description: '分支隔离目录内产物的相对或绝对路径' },
        destRelPath: { type: 'string', description: '可选：主工作区目标相对路径（默认 out/<文件名>）' },
        requireFormula: { type: 'boolean' },
        requireRepro: { type: 'boolean' },
        repro: { type: 'object' },
        overwrite: { type: 'boolean' },
        finalizeRun: { type: 'boolean' },
      },
      required: ['runId', 'branchId', 'sourcePath'],
      additionalProperties: false,
    },
    execute: async (args: unknown, exec: unknown): Promise<unknown> => {
      const sessionId = requirePrimarySession(deps.authority, exec, 'prts_explore_promote')
      const a = (args ?? {}) as {
        runId?: unknown
        branchId?: unknown
        sourcePath?: unknown
        destRelPath?: unknown
        requireFormula?: unknown
        requireRepro?: unknown
        repro?: unknown
        overwrite?: unknown
        finalizeRun?: unknown
      }
      const promoted = promoteBranchArtifact(
        {
          store: deps.store,
          ledger: deps.ledger,
          authority: deps.authority,
          workspace: deps.workspace,
          ...(deps.metaAssetInjection === undefined ? {} : { metaAssetInjection: deps.metaAssetInjection }),
        },
        {
          runId: requireNonEmptyStr(a.runId, 'runId'),
          branchId: requireNonEmptyStr(a.branchId, 'branchId'),
          sourcePath: requireNonEmptyStr(a.sourcePath, 'sourcePath'),
          ...(typeof a.destRelPath === 'string' ? { destRelPath: a.destRelPath } : {}),
          actor: { kind: 'model', sessionId },
          ...(a.requireFormula === true ? { requireFormula: true } : {}),
          ...(a.requireRepro === true ? { requireRepro: true } : {}),
          ...(a.repro !== undefined && typeof a.repro === 'object' ? { repro: a.repro as ReproCapsule } : {}),
          ...(a.overwrite === true ? { overwrite: true } : {}),
          ...(a.finalizeRun === false ? { finalizeRun: false } : {}),
        },
      )
      // 定胜出且终结 run 时，立即止损剪枝仍在后台运行或排队的冗余兄弟分支（保留全部历史分支与负结果）。
      const prunedSiblingBranchIds: string[] = []
      if (a.finalizeRun !== false) {
        for (const b of deps.store.listBranches(promoted.runId)) {
          if (b.branchId === promoted.branchId) continue
          if (b.status !== 'queued' && b.status !== 'running') continue
          try {
            deps.runner.pruneBranch(promoted.runId, b.branchId, 'superseded-by-winner')
            prunedSiblingBranchIds.push(b.branchId)
          } catch { /* 剪枝失败不影响已落盘晋升 */ }
        }
      }
      return prunedSiblingBranchIds.length > 0
        ? { ...promoted, prunedSiblingBranchIds }
        : promoted
    },
  })

  reg({
    name: 'prts_explore_adjudicate',
    description:
      '独立复核指定路径：对候选产物做结构校验与同基准 Clean-Room 盲验（验证者不可见分支源码），输出对比矩阵与推荐分支。采信分支产物（含单候选）优先走此路径，严禁整合期亲自全量重算。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        problemSpec: { type: 'string', description: '原始问题定义/方程/验收规范（严禁混入求解源码）' },
        candidates: {
          type: 'array',
          description: '可选：显式指定待验分支列表（缺省自动从黑板 artifact_candidate 收集）',
          items: {
            type: 'object',
            properties: {
              branchId: { type: 'string' },
              artifactPaths: { type: 'array', items: { type: 'string' } },
              workerSourcePaths: { type: 'array', items: { type: 'string' } },
              metricValue: { type: 'number' },
            },
            required: ['branchId'],
          },
        },
        benchmarkPaths: { type: 'array', items: { type: 'string' } },
        tolerance: { type: ['string', 'number'] },
        requireFormula: { type: 'boolean' },
        requireReproCapsule: { type: 'boolean' },
        lowerIsBetter: { type: 'boolean' },
        postToBoard: { type: 'boolean' },
        autoRepairRounds: { type: 'number', description: '宿主托管自纠轮数（0=不自纠，1=初验失败后定向修复1轮并复验）' },
      },
      required: ['runId', 'problemSpec'],
      additionalProperties: false,
    },
    execute: async (args: unknown, exec: unknown): Promise<unknown> => {
      const sessionId = requirePrimarySession(deps.authority, exec, 'prts_explore_adjudicate')
      if (deps.adjudicateVerifyFn === undefined && (deps.ctx === undefined || deps.dataRoot === undefined)) {
        throw new Error('prts: prts_explore_adjudicate 缺少 runtime ctx / dataRoot 依赖')
      }
      const a = (args ?? {}) as {
        runId?: unknown
        problemSpec?: unknown
        candidates?: unknown
        benchmarkPaths?: unknown
        tolerance?: unknown
        requireFormula?: unknown
        requireReproCapsule?: unknown
        lowerIsBetter?: unknown
        postToBoard?: unknown
        autoRepairRounds?: unknown
      }
      const candidates = Array.isArray(a.candidates) ? a.candidates as BranchCandidateInput[] : undefined
      const benchmarkPaths = Array.isArray(a.benchmarkPaths)
        ? a.benchmarkPaths.filter((p): p is string => typeof p === 'string')
        : undefined
      const tolerance = typeof a.tolerance === 'string' || typeof a.tolerance === 'number'
        ? a.tolerance
        : undefined

      return adjudicateExplorationRun(
        {
          ctx: deps.ctx ?? { get: () => undefined },
          store: deps.store,
          blackboard: deps.blackboard,
          authority: deps.authority as Authority,
          ledger: deps.ledger,
          workspace: deps.workspace,
          dataRoot: deps.dataRoot ?? deps.workspace,
          provider: deps.provider ?? 'deepseek-official',
          model: deps.model ?? 'deepseek-chat',
          ...(deps.resolveWorkerRoute === undefined ? {} : { resolveWorkerRoute: deps.resolveWorkerRoute }),
          ...(deps.onSessionRoute === undefined ? {} : { onSessionRoute: deps.onSessionRoute }),
          ...(deps.metaAssetInjection === undefined ? {} : { metaAssetInjection: deps.metaAssetInjection }),
          ...(deps.adjudicateVerifyFn === undefined ? {} : { verifyFn: deps.adjudicateVerifyFn }),
          repairBranch: (r, b, fb, ms) => deps.runner.repairBranch(r, b, fb, ms),
        },
        {
          runId: requireNonEmptyStr(a.runId, 'runId'),
          problemSpec: requireNonEmptyStr(a.problemSpec, 'problemSpec'),
          ...(candidates === undefined ? {} : { candidates }),
          ...(benchmarkPaths === undefined ? {} : { benchmarkPaths }),
          ...(tolerance === undefined ? {} : { tolerance }),
          ...(a.requireFormula === true ? { requireFormula: true } : {}),
          ...(a.requireReproCapsule === true ? { requireReproCapsule: true } : {}),
          ...(a.lowerIsBetter === false ? { lowerIsBetter: false } : {}),
          ...(a.postToBoard === false ? { postToBoard: false } : {}),
          ...(typeof a.autoRepairRounds === 'number' ? { autoRepairRounds: a.autoRepairRounds } : {}),
          parentSessionId: sessionId,
        },
      )
    },
  })

  reg({
    name: 'prts_explore_steer',
    description: '在探索分支运行或排队期间注入中段引导指令（走 agent.steer 或追加排队上下文），仅主会话可用。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        branchId: { type: 'string' },
        instruction: { type: 'string', description: '纠偏/补充引导文本（1..1000 字符）' },
      },
      required: ['runId', 'branchId', 'instruction'],
      additionalProperties: false,
    },
    execute: async (args: unknown, exec: unknown): Promise<unknown> => {
      requirePrimarySession(deps.authority, exec, 'prts_explore_steer')
      const a = (args ?? {}) as { runId?: unknown; branchId?: unknown; instruction?: unknown }
      return deps.runner.steerBranch(
        requireNonEmptyStr(a.runId, 'runId'),
        requireNonEmptyStr(a.branchId, 'branchId'),
        requireNonEmptyStr(a.instruction, 'instruction'),
        { actor: 'lead' },
      )
    },
  })

  reg({
    name: 'prts_board_post',
    description:
      '向所属探索的共享黑板写入一条结构化条目（hypothesis / finding / dead_end / artifact_candidate / question_for_owner），'
      + '正文硬限 500 字符。finding 是未验证分支主张，不是已确认事实；finding 的 evidenceRefs 必须是工作区内已存在文件的绝对路径或已核实的 [kb:kb://...#chunk-N] 引用（artifact_candidate 仅限工作区文件绝对路径）；无法提供时请写 hypothesis/dead_end。探索分支只能写自己所属 runId。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '主会话必填；探索分支可省略（自动锁定所属 runId）' },
        kind: { type: 'string', enum: [...BOARD_ENTRY_KINDS] },
        title: { type: 'string' },
        content: { type: 'string' },
        evidenceRefs: { type: 'array', items: { type: 'string' } },
      },
      required: ['kind', 'title', 'content'],
      additionalProperties: false,
    },
    execute: async (args: unknown, exec: unknown): Promise<unknown> => {
      const sessionId = sessionOf(exec)
      if (sessionId === '') throw new Error('prts: prts_board_post 无法确定当前会话')
      const a = (args ?? {}) as {
        runId?: unknown
        kind?: unknown
        title?: unknown
        content?: unknown
        evidenceRefs?: unknown
      }

      const branch = deps.runner.branchForSession(sessionId)
      let runId: string
      let branchId: string
      if (branch !== undefined) {
        if (typeof a.runId === 'string' && a.runId.trim() !== '' && a.runId.trim() !== branch.runId) {
          throw new Error(`FORBIDDEN: 分支 ${branch.branchId} 只能写入所属探索 ${branch.runId} 的黑板`)
        }
        runId = branch.runId
        branchId = branch.branchId
      } else {
        if (deps.authority.isSubagentSession(sessionId)) {
          throw new Error('FORBIDDEN: 非探索分支子会话不能写入探索黑板')
        }
        runId = requireNonEmptyStr(a.runId, 'runId')
        branchId = 'lead'
      }

      const evidenceRefs = Array.isArray(a.evidenceRefs)
        ? a.evidenceRefs
          .filter((v): v is string => typeof v === 'string')
          .map((v) => v.trim())
          .filter((v) => v !== '')
        : undefined
      const kind = requireNonEmptyStr(a.kind, 'kind') as BoardEntryKind
      validateHighConfidenceEvidenceRefs(kind, evidenceRefs, deps.workspace, deps.authority.protectedRootPaths(), deps.kb)

      return deps.blackboard.post({
        runId,
        branchId,
        sessionId,
        kind,
        title: requireNonEmptyStr(a.title, 'title'),
        content: requireNonEmptyStr(a.content, 'content'),
        ...(evidenceRefs === undefined ? {} : { evidenceRefs }),
      })
    },
  })

  reg({
    name: 'prts_board_read',
    description: '从所属探索的共享黑板读取最新条目（探索分支只能读自己所属 runId；读取含 external 条目将单调传染会话污点）。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '主会话必填；探索分支可省略（自动锁定所属 runId）' },
        afterSeq: { type: 'number' },
        kind: { type: 'string', enum: [...BOARD_ENTRY_KINDS] },
        limit: { type: 'number' },
      },
      additionalProperties: false,
    },
    execute: async (args: unknown, exec: unknown): Promise<unknown> => {
      const sessionId = sessionOf(exec)
      if (sessionId === '') throw new Error('prts: prts_board_read 无法确定当前会话')
      const a = (args ?? {}) as { runId?: unknown; afterSeq?: unknown; kind?: unknown; limit?: unknown }

      const branch = deps.runner.branchForSession(sessionId)
      let runId: string
      if (branch !== undefined) {
        if (typeof a.runId === 'string' && a.runId.trim() !== '' && a.runId.trim() !== branch.runId) {
          throw new Error(`FORBIDDEN: 分支 ${branch.branchId} 只能读取所属探索 ${branch.runId} 的黑板`)
        }
        runId = branch.runId
      } else {
        if (deps.authority.isSubagentSession(sessionId)) {
          throw new Error('FORBIDDEN: 非探索分支子会话不能读取探索黑板')
        }
        runId = requireNonEmptyStr(a.runId, 'runId')
      }

      return deps.blackboard.read({
        runId,
        readerSessionId: sessionId,
        ...(typeof a.afterSeq === 'number' ? { afterSeq: a.afterSeq } : {}),
        ...(typeof a.kind === 'string' ? { kind: a.kind as BoardEntryKind } : {}),
        ...(typeof a.limit === 'number' ? { limit: a.limit } : {}),
      })
    },
  })

  return {
    names,
    dispose(): void {
      for (const off of disposers.splice(0)) {
        try { off() } catch { /* ignore */ }
      }
      names.length = 0
    },
  }
}
