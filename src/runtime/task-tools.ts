/**
 * 模型侧账本工具集（D2）+ D1 的结构前置（stepNo 分配器、账本工具排除名单）。
 *
 * ## 权限边界
 *
 * 工具清单严格来自 `MODEL_OPS`（src/ledger/ledger.ts:122-125）——库里已经声明了
 * 「模型可调哪些方法」，这里只做翻译，不新增权限。`activate` / `cancel` /
 * `setBudget` / `resumeFromStop` / `verify` / `ownerAccept` / `ownerReject` 属于
 * 固定 actor 通道（AGENTS.md「固定 actor 通道契约」），不注册为工具。
 *
 * actor 在每次 execute 内现场构造 `{kind:'model', sessionId}`：注册发生在 boot 之后，
 * 那时没有会话上下文，捕获不到 sessionId。
 *
 * ## 归属校验
 *
 * `ledger.perm`（ledger.ts:303-312）只判 actor.kind，不判任务归属——模型传别人的
 * taskId 会被照做。所以工具层必须自己做：显式 taskId 必须等于本会话绑定的任务。
 *
 * ## 这些工具不经过 K2a guard
 *
 * `classify`（authority/classify.ts:39-41）对未登记的工具名走 default 分支返回
 * `tool:<name>`，而 start.ts 的 guard 与 pre-execute 只过滤 `fs.read:`/`fs.write:`/
 * `fs.delete:` 前缀。两者叠加的结果是「不经判定」，这是分类器的实现后果，不是授权
 * 设计——不能当成「已授权」来读。因此：
 *  - 新增任何**带文件路径参数**的工具，必须自建路径域收敛，不得假定这里是安全的；
 *  - `prts_task_add_evidence` 是唯一涉文件读取的工具，用
 *    `isWithin(realpathBestEffort(...))` 做「工作区包含 + protectedRoots 排除」双重硬判。
 *    不用 `authority.guard(cap.fsRead)`：guard 承载带状态的授权语义（grant / once），
 *    拿它做输入域校验会因一次工作区外批准永久扩大读取半径。
 */
import { extname } from 'node:path'
import { verifyArtifact } from '../artifacts/index.ts'
import { resolveWorkspacePath } from '../authority/index.ts'
import type { Authority } from '../authority/index.ts'
import type {
  Actor,
  Ledger,
  ReproCapsule,
  StepRecord,
  TaskBlockedReason,
  TaskId,
  TaskReviewBrief,
  TaskSnapshot,
} from '../ledger/index.ts'

/** 只用到 register 这一个方法——不把整个 tools 服务拖进依赖。 */
export interface ToolRegistry {
  register(definition: unknown): () => void
}

interface ToolExec {
  readonly callId: unknown
  readonly agent?: { session?: { id?: string } }
}

/**
 * 账本写操作工具名清单：这些工具自身要写 K1 账本，它的调用不能再被 tools/execute
 * 钩子自动记账。不排除的后果：stepNo 序列被工具的自身写操作驱动，E8 的步骤断言
 * 会随「模型调了几次任务工具」漂移；prts_task_step_begin 的显式发号还会与钩子
 * 自动发号撞同一 stepNo（ledger.beginStep 对同号不同 name 抛 UNEXPECTED_STEP，
 * src/ledger/ledger.ts:663-665）。
 *
 * 名单是显式的而不是只靠前缀：新增工具必须在这里登记，否则会打一次 stderr。
 */
export const LEDGER_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'prts_task_create',
  'prts_task_list',
  'prts_task_get',
  'prts_task_note',
  'prts_task_set_resume',
  'prts_task_step_begin',
  'prts_task_step_end',
  'prts_task_step_retry',
  'prts_task_add_evidence',
  'prts_task_claim_done',
  'prts_task_block',
  'prts_task_unblock',
  'prts_task_pause',
  'prts_task_resume',
])

/**
 * `prts_task_claim_done` 的工具说明。
 *
 * 为什么专门要求「独立复核」：2026-11-14 真实任务循环第 1 轮（本地 Strata，13 次工具
 * 调用做「统计 .md 总行数」）实测——模型在 `claim_done` 前的自校是「条目求和 = 首行
 * total」，**同一份数据内部自洽**，而 ground truth 差 375 行：它用 `Measure-Object -Line`
 * 数出了非空行（876），不是总行数（1251），自己也把口径写进了 note，但没有任何一步
 * 用另一种方法核对过那个数。自洽不是复核；复核必须独立于主路径（换工具 / 换口径 /
 * 重新读落盘产物），否则「自校通过」会一直等价于「对」。
 *
 * 后半句「你不能自己判定完成」是 verify 语义的锚点，不许删：任务的终裁在博士
 * （`/accept`），工具只负责把任务送进 verifying。
 */
export const CLAIM_DONE_DESCRIPTION =
  '声明任务已完成。任务进入 verifying，等待博士 /accept 裁决；你不能自己判定完成。'
  + '完成前必须做一次独立于主路径的复核（换工具 / 换口径 / 重新读落盘产物），'
  + '并把复核方法与结果写进 evidence——同一份数据内部自洽（如条目求和等于首行合计）不算复核。'
  + '建议附 review（30 秒审查面：核心假设 assumptions、未验证盲区 blindSpots、风险边界 riskBoundary、取舍依据 tradeoffs、独立复核口径 verification）；'
  + '若关键一手来源缺失或被拒权，严禁凭记忆猜测后调用本工具，必须改用 prts_task_block 诚实停工。'

