/**
 * 当前任务工作台（Active Task Workbench）瞬态注入。
 *
 * 在 `agent/pre-step` 上把本会话绑定的实时任务状态（taskId / phase / workspace /
 * 目标 / 账本步数 / 已登记证据 / resume.next）作为紧凑的瞬态尾块喂给模型，
 * 避免模型每轮开场重复调用 `working_directory` + `prts_task_get`，并在产物就绪后
 * 及时调用 `prts_task_add_evidence` 与 `prts_task_claim_done` 收尾。
 *
 * 纪律：
 * - 纯只读：只调 `ledger.taskForSession` / `steps` / `evidence`，不写账本、不推进 revision；
 * - 未绑定任务或任务已进入终态（`done` / `cancelled`）时不注入（普通闲聊零噪声）；
 * - id 前缀为 `task-wb-`，由 `ephemeral-tail` 剥离为瞬态尾块，不写 `session.v4.jsonl`。
 */
import { randomUUID } from 'node:crypto'
import { readdirSync, statSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import type { Ledger, TaskId } from '../ledger/index.ts'
import type { ExplorationTriggerMode } from '../skills/policy-bundle.ts'

type Decision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[] }

export interface TaskWorkbenchDeps {
  ledger: Pick<Ledger, 'taskForSession' | 'steps' | 'evidence'>
  workspace: string
  /** 工作区输入清单展示上限（L2 PolicyBundle 可调，L0 硬边界 1..40；默认 16）。 */
  maxEntries?: number
  /** 可选（L2 PolicyBundle）：在 active 相位追加顶层键名/表头回读核对提醒。 */
  verifyOutputKeysBeforeEvidence?: boolean
  /** Stage E3 · 探索触发策略（manual | on-stuck | adaptive，默认 manual）。 */
  explorationTriggerMode?: ExplorationTriggerMode
  /** 当前运行是否已挂载 prts_explore_* 工具。 */
  hasExplorationTools?: boolean
  /** 判定当前会话是否为受深度=1 约束的子智能体。 */
  isSubagentSession?: (sessionId: string) => boolean
  /** 判定当前任务是否已有运行中的探索单（有则不重复诱导发起）。 */
  hasActiveExplorationRun?: (taskId: TaskId) => boolean
  /** 判定当前会话是否触发了工具循环检测 / 卡死。 */
  isStuckSession?: (sessionId: string) => boolean
}

export interface TaskWorkbenchInjection {
  dispose(): void
}

function oneLine(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= maxChars) return flat
  return `${flat.slice(0, Math.max(0, maxChars - 1))}…`
}

const IGNORED_INPUT_DIRS = new Set(['.git', '.prts-subtask', 'node_modules', 'out', 'archive'])

function detectWorkspaceInputs(workspace: string, maxEntries = 16): { entries: string[]; total: number } {
  const all: string[] = []
  try {
    const top = readdirSync(workspace, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of top) {
      if (ent.isDirectory()) {
        if (IGNORED_INPUT_DIRS.has(ent.name)) continue
        try {
          const children = readdirSync(join(workspace, ent.name), { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name))
          for (const child of children) {
            if (child.isFile()) all.push(`${ent.name}/${child.name}`)
          }
        } catch { /* 子目录不可读时静默跳过 */ }
      } else if (ent.isFile()) {
        all.push(ent.name)
      }
    }
  } catch { /* 工作区不可读时静默跳过 */ }
  return { entries: all.slice(0, maxEntries), total: all.length }
}

const FINAL_OUTPUT_EXTENSIONS = new Set([
  '.json', '.csv', '.md', '.txt', '.xlsx', '.docx', '.pdf', '.png', '.jpg', '.jpeg', '.html',
])
const SUPPORT_OUTPUT_EXTENSIONS = new Set([
  '.py', '.js', '.ts', '.mjs', '.cjs', '.ps1', '.sh', '.bat', '.cmd',
])

function detectWorkspaceOutputs(workspace: string): string[] {
  const found: Array<{ path: string; priority: number; modifiedAtMs: number }> = []
  for (const dir of ['out', 'archive']) {
    try {
      const entries = readdirSync(join(workspace, dir), { withFileTypes: true })
      for (const ent of entries) {
        if (!ent.isFile()) continue
        const ext = extname(ent.name).toLowerCase()
        const priority = FINAL_OUTPUT_EXTENSIONS.has(ext) ? 0 : SUPPORT_OUTPUT_EXTENSIONS.has(ext) ? 2 : 1
        let modifiedAtMs = 0
        try {
          modifiedAtMs = statSync(join(workspace, dir, ent.name)).mtimeMs
        } catch { /* stat 失败时保持 0，仅影响同级排序 */ }
        found.push({ path: `${dir}/${ent.name}`, priority, modifiedAtMs })
      }
    } catch { /* 目录不存在或不可读时静默跳过 */ }
  }
  return found
    .sort((a, b) =>
      a.priority - b.priority
      || b.modifiedAtMs - a.modifiedAtMs
      || a.path.localeCompare(b.path)
    )
    .slice(0, 8)
    .map((entry) => entry.path)
}

