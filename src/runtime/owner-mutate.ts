/**
 * 所有者控制面板确定性直操处理器（`owner/mutate`，ADR-14 / P2-a）：
 *
 * 将控制面板发起的结构化直操（任务阶段、记忆钉住、专注静默、人格切换、技能采用/退役）
 * 以固定 `{ kind: 'owner' }` actor 原子写入对应 Store，并通过回调发出：
 * 1. `onPatch` → `state/patch`（单调 seq 增量状态同步）；
 * 2. `onReceipt` → Tier 2 `[owner-ui]` 同步回执（让后续对话感知状态变化）。
 *
 * 硬边界：本模块绝不向模型工具面注册任何入口。
 */
import { isAbsolute, resolve } from 'node:path'
import type { AuditLog } from '../audit/index.ts'
import type { Authority } from '../authority/index.ts'
import { isWithin, realpathBestEffort } from '../authority/paths.ts'
import type { DeviceTwinRegistry } from '../devices/index.ts'
import { ingestPathToKbAsync, type KbSourceTrust, type KbStore } from '../kb/index.ts'
import type { Ledger, TaskId, TaskSnapshot } from '../ledger/index.ts'
import type { MemoryStore } from '../memory/index.ts'
import type { PersonaStore } from '../persona/index.ts'
import type { PriestessNoteStore, SilenceBudget } from '../proactive/index.ts'
import type { MetaAssetGraph, SkillId, SkillSnapshot, SkillStore } from '../skills/index.ts'
import { sweepMetaAssetMetabolism } from './rsi-diagnosis.ts'
import {
  promoteBranchArtifact,
  type ExplorationRunner,
  type ExplorationStore,
} from '../exploration/index.ts'
import type { BackgroundActorPool } from './background-actors.ts'
import type { EvolutionRuntimeResult } from './boot/evolution-wiring.ts'
import type { EpisodeRecorder, EpisodeStore } from './episode-recorder.ts'
import { captureSanitizedPrivateEpisodes } from './episode-sanitize.ts'
import { findPromotableSkills, proposeSkillPromotion } from './skill-meta-bridge.ts'
import {
  approveL3PluginAsset,
  disableL3PluginAsset,
  type L3DraftRequest,
  type L3FactoryResult,
} from './l3-plugin-factory.ts'
import type { MetaAssetInjection } from './meta-asset-inject.ts'
import type { RouteController, RouteMode } from './route-controller.ts'
import type { PersonaChannelSwitchResult } from './persona-channels.ts'
import { listProfiles, readProfile, resolveProfile, writeProfile } from './model-profile.ts'
import type { McpRuntimeHandle } from './boot/mcp-wiring.ts'
import { applyMcpPreset, listMcpPresets, removeMcpServer, toggleMcpServer, upsertMcpServer } from './mcp-registry.ts'
import {
  ownerMutateErrorPush,
  ownerMutateResultPush,
  type MutateErrorCode,
  type OwnerMutateRequest,
  type OwnerMutateResultPush,
  type StatePatchDomain,
} from './owner-protocol.ts'

const OWNER = { kind: 'owner' } as const

const VALID_EFFORTS = ['off', 'low', 'high', 'max'] as const
type EffortLevel = (typeof VALID_EFFORTS)[number]
const EFFORT_LABEL: Record<EffortLevel, string> = {
  off: '关闭',
  low: '轻量',
  high: '深度',
  max: '极限',
}

export interface OwnerMutateAgentRegistry {
  get?(id: string): {
    model?: {
      current?(): { provider: string; model: string; reasoningEffort?: string } | undefined
      select?(sel: { provider: string; model: string; reasoningEffort?: string }): void
    }
  } | undefined
}

export interface OwnerMutatePatch {
  domain: StatePatchDomain
  op: string
  patch: unknown
  receipt: string
  ts: number
}

export interface OwnerMutateDeps {
  ledger?: Ledger
  memory?: MemoryStore
  kb?: KbStore
  extractPdf?: (filePath: string) => { text: string; pageStarts: number[] } | Promise<{ text: string; pageStarts: number[] }>
  persona?: PersonaStore
  skills?: SkillStore
  silenceBudget?: SilenceBudget
  authority?: Authority
  auditLog?: AuditLog
  priestessNotes?: PriestessNoteStore
  metaAssets?: MetaAssetGraph
  devices?: DeviceTwinRegistry
  agents?: OwnerMutateAgentRegistry
  backgroundActors?: Pick<BackgroundActorPool, 'get' | 'cancel' | 'resume'>
  explorationRunner?: Pick<ExplorationRunner, 'steerBranch' | 'pruneBranch' | 'getRunStatus'>
  explorationStore?: ExplorationStore
  metaAssetInjection?: Pick<MetaAssetInjection, 'recordBranchOutcome' | 'recordTaskOutcome'>
  episodeRecorder?: Pick<EpisodeRecorder, 'finalizeTaskOutcome'>
  episodes?: EpisodeStore
  runEvolutionReflect?: EvolutionRuntimeResult['runEvolutionReflect']
  runL3Draft?: (req: L3DraftRequest) => Promise<L3FactoryResult>
  routeController?: Pick<RouteController, 'setMode' | 'snapshot' | 'maybeFallback'>
  mcp?: Pick<McpRuntimeHandle, 'snapshot'>
  workspace?: string
  dataRoot?: string
  currentSessionId(): string
  /** 双人格独立频道切换钩子；提供时 `persona.switch` 同步切换至目标频道专属会话。 */
  switchPersonaChannel?: (preset: string) => Promise<PersonaChannelSwitchResult>
  onPatch?: (patch: OwnerMutatePatch) => void
  onReceipt?: (sessionId: string, receipt: string) => void
}

