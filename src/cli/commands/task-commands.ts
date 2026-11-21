/**
 * 所有者任务账本命令（从 `src/cli/chat.ts` 拆出）：
 * `/task`、`/task-approve`、`/task-bind`、`/tasks`、`/accept`、`/reject`、`/cancel`、
 * `/budget`、`/step-retry`、`/step-end`，以及 `renderTaskLine` / `describeOpenTasks`
 * 与验收结局→情感/经验事实（DESIGN-05 / DESIGN-08）回写。
 */
import { join } from 'node:path'
import { EmotionStore } from '../../emotion/index.ts'
import type { Ledger, TaskSnapshot } from '../../ledger/index.ts'
import { createEmotionSignals } from '../../runtime/emotion-signals.ts'
import { selectOutcomeMood, type OutcomeMoodSelection } from '../../runtime/emotion-skill-outcome.ts'
import { buildExperienceFact, type ExperienceSkill } from '../../runtime/memory-experience.ts'
import { SkillStore } from '../../skills/index.ts'
import type { ChatDeps } from '../chat.ts'
import { skillShortId } from './skill-command.ts'

/**
 * 一条任务行的统一渲染（`/tasks` 与启动提示共用）。
 * 一行里给四件事：id、相位、步骤进度（含 unknown 悬空数）、标题。
 */
export function renderTaskLine(
  t: TaskSnapshot,
  steps: readonly { status: string }[],
): string {
  const title = t.title.length > 40 ? `${t.title.slice(0, 40)}…` : t.title
  const closed = steps.filter((s) => s.status === 'succeeded' || s.status === 'failed').length
  const unknown = steps.filter((s) => s.status === 'unknown').length
  const progress = steps.length === 0
    ? '0 步'
    : `${closed}/${steps.length} 步${unknown > 0 ? `（${unknown} unknown）` : ''}`
  return `  ${t.id}  ${t.phase.padEnd(9)} ${progress.padEnd(22)} ${title}`
}

/** 未结相位（启动提示与 `/tasks` 默认视图共用）。verifying = 模型已声明完成、等博士裁决。 */
const OPEN_TASK_PHASES = ['draft', 'active', 'blocked', 'verifying'] as const

/**
 * 列出未结任务作为启动线索：draft（待批准）、active、blocked、**verifying（等裁决）**。
 * **只列出，不自动恢复**——恢复必须由博士显式动作。
 */
export function describeOpenTasks(ledger: Ledger): string {
  const open = OPEN_TASK_PHASES.flatMap((phase) => ledger.list({ phase }))
  if (open.length === 0) return ''
  const lines = [`[prts] 未结任务 ${open.length} 个：`]
  for (const t of open) {
    lines.push(renderTaskLine(t, ledger.steps(t.id)))
  }
  lines.push('  用 /task-approve <id> 批准草案；用 /task-bind <id> 把已有任务接回本会话。')
  lines.push('  用 /step-retry <taskId> <stepNo> 把重启恢复标成 unknown 的步骤重开（非幂等步骤只有你能重试）。')
  lines.push('  用 /step-end <taskId> <stepNo> <succeeded|failed> 结束一个已 started 的步骤（与 /step-retry 配套收口）。')
  return lines.join('\n') + '\n'
}

/** `/task-bind <taskId>`：把**已有**的未结任务接回当前会话。 */
export async function runTaskBind(deps: ChatDeps, id: string, sessionId: string): Promise<void> {
  if (deps.ledger === undefined) {
    deps.out('[prts] 未配置 ledger，/task-bind 不可用\n')
    deps.onIdle?.()
    return
  }
  if (id === '') {
    deps.out('[prts] 用法：/task-bind <taskId>（/tasks 查看未结任务）\n')
    deps.onIdle?.()
    return
  }
  try {
    const snap = deps.ledger.get(id as never)
    const bound = deps.ledger.bindSession({ kind: 'owner' }, { id: snap.id, revision: snap.revision }, sessionId)
    deps.out(`[prts] 已把 ${bound.id}（${bound.phase}）接回本会话\n`)
  } catch (error) {
    deps.out(`[prts] 接回失败：${error instanceof Error ? error.message : String(error)}\n`)
  }
  deps.onIdle?.()
}