/** 前缀兜底：漏登记的工具也不会自记账，但会打一次 stderr 让名单漂移可见。 */
const LEDGER_TOOL_PREFIX = 'prts_task_'
const warnedUnregistered = new Set<string>()

/**
 * 该工具调用是否属于「账本自身写操作」（因而不进自动记账）。
 *
 * 先查显式名单，命中即免记账；名字带 prts_task_ 前缀但未登记时仍然免记账
 * （宁可不记账也不能自记账），并对该名字首次出现打一条 stderr 提示补登记。
 */
export function isLedgerTool(name: string): boolean {
  if (LEDGER_TOOL_NAMES.has(name)) return true
  if (!name.startsWith(LEDGER_TOOL_PREFIX)) return false
  if (!warnedUnregistered.has(name)) {
    warnedUnregistered.add(name)
    console.warn(
      `[prts] 账本工具 '${name}' 未登记进 LEDGER_TOOL_NAMES，已按前缀排除自动记账；`
      + '请补登记，否则工具面与排除名单会静默漂移',
    )
  }
  return true
}

export interface StepAllocator {
  /** 为该任务分配下一个 step 号；进程内单点自增，永不回退。 */
  next(taskId: TaskId): number
}

/**
 * stepNo 单点分配器。
 *
 * 为什么需要：`beginStep` 要求调用方自带 stepNo（src/ledger/ledger.ts:648-651），
 * 而账本没有发号 API。自动记账钩子与模型侧 prts_task_step_begin 若各自推导
 * （钩子曾用 `steps().length + 1`），模型显式 beginStep 之后两条路径必然撞号。
 *
 * 取号规则：进程内 Map 优先；冷启动（或该任务首次发号）时用账本投影里的
 * **max(step_no) + 1**，不是 `steps().length + 1`——step_no 可以出现空洞
 * （owner retry unknown step、历史导入、上一进程在 beginStep 失败前已发号），
 * length+1 在空洞场景下会撞已有行。这是可重建的缓存，不是事实。
 *
 * 已知边界：跨进程（supervisor 重启）各自冷启动，若两个进程同时给同一任务发号
 * 仍可能撞号；当前写入路径单进程（chat/runtime 同进程），不引入跨进程协调。
 */
export function createStepAllocator(ledger: Ledger): StepAllocator {
  const cursors = new Map<string, number>()
  return {
    next(taskId: TaskId): number {
      const cached = cursors.get(taskId)
      let stepNo: number
      if (cached === undefined) {
        let max = 0
        for (const s of ledger.steps(taskId)) {
          if (s.stepNo > max) max = s.stepNo
        }
        stepNo = max + 1
      } else {
        stepNo = cached
      }
      cursors.set(taskId, stepNo + 1)
      return stepNo
    },
  }
}

export interface TaskToolDeps {
  ledger: Ledger
  allocator: StepAllocator
  /** 工作区根：addEvidence 的路径域上界，也是相对路径的解析基点。 */
  workspace: string
  /** 只用到 protectedRootPaths()——与 guard 判定同源的受保护根。 */
  authority: Pick<Authority, 'protectedRootPaths'>
}

export interface TaskTools {
  /** 本次实际注册的工具名（不是手写常量），用于「工具面 vs owner 通道」的静态断言。 */
  names: readonly string[]
  /** 本会话最近一次模型创建的 draft 任务；进程内易失提示，不是账本事实。 */
  draftTaskForSession(sessionId: string): TaskId | undefined
  dispose(): void
}

interface ToolContext {
  sessionId: string
  callId: string
  model: Actor
  /** 显式 taskId 原文（未解析）；undefined 表示按会话绑定取。 */
  explicitTaskId: unknown
}

const TASK_ID_PARAM = {
  taskId: {
    type: 'string',
    description: '任务 id。省略时取本会话当前绑定的任务。',
  },
} as const

function textRender(value: unknown): { type: 'text'; text: string }[] {
  const v = value as { message?: unknown }
  return [{ type: 'text', text: typeof v?.message === 'string' ? v.message : JSON.stringify(value) }]
}

/** 输出 schema 的统一形状：message 用于终端渲染，其余字段给模型看。 */
function outSchema(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    schema: {
      type: 'object',
      properties: { message: { type: 'string' }, ...extra },
      required: ['message'],
      additionalProperties: true,
    },
    render: (_args: unknown, value: unknown) => textRender(value),
  }
}

function summarize(snap: TaskSnapshot): Record<string, unknown> {
  return { taskId: snap.id, phase: snap.phase, revision: snap.revision }
}

/**
 * 模型侧阅读现场的规模上限。
 *
 * 为什么要有上限：账本没有步骤上限（长任务可以几百步），一次全量喂进上下文
 * 会挤掉记忆/技能等注入链。超限时只给**最近** N 条（最新的进展最有判断价值），
 * 同时 `stepCount` 仍报真实总数，模型不会把「看到的条数」当成「全部步数」。
 */
const MAX_STEPS_IN_DETAIL = 20
const MAX_EVIDENCE_IN_DETAIL = 10

/** 模型判断「做到哪」「有没有开始」的最小充分集。 */
interface StepFacts {
  stepCount: number
  lastStepNo: number | null
  lastStepStatus: StepRecord['status'] | null
  failedStepNos: number[]
}