export function attachTaskWorkbenchInjection(
  hookCtx: { on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void },
  deps: TaskWorkbenchDeps,
): TaskWorkbenchInjection {
  const off = hookCtx.on('agent/pre-step', async (payload, next) => {
    const decision = await next() as Decision | null | undefined
    try {
      if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
      const sessionId = (payload as { agent?: { session?: { id?: string } } } | undefined)?.agent?.session?.id ?? ''
      if (sessionId === '') return decision

      const task = deps.ledger.taskForSession(sessionId)
      if (task === undefined || task.phase === 'done' || task.phase === 'cancelled') return decision

      const steps = deps.ledger.steps(task.id)
      const evidence = deps.ledger.evidence(task.id)
      const inputs = detectWorkspaceInputs(deps.workspace, deps.maxEntries)
      const outputs = detectWorkspaceOutputs(deps.workspace)
      const evSummary = evidence.length === 0
        ? '尚未登记'
        : (() => {
            const shown = evidence.slice(0, 5).map((e) => basename(e.artifactPath)).join(', ')
            return evidence.length > 5 ? `${shown} 等 ${evidence.length} 件` : shown
          })()

      const lines: string[] = [
        '[当前任务工作台]（系统实时状态，非用户发言）',
        `任务: ${task.id} | 阶段: ${task.phase} | 工作区: ${deps.workspace}`,
        `标题: ${oneLine(task.title, 120)}`,
        `目标: ${oneLine(task.objective, 240)}`,
        `账本进度: 已记 ${steps.length} 步 | 已登记证据 ${evidence.length} 件（${evSummary}）`,
      ]
      if (inputs.entries.length > 0) {
        const suffix = inputs.total > inputs.entries.length ? ` 等共 ${inputs.total} 项` : ''
        lines.push(`工作区输入文件: ${inputs.entries.join(', ')}${suffix}`)
      }
      if (outputs.length > 0) {
        lines.push(`工作区已有产物: ${outputs.join(', ')}`)
      }

      if (task.resume.next !== null && task.resume.next.trim() !== '') {
        lines.push(`续做起点: ${oneLine(task.resume.next, 160)}`)
      }
      if (task.resume.open.length > 0) {
        lines.push(`未关闭项: ${task.resume.open.slice(0, 4).map((s) => oneLine(s, 80)).join('；')}`)
      }
      if (task.blockedReason !== undefined) {
        const msg = task.blockedReason.message !== '' ? task.blockedReason.message : task.blockedReason.code
        lines.push(`当前阻塞: ${task.blockedReason.code} — ${oneLine(msg, 120)}`)
      }
      if (task.lastRejection !== undefined && task.lastRejection.trim() !== '') {
        lines.push(`上次驳回: ${oneLine(task.lastRejection, 160)}`)
        if (task.phase === 'active') {
          lines.push(
            '返工指令: 上次验收已被驳回，请针对上述驳回原因定点修复产物（保留已有正确内容），自检并重新调用 prts_task_add_evidence 与 prts_task_claim_done。',
          )
        }
      }
      if (task.phase === 'active') {
        if (evidence.length === 0 && outputs.length === 0 && steps.length >= 4) {
          lines.push(
            `进度提醒: 已执行 ${steps.length} 步但 out/ 尚无产物；`
            + '请用 write 一次写好完整脚本并运行生成目标产物，避免拆成多条零碎命令反复试探。',
          )
        }
        if (evidence.length === 0 && (steps.length >= 6 || outputs.length > 0)) {
          lines.push(
            `收尾提醒: 已执行 ${steps.length} 步且检测到候选产物但尚未登记证据；`
            + '若核心产物已复核通过，请立即调用 prts_task_add_evidence（repro 未用字段请直接省略）并调用 prts_task_claim_done，不要反复微调或长篇推演。',
          )
          if (outputs.length > 0) {
            lines.push(
              `下一收尾动作: 若 ${outputs[0]} 是任务要求的最终交付物且已独立复核，立即调用 `
              + `prts_task_add_evidence（artifactPath="${outputs[0]}"），成功后马上调用 prts_task_claim_done；`
              + '不要继续重读分支源码或长篇推演。',
            )
          }
        }
        if (evidence.length > 0) {
          lines.push(
            `待声明完成: 已登记 ${evidence.length} 件证据，但任务仍处于 active（尚未提交验收）；若全部交付物已就绪，请务必在最终回复前调用 prts_task_claim_done，切勿只登记证据就直接结束回复。`,
          )
        }
        lines.push(
          '执行纪律: 任务状态与工作区已实时提供，无需重调 working_directory/prts_task_get，'
          + '切勿手动调用 prts_task_step_begin/prts_task_step_end；'
          + '优先用脚本一步产出并独立复核，禁止 Start-Sleep/循环轮询/空等；'
          + '产物就绪后及时调用 prts_task_add_evidence 与 prts_task_claim_done（缺条件调 prts_task_block）。',
        )
        lines.push(
          '诚实停工与审查面: 仅基于一手实证（工作区文件/脚本计算/可访问来源）作答；缺一手原文/数据或被拒权时，'
          + '严禁凭记忆猜测或用 shell/pwsh 绕过网络权限，须改调 prts_task_block(code="INSUFFICIENT_EVIDENCE"|"SOURCE_UNREACHABLE") 诚实停工并选「信息不足」；'
          + '回复与 prts_task_claim_done 须附紧凑「30 秒审查面」（核心假设 / 未验证盲区 / 风险边界 / 核验口径）。',
        )
        const taskHay = `${task.title}\n${task.objective}\n${inputs.entries.join(' ')}\n${outputs.join(' ')}`
        const needsArtifactHint =
          (task.lastRejection !== undefined && task.lastRejection.trim() !== '')
          || outputs.length > 0
          || /\.(?:json|csv|xlsx|docx|pdf|png|jpg|md)\b|表格|报告|文档|交付物|图表/i.test(taskHay)
        if (needsArtifactHint) {
          const chartHint = /\.png\b|绘图|图表|plot|chart|figure/i.test(taskHay)
            ? '绘图优先用已安装的 Pillow(PIL) 或纯 Python/Node，勿盲试 pip install；'
            : ''
          lines.push(
            `产物提示: 写 JSON/CSV 优先用 write 或 python encoding='utf-8'（免 BOM）；${chartHint}交付物可用 prts_artifact_check 自检。`,
          )
        }
        if (deps.verifyOutputKeysBeforeEvidence === true) {
          lines.push(
            '字段核对: 若任务指定了 JSON 键名、CSV 表头或数值字段，输出必须逐字照抄顶层键名（勿改名、勿嵌套），写入后先用脚本回读核对全部键名与非空数值，无误再登记证据。',
          )
        }
        const triggerMode: ExplorationTriggerMode = deps.explorationTriggerMode ?? 'manual'
        const canSuggestExploration =
          triggerMode !== 'manual'
          && deps.hasExplorationTools === true
          && deps.isSubagentSession?.(sessionId) !== true
          && deps.hasActiveExplorationRun?.(task.id) !== true
        if (canSuggestExploration) {
          const hasRejection = task.lastRejection !== undefined && task.lastRejection.trim() !== ''
          if (triggerMode === 'on-stuck') {
            const stuck =
              deps.isStuckSession?.(sessionId) === true
              || (evidence.length === 0 && outputs.length === 0 && steps.length >= 4)
              || hasRejection
            if (stuck) {
              lines.push(
                '探索建议(on-stuck): 当前路径已受阻或返工，可调用 prts_explore_start（phase="scout", wait=true, 2 个互斥 angle 的只读分支）排查根因或备选方案；maxWallMs/branchTimeoutMs/waitTimeoutMs 需自洽，wait 超时返回部分快照且分支继续后台运行，再基于黑板结论收敛落盘。',
              )
            }
          } else if (triggerMode === 'adaptive') {
            const shouldSuggest =
              evidence.length === 0
              && outputs.length === 0
              && (inputs.total >= 4 || steps.length >= 2 || hasRejection)
            if (shouldSuggest) {
              lines.push(
                '探索建议(adaptive): 当前任务涉及多输入或多步骤排查，可先调用 prts_explore_start（phase="scout", wait=true, 2 个互斥 angle 的只读分支）侦察并写入黑板；maxWallMs/branchTimeoutMs/waitTimeoutMs 需自洽，wait 超时返回部分快照且分支继续后台运行，再整合落盘；若直接单线可一步完成则无需扩散。',
              )
            }
          }
        }
      } else if (task.phase === 'verifying') {
        if (task.review !== undefined) {
          lines.push(
            `已登记 30 秒审查面: 核心假设 ${task.review.assumptions.length} 条 | 未验证盲区 ${task.review.blindSpots.length} 条`
            + (task.review.riskBoundary ? ` | 风险边界: ${oneLine(task.review.riskBoundary, 80)}` : ''),
          )
        }
        lines.push(
          '收尾纪律: 任务已提交待验收（verifying），禁止继续调用工具或重跑脚本；'
          + '先给核心结论、关键数值与产物路径，再给紧凑「30 秒审查面」（核心假设 / 未验证盲区 / 风险边界 / 核验口径）并立即结束，不复述过程流水账或客套总结。',
        )
      } else if (task.phase === 'blocked') {
        lines.push(
          '诚实停工收口: 任务已标记 blocked，禁止继续试探工具或凭记忆猜测未核实结论；'
          + '请直接按「已核实事实 / 缺失一手证据 / 需博士补充条件」简洁收口。',
        )
      }

      return {
        ...decision,
        messages: [
          ...decision.messages,
          {
            id: `task-wb-${randomUUID()}`,
            role: 'user',
            content: [{ type: 'text', text: lines.join('\n') }],
            source: { kind: 'user' },
          },
        ],
      }
    } catch (error) {
      console.error(`[prts] task workbench inject failed: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  })

  return {
    dispose: () => { off() },
  }
}