/** `/step-retry <taskId> <stepNo>`：把启动恢复标成 unknown 的步骤重开（owner 通道）。 */
export async function runStepRetry(deps: ChatDeps, args: string): Promise<void> {
  if (deps.ledger === undefined) {
    deps.out('[prts] 未配置 ledger，/step-retry 不可用\n')
    deps.onIdle?.()
    return
  }
  const parts = args.split(/\s+/).filter((s) => s !== '')
  const taskId = parts[0]
  const stepNo = Number(parts[1])
  if (taskId === undefined || parts.length !== 2 || !Number.isInteger(stepNo) || stepNo <= 0) {
    deps.out('[prts] 用法：/step-retry <taskId> <stepNo>（/tasks 看任务 id；步骤号在任务快照里）\n')
    deps.onIdle?.()
    return
  }
  try {
    deps.ledger.retryUnknownStep({ kind: 'owner' }, taskId as never, stepNo)
    deps.out(`[prts] 步骤 ${stepNo} 已重开（unknown → started）；完成后续工作后用 step_end 收口\n`)
  } catch (error) {
    deps.out(`[prts] 重开失败：${error instanceof Error ? error.message : String(error)}\n`)
  }
  deps.onIdle?.()
}

/** `/step-end <taskId> <stepNo> <succeeded|failed>`：owner 侧结束一个已 started 的步骤。 */
export async function runStepEnd(deps: ChatDeps, args: string): Promise<void> {
  if (deps.ledger === undefined) {
    deps.out('[prts] 未配置 ledger，/step-end 不可用\n')
    deps.onIdle?.()
    return
  }
  const parts = args.split(/\s+/).filter((s) => s !== '')
  const taskId = parts[0]
  const stepNo = Number(parts[1])
  const status = parts[2]
  const ok = taskId !== undefined && parts.length === 3 && Number.isInteger(stepNo) && stepNo > 0
    && (status === 'succeeded' || status === 'failed')
  if (!ok) {
    deps.out('[prts] 用法：/step-end <taskId> <stepNo> <succeeded|failed>\n')
    deps.onIdle?.()
    return
  }
  try {
    deps.ledger.endStep({ kind: 'owner' }, taskId as never, stepNo, { status })
    deps.out(`[prts] 步骤 ${stepNo} 已结束（${status}）\n`)
  } catch (error) {
    deps.out(`[prts] 结束失败：${error instanceof Error ? error.message : String(error)}\n`)
  }
  deps.onIdle?.()
}

/** `/task <目标>`：建任务 → 激活 → 绑定当前会话，全程 owner 通道。 */
export async function runTaskCommand(deps: ChatDeps, sessionId: string, objective: string): Promise<void> {
  if (deps.ledger === undefined) {
    deps.out('[prts] 未配置 ledger，/task 不可用\n')
    deps.onIdle?.()
    return
  }
  if (objective === '') {
    deps.out('[prts] 用法：/task <目标>\n')
    deps.onIdle?.()
    return
  }
  try {
    const owner = { kind: 'owner' } as const
    const created = deps.ledger.create(owner, {
      title: objective.length > 60 ? `${objective.slice(0, 60)}…` : objective,
      objective,
      acceptance: { kind: 'owner-confirm' },
    })
    const active = deps.ledger.activate(owner, { id: created.id, revision: created.revision })
    deps.ledger.bindSession(owner, { id: active.id, revision: active.revision }, sessionId)
    deps.out(`[prts] 已开任务 ${active.id}（active，已绑定本会话）\n`)
  } catch (error) {
    deps.out(`[prts] 开任务失败：${error instanceof Error ? error.message : String(error)}\n`)
  }
  deps.onIdle?.()
}

/** `/task-approve <id>`：把模型建的 draft 绑定并激活。owner 通道，模型无权调用。 */
export async function runTaskApprove(deps: ChatDeps, id: string, sessionId: string): Promise<void> {
  if (deps.ledger === undefined) {
    deps.out('[prts] 未配置 ledger，/task-approve 不可用\n')
    deps.onIdle?.()
    return
  }
  let target = id
  if (target === '') {
    const pointed = deps.draftTaskForSession?.(sessionId)
    const ptr = typeof pointed === 'string'
      ? pointed
      : (pointed as { id?: unknown } | undefined)?.id
    if (typeof ptr !== 'string' || ptr === '') {
      deps.out('[prts] 本会话没有待批准的任务。用法：/task-approve <taskId>\n')
      deps.onIdle?.()
      return
    }
    target = ptr
  }
  try {
    const owner = { kind: 'owner' } as const
    const current = deps.ledger.get(target as never)
    if (current.phase !== 'draft') {
      throw new Error(`任务 ${current.id} 处于 '${current.phase}'，不是 draft，无需批准`)
    }
    const bound = deps.ledger.bindSession(
      owner,
      { id: current.id, revision: current.revision },
      sessionId,
    )
    const active = deps.ledger.activate(owner, { id: bound.id, revision: bound.revision })
    deps.out(`[prts] 已批准任务 ${active.id}（${active.phase}），已绑定本会话\n`)
  } catch (error) {
    deps.out(`[prts] 批准失败：${error instanceof Error ? error.message : String(error)}\n`)
  }
  deps.onIdle?.()
}