function factsFrom(steps: readonly StepRecord[]): StepFacts {
  const last = steps.length > 0 ? steps[steps.length - 1] : undefined
  return {
    stepCount: steps.length,
    lastStepNo: last?.stepNo ?? null,
    lastStepStatus: last?.status ?? null,
    failedStepNos: steps.filter((s) => s.status === 'failed').map((s) => s.stepNo),
  }
}

function stepFacts(ledger: Ledger, taskId: TaskId): StepFacts {
  return factsFrom(ledger.steps(taskId))
}

/**
 * `prts_task_get` 的返回体：把 `TaskSnapshot` 里本来就有的现场 + `steps()` / `evidence()`
 * 一并交给模型。
 *
 * 为什么必须有：2026-11-14 的 V1-10 resume 实测里，任务停在「已批准、未执行」、账本 0 步，
 * 模型只拿到 `{taskId, phase, revision}`，无法确认「还没开始」，于是自己写 sqlite 脚本翻库，
 * 34 次工具调用后用尽回合时限。数据一直在库里，缺的只是这个出口。
 *
 * 纯读，不改任何状态；归属校验在调用方 `taskIdOf` 里，不在这里放宽。
 */
interface TaskDetail {
  taskId: TaskId
  title: string
  objective: string
  phase: TaskSnapshot['phase']
  revision: number
  stepCount: number
  steps: Array<{ stepNo: number; name: string; status: StepRecord['status'] }>
  stepsTruncated: boolean
  lastStepNo: number | null
  lastStepStatus: StepRecord['status'] | null
  failedStepNos: number[]
  evidence: Array<{ artifactPath: string; sha256: string; producedBy: string }>
  resume: TaskSnapshot['resume']
  usage: TaskSnapshot['usage']
  budget: TaskSnapshot['budget']
  blockedReason?: TaskBlockedReason
  review?: TaskReviewBrief
  lastRejection?: string
}

function buildDetail(ledger: Ledger, taskId: TaskId): TaskDetail {
  const snap = ledger.get(taskId)
  const all = ledger.steps(taskId)
  const facts = factsFrom(all)
  const kept = all.length > MAX_STEPS_IN_DETAIL ? all.slice(-MAX_STEPS_IN_DETAIL) : all
  const detail: TaskDetail = {
    taskId: snap.id,
    title: snap.title,
    objective: snap.objective,
    phase: snap.phase,
    revision: snap.revision,
    stepCount: facts.stepCount,
    steps: kept.map((s) => ({ stepNo: s.stepNo, name: s.name, status: s.status })),
    stepsTruncated: all.length > kept.length,
    lastStepNo: facts.lastStepNo,
    lastStepStatus: facts.lastStepStatus,
    failedStepNos: facts.failedStepNos,
    evidence: ledger.evidence(taskId).slice(-MAX_EVIDENCE_IN_DETAIL)
      .map((e) => ({ artifactPath: e.artifactPath, sha256: e.sha256, producedBy: e.producedBy })),
    resume: snap.resume,
    usage: snap.usage,
    budget: snap.budget,
  }
  if (snap.blockedReason !== undefined) detail.blockedReason = snap.blockedReason
  if (snap.review !== undefined) detail.review = snap.review
  if (snap.lastRejection !== undefined) detail.lastRejection = snap.lastRejection
  return detail
}