interface CodedError extends Error {
  code: MutateErrorCode
}

function mutateError(code: MutateErrorCode, message: string): CodedError {
  const err = new Error(message) as CodedError
  err.code = code
  return err
}

function requireStr(args: Record<string, unknown>, key: string): string {
  const v = args[key]
  if (typeof v !== 'string' || v.trim() === '') {
    throw mutateError('bad-request', `缺少非空字符串参数 args.${key}`)
  }
  return v.trim()
}

function optionalStr(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key]
  if (v === undefined) return undefined
  if (typeof v !== 'string') {
    throw mutateError('bad-request', `args.${key} 必须是字符串`)
  }
  const t = v.trim()
  return t === '' ? undefined : t
}

function requireBool(args: Record<string, unknown>, key: string): boolean {
  const v = args[key]
  if (typeof v !== 'boolean') {
    throw mutateError('bad-request', `args.${key} 必须是布尔值`)
  }
  return v
}

function resolveRevision(args: Record<string, unknown>, currentRevision: number): number {
  const raw = args.expectedRevision
  if (raw === undefined) return currentRevision
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw mutateError('bad-request', 'args.expectedRevision 必须是非负整数')
  }
  return raw
}

function classifyCaughtError(err: unknown): { code: MutateErrorCode; message: string } {
  const msg = err instanceof Error ? err.message : String(err)
  const rawCode = (err as { code?: unknown } | null)?.code
  if (rawCode === 'conflict' || rawCode === 'CONFLICT' || rawCode === 'STALE_REVISION') {
    return { code: 'conflict', message: msg }
  }
  if (rawCode === 'forbidden' || rawCode === 'FORBIDDEN' || /^FORBIDDEN/i.test(msg)) {
    return { code: 'forbidden', message: msg }
  }
  if (rawCode === 'unavailable') {
    return { code: 'unavailable', message: msg }
  }
  if (
    rawCode === 'bad-request'
    || rawCode === 'not-found'
    || rawCode === 'NOT_FOUND'
    || rawCode === 'INVALID_INPUT'
    || rawCode === 'INVALID_TRANSITION'
    || rawCode === 'TASK_LIMIT'
    || rawCode === 'READ_ONLY'
    || rawCode === 'UNEXPECTED_STEP'
    || rawCode === 'STEP_NOT_STARTED'
    || rawCode === 'TASK_STOPPED'
    || rawCode === 'EVIDENCE_MISSING'
    || rawCode === 'ARTIFACT_INVALID'
    || rawCode === 'BUDGET_EXCEEDED'
    || /不存在|已删除|已退役|must be|not found|Unknown|未知/i.test(msg)
  ) {
    return { code: 'bad-request', message: msg }
  }
  return { code: 'internal', message: msg }
}