/** 取目标任务的 ref；省略 id 时取本会话绑定任务。每次现读，不缓存 revision。 */
function targetRef(deps: ChatDeps, id: string, sessionId: string): { id: never; revision: number } {
  const ledger = deps.ledger
  if (ledger === undefined) throw new Error('未配置 ledger')
  const taskId = id !== '' ? (id as never) : ledger.taskForSession(sessionId)?.id
  if (taskId === undefined) throw new Error('本会话没有进行中的任务，请显式给 taskId')
  const snap = ledger.get(taskId)
  return { id: snap.id as never, revision: snap.revision }
}

/** 验收/驳回 → 情绪（DESIGN-05）与经验事实（DESIGN-08）。 */
function recordOutcomeEmotion(deps: ChatDeps, taskId: string, kind: 'accept' | 'reject', reason: string): void {
  let store: EmotionStore | undefined
  try {
    store = EmotionStore.open(process.env.PRTS_EMOTION_DB ?? join(deps.dataRoot, 'emotion.sqlite'))
    let selected: OutcomeMoodSelection | null = null
    let experienceSkills: ExperienceSkill[] = []
    let skills: SkillStore | undefined
    try {
      skills = SkillStore.open(process.env.PRTS_SKILLS_DB ?? join(deps.dataRoot, 'skills.sqlite'))
      selected = selectOutcomeMood(skills.offers(), taskId, kind === 'accept' ? 'success' : 'failure')
      if (selected !== null) {
        experienceSkills = selected.skillIds.map((id) => ({ id, title: skills?.get(id)?.title }))
      }
    } catch { /* 技能库读失败按无技能处理 */ } finally { skills?.close() }
    if (selected !== null) {
      const ids = selected.skillIds.map(skillShortId).join('、')
      store.update(
        { kind: 'system', component: 'skill-outcome' },
        {
          ...selected.mood,
          reason: `任务 ${taskId} ${kind === 'accept' ? '验收通过' : `被驳回：${reason}`}；在场技能：${ids}`,
        },
      )
      recordExperienceFact(deps, taskId, kind, experienceSkills)
    } else {
      const signals = createEmotionSignals({ store })
      if (kind === 'accept') signals.onOwnerAccept(reason)
      else signals.onOwnerReject(reason)
    }
  } catch { /* 情绪写失败不影响裁决 */ } finally { store?.close() }
}

function recordExperienceFact(
  deps: ChatDeps, taskId: string, kind: 'accept' | 'reject', skills: readonly ExperienceSkill[],
): void {
  if (deps.memory === undefined || deps.ledger === undefined) return
  try {
    const taskTitle = deps.ledger.get(taskId as never).title
    const outcomes = deps.ledger.outcomeEvents().filter((e) => e.taskId === taskId)
    const outcomeSeq = outcomes.length > 0 ? outcomes[outcomes.length - 1].seq : undefined
    const fact = buildExperienceFact({
      taskId,
      outcome: kind === 'accept' ? 'success' : 'failure',
      taskTitle,
      skills,
      outcomeSeq,
    })
    if (fact !== null) deps.memory.assertFact(fact)
  } catch { /* 记忆写失败不影响裁决与情绪 */ }
}