/** 人读摘要。零步骤时**必须**说出「尚未开始」——这是实测缺口的正面治疗。 */
function detailMessage(d: TaskDetail): string {
  const lines: string[] = []
  lines.push(`任务 ${d.taskId}（${d.phase}，rev ${d.revision}）：${d.title}`)
  lines.push(`目标：${d.objective}`)
  if (d.stepCount === 0) {
    lines.push('步骤：账本里 0 步 —— 这个任务尚未开始；本工具返回的就是全部现状，不要另写脚本去读数据库')
  } else {
    lines.push(`步骤：共 ${d.stepCount} 步${d.stepsTruncated ? `（只列最近 ${d.steps.length} 条）` : ''}`)
    for (const s of d.steps) lines.push(`  #${s.stepNo} ${s.status}  ${s.name}`)
    if (d.failedStepNos.length > 0) {
      lines.push(`失败步骤：${d.failedStepNos.map((n) => `#${n}`).join(' ')}`)
    }
  }
  if (d.resume.lastCompletedStep !== null) lines.push(`最后完成步骤：#${d.resume.lastCompletedStep}`)
  if (d.resume.next !== null) lines.push(`下一步：${d.resume.next}`)
  if (d.resume.open.length > 0) lines.push(`未关闭待办：${d.resume.open.join('；')}`)
  if (d.blockedReason !== undefined) {
    // 报出 by：model 只能解除自己造成的阻塞，看不到归因就会直接去试 unblock 然后被拒。
    const by = d.blockedReason.by !== undefined ? `（由 ${d.blockedReason.by} 造成）` : ''
    lines.push(`阻塞：${d.blockedReason.code} — ${d.blockedReason.message}${by}`)
    if (d.blockedReason.missingEvidence && d.blockedReason.missingEvidence.length > 0) {
      lines.push(`缺失一手证据：${d.blockedReason.missingEvidence.join('；')}`)
    }
    if (d.blockedReason.verifiedFacts && d.blockedReason.verifiedFacts.length > 0) {
      lines.push(`已核实事实：${d.blockedReason.verifiedFacts.join('；')}`)
    }
  }
  if (d.review !== undefined) {
    lines.push('30 秒审查面：')
    if (d.review.assumptions.length > 0) lines.push(`  核心假设：${d.review.assumptions.join('；')}`)
    if (d.review.blindSpots.length > 0) lines.push(`  未验证盲区：${d.review.blindSpots.join('；')}`)
    if (d.review.riskBoundary) lines.push(`  风险边界：${d.review.riskBoundary}`)
    if (d.review.tradeoffs) lines.push(`  取舍依据：${d.review.tradeoffs}`)
    if (d.review.verification) lines.push(`  独立复核：${d.review.verification}`)
  }
  if (d.lastRejection !== undefined) lines.push(`上次验收未通过：${d.lastRejection}`)
  lines.push(d.evidence.length > 0
    ? `证据 ${d.evidence.length} 件：${d.evidence.map((e) => e.artifactPath).join('；')}`
    : '证据：还没有登记')
  return lines.join('\n')
}

export function createTaskTools(tools: ToolRegistry, deps: TaskToolDeps): TaskTools {
  const { ledger } = deps
  const disposers: (() => void)[] = []
  const names: string[] = []
  const drafts = new Map<string, TaskId>()

  const sessionOf = (exec: unknown): string => {
    const id = (exec as ToolExec | undefined)?.agent?.session?.id
    if (typeof id !== 'string' || id === '') {
      throw new Error('prts: 账本工具必须在有会话的 agent 回合内调用')
    }
    return id
  }

  /**
   * 解析目标任务并做归属校验。
   *
   * ledger.perm 只判 actor.kind（ledger.ts:303-312），不判「这个任务是不是你的」。
   * 没有这一步，模型拿到任何一个 taskId 就能改写别人的任务。
   */
  const taskIdOf = (c: ToolContext): TaskId => {
    const bound = ledger.taskForSession(c.sessionId)
    if (c.explicitTaskId !== undefined && c.explicitTaskId !== null) {
      const rawId = String(c.explicitTaskId).trim()
      if (rawId !== '') {
        const id = rawId as TaskId
        if (bound === undefined || bound.id !== id) {
          throw new Error(`prts: 任务 ${id} 不属于本会话，拒绝操作`)
        }
        return id
      }
    }
    if (bound === undefined) {
      throw new Error('prts: 本会话还没有进行中的任务；先用 prts_task_create 提草案并等博士批准')
    }
    return bound.id
  }

  /** 每次操作前重读快照取 revision：自动记账钩子会推进 revision，缓存值发出即过期。 */
  const refOf = (taskId: TaskId): { id: TaskId; revision: number } => {
    const snap = ledger.get(taskId)
    return { id: snap.id, revision: snap.revision }
  }

  const register = (definition: Record<string, unknown>): void => {
    const off = tools.register(definition)
    disposers.push(off)
    names.push(String(definition.name))
  }

  /**
   * 证据路径域：工作区包含 + protectedRoots 排除（统一走 authority/paths.ts 的 resolveWorkspacePath）。
   *
   * 返回交给账本的路径是**规范化后的绝对路径**（不是 realpath 结果）：账本会把
   * artifactPath 原样记进事件，保留调用方视角的路径更便于人读。
   */
  const evidencePath = (raw: unknown): string =>
    resolveWorkspacePath(raw, {
      workspace: deps.workspace,
      protectedRoots: deps.authority.protectedRootPaths(),
      paramName: 'artifactPath',
      label: '证据',
    })

  /** 写类工具的统一外壳：取会话 → 解析任务 → 重读 revision → 交业务方法。 */
  const writeTool = (
    name: string,
    description: string,
    parameters: Record<string, unknown>,
    outputExtra: Record<string, unknown>,
    run: (c: ToolContext, args: Record<string, unknown>) => unknown,
  ): void => {
    register({
      name,
      description,
      parameters,
      output: outSchema(outputExtra),
      execute: async (args: unknown, exec: unknown): Promise<unknown> => {
        const a = (args ?? {}) as Record<string, unknown>
        const c: ToolContext = {
          sessionId: sessionOf(exec),
          callId: String((exec as ToolExec).callId),
          // actor 现场构造：注册时没有会话，捕获不到。
          model: { kind: 'model', sessionId: sessionOf(exec) },
          explicitTaskId: a.taskId,
        }
        return run(c, a)
      },
    })
  }

  // ---------- 创建与查询 ----------

  register({
    name: 'prts_task_create',
    description:
      '提出一个任务草案。草案进入 draft 状态，必须由博士用 /task-approve 批准后才生效；'
      + '你不能自己批准，也不能为草案指定自动化验收条件。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '简短标题' },
        objective: { type: 'string', description: '目标，写清楚要达成什么' },
      },
      required: ['title', 'objective'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          taskId: { type: 'string' },
          phase: { type: 'string' },
        },
        required: ['message', 'taskId', 'phase'],
        additionalProperties: true,
      },
      render: (_args: unknown, value: unknown) => textRender(value),
    },
    execute: async (args: unknown, exec: unknown): Promise<unknown> => {
      const a = (args ?? {}) as { title?: unknown; objective?: unknown }
      const sessionId = sessionOf(exec)
      const created = ledger.create(
        { kind: 'model', sessionId },
        {
          title: String(a.title ?? ''),
          objective: String(a.objective ?? ''),
          acceptance: { kind: 'owner-confirm' },
        },
      )
      // 指针不是绑定：draft 仍然不属于任何会话（task-tool.test.ts:70 钉住这条）。
      // 指针只为无参 /task-approve 提供寻址，重启丢失不影响显式 id 的路径。
      drafts.set(sessionId, created.id)
      return {
        message: `已提交任务草案 ${created.id}（${created.phase}），等待博士批准。`,
        taskId: created.id,
        phase: created.phase,
      }
    },
  })

  /** 本会话可见的任务：当前绑定 + 刚提的草案，不暴露全局任务表。 */
  const visibleIds = (sessionId: string): TaskId[] => {
    const out: TaskId[] = []
    const bound = ledger.taskForSession(sessionId)
    if (bound !== undefined) out.push(bound.id)
    const draft = drafts.get(sessionId)
    if (draft !== undefined && draft !== bound?.id) out.push(draft)
    return out
  }

  register({
    name: 'prts_task_list',
    description:
      '列出本会话可见的任务（当前绑定任务与刚提交的草案），每条带步骤进度（stepCount / lastStepNo / '
      + 'lastStepStatus）与接手信息（resumeNext / openCount）。若本会话已绑定任务（如博士已执行 /task 或 /task-bind），'
      + '可直接调无参 prts_task_get 取完整现场；未确认哪些任务可见时再用本工具。stepCount 为 0 表示该任务尚未开始。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: outSchema({
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            taskId: { type: 'string' },
            phase: { type: 'string' },
            stepCount: { type: 'number' },
          },
        },
      },
    }),
    execute: async (_args: unknown, exec: unknown): Promise<unknown> => {
      const sessionId = sessionOf(exec)
      // 一次 list() 建表，避免逐个任务再查一次（旧的 `list().some()` 是 O(n·m)）。
      const known = new Map(ledger.list().map((t) => [t.id, t]))
      const tasks = visibleIds(sessionId)
        .filter((id) => known.has(id))
        .map((id) => {
          const snap = known.get(id) as TaskSnapshot
          const facts = stepFacts(ledger, id)
          return {
            taskId: snap.id,
            title: snap.title,
            phase: snap.phase,
            revision: snap.revision,
            stepCount: facts.stepCount,
            lastStepNo: facts.lastStepNo,
            lastStepStatus: facts.lastStepStatus,
            resumeNext: snap.resume.next,
            openCount: snap.resume.open.length,
          }
        })
      const head = tasks.length === 0
        ? '本会话没有可见任务：既没有绑定任务，也没有刚提交的草案。'
        : `本会话可见 ${tasks.length} 个任务：`
      const body = tasks.map((t) => {
        const progress = t.stepCount === 0
          ? '尚未开始'
          : `共 ${t.stepCount} 步，最后 #${t.lastStepNo}（${t.lastStepStatus}）`
        const resume = t.resumeNext !== null ? `；下一步：${t.resumeNext}` : ''
        return `  ${t.taskId}（${t.phase}）${t.title} —— ${progress}${resume}`
      })
      return { message: [head, ...body].join('\n'), tasks }
    },
  })

  writeTool(
    'prts_task_get',
    '读取本会话某个任务的完整执行现场：步骤列表与各自状态、已登记证据、接手信息'
    + '（下一步 / 未关闭待办 / 最后完成步骤）、阻塞原因、用量与预算。'
    + '省略 taskId 时直接取当前绑定任务（本会话已绑定任务时首选直接无参调用本工具，无需先调 prts_task_list；日常对话无明确任务追踪需求时不必主动先调本工具）。'
    + 'stepCount 为 0 表示这个任务尚未开始——直接据此判断，不要另写脚本去读数据库或翻文件找进度。',
    { type: 'object', properties: { ...TASK_ID_PARAM }, additionalProperties: false },
    {
      active: { type: 'boolean' },
      task: {
        oneOf: [
          {
            type: 'object',
            properties: {
              taskId: { type: 'string' },
              phase: { type: 'string' },
              stepCount: { type: 'number' },
              steps: { type: 'array', items: { type: 'object' } },
              evidence: { type: 'array', items: { type: 'object' } },
              resume: { type: 'object' },
              blockedReason: { type: 'object' },
            },
            additionalProperties: true,
          },
          { type: 'null' },
        ],
      },
    },
    (c) => {
      const hasExplicitId = typeof c.explicitTaskId === 'string' && c.explicitTaskId.trim() !== ''
      if (!hasExplicitId && ledger.taskForSession(c.sessionId) === undefined) {
        return {
          message: '本会话当前没有绑定进行中的任务，无需追踪任务，请直接响应用户请求。',
          active: false,
          task: null,
        }
      }
      const detail = buildDetail(ledger, taskIdOf(c))
      return { message: detailMessage(detail), active: true, task: detail }
    },
  )

  // ---------- 推进 ----------

  writeTool(
    'prts_task_note',
    '往当前任务里写一条笔记（进展、判断、待办）。笔记只追加，不修改历史。',
    {
      type: 'object',
      properties: {
        ...TASK_ID_PARAM,
        text: { type: 'string', description: '笔记内容' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    { task: { type: 'object' } },
    (c, a) => {
      const snap = ledger.note(c.model, refOf(taskIdOf(c)), String(a.text ?? ''))
      return { message: '笔记已记录', task: summarize(snap) }
    },
  )

  writeTool(
    'prts_task_set_resume',
    '登记「下次从这里继续」与尚未关闭的待办，供下一次会话接手。',
    {
      type: 'object',
      properties: {
        ...TASK_ID_PARAM,
        next: { type: 'string', description: '下一步要做什么；传空串表示清空' },
        open: { type: 'array', items: { type: 'string' }, description: '仍未关闭的待办' },
      },
      additionalProperties: false,
    },
    { task: { type: 'object' } },
    (c, a) => {
      const next = typeof a.next === 'string' && a.next !== '' ? a.next : null
      const open = Array.isArray(a.open) ? a.open.map((x) => String(x)) : []
      const snap = ledger.setResume(c.model, refOf(taskIdOf(c)), { next, open })
      return { message: '接手信息已登记', task: summarize(snap) }
    },
  )

  /** 清洗可选 30 秒审查面：滤除模型常填的空数组/空串/null 占位值，全空视为省略；非法非空值交由 ledger 拒绝。 */
  const sanitizeReview = (raw: unknown): TaskReviewBrief | undefined => {
    if (raw === undefined || raw === null) return undefined
    if (typeof raw !== 'object' || Array.isArray(raw)) return raw as TaskReviewBrief
    const obj = raw as Record<string, unknown>
    const out: Record<string, unknown> = {}
    let hasContent = false
    for (const [key, val] of Object.entries(obj)) {
      if (val === undefined || val === null) continue
      if (key === 'assumptions' || key === 'blindSpots') {
        if (!Array.isArray(val)) {
          out[key] = val
          hasContent = true
        } else {
          const items = val.filter((x) => typeof x !== 'string' || x.trim() !== '')
          if (items.length > 0) {
            out[key] = items
            hasContent = true
          }
        }
      } else if (key === 'riskBoundary' || key === 'tradeoffs' || key === 'verification') {
        if (typeof val !== 'string' || val.trim() !== '') {
          out[key] = val
          hasContent = true
        }
      } else {
        out[key] = val
        hasContent = true
      }
    }
    return hasContent ? (out as unknown as TaskReviewBrief) : undefined
  }

  const sanitizeOptionalStringList = (raw: unknown): string[] | undefined => {
    if (raw === undefined || raw === null) return undefined
    if (!Array.isArray(raw)) return raw as string[]
    const clean = raw.filter((x) => typeof x !== 'string' || x.trim() !== '') as string[]
    return clean.length > 0 ? clean : undefined
  }

  writeTool(
    'prts_task_claim_done',
    CLAIM_DONE_DESCRIPTION,
    {
      type: 'object',
      properties: {
        ...TASK_ID_PARAM,
        review: {
          type: 'object',
          description: '30 秒核心审查面（可选但强烈建议）：把隐蔽假设、未验证盲区、出错边界与独立复核口径结构化交给博士拍板。',
          properties: {
            assumptions: { type: 'array', items: { type: 'string' }, description: '核心假设或口径选择（每条简明一句）' },
            blindSpots: { type: 'array', items: { type: 'string' }, description: '未验证盲区或缺失一手来源' },
            riskBoundary: { type: 'string', description: '最可能出错的边界条件或敏感阈值' },
            tradeoffs: { type: 'string', description: '多方案/口径取舍依据' },
            verification: { type: 'string', description: '独立复核方法与口径（未做独立复核应写 none）' },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    { task: { type: 'object' } },
    (c, a) => {
      const review = sanitizeReview(a.review)
      const snap = ledger.claimDone(c.model, refOf(taskIdOf(c)), {
        verifyArtifacts: true,
        ...(review === undefined ? {} : { review }),
      })
      const suffix = snap.review !== undefined ? '（已附 30 秒审查面）' : ''
      return { message: `已声明完成（${snap.phase}）${suffix}，等待博士裁决`, task: summarize(snap) }
    },
  )

  writeTool(
    'prts_task_block',
    '诚实停工/标记当前任务被阻塞。当关键一手来源不可达、缺少原文/数据、权限被拒或前提矛盾无法核实时，'
    + '必须主动调用本工具诚实停工，严禁凭训练记忆猜测或绕过权限。'
    + '推荐标准 code：INSUFFICIENT_EVIDENCE（证据不足）/ SOURCE_UNREACHABLE（一手来源不可达）/ '
    + 'PERMISSION_DENIED（权限被拒）/ CONFLICTING_PREMISE（前提矛盾）。阻塞由你造成时也只能由你或博士解除。',
    {
      type: 'object',
      properties: {
        ...TASK_ID_PARAM,
        code: {
          type: 'string',
          description: '停工/阻塞代号（推荐 INSUFFICIENT_EVIDENCE / SOURCE_UNREACHABLE / PERMISSION_DENIED / CONFLICTING_PREMISE）',
        },
        message: { type: 'string', description: '诚实停工/阻塞的人读说明与需博士补充的条件' },
        missingEvidence: { type: 'array', items: { type: 'string' }, description: '缺失的一手文件/论文/权限清单（可选）' },
        verifiedFacts: { type: 'array', items: { type: 'string' }, description: '停工前已通过一手工具核实的事实（可选）' },
      },
      required: ['code', 'message'],
      additionalProperties: false,
    },
    { task: { type: 'object' } },
    (c, a) => {
      const required = String(a.code ?? '')
      if (required.trim() === '') throw new Error('prts: code 必须是非空字符串')
      const why = String(a.message ?? '')
      if (why.trim() === '') throw new Error('prts: message 必须是非空字符串')
      const missingEvidence = sanitizeOptionalStringList(a.missingEvidence)
      const verifiedFacts = sanitizeOptionalStringList(a.verifiedFacts)
      const snap = ledger.block(c.model, refOf(taskIdOf(c)), {
        code: required,
        message: why,
        ...(missingEvidence === undefined ? {} : { missingEvidence }),
        ...(verifiedFacts === undefined ? {} : { verifiedFacts }),
      })
      return { message: `已标记阻塞（${required.trim()}）：${why}`, task: summarize(snap) }
    },
  )

  writeTool(
    'prts_task_unblock',
    '解除当前任务的阻塞。你只能解除自己造成的阻塞；博士加的阻塞需博士解除。',
    { type: 'object', properties: { ...TASK_ID_PARAM }, additionalProperties: false },
    { task: { type: 'object' } },
    (c) => {
      const snap = ledger.unblock(c.model, refOf(taskIdOf(c)))
      return { message: '阻塞已解除', task: summarize(snap) }
    },
  )

  writeTool(
    'prts_task_pause',
    '暂停当前任务，暂停期间不能登记新步骤。',
    { type: 'object', properties: { ...TASK_ID_PARAM }, additionalProperties: false },
    { task: { type: 'object' } },
    (c) => {
      const snap = ledger.pause(c.model, refOf(taskIdOf(c)))
      return { message: '任务已暂停', task: summarize(snap) }
    },
  )

  writeTool(
    'prts_task_resume',
    '恢复被暂停的当前任务。',
    { type: 'object', properties: { ...TASK_ID_PARAM }, additionalProperties: false },
    { task: { type: 'object' } },
    (c) => {
      const snap = ledger.resume(c.model, refOf(taskIdOf(c)))
      return { message: '任务已恢复', task: summarize(snap) }
    },
  )

  // ---------- 步骤 ----------

  writeTool(
    'prts_task_step_begin',
    '【常规任务无需调用：宿主已自动记录每次工具执行步骤；仅在需要显式标记长阶段或配合 step_retry 时使用】'
    + '声明一个执行步骤并开始。步骤编号由运行时统一发号，不要自己指定；'
    + '返回的 stepNo 在 step_end 时原样传回。'
    + 'idempotent 表示「这一步重跑是否安全」：纯读取 / 核对 / 查询类传 true——'
    + '进程中断被标 unknown 后，你（或博士）能把它重开接着做；'
    + '写文件、删改、发外部请求这类有副作用的保持 false——重跑可能重复副作用，只有博士能重开。'
    + '别一律省略（省略 = false），也别一律传 true。',
    {
      type: 'object',
      properties: {
        ...TASK_ID_PARAM,
        name: { type: 'string', description: '步骤名（同一编号内必须一致）' },
        idempotent: { type: 'boolean', description: '重跑是否安全，默认 false' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    { stepNo: { type: 'number' } },
    (c, a) => {
      const name = String(a.name ?? '')
      if (name.trim() === '') throw new Error('prts: name 必须是非空字符串')
      const taskId = taskIdOf(c)
      // 与自动记账共用同一个分配器：两条路径各自推导必然撞号。
      const stepNo = deps.allocator.next(taskId)
      const result = ledger.beginStep(c.model, taskId, {
        stepNo,
        name,
        idempotent: a.idempotent === true,
      })
      return { message: `步骤 ${stepNo}（${name}）已开始：${result.kind}`, stepNo }
    },
  )

  writeTool(
    'prts_task_step_end',
    '【常规任务无需调用：宿主已自动结束每步记录；仅用于手动 step_begin 或 step_retry 后的步骤】'
    + '结束一个已开始的步骤，标记成功或失败。'
    + '若步骤在重启恢复中被标为 unknown（工具报 STEP_NOT_STARTED），先用 prts_task_step_retry <stepNo> 重开它再 end——'
    + '不要为同一件业务另发一个新号（那会让账本里留下永远悬空的 unknown 步骤）。',
    {
      type: 'object',
      properties: {
        ...TASK_ID_PARAM,
        stepNo: { type: 'number', description: 'step_begin 返回的编号' },
        status: { type: 'string', enum: ['succeeded', 'failed'] },
        outputRef: { type: 'string', description: '产物引用（可选）' },
      },
      required: ['stepNo', 'status'],
      additionalProperties: false,
    },
    { task: { type: 'object' } },
    (c, a) => {
      const stepNo = Number(a.stepNo)
      if (!Number.isInteger(stepNo) || stepNo <= 0) throw new Error('prts: stepNo 必须是正整数')
      const status = String(a.status ?? '')
      if (status !== 'succeeded' && status !== 'failed') {
        throw new Error("prts: status 必须是 'succeeded' 或 'failed'")
      }
      const taskId = taskIdOf(c)
      ledger.endStep(c.model, taskId, stepNo, {
        status,
        outputRef: typeof a.outputRef === 'string' && a.outputRef !== '' ? a.outputRef : undefined,
      })
      return { message: `步骤 ${stepNo} 已结束（${status}）`, task: summarize(ledger.get(taskId)) }
    },
  )

  writeTool(
    'prts_task_step_retry',
    '把一个因重启恢复被标记 unknown 的步骤重新开始（unknown → started），之后用 prts_task_step_end 正常收口。'
    + '只有 unknown 可重试；非幂等步骤只有博士能重试（模型调用会被拒）。',
    {
      type: 'object',
      properties: {
        ...TASK_ID_PARAM,
        stepNo: { type: 'number', description: '被标记 unknown 的步骤编号（prts_task_get 的步骤列表里可见）' },
      },
      required: ['stepNo'],
      additionalProperties: false,
    },
    { task: { type: 'object' } },
    (c, a) => {
      const stepNo = Number(a.stepNo)
      if (!Number.isInteger(stepNo) || stepNo <= 0) throw new Error('prts: stepNo 必须是正整数')
      const taskId = taskIdOf(c)
      ledger.retryUnknownStep(c.model, taskId, stepNo)
      return { message: `步骤 ${stepNo} 已重新开始（unknown → started）`, task: summarize(ledger.get(taskId)) }
    },
  )

  // ---------- 证据 ----------

function isBlankString(v: unknown): boolean {
  return typeof v === 'string' && v.trim() === ''
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** 清洗可选 repro 胶囊：滤除模型常填的空字符串/null 占位值，非法非空值原样交由 ledger.addEvidence 拒绝。 */
function sanitizeRepro(raw: unknown): ReproCapsule | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) return raw as ReproCapsule
  const cleaned: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(raw)) {
    if (key === 'command' || key === 'codeSha256' || key === 'envFingerprint') {
      if (val !== undefined && val !== null && !isBlankString(val)) cleaned[key] = val
    } else if (key === 'seed' || key === 'tolerance') {
      if (val !== undefined && val !== null && !isBlankString(val)) cleaned[key] = val
    } else if (key === 'inputSha256s') {
      if (val === undefined || val === null) continue
      if (!isPlainObject(val)) {
        cleaned[key] = val
      } else {
        const sub: Record<string, unknown> = {}
        for (const [k, hv] of Object.entries(val)) {
          if (hv !== undefined && hv !== null && !isBlankString(hv)) sub[k] = hv
        }
        if (Object.keys(sub).length > 0) cleaned[key] = sub
      }
    } else {
      cleaned[key] = val
    }
  }
  return Object.keys(cleaned).length === 0 ? undefined : (cleaned as ReproCapsule)
}

const EVIDENCE_CHECK_EXTS = new Set(['.json', '.csv', '.md', '.markdown', '.xlsx', '.docx', '.png', '.pdf'])

function inspectEvidenceWarning(absPath: string): string {
  const ext = extname(absPath).toLowerCase()
  if (!EVIDENCE_CHECK_EXTS.has(ext)) return ''
  try {
    const res = verifyArtifact(absPath)
    if (res.ok) return ''
    if (ext === '.json' && res.problems.some((p) => p.code === 'json-utf8-bom')) {
      return `\n[产物自检告警] 检测到 ${absPath} 含有 UTF-8 BOM（0xEF 0xBB 0xBF），严格 JSON 解析器会报错；请用 write 工具或 Python encoding='utf-8' 重写无 BOM 文件后再重新调用 prts_task_add_evidence。`
    }
    if (ext === '.json') {
      const detail = res.problems.map((p) => p.detail).join('; ')
      return `\n[产物自检告警] ${absPath} 不是合法 JSON（${detail}）；请修复后再重新登记证据。`
    }
    const detail = res.problems.map((p) => `[${p.code}] ${p.detail}`).join('; ')
    return `\n[产物自检告警] ${absPath} 结构/语法校验未通过（${detail}）；请修复后再重新登记证据或调用 prts_artifact_check 复核。`
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return `\n[产物自检告警] ${absPath} 校验异常（${msg}）；请核查后重新登记证据。`
  }
}

  writeTool(
    'prts_task_add_evidence',
    '把一个工作区内文件的哈希登记为任务证据。路径必须在工作区内，且不能落在受保护目录。',
    {
      type: 'object',
      properties: {
        ...TASK_ID_PARAM,
        artifactPath: { type: 'string', description: '工作区内的文件路径（绝对或相对）' },
        producedBy: { type: 'string', description: '谁产出的，默认 model' },
        repro: {
          type: 'object',
          description: '最小复现胶囊（可选）：记录复现命令、代码哈希、输入哈希、环境指纹、随机种子与误差容差。',
          properties: {
            command: { type: 'string' },
            codeSha256: { type: 'string' },
            inputSha256s: { type: 'object', additionalProperties: true },
            envFingerprint: { type: 'string' },
            seed: { oneOf: [{ type: 'string' }, { type: 'number' }] },
            tolerance: { oneOf: [{ type: 'number' }, { type: 'string' }] },
          },
          additionalProperties: false,
        },
      },
      required: ['artifactPath'],
      additionalProperties: false,
    },
    { task: { type: 'object' } },
    (c, a) => {
      // 先过路径域，再交账本——账本会真的 readFileSync 算 sha256，
      // 放行一个越界路径等于开一条任意文件读取通道。
      const abs = evidencePath(a.artifactPath)
      const producedBy = typeof a.producedBy === 'string' && a.producedBy !== '' ? a.producedBy : 'model'
      const repro = sanitizeRepro(a.repro)
      const snap = ledger.addEvidence(c.model, refOf(taskIdOf(c)), {
        artifactPath: abs,
        producedBy,
        ...(repro === undefined ? {} : { repro }),
      })
      const warn = inspectEvidenceWarning(abs)
      const claimHint = snap.phase === 'active'
        ? '\n（当前任务仍处于 active 阶段；所有必需证据登记完毕后，请务必调用 prts_task_claim_done 提交验收再结束回复。）'
        : ''
      return { message: `证据已登记：${abs}${warn}${claimHint}`, task: summarize(snap) }
    },
  )

  return {
    names,
    draftTaskForSession(sessionId: string): TaskId | undefined {
      return drafts.get(sessionId)
    },
    dispose(): void {
      for (const off of disposers) {
        try { off() } catch { /* 卸载失败不阻断其余卸载 */ }
      }
      disposers.length = 0
    },
  }
}