export function createOwnerMutate(
  deps: OwnerMutateDeps,
): (req: OwnerMutateRequest) => Promise<OwnerMutateResultPush> {
  const commit = (
    req: OwnerMutateRequest,
    domain: StatePatchDomain,
    patch: unknown,
    data: unknown,
    receipt: string,
  ): OwnerMutateResultPush => {
    const ts = Date.now()
    try {
      deps.onPatch?.({ domain, op: req.op, patch, receipt, ts })
    } catch (error) {
      console.error(`[prts] owner-mutate onPatch failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      deps.onReceipt?.(deps.currentSessionId(), receipt)
    } catch (error) {
      console.error(`[prts] owner-mutate onReceipt failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return ownerMutateResultPush(req.id, req.op, data, receipt)
  }

  const requireLedger = (): Ledger => {
    if (deps.ledger === undefined) throw mutateError('unavailable', '未配置任务账本')
    return deps.ledger
  }

  const requireTask = (ledger: Ledger, taskId: string): TaskSnapshot => {
    const snap = ledger.get(taskId as TaskId)
    if (snap === null) throw mutateError('bad-request', `任务不存在：${taskId}`)
    return snap
  }

  const requireSkill = (skills: SkillStore, skillId: string): SkillSnapshot => {
    const snap = skills.get(skillId as SkillId)
    if (snap === undefined) throw mutateError('bad-request', `技能不存在：${skillId}`)
    return snap
  }

  return async (req: OwnerMutateRequest): Promise<OwnerMutateResultPush> => {
    const args = req.args ?? {}
    try {
      switch (req.op) {
        case 'task.activate': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const task = ledger.activate(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) })
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 已激活 (active, rev=${task.revision})`)
        }
        case 'task.pause': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const task = ledger.pause(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) })
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 已暂停 (paused, rev=${task.revision})`)
        }
        case 'task.resume': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const task = ledger.resume(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) })
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 已恢复执行 (active, rev=${task.revision})`)
        }
        case 'task.unblock': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const task = ledger.unblock(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) })
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 已由博士解除阻塞并恢复 active (rev=${task.revision})`)
        }
        case 'task.cancel': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const task = ledger.cancel(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) })
          try { deps.episodeRecorder?.finalizeTaskOutcome(task.id, 'cancelled') } catch { /* 观测收敛失败不影响取消 */ }
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 已取消 (cancelled, rev=${task.revision})`)
        }
        case 'task.accept': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const task = ledger.ownerAccept({ id: cur.id, revision: resolveRevision(args, cur.revision) })
          try { deps.metaAssetInjection?.recordTaskOutcome(task.id, true, deps.currentSessionId()) } catch { /* 归因失败不影响验收 */ }
          try { deps.episodeRecorder?.finalizeTaskOutcome(task.id, 'pass') } catch { /* 观测收敛失败不影响验收 */ }
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 已验收通过 (done, rev=${task.revision})`)
        }
        case 'task.reject': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const reason = requireStr(args, 'reason')
          const task = ledger.ownerReject({ id: cur.id, revision: resolveRevision(args, cur.revision) }, reason)
          try { deps.metaAssetInjection?.recordTaskOutcome(task.id, false, deps.currentSessionId()) } catch { /* 归因失败不影响驳回 */ }
          try { deps.episodeRecorder?.finalizeTaskOutcome(task.id, 'fail') } catch { /* 观测收敛失败不影响驳回 */ }
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 被验收驳回，退回 active（原因：${reason}）`)
        }
        case 'task.bind': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const sid = optionalStr(args, 'sessionId') ?? deps.currentSessionId()
          if (sid.trim() === '') throw mutateError('bad-request', 'task.bind 需要非空 sessionId（当前无活跃会话）')
          const task = ledger.bindSession(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) }, sid)
          return commit(req, 'tasks', { task, sessionId: sid }, { task, sessionId: sid }, `任务「${task.title}」(${task.id}) 已绑定至会话 ${sid}`)
        }
        case 'memory.pin': {
          if (deps.memory === undefined) throw mutateError('unavailable', '记忆库未配置')
          const factId = requireStr(args, 'factId')
          const reason = optionalStr(args, 'reason')
          deps.memory.pinFact({ actor: 'owner', factId, ...(reason === undefined ? {} : { reason }) })
          const receipt = `记忆条目 ${factId} 已由博士永久钉住 (pinned=true)`
          return commit(req, 'memory', { factId, pinned: true }, { factId, pinned: true }, receipt)
        }
        case 'memory.unpin': {
          if (deps.memory === undefined) throw mutateError('unavailable', '记忆库未配置')
          const factId = requireStr(args, 'factId')
          const reason = optionalStr(args, 'reason')
          deps.memory.unpinFact({ actor: 'owner', factId, ...(reason === undefined ? {} : { reason }) })
          const receipt = `记忆条目 ${factId} 已解除永久钉住 (pinned=false)`
          return commit(req, 'memory', { factId, pinned: false }, { factId, pinned: false }, receipt)
        }
        case 'silence.focus': {
          if (deps.silenceBudget === undefined) throw mutateError('unavailable', '统一沉默预算未配置')
          const active = requireBool(args, 'active')
          deps.silenceBudget.setFocusSilent(active)
          const snapshot = deps.silenceBudget.snapshot()
          const receipt = active
            ? '专注静默模式已开启（非承诺类主动打扰与唤醒暂停）'
            : '专注静默模式已关闭（恢复正常主动节流）'
          return commit(req, 'silence', { focusSilent: active, snapshot }, { focusSilent: active, snapshot }, receipt)
        }
        case 'persona.switch': {
          if (deps.persona === undefined) throw mutateError('unavailable', '人格库未配置')
          const preset = requireStr(args, 'preset')
          if (deps.switchPersonaChannel !== undefined) {
            const switched = await deps.switchPersonaChannel(preset)
            const receipt = switched.created
              ? `已切入「${switched.active}」独立频道（新建会话 ${switched.sessionId}）`
              : `已切入「${switched.active}」独立频道（会话 ${switched.sessionId}）`
            return commit(req, 'persona', switched, switched, receipt)
          }
          const active = deps.persona.switchTo(OWNER, preset)
          const receipt = `人格预设已切换为「${active}」`
          return commit(req, 'persona', { active }, { active }, receipt)
        }
        case 'skill.adopt': {
          if (deps.skills === undefined) throw mutateError('unavailable', '技能库未配置')
          const cur = requireSkill(deps.skills, requireStr(args, 'skillId'))
          const skill = deps.skills.adopt(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) })
          return commit(req, 'skills', { skill }, { skill }, `技能「${skill.title}」(${skill.id}) 已采用 (active, rev=${skill.revision})`)
        }
        case 'skill.retire': {
          if (deps.skills === undefined) throw mutateError('unavailable', '技能库未配置')
          const cur = requireSkill(deps.skills, requireStr(args, 'skillId'))
          const reason = requireStr(args, 'reason')
          const skill = deps.skills.retire(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) }, reason)
          return commit(req, 'skills', { skill }, { skill }, `技能「${skill.title}」(${skill.id}) 已退役（原因：${reason}）`)
        }
        case 'taint.clear': {
          if (deps.authority === undefined) throw mutateError('unavailable', '授权器未配置')
          const sid = optionalStr(args, 'sessionId') ?? deps.currentSessionId()
          if (sid === '') throw mutateError('bad-request', '缺少非空 sessionId')
          const taintId = optionalStr(args, 'taintId')
          const cleared = deps.authority.clearSessionTaint(OWNER, sid, taintId)
          const remaining = deps.authority.sessionTaintsOf(sid).length
          const patchPayload = { sessionId: sid, cleared, remaining, tainted: remaining > 0 }
          const receipt = `会话 ${sid} 已解除 ${cleared} 条外部污点标记（剩余 ${remaining} 条）`
          return commit(req, 'security', patchPayload, patchPayload, receipt)
        }
        case 'note.read': {
          if (deps.priestessNotes === undefined) throw mutateError('unavailable', '普瑞赛斯留言库未配置')
          const active = deps.persona?.activePreset()
            ?? optionalStr(args, 'activePersona')
            ?? 'prts'
          const noteId = optionalStr(args, 'noteId')
          const res = deps.priestessNotes.unlockForPersona(active, noteId)
          if (!res.unlocked) {
            throw mutateError('forbidden', res.hint)
          }
          const receipt = `博士已解锁并阅读普瑞赛斯留言 ${res.notes.length} 条`
          return commit(req, 'proactive', { notes: res.notes }, { notes: res.notes }, receipt)
        }
        case 'note.dismiss': {
          if (deps.priestessNotes === undefined) throw mutateError('unavailable', '普瑞赛斯留言库未配置')
          const note = deps.priestessNotes.dismiss(requireStr(args, 'noteId'))
          const receipt = `普瑞赛斯留言 ${note.noteId} 已忽略`
          return commit(req, 'proactive', { noteId: note.noteId, status: note.status }, { note }, receipt)
        }
        case 'asset.approve': {
          if (deps.metaAssets === undefined) throw mutateError('unavailable', '演进资产图谱未配置')
          const assetId = requireStr(args, 'assetId')
          const cur = deps.metaAssets.get(assetId)
          if (cur === undefined) throw mutateError('bad-request', `演进资产不存在：${assetId}`)
          const basis = optionalStr(args, 'basis')
          const auditLog = deps.auditLog ?? deps.authority?.auditLog
          const asset = deps.metaAssets.approveAndActivate(
            OWNER,
            { id: cur.id, revision: resolveRevision(args, cur.revision) },
            {
              ...(auditLog === undefined ? {} : { auditLog }),
              ...(basis === undefined ? {} : { basis }),
            },
          )
          const receipt = `演进资产「${asset.title}」(${asset.id}) 已由博士批准生效 (active, rev=${asset.revision})`
          return commit(req, 'skills', { asset }, { asset }, receipt)
        }
        case 'asset.rollback': {
          if (deps.metaAssets === undefined) throw mutateError('unavailable', '演进资产图谱未配置')
          const assetId = requireStr(args, 'assetId')
          const cur = deps.metaAssets.get(assetId)
          if (cur === undefined) throw mutateError('bad-request', `演进资产不存在：${assetId}`)
          const reason = requireStr(args, 'reason')
          const asset = deps.metaAssets.rollback(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) }, reason)
          const receipt = `演进资产「${asset.title}」(${asset.id}) 已回滚退役（原因：${reason}）`
          return commit(req, 'skills', { asset }, { asset }, receipt)
        }
        case 'asset.sweep': {
          if (deps.metaAssets === undefined) throw mutateError('unavailable', '演进资产图谱未配置')
          const dryRun = args.dryRun === true
          const sweep = sweepMetaAssetMetabolism(deps.metaAssets, { dryRun })
          const appliedCount = sweep.entries.filter((e) => e.applied).length
          const receipt = dryRun
            ? `演进资产代谢预演（dry-run）：待处理 ${sweep.entries.length} 项`
            : `演进资产代谢完成：共检查 ${sweep.entries.length} 项，已执行 ${appliedCount} 项`
          return commit(req, 'skills', { sweep }, { sweep }, receipt)
        }
        case 'evolution.capture': {
          if (deps.episodes === undefined) throw mutateError('unavailable', 'EpisodeStore 未配置')
          const episodeIds = Array.isArray(args.episodeIds)
            ? args.episodeIds.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim())
            : undefined
          const domain = optionalStr(args, 'domain')
          const result = captureSanitizedPrivateEpisodes({
            source: deps.episodes,
            target: deps.episodes,
            ...(episodeIds !== undefined && episodeIds.length > 0 ? { episodeIds } : {}),
            ...(domain === undefined ? {} : { domain }),
            onlyRepairChains: episodeIds === undefined || episodeIds.length === 0,
          })
          const receipt = `已脱敏采收 ${result.writtenCount} 条真实经验入进化池（跳过已存在 ${result.skippedExisting} 条，零私有原文泄露）`
          return commit(req, 'skills', { capture: { writtenCount: result.writtenCount, skippedExisting: result.skippedExisting } }, { result }, receipt)
        }
        case 'evolution.reflect': {
          if (deps.runEvolutionReflect === undefined) throw mutateError('unavailable', '异步反事实反思器未配置')
          const maxProposals = typeof args.maxProposals === 'number' && Number.isFinite(args.maxProposals)
            ? Math.max(1, Math.min(6, Math.floor(args.maxProposals)))
            : undefined
          const maxBudgetUsd = typeof args.maxBudgetUsd === 'number' && Number.isFinite(args.maxBudgetUsd) && args.maxBudgetUsd > 0
            ? args.maxBudgetUsd
            : undefined
          const reflect = await deps.runEvolutionReflect({
            ...(maxProposals === undefined ? {} : { maxProposals }),
            ...(maxBudgetUsd === undefined ? {} : { maxBudgetUsd }),
          })
          const receipt = reflect.llmCalled
            ? `反事实反思完成（${reflect.model}）：分析 ${reflect.analyzedEpisodes} 条非私有样本，生成 ${reflect.proposalsCreated} 条候选（Critique 筛除 ${reflect.critiqueDroppedCount} 条，花费 \$${reflect.spentUsd.toFixed(4)}）`
            : `未调用模型（非私有可用样本 ${reflect.analyzedEpisodes} 条，或受预算限制：${reflect.abortReason ?? '无显著对照/瓶颈'}）`
          return commit(req, 'skills', { reflect }, { reflect }, receipt)
        }
        case 'evolution.sync-skills': {
          if (deps.skills === undefined || deps.metaAssets === undefined) {
            throw mutateError('unavailable', '技能库或演进资产图谱未配置')
          }
          const skillId = optionalStr(args, 'skillId')
          const targets = skillId !== undefined
            ? [skillId]
            : findPromotableSkills(deps.skills, deps.metaAssets).map((s) => s.id)
          const promoted = []
          for (const id of targets) {
            promoted.push(proposeSkillPromotion(deps.skills, deps.metaAssets, id, OWNER))
          }
          const receipt = `已将 ${promoted.length} 条活跃技能升级为演进资产候选（等待门禁评估）`
          return commit(req, 'skills', { promoted }, { promoted }, receipt)
        }
        case 'l3.draft': {
          if (deps.runL3Draft === undefined) {
            throw mutateError('unavailable', 'L3 插件工厂未配置')
          }
          const pluginId = requireStr(args, 'pluginId')
          const title = requireStr(args, 'title')
          const specification = requireStr(args, 'specification')
          const capabilities = Array.isArray(args.capabilities)
            ? args.capabilities.map((c) => String(c).trim()).filter(Boolean)
            : undefined
          const result = await deps.runL3Draft({
            pluginId,
            title,
            specification,
            ...(capabilities === undefined || capabilities.length === 0 ? {} : { capabilities }),
          })
          if (!result.ok) {
            throw mutateError('bad-request', `L3 插件草案生成失败（修复 ${result.repairRoundsUsed} 轮）：${result.error}`)
          }
          const receipt = `L3 插件草案「${result.manifest.name}」(${result.manifest.toolName}) 已通过红线扫描与沙箱单测，等待博士批准后重启生效`
          return commit(req, 'skills', { l3Draft: result }, { result }, receipt)
        }
        case 'l3.approve': {
          if (deps.metaAssets === undefined || deps.dataRoot === undefined || deps.dataRoot.trim() === '') {
            throw mutateError('unavailable', '演进资产图谱或数据根未配置')
          }
          const assetId = requireStr(args, 'assetId')
          const basis = optionalStr(args, 'basis')
          const expectedRevision = args.expectedRevision === undefined ? undefined : resolveRevision(args, 0)
          const res = approveL3PluginAsset({
            dataRoot: deps.dataRoot,
            metaAssets: deps.metaAssets,
            assetId,
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
            ...(basis === undefined ? {} : { basis }),
          })
          const receipt = `已批准 L3 插件「${res.asset.title}」(${res.asset.id}) 落盘受管目录，重启后加载生效`
          return commit(req, 'skills', { asset: res.asset, needsRestart: true }, { asset: res.asset, managedDir: res.managedDir, needsRestart: true }, receipt)
        }
        case 'l3.disable': {
          if (deps.metaAssets === undefined || deps.dataRoot === undefined || deps.dataRoot.trim() === '') {
            throw mutateError('unavailable', '演进资产图谱或数据根未配置')
          }
          const assetId = requireStr(args, 'assetId')
          const reason = optionalStr(args, 'reason')
          const expectedRevision = args.expectedRevision === undefined ? undefined : resolveRevision(args, 0)
          const res = disableL3PluginAsset({
            dataRoot: deps.dataRoot,
            metaAssets: deps.metaAssets,
            assetId,
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
            ...(reason === undefined ? {} : { reason }),
          })
          const receipt = `已停用 L3 插件「${res.asset.title}」(${res.asset.id}) 并移出受管目录，重启后生效`
          return commit(req, 'skills', { asset: res.asset, needsRestart: true }, { asset: res.asset, needsRestart: true }, receipt)
        }
        case 'device.confirm': {
          if (deps.devices === undefined) throw mutateError('unavailable', '设备 Digital Twin 未配置')
          const deviceId = requireStr(args, 'deviceId')
          const rawDesired = args.desiredState
          if (rawDesired === null || typeof rawDesired !== 'object' || Array.isArray(rawDesired)) {
            throw mutateError('bad-request', 'args.desiredState 必须是对象')
          }
          const confirmation = deps.devices.issueConfirmation(OWNER, deviceId, rawDesired as Record<string, unknown>)
          const receipt = `已为高危设备 ${deviceId} 签发一次性状态确认令牌`
          return commit(
            req,
            'devices',
            { deviceId, token: confirmation.token, expiresAtMs: confirmation.expiresAtMs },
            { confirmation },
            receipt,
          )
        }
        case 'device.safe-reset': {
          if (deps.devices === undefined) throw mutateError('unavailable', '设备 Digital Twin 未配置')
          const deviceId = requireStr(args, 'deviceId')
          const reason = optionalStr(args, 'reason') ?? 'owner-safe-reset'
          const device = await deps.devices.forceSafeState(OWNER, deviceId, reason)
          const receipt = `设备 ${deviceId} 已执行安全态复位（${reason}）`
          return commit(req, 'devices', { device }, { device }, receipt)
        }
        case 'model.effort': {
          const effort = requireStr(args, 'effort') as EffortLevel
          if (!(VALID_EFFORTS as readonly string[]).includes(effort)) {
            throw mutateError('bad-request', `未知思考强度：${effort}（可选 off / low / high / max）`)
          }
          const activeProfile = deps.dataRoot !== undefined && deps.dataRoot !== ''
            ? readProfile(deps.dataRoot)
            : resolveProfile('deepseek')
          const sid = deps.currentSessionId()
          const agent = deps.agents?.get?.(sid)
          const cur = agent?.model?.current?.()
          const provider = cur?.provider ?? 'deepseek-official'
          const model = cur?.model
            ?? (activeProfile.model !== '' ? activeProfile.model : (process.env.PRTS_LLM_MODEL ?? 'deepseek-chat'))
          agent?.model?.select?.({ provider, model, reasoningEffort: effort })
          const routing = deps.routeController?.snapshot(sid)
          const payload = {
            profile: activeProfile.id,
            profileLabel: activeProfile.label,
            contextWindow: activeProfile.contextWindow,
            model,
            reasoningEffort: effort,
            needsRestart: false,
            ...(routing === undefined ? {} : { routing }),
          }
          const receipt = `思考强度已切换为「${EFFORT_LABEL[effort]}」(${effort})，下一轮立即生效`
          return commit(req, 'model', payload, payload, receipt)
        }
        case 'model.select': {
          const profileArg = optionalStr(args, 'profile')
          const modelArg = optionalStr(args, 'model')
          const effortArg = optionalStr(args, 'reasoningEffort') as EffortLevel | undefined
          if (profileArg === undefined && modelArg === undefined && effortArg === undefined) {
            throw mutateError('bad-request', 'model.select 至少需要 args.profile、args.model 或 args.reasoningEffort 之一')
          }
          if (profileArg !== undefined && !listProfiles().some((p) => p.id === profileArg)) {
            throw mutateError('bad-request', `未知的模型预设：${profileArg}`)
          }
          if (effortArg !== undefined && !(VALID_EFFORTS as readonly string[]).includes(effortArg)) {
            throw mutateError('bad-request', `未知思考强度：${effortArg}`)
          }
          const prevProfile = deps.dataRoot !== undefined && deps.dataRoot !== ''
            ? readProfile(deps.dataRoot)
            : resolveProfile('deepseek')
          const nextProfile = profileArg !== undefined
            ? (deps.dataRoot !== undefined && deps.dataRoot !== ''
              ? writeProfile(deps.dataRoot, profileArg)
              : resolveProfile(profileArg))
            : prevProfile
          const needsRestart = profileArg !== undefined && nextProfile.id !== prevProfile.id
          const sid = deps.currentSessionId()
          const agent = deps.agents?.get?.(sid)
          const cur = agent?.model?.current?.()
          const targetModel = modelArg
            ?? (nextProfile.model !== ''
              ? nextProfile.model
              : (cur?.model ?? (process.env.PRTS_LLM_MODEL ?? 'deepseek-chat')))
          const targetEffort = (effortArg ?? cur?.reasoningEffort ?? 'high') as EffortLevel
          if (!needsRestart || modelArg !== undefined || effortArg !== undefined) {
            agent?.model?.select?.({
              provider: cur?.provider ?? 'deepseek-official',
              model: targetModel,
              reasoningEffort: targetEffort,
            })
          }
          const routing = deps.routeController?.snapshot(sid)
          const payload = {
            profile: nextProfile.id,
            profileLabel: nextProfile.label,
            contextWindow: nextProfile.contextWindow,
            model: targetModel,
            reasoningEffort: targetEffort,
            needsRestart,
            ...(routing === undefined ? {} : { routing }),
          }
          const receipt = needsRestart
            ? `已切换模型预设为「${nextProfile.label}」(需重启服务生效)`
            : `已切换模型路由为 ${targetModel} / 思考「${EFFORT_LABEL[targetEffort] ?? targetEffort}」(下一轮生效)`
          return commit(req, 'model', payload, payload, receipt)
        }
        case 'model.route': {
          if (deps.routeController === undefined) {
            throw mutateError('unavailable', '路由控制器未配置')
          }
          const modeRaw = requireStr(args, 'mode').toLowerCase()
          if (modeRaw !== 'auto' && modeRaw !== 'local' && modeRaw !== 'cloud') {
            throw mutateError('bad-request', `未知路由模式：${modeRaw}（可选 auto / local / cloud）`)
          }
          const sid = deps.currentSessionId()
          const agent = deps.agents?.get?.(sid)
          const res = deps.routeController.setMode(sid, modeRaw as RouteMode, agent, { source: 'owner-mutate' })
          if (!res.ok) {
            throw mutateError('bad-request', res.message)
          }
          const activeProfile = deps.dataRoot !== undefined && deps.dataRoot !== ''
            ? readProfile(deps.dataRoot)
            : resolveProfile('deepseek')
          const cur = agent?.model?.current?.()
          const payload = {
            profile: activeProfile.id,
            profileLabel: activeProfile.label,
            contextWindow: activeProfile.contextWindow,
            model: res.snapshot.model,
            reasoningEffort: cur?.reasoningEffort ?? 'high',
            needsRestart: false,
            routing: res.snapshot,
          }
          return commit(req, 'model', payload, payload, res.message)
        }
        case 'bg.cancel': {
          if (deps.backgroundActors === undefined) throw mutateError('unavailable', '后台 Actor 池未配置')
          const jobId = requireStr(args, 'jobId')
          const ok = deps.backgroundActors.cancel(jobId)
          if (!ok) throw mutateError('bad-request', `无法取消后台作业：${jobId}（不存在或已终态）`)
          const job = deps.backgroundActors.get(jobId)
          return commit(req, 'background', { job }, { job }, `后台作业 ${jobId} 已取消`)
        }
        case 'bg.resume': {
          if (deps.backgroundActors === undefined) throw mutateError('unavailable', '后台 Actor 池未配置')
          const jobId = requireStr(args, 'jobId')
          const prompt = optionalStr(args, 'prompt')
          const approveActionCard = args.approveActionCard === undefined ? undefined : requireBool(args, 'approveActionCard')
          const unblockTask = args.unblockTask === undefined ? undefined : requireBool(args, 'unblockTask')
          let grantTtlMs: number | null | undefined
          if (args.grantTtlMs !== undefined) {
            if (args.grantTtlMs === null) {
              grantTtlMs = null
            } else if (typeof args.grantTtlMs === 'number' && Number.isFinite(args.grantTtlMs) && args.grantTtlMs > 0) {
              grantTtlMs = args.grantTtlMs
            } else {
              throw mutateError('bad-request', 'args.grantTtlMs 必须是正数或 null')
            }
          }
          const job = deps.backgroundActors.resume(jobId, {
            ...(prompt === undefined ? {} : { prompt }),
            ...(approveActionCard === undefined ? {} : { approveActionCard }),
            ...(unblockTask === undefined ? {} : { unblockTask }),
            ...(grantTtlMs === undefined ? {} : { grantTtlMs }),
          })
          return commit(req, 'background', { job }, { job }, `后台作业 ${jobId} 已恢复排队执行（task=${job.taskId}）`)
        }
        case 'run.steer': {
          if (deps.explorationRunner === undefined) throw mutateError('unavailable', '探索编排器未配置')
          const runId = requireStr(args, 'runId')
          const branchId = requireStr(args, 'branchId')
          const instruction = requireStr(args, 'instruction')
          const steer = deps.explorationRunner.steerBranch(runId, branchId, instruction, { actor: 'owner' })
          const status = deps.explorationRunner.getRunStatus(runId)
          return commit(
            req,
            'runs',
            { steer, run: status?.run },
            { steer, run: status?.run },
            `已向探索分支 ${runId}/${branchId} 发送中段引导（${steer.mode}）`,
          )
        }
        case 'run.prune': {
          if (deps.explorationRunner === undefined) throw mutateError('unavailable', '探索编排器未配置')
          const runId = requireStr(args, 'runId')
          const branchId = requireStr(args, 'branchId')
          const reason = optionalStr(args, 'reason')
          const branch = deps.explorationRunner.pruneBranch(runId, branchId, reason)
          const status = deps.explorationRunner.getRunStatus(runId)
          return commit(
            req,
            'runs',
            { branch, run: status?.run },
            { branch, run: status?.run },
            `已剪枝探索分支 ${runId}/${branchId}`,
          )
        }
        case 'run.promote': {
          if (deps.explorationStore === undefined || deps.workspace === undefined || deps.workspace.trim() === '') {
            throw mutateError('unavailable', '探索存储或工作区未配置')
          }
          const ledger = requireLedger()
          if (deps.authority === undefined) throw mutateError('unavailable', '授权器未配置')
          const authority = deps.authority
          const runId = requireStr(args, 'runId')
          const branchId = requireStr(args, 'branchId')
          const sourcePath = requireStr(args, 'sourcePath')
          const destRelPath = optionalStr(args, 'destRelPath')
          const requireFormula = args.requireFormula === true
          const requireRepro = args.requireRepro === true
          const overwrite = args.overwrite === true
          const finalizeRun = args.finalizeRun === undefined ? true : requireBool(args, 'finalizeRun')
          const repro = (args.repro !== undefined && typeof args.repro === 'object' && !Array.isArray(args.repro))
            ? (args.repro as Record<string, unknown>)
            : undefined
          const result = promoteBranchArtifact(
            {
              store: deps.explorationStore,
              ledger,
              authority,
              workspace: deps.workspace,
              ...(deps.metaAssetInjection === undefined ? {} : { metaAssetInjection: deps.metaAssetInjection }),
            },
            {
              runId,
              branchId,
              sourcePath,
              ...(destRelPath === undefined ? {} : { destRelPath }),
              actor: OWNER,
              requireFormula,
              requireRepro,
              ...(repro === undefined ? {} : { repro: repro as never }),
              overwrite,
              finalizeRun,
            },
          )
          return commit(
            req,
            'runs',
            { promotion: result },
            { promotion: result },
            `已将探索分支 ${runId}/${branchId} 产物晋升至 ${result.destPath}`,
          )
        }
        case 'kb.ingest': {
          if (deps.kb === undefined) throw mutateError('unavailable', '知识库未配置')
          const rawPath = requireStr(args, 'path')
          let candidate: string
          if (isAbsolute(rawPath)) {
            candidate = resolve(rawPath)
          } else {
            if (deps.workspace === undefined || deps.workspace.trim() === '') {
              throw mutateError('bad-request', '相对路径需要已配置工作区，请传绝对路径')
            }
            candidate = resolve(deps.workspace, rawPath)
          }
          const realTarget = realpathBestEffort(candidate)
          const protectedRoots = [
            ...(deps.authority?.protectedRootPaths() ?? []),
            ...(deps.dataRoot !== undefined && deps.dataRoot.trim() !== '' ? [deps.dataRoot] : []),
          ]
          for (const rawProt of protectedRoots) {
            const realProt = realpathBestEffort(rawProt)
            if (isWithin(realTarget, realProt) || isWithin(realProt, realTarget)) {
              throw mutateError('forbidden', `禁止导入受保护目录或其祖先目录：${rawPath}`)
            }
          }
          const rawTrust = optionalStr(args, 'sourceTrust') ?? 'external'
          if (rawTrust !== 'external' && rawTrust !== 'local' && rawTrust !== 'owner') {
            throw mutateError('bad-request', `无效的 sourceTrust：${rawTrust}（仅允许 external / local / owner）`)
          }
          const sourceTrust: KbSourceTrust = rawTrust
          let tags: string[] = []
          if (Array.isArray(args.tags)) {
            tags = args.tags.map((t) => String(t).trim()).filter(Boolean)
          } else if (typeof args.tags === 'string') {
            tags = args.tags.split(',').map((t) => t.trim()).filter(Boolean)
          } else if (args.tags !== undefined) {
            throw mutateError('bad-request', 'args.tags 必须是字符串数组或逗号分隔字符串')
          }
          const includePdf = args.includePdf === undefined ? true : requireBool(args, 'includePdf')
          const pruneMissing = args.pruneMissing === undefined ? false : requireBool(args, 'pruneMissing')

          let summary
          try {
            summary = await ingestPathToKbAsync(deps.kb, {
              targetPath: realTarget,
              sourceTrust,
              tags,
              includePdf,
              pruneMissing,
              ...(deps.extractPdf === undefined ? {} : { extractPdf: deps.extractPdf }),
            })
          } catch (err) {
            throw mutateError('bad-request', err instanceof Error ? err.message : String(err))
          }

          const allDocs = deps.kb.listDocuments()
          const totalDocs = allDocs.length
          const totalChunks = allDocs.reduce((sum, d) => sum + d.chunkCount, 0)
          const payload = { ...summary, totalDocs, totalChunks }
          const receipt = summary.kind === 'file'
            ? `已导入文献「${summary.doc?.title ?? rawPath}」（${summary.inserted > 0 ? '新增' : summary.updated > 0 ? '更新' : '未变'} · ${summary.doc?.chunkCount ?? 0} 块 · trust=${sourceTrust}）`
            : `已同步目录至文献库（新增 ${summary.inserted}、更新 ${summary.updated}、未变 ${summary.unchanged}、清理 ${summary.removed} · trust=${sourceTrust}）`
          return commit(req, 'kb', payload, payload, receipt)
        }
        case 'kb.remove': {
          if (deps.kb === undefined) throw mutateError('unavailable', '知识库未配置')
          const uri = requireStr(args, 'uri')
          const removed = deps.kb.removeByUri(uri)
          if (!removed) {
            throw mutateError('bad-request', `知识库中不存在该文献：${uri}`)
          }
          const allDocs = deps.kb.listDocuments()
          const payload = {
            uri,
            removed: true,
            totalDocs: allDocs.length,
            totalChunks: allDocs.reduce((sum, d) => sum + d.chunkCount, 0),
          }
          return commit(req, 'kb', payload, payload, `已从文献库移除：${uri}`)
        }
        case 'mcp.add-preset': {
          if (deps.dataRoot === undefined || deps.dataRoot === '') {
            throw mutateError('unavailable', '未配置数据根目录')
          }
          const presetId = requireStr(args, 'presetId')
          const enabled = args.enabled === undefined ? false : requireBool(args, 'enabled')
          const serverName = typeof args.serverName === 'string' && args.serverName.trim() !== ''
            ? args.serverName.trim()
            : undefined
          let applied
          try {
            applied = applyMcpPreset(deps.dataRoot, presetId, {
              enabled,
              ...(serverName === undefined ? {} : { serverName }),
            })
          } catch (err) {
            throw mutateError('bad-request', err instanceof Error ? err.message : String(err))
          }
          const snap = deps.mcp?.snapshot() ?? {
            servers: applied.servers,
            presets: listMcpPresets(),
            totalConnected: 0,
            totalTools: 0,
          }
          const payload = { ...snap, restartRequired: enabled }
          const receipt = enabled
            ? `已添加并启用 MCP 预置「${applied.entry.serverName}」（重启服务后建立连接）`
            : `已添加 MCP 预置「${applied.entry.serverName}」（当前未启用，可随时开启）`
          return commit(req, 'mcp', payload, payload, receipt)
        }
        case 'mcp.toggle': {
          if (deps.dataRoot === undefined || deps.dataRoot === '') {
            throw mutateError('unavailable', '未配置数据根目录')
          }
          const serverName = requireStr(args, 'serverName')
          const enabled = requireBool(args, 'enabled')
          try {
            toggleMcpServer(deps.dataRoot, serverName, enabled)
          } catch (err) {
            throw mutateError('bad-request', err instanceof Error ? err.message : String(err))
          }
          const snap = deps.mcp?.snapshot() ?? {
            servers: [],
            presets: listMcpPresets(),
            totalConnected: 0,
            totalTools: 0,
          }
          const payload = { ...snap, restartRequired: true }
          const receipt = enabled
            ? `已启用外部 MCP「${serverName}」（重启服务后连接并注册工具）`
            : `已停用外部 MCP「${serverName}」（重启服务后生效）`
          return commit(req, 'mcp', payload, payload, receipt)
        }
        case 'mcp.upsert': {
          if (deps.dataRoot === undefined || deps.dataRoot === '') {
            throw mutateError('unavailable', '未配置数据根目录')
          }
          const entryInput = (args.entry !== undefined && typeof args.entry === 'object' && args.entry !== null)
            ? args.entry
            : args
          let servers
          try {
            servers = upsertMcpServer(deps.dataRoot, entryInput)
          } catch (err) {
            throw mutateError('bad-request', err instanceof Error ? err.message : String(err))
          }
          const name = String((entryInput as { serverName?: unknown }).serverName ?? '')
          const snap = deps.mcp?.snapshot() ?? {
            servers,
            presets: listMcpPresets(),
            totalConnected: 0,
            totalTools: 0,
          }
          const payload = { ...snap, restartRequired: true }
          return commit(req, 'mcp', payload, payload, `已保存外部 MCP「${name}」（重启服务后生效）`)
        }
        case 'mcp.remove': {
          if (deps.dataRoot === undefined || deps.dataRoot === '') {
            throw mutateError('unavailable', '未配置数据根目录')
          }
          const serverName = requireStr(args, 'serverName')
          try {
            removeMcpServer(deps.dataRoot, serverName)
          } catch (err) {
            throw mutateError('bad-request', err instanceof Error ? err.message : String(err))
          }
          const snap = deps.mcp?.snapshot() ?? {
            servers: [],
            presets: listMcpPresets(),
            totalConnected: 0,
            totalTools: 0,
          }
          const payload = { ...snap, restartRequired: true }
          return commit(req, 'mcp', payload, payload, `已移除外部 MCP「${serverName}」（重启服务后生效）`)
        }
        default:
          return ownerMutateErrorPush(req.id, req.op, 'bad-request', `未知的直操指令：${req.op}`)
      }
    } catch (error) {
      const mapped = classifyCaughtError(error)
      return ownerMutateErrorPush(req.id, req.op, mapped.code, mapped.message)
    }
  }
}