export async function runAccept(deps: ChatDeps, id: string, sessionId: string): Promise<void> {
  if (deps.ledger === undefined) {
    deps.out('[prts] 未配置 ledger，/accept 不可用\n')
    deps.onIdle?.()
    return
  }
  try {
    const ref = targetRef(deps, id, sessionId)
    const snap = deps.ledger.get(ref.id)
    const steps = deps.ledger.steps(snap.id)
    const ok = steps.filter((s) => s.status === 'succeeded').length
    const bad = steps.filter((s) => s.status === 'failed').length
    const evidence = deps.ledger.evidence(snap.id)
    deps.out(
      `[prts] 任务 ${snap.id}（${snap.phase}）：步骤 ${steps.length}（成功 ${ok} / 失败 ${bad}），`
      + `证据 ${evidence.length} 条\n`,
    )
    if (evidence.length === 0) {
      deps.out('[prts] 注意：本任务无证据支撑，/accept 后即视为你已自行核实结果\n')
    }
    const accepted = deps.ledger.ownerAccept({ id: snap.id, revision: snap.revision })
    deps.out(`[prts] 已验收 ${accepted.id}（${accepted.phase}）\n`)
    recordOutcomeEmotion(deps, accepted.id, 'accept', `任务 ${accepted.id} 验收通过`)
  } catch (error) {
    deps.out(`[prts] 验收失败：${error instanceof Error ? error.message : String(error)}\n`)
  }
  deps.onIdle?.()
}

export async function runReject(deps: ChatDeps, id: string, reason: string, sessionId: string): Promise<void> {
  if (deps.ledger === undefined) {
    deps.out('[prts] 未配置 ledger，/reject 不可用\n')
    deps.onIdle?.()
    return
  }
  if (reason.trim() === '') {
    deps.out('[prts] 用法：/reject <理由>\n')
    deps.onIdle?.()
    return
  }
  try {
    const ref = targetRef(deps, id, sessionId)
    const snap = deps.ledger.ownerReject(ref, reason.trim())
    deps.out(`[prts] 已驳回 ${snap.id}（${snap.phase}）：${reason.trim()}\n`)
    recordOutcomeEmotion(deps, snap.id, 'reject', reason.trim())
  } catch (error) {
    deps.out(`[prts] 驳回失败：${error instanceof Error ? error.message : String(error)}\n`)
  }
  deps.onIdle?.()
}

export async function runCancel(deps: ChatDeps, id: string, sessionId: string): Promise<void> {
  if (deps.ledger === undefined) {
    deps.out('[prts] 未配置 ledger，/cancel 不可用\n')
    deps.onIdle?.()
    return
  }
  try {
    const ref = targetRef(deps, id, sessionId)
    const snap = deps.ledger.cancel({ kind: 'owner' } as const, ref as never)
    deps.out(`[prts] 已取消 ${snap.id}（${snap.phase}）\n`)
  } catch (error) {
    deps.out(`[prts] 取消失败：${error instanceof Error ? error.message : String(error)}\n`)
  }
  deps.onIdle?.()
}

export async function runBudget(deps: ChatDeps, id: string, json: string, sessionId: string): Promise<void> {
  if (deps.ledger === undefined) {
    deps.out('[prts] 未配置 ledger，/budget 不可用\n')
    deps.onIdle?.()
    return
  }
  try {
    const ref = targetRef(deps, id, sessionId)
    const parsed = json.trim() === '' ? {} : JSON.parse(json) as Record<string, unknown>
    const snap = deps.ledger.setBudget(ref, parsed as never)
    deps.out(`[prts] 预算已更新：${snap.id}\n`)
  } catch (error) {
    deps.out(`[prts] 设置预算失败：${error instanceof Error ? error.message : String(error)}\n`)
  }
  deps.onIdle?.()
}

export async function runTasks(deps: ChatDeps, arg = ''): Promise<void> {
  const ledger = deps.ledger
  if (ledger === undefined) {
    deps.out('[prts] 未配置 ledger，/tasks 不可用\n')
    deps.onIdle?.()
    return
  }
  const all = arg.trim() === '--all'
  const tasks = all ? ledger.list() : OPEN_TASK_PHASES.flatMap((phase) => ledger.list({ phase }))
  if (tasks.length === 0) {
    deps.out(all ? '[prts] 账本里还没有任务\n' : '[prts] 没有未结任务（/tasks --all 看全部）\n')
  } else {
    deps.out(all ? `[prts] 全部任务 ${tasks.length} 个：\n` : `[prts] 未结任务 ${tasks.length} 个：\n`)
    for (const t of tasks) deps.out(renderTaskLine(t, ledger.steps(t.id)) + '\n')
    deps.out('  裁决：/accept <id> · /reject <理由> · /cancel <id>；步骤收口：/step-retry · /step-end\n')
  }
  deps.onIdle?.()
}
