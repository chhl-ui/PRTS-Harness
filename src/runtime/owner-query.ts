/**
 * 只读查询处理器：`query` 请求 → 库层快照。
 *
 * ## 为什么单独一层
 *
 * `chat-serve.ts` 与 `test/runtime/terminal-pipe.test.ts` 的 rig 要装同一个处理器，而那条
 * 测试自己的纪律是「组装与入口同构」——两边各写一份取数逻辑，同构就只能靠人眼比对。
 * 协议词表在 `owner-protocol.ts`，本文件只负责「取数 + 形状」，不碰传输。
 *
 * ## 只读是硬边界
 *
 * 这里只调 `list()` / `taskForSession()` / `listIntents()` / `search()`：不写账本、
 * 不写会话事件、不落记忆 turn、不进审计。所有写操作（验收、驳回、取消、批准、切档、
 * 遗忘、更正、切会话）继续走 `/` 命令，owner 通道的写路径与审计链原样不动。
 *
 * ## 当前会话为什么是函数
 *
 * `currentSessionId` 用取值函数而不是字符串：`/switch` / `/new` 会替换当前会话，而处理器
 * 在管道监听时就已经构造（早于 runChat）。传值会让切走之后的 `boundTaskId` 一直指向旧会话。
 *
 * ## 未知 what 为什么回 `query.result` 而不是 `error`
 *
 * 客户端按 `id` 配对结果；收到没有 id 的 `error{bad-request}` 会判成「服务端不支持
 * query」并在本次连接内永久停用查询。把「字段写错」放大成「整条链路不可用」不值得。
 */
import {
  isSyntheticSessionId,
  listSessions,
  readSessionTitle,
  readSessionTranscriptFromDisk,
} from './session-table.ts'
import { findForOwner } from '../memory/forget-flow.ts'
import { queryErrorPush, queryResultPush } from './owner-protocol.ts'
import type { QueryRequest, QueryResultPush } from './owner-protocol.ts'
import type { Ledger } from '../ledger/index.ts'
import type { MemoryStore } from '../memory/index.ts'
import type { PersonaStore } from '../persona/index.ts'
import type { PriestessNoteStore, SilenceBudget } from '../proactive/index.ts'
import type { MetaAssetGraph, SkillStore } from '../skills/index.ts'
import type { DeviceTwinRegistry } from '../devices/index.ts'
import { listSelectableProfiles, readProfile, resolveProfile } from './model-profile.ts'
import type { ClosureSentinel } from './closure-sentinel.ts'
import { checkCostGate, startOfLocalDay, type CostCapConfig } from '../cost/gate.ts'
import type { CostStore } from '../cost/types.ts'
import type { KbStore } from '../kb/index.ts'
import type { EpisodeStore } from './episode-recorder.ts'
import { listPrivateCaptureCandidates } from './episode-sanitize.ts'
import { DEFAULT_EVOLUTION_MONTHLY_CAP_USD, type EvolutionScheduler } from './evolution-scheduler.ts'
import { startOfLocalMonth } from './hybrid-router.ts'
import { auditMetaAssetImpact } from './rsi-diagnosis.ts'
import { findPromotableSkills } from './skill-meta-bridge.ts'
import { listL3PluginViews } from './l3-plugin-factory.ts'
import { buildTrialReport } from './trial-report.ts'
import type { ExplorationRunner, ExplorationStore } from '../exploration/index.ts'
import type { RouteController } from './route-controller.ts'
import type { BackgroundActorPool } from './background-actors.ts'
import type { ModelBackendHealthSnapshot } from './model-probe.ts'
import type { McpRuntimeHandle } from './boot/mcp-wiring.ts'
import { listMcpPresets, readMcpConfig } from './mcp-registry.ts'

/** `ctx.get('agents')` 的公开面（`list()` 给 live 会话，`get()` 拿会话对象）。 */
export interface QueryAgentRegistry {
  list?(): Array<{ session?: { id?: string } }>
  get?(id: string): {
    session?: unknown
    model?: { current?(): { provider: string; model: string; reasoningEffort?: string } | undefined }
  } | undefined
}

export interface OwnerQueryDeps {
  /** 任务账本；缺省时 `tasks` 回 unavailable。 */
  ledger?: Ledger
  /** 记忆库；打不开时为 undefined（`intents` / `memory` 回 unavailable）。 */
  memory?: MemoryStore
  /** `<dataRoot>/dsh-home/sessions`（`listSessions` 的磁盘来源）。 */
  sessionsRoot: string
  agents?: QueryAgentRegistry
  /** 当前会话 id；`/switch` `/new` 之后必须返回新值。 */
  currentSessionId(): string
  /** 会话对象的沙箱档位（`start.ts` 的 `sandboxModeFor`）；resolve 失败返回 undefined。 */
  sandboxModeFor?(session: unknown): string | undefined
  /** P3-a 统一沉默预算与普瑞赛斯留言状态。 */
  silenceBudget?: SilenceBudget
  priestessNotes?: PriestessNoteStore
  /** P3-b 跨领域演进资产图谱。 */
  metaAssets?: MetaAssetGraph
  /** P3-d 物理设备 Digital Twin 注册表。 */
  devices?: DeviceTwinRegistry
  /** P3-d 可露希尔自观测哨兵。 */
  closureSentinel?: ClosureSentinel
  /** 人格库（桌面工作台的人格胶囊：当前预设 + 可切换列表）；只读 `activePreset()` / `listPresets()`。 */
  persona?: Pick<PersonaStore, 'activePreset' | 'listPresets'>
  /** 双人格独立频道槽位映射（preset -> activeSessionId）。 */
  personaChannels?: () => Record<string, string>
  /** 数据根路径（读 `model-profile.json` 与 `trial` 只读核销报表用；缺省时回落默认预设）。 */
  dataRoot?: string
  /** 外部静态文献库（T2-a / A02）：只读列表、检索与单块原文读取。 */
  kb?: Pick<KbStore, 'listDocuments' | 'search' | 'getChunk'>
  /** V1-16 费用留痕库与冻结额度配置。 */
  cost?: CostStore
  costCap?: CostCapConfig
  /** P1-f / E0 后台 Actor 池（只读列表与活跃状态）。 */
  backgroundActors?: Pick<BackgroundActorPool, 'list' | 'hasActiveWork'>
  /** Stage E1/E3 多分支探索编排器与状态库（只读列表与黑板详情）。 */
  explorationRunner?: Pick<ExplorationRunner, 'listRuns' | 'getRunStatus' | 'hasActiveRun'>
  explorationStore?: Pick<ExplorationStore, 'listBoardEntries'>
  /** S2 云端 / 本地混合路由控制器（只读快照）。 */
  routeController?: Pick<RouteController, 'snapshot'>
  /** 运行期本地模型后端独立心跳快照（可选）。 */
  modelBackendHealth?: () => ModelBackendHealthSnapshot
  /** RSI 黑匣子、旧技能库与空闲调度器（只读汇总 `evolution`）。 */
  episodes?: EpisodeStore
  skills?: SkillStore
  evolutionScheduler?: Pick<EvolutionScheduler, 'stats'>
  /** 受管外部 MCP Server 运行态快照（只读 `mcp`）。 */
  mcp?: Pick<McpRuntimeHandle, 'snapshot'>
}

const CONTINUITY_OPEN_PHASES: ReadonlySet<string> = new Set([
  'draft',
  'active',
  'paused',
  'blocked',
  'verifying',
])

function clipPreview(text: string, maxChars = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 1)}…`
}

function isUserSpeaker(speaker: string): boolean {
  const s = speaker.trim().toLowerCase()
  return s === 'user' || s === 'owner' || s === 'doctor' || s === '博士'
}

export function createOwnerQuery(deps: OwnerQueryDeps): (req: QueryRequest) => Promise<QueryResultPush> {
  return (req) => {
    const id = req.id
    switch (req.what) {
      case 'tasks': {
        const ledger = deps.ledger
        if (ledger === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '未配置任务账本'))
        }
        const currentSessionId = deps.currentSessionId()
        return Promise.resolve(queryResultPush(id, req.what, {
          currentSessionId,
          boundTaskId: ledger.taskForSession(currentSessionId)?.id ?? null,
          tasks: ledger.list(),
        }))
      }
      case 'sessions': {
        const currentSessionId = deps.currentSessionId()
        const base = listSessions({
          sessionsRoot: deps.sessionsRoot,
          ...(deps.agents === undefined ? {} : { agents: deps.agents }),
        })
        const turnMap = new Map<string, { turnCount: number; firstText: string; lastAtMs: number | null }>()
        try {
          for (const row of deps.memory?.sessionsWithTurns?.(60) ?? []) {
            turnMap.set(row.sessionId, {
              turnCount: row.turnCount,
              firstText: row.firstText,
              lastAtMs: row.lastAtMs,
            })
          }
        } catch { /* 记忆库异常不拖垮会话表 */ }
        let titleReads = 0
        const sessions = base.map((s) => {
          const synthetic = isSyntheticSessionId(s.sessionId)
          const mem = turnMap.get(s.sessionId)
          let title: string | null = null
          if (!synthetic && s.onDisk && titleReads < 24) {
            titleReads += 1
            title = readSessionTitle(deps.sessionsRoot, s.sessionId)
          }
          const preview = mem?.firstText ? clipPreview(mem.firstText, 120) : null
          return {
            ...s,
            synthetic,
            ...(title !== null ? { title } : {}),
            ...(mem !== undefined ? { turnCount: mem.turnCount } : {}),
            ...(preview !== null ? { preview } : {}),
          }
        })
        return Promise.resolve(queryResultPush(id, req.what, {
          currentSessionId,
          sessions,
        }))
      }
      case 'continuity': {
        const currentSessionId = deps.currentSessionId()
        let boundTaskId: string | null = null
        let openTasks: unknown[] = []
        let recentDoneTasks: unknown[] = []
        try {
          if (deps.ledger !== undefined) {
            boundTaskId = deps.ledger.taskForSession(currentSessionId)?.id ?? null
            const allTasks = deps.ledger.list()
            openTasks = allTasks
              .filter((t) => CONTINUITY_OPEN_PHASES.has(t.phase))
              .sort((a, b) => b.updatedAt - a.updatedAt)
              .slice(0, 8)
            recentDoneTasks = allTasks
              .filter((t) => t.phase === 'done')
              .sort((a, b) => b.updatedAt - a.updatedAt)
              .slice(0, 6)
          }
        } catch { /* 账本段容错 */ }

        let summaries: Array<{
          summaryId: string
          subjectId: string
          text: string
          generatedAtMs: number
        }> = []
        try {
          if (typeof deps.memory?.recentSummaries === 'function') {
            // 严格仅取 subject_kind = 'session'，绝不返回含原始 XML 噪声的 compaction 摘要。
            summaries = deps.memory.recentSummaries({
              limit: 6,
              subjectKinds: ['session'],
              excludeSyntheticSessions: true,
            }).map((s) => ({
              summaryId: s.summaryId,
              subjectId: s.subjectId,
              text: s.text,
              generatedAtMs: s.generatedAtMs,
            }))
          }
        } catch { /* 摘要段容错 */ }

        let pendingIntents: unknown[] = []
        try {
          if (deps.memory !== undefined) {
            pendingIntents = deps.memory.listIntents({ status: 'pending' })
              .sort((a, b) => a.fireAtMs - b.fireAtMs)
              .slice(0, 6)
          }
        } catch { /* 意图段容错 */ }

        let pendingBgJobs: unknown[] = []
        try {
          if (deps.backgroundActors !== undefined) {
            pendingBgJobs = deps.backgroundActors.list()
              .filter((j) => j.status === 'blocked' || j.status === 'interrupted' || j.status === 'running' || j.status === 'queued')
              .slice(0, 6)
          }
        } catch { /* 后台作业段容错 */ }

        const summarySessionSet = new Set(summaries.map((s) => s.subjectId))
        const diskMap = new Map<string, { live: boolean; onDisk: boolean; lastModifiedMs: number | null }>()
        try {
          for (const s of listSessions({
            sessionsRoot: deps.sessionsRoot,
            ...(deps.agents === undefined ? {} : { agents: deps.agents }),
          })) {
            diskMap.set(s.sessionId, { live: s.live, onDisk: s.onDisk, lastModifiedMs: s.lastModifiedMs })
          }
        } catch { /* 磁盘扫描容错 */ }

        const recentSessions: Array<{
          sessionId: string
          title: string | null
          live: boolean
          onDisk: boolean
          turnCount: number
          lastModifiedMs: number | null
          firstText: string | null
          lastUserText: string | null
          lastAssistantText: string | null
          hasSummary: boolean
        }> = []
        const seenSess = new Set<string>()
        try {
          const memSessions = deps.memory?.sessionsWithTurns?.(16) ?? []
          for (const ms of memSessions) {
            if (isSyntheticSessionId(ms.sessionId)) continue
            if (seenSess.has(ms.sessionId)) continue
            seenSess.add(ms.sessionId)
            const disk = diskMap.get(ms.sessionId)
            let lastUserText: string | null = null
            let lastAssistantText: string | null = null
            try {
              const turns = deps.memory?.turnsForSession?.(ms.sessionId, { limit: 60 }) ?? []
              for (let i = turns.length - 1; i >= 0; i -= 1) {
                const t = turns[i]
                if (lastUserText === null && isUserSpeaker(t.speaker)) lastUserText = clipPreview(t.text, 140)
                else if (lastAssistantText === null && !isUserSpeaker(t.speaker)) lastAssistantText = clipPreview(t.text, 180)
                if (lastUserText !== null && lastAssistantText !== null) break
              }
            } catch { /* 单会话末轮容错 */ }
            const title = disk?.onDisk ? readSessionTitle(deps.sessionsRoot, ms.sessionId) : null
            recentSessions.push({
              sessionId: ms.sessionId,
              title,
              live: disk?.live ?? false,
              onDisk: disk?.onDisk ?? false,
              turnCount: ms.turnCount,
              lastModifiedMs: ms.lastAtMs ?? disk?.lastModifiedMs ?? null,
              firstText: ms.firstText ? clipPreview(ms.firstText, 120) : null,
              lastUserText,
              lastAssistantText,
              hasSummary: summarySessionSet.has(ms.sessionId),
            })
            if (recentSessions.length >= 8) break
          }
        } catch { /* 近期会话段容错 */ }

        // 若记忆库暂无会话记录，补充最近磁盘主力会话（排除当前空会话与合成子会话）。
        if (recentSessions.length < 4) {
          for (const [sid, disk] of diskMap) {
            if (recentSessions.length >= 8) break
            if (sid === currentSessionId || seenSess.has(sid) || isSyntheticSessionId(sid)) continue
            seenSess.add(sid)
            const title = disk.onDisk ? readSessionTitle(deps.sessionsRoot, sid) : null
            recentSessions.push({
              sessionId: sid,
              title,
              live: disk.live,
              onDisk: disk.onDisk,
              turnCount: 0,
              lastModifiedMs: disk.lastModifiedMs,
              firstText: null,
              lastUserText: null,
              lastAssistantText: null,
              hasSummary: summarySessionSet.has(sid),
            })
          }
        }

        return Promise.resolve(queryResultPush(id, req.what, {
          currentSessionId,
          boundTaskId,
          generatedAtMs: Date.now(),
          openTasks,
          recentDoneTasks,
          summaries,
          recentSessions,
          pendingIntents,
          pendingBgJobs,
        }))
      }
      case 'transcript': {
        const targetSid = typeof req.args?.sessionId === 'string' ? req.args.sessionId.trim() : ''
        if (targetSid === '') {
          return Promise.resolve(queryErrorPush(id, req.what, 'bad-request', 'what=transcript 需要非空 args.sessionId'))
        }
        const rawLimit = req.args?.limit
        const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit)
          ? Math.min(200, Math.max(1, Math.floor(rawLimit)))
          : 80
        const diskTitle = readSessionTitle(deps.sessionsRoot, targetSid)
        let memTurns: Array<{ role: 'user' | 'assistant'; text: string; occurredAtMs: number | null }> = []
        try {
          const rows = deps.memory?.turnsForSession?.(targetSid, { limit }) ?? []
          memTurns = rows
            .filter((r) => r.text.trim() !== '')
            .map((r) => ({
              role: isUserSpeaker(r.speaker) ? 'user' as const : 'assistant' as const,
              text: r.text,
              occurredAtMs: r.occurredAtMs,
            }))
        } catch { /* 回落磁盘日志 */ }

        if (memTurns.length > 0) {
          return Promise.resolve(queryResultPush(id, req.what, {
            sessionId: targetSid,
            title: diskTitle,
            source: 'memory',
            turns: memTurns,
          }))
        }
        const disk = readSessionTranscriptFromDisk(deps.sessionsRoot, targetSid, limit)
        return Promise.resolve(queryResultPush(id, req.what, {
          sessionId: targetSid,
          title: disk.title ?? diskTitle,
          source: 'session-log',
          turns: disk.turns,
        }))
      }
      case 'intents': {
        const memory = deps.memory
        if (memory === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '记忆库未配置'))
        }
        // `all !== true` 只看 pending：桌面端默认关心「还没触发的」，要看历史得显式要。
        return Promise.resolve(queryResultPush(id, req.what, {
          intents: memory.listIntents(req.args?.all === true ? {} : { status: 'pending' }),
        }))
      }
      case 'memory': {
        const text = req.args?.query
        if (typeof text !== 'string' || text.trim() === '') {
          return Promise.resolve(queryErrorPush(id, req.what, 'bad-request', 'what=memory 需要非空 args.query'))
        }
        const memory = deps.memory
        if (memory === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '记忆库未配置'))
        }
        return Promise.resolve(queryResultPush(id, req.what, { hits: findForOwner(memory, text) }))
      }
      case 'sandbox': {
        const session = deps.agents?.get?.(deps.currentSessionId())?.session
        const mode = deps.sandboxModeFor?.(session)
        // `null` 而不是省略字段：客户端要能区分「没有档位」与「响应残缺」。
        return Promise.resolve(queryResultPush(id, req.what, { mode: mode ?? null }))
      }
      case 'proactive': {
        if (deps.silenceBudget === undefined && deps.priestessNotes === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '主动性引擎未配置'))
        }
        return Promise.resolve(queryResultPush(id, req.what, {
          silenceBudget: deps.silenceBudget?.snapshot() ?? null,
          pendingHint: deps.priestessNotes?.pendingHint() ?? null,
          // 仅返回元数据，绝不在只读面板查询中泄露未解锁留言正文。
          notes: deps.priestessNotes?.listMeta() ?? [],
        }))
      }
      case 'assets': {
        if (deps.metaAssets === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '演进资产图谱未配置'))
        }
        return Promise.resolve(queryResultPush(id, req.what, {
          assets: deps.metaAssets.list(),
        }))
      }
      case 'evolution': {
        const nowMs = Date.now()
        let monthlySpentUsd = 0
        if (deps.cost !== undefined) {
          try {
            monthlySpentUsd = deps.cost.summary({
              sinceMs: startOfLocalMonth(nowMs),
              capUsd: DEFAULT_EVOLUTION_MONTHLY_CAP_USD,
            }).totalUsd
          } catch { monthlySpentUsd = 0 }
        }
        const pendingCaptures = deps.episodes === undefined
          ? []
          : listPrivateCaptureCandidates({ source: deps.episodes, target: deps.episodes, limit: 30 })
        const impactAudit = deps.metaAssets !== undefined && deps.episodes !== undefined
          ? auditMetaAssetImpact(deps.metaAssets.list(), deps.episodes.list({ excludePrivate: true, limit: 500 }))
          : { totalAssets: 0, totalAnalyzedEpisodes: 0, entries: [] }
        const promotableSkills = deps.skills !== undefined && deps.metaAssets !== undefined
          ? findPromotableSkills(deps.skills, deps.metaAssets)
          : []
        const counts = deps.episodes === undefined
          ? { privateEpisodes: 0, syntheticEpisodes: 0, benchmarkEpisodes: 0 }
          : {
              privateEpisodes: deps.episodes.count({ privacyTiers: ['private'] }),
              syntheticEpisodes: deps.episodes.count({ privacyTiers: ['synthetic'] }),
              benchmarkEpisodes: deps.episodes.count({ privacyTiers: ['benchmark'] }),
            }
        const l3Plugins = deps.metaAssets !== undefined && deps.dataRoot !== undefined
          ? listL3PluginViews(deps.dataRoot, deps.metaAssets)
          : { pending: [], active: [], retired: [] }
        return Promise.resolve(queryResultPush(id, req.what, {
          scheduler: deps.evolutionScheduler?.stats() ?? null,
          monthlySpentUsd,
          monthlyCapUsd: DEFAULT_EVOLUTION_MONTHLY_CAP_USD,
          pendingCaptures,
          impactAudit,
          promotableSkills,
          counts,
          l3Plugins,
        }))
      }
      case 'devices': {
        if (deps.devices === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '设备 Digital Twin 未配置'))
        }
        return Promise.resolve(queryResultPush(id, req.what, {
          devices: deps.devices.list(),
        }))
      }
      case 'health': {
        if (deps.closureSentinel === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '可露希尔自观测哨兵未配置'))
        }
        return Promise.resolve(queryResultPush(id, req.what, deps.closureSentinel.evaluate()))
      }
      case 'persona': {
        if (deps.persona === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '人格库未配置'))
        }
        // `active: null` = 库里还没设当前人格（与「响应残缺」区分，同 sandbox 的 mode）。
        const channels = deps.personaChannels?.()
        return Promise.resolve(queryResultPush(id, req.what, {
          active: deps.persona.activePreset() ?? null,
          presets: deps.persona.listPresets(),
          ...(channels === undefined ? {} : { channels, currentSessionId: deps.currentSessionId() }),
        }))
      }
      case 'model': {
        const activeProfile = deps.dataRoot !== undefined && deps.dataRoot !== ''
          ? readProfile(deps.dataRoot)
          : resolveProfile('deepseek')
        const sid = deps.currentSessionId()
        const agent = deps.agents?.get?.(sid)
        const currentSel = agent?.model?.current?.()
        const model = currentSel?.model
          ?? (activeProfile.model !== '' ? activeProfile.model : (process.env.PRTS_LLM_MODEL ?? 'deepseek-chat'))
        const routing = deps.routeController?.snapshot(sid)
        const backendHealth = deps.modelBackendHealth?.()
        return Promise.resolve(queryResultPush(id, req.what, {
          profile: activeProfile.id,
          profileLabel: activeProfile.label,
          contextWindow: activeProfile.contextWindow,
          profiles: listSelectableProfiles(),
          model,
          reasoningEffort: currentSel?.reasoningEffort ?? 'high',
          efforts: ['off', 'low', 'high', 'max'],
          ...(routing === undefined ? {} : { routing }),
          ...(backendHealth === undefined ? {} : { backendHealth }),
        }))
      }
      case 'kb': {
        if (deps.kb === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '知识库未配置'))
        }
        const chunkId = typeof req.args?.chunkId === 'string' ? req.args.chunkId.trim() : ''
        if (chunkId !== '') {
          const ref = deps.kb.getChunk(chunkId)
          if (ref === null) {
            return Promise.resolve(queryErrorPush(id, req.what, 'bad-request', '分块不存在或已过期'))
          }
          const citation = `[kb:${ref.document.uri}#chunk-${ref.chunk.chunkIndex}]`
          return Promise.resolve(queryResultPush(id, req.what, {
            chunk: ref.chunk,
            document: ref.document,
            citation,
          }))
        }
        const docs = deps.kb.listDocuments()
        const totalChunks = docs.reduce((sum, d) => sum + d.chunkCount, 0)
        const rawQuery = req.args?.query
        const q = typeof rawQuery === 'string' ? rawQuery.trim() : ''
        const rawLimit = req.args?.limit
        const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit)
          ? Math.min(20, Math.max(1, Math.floor(rawLimit)))
          : 10
        const hits = q === '' ? [] : deps.kb.search({ query: q, limit })
        return Promise.resolve(queryResultPush(id, req.what, { docs, totalChunks, query: q, hits }))
      }
      case 'cost': {
        if (deps.cost === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '费用库未配置'))
        }
        const cfg = deps.costCap ?? {}
        const nowMs = Date.now()
        const win = deps.cost.summary({
          ...(cfg.capUsd === undefined ? {} : { capUsd: cfg.capUsd }),
          ...(cfg.sinceMs === undefined ? {} : { sinceMs: cfg.sinceMs }),
        })
        const today = deps.cost.summary({ sinceMs: startOfLocalDay(nowMs) })
        const gate = checkCostGate(deps.cost, cfg)

        let activity: {
          windowDays: number
          todayKey: string
          todayTokens: number
          yearTokens: number
          peakTokens: number
          peakDay: string | null
          activeDays: number
          days: ReturnType<NonNullable<CostStore['dailySeries']>>
        } | undefined
        if (typeof deps.cost.dailySeries === 'function') {
          const d = new Date(nowMs)
          const todayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
          const sinceYearMs = startOfLocalDay(nowMs - 365 * 86_400_000)
          const days = deps.cost.dailySeries({ sinceMs: sinceYearMs })
          let yearTokens = 0
          let peakTokens = 0
          let peakDay: string | null = null
          let activeDays = 0
          let todayTokens = 0
          for (const row of days) {
            if (row.totalTokens > 0) activeDays += 1
            yearTokens += row.totalTokens
            if (row.totalTokens > peakTokens) {
              peakTokens = row.totalTokens
              peakDay = row.day
            }
            if (row.day === todayKey) todayTokens = row.totalTokens
          }
          activity = {
            windowDays: 365,
            todayKey,
            todayTokens,
            yearTokens,
            peakTokens,
            peakDay,
            activeDays,
            days,
          }
        }

        return Promise.resolve(queryResultPush(id, req.what, {
          model: win.model,
          consolidation: win.consolidation,
          totalUsd: win.totalUsd,
          todayUsd: today.totalUsd,
          capUsd: cfg.capUsd ?? null,
          sinceMs: cfg.sinceMs ?? null,
          gate,
          ...(activity === undefined ? {} : { activity }),
        }))
      }
      case 'trial': {
        if (deps.dataRoot === undefined || deps.dataRoot === '') {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '未配置数据根目录'))
        }
        const report = buildTrialReport(
          deps.dataRoot,
          deps.costCap?.sinceMs === undefined ? {} : { sinceMs: deps.costCap.sinceMs },
        )
        return Promise.resolve(queryResultPush(id, req.what, report))
      }
      case 'background': {
        if (deps.backgroundActors === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '后台 Actor 池未配置'))
        }
        return Promise.resolve(queryResultPush(id, req.what, {
          jobs: deps.backgroundActors.list(),
          hasActiveWork: deps.backgroundActors.hasActiveWork(),
        }))
      }
      case 'runs': {
        if (deps.explorationRunner === undefined) {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', '探索编排器未配置'))
        }
        const filterRunId = typeof req.args?.runId === 'string' && req.args.runId.trim() !== ''
          ? req.args.runId.trim()
          : undefined
        const targetRuns = filterRunId !== undefined
          ? deps.explorationRunner.listRuns().filter((r) => r.runId === filterRunId)
          : deps.explorationRunner.listRuns()
        const runs = targetRuns
          .map((r) => {
            const snap = deps.explorationRunner!.getRunStatus(r.runId)
            if (snap === undefined) return undefined
            const boardEntries = deps.explorationStore?.listBoardEntries(r.runId, { limit: 50 }) ?? []
            return { ...snap, boardEntries }
          })
          .filter(Boolean)
        return Promise.resolve(queryResultPush(id, req.what, {
          runs,
          hasActiveRun: deps.explorationRunner.hasActiveRun(),
        }))
      }
      case 'mcp': {
        if (deps.mcp !== undefined) {
          return Promise.resolve(queryResultPush(id, req.what, deps.mcp.snapshot()))
        }
        if (deps.dataRoot === undefined || deps.dataRoot === '') {
          return Promise.resolve(queryErrorPush(id, req.what, 'unavailable', 'MCP 未配置且未提供数据根目录'))
        }
        const entries = readMcpConfig(deps.dataRoot)
        return Promise.resolve(queryResultPush(id, req.what, {
          servers: entries.map((e) => ({
            serverName: e.serverName,
            enabled: e.enabled,
            transport: e.transport,
            trust: e.trust,
            state: e.enabled ? 'error' : 'disabled',
            tools: [],
            ...(e.description === undefined ? {} : { description: e.description }),
            ...(e.command === undefined ? {} : { command: e.command }),
            ...(e.url === undefined ? {} : { url: e.url }),
            ...(e.enabled ? { error: '尚未连接到运行态' } : {}),
          })),
          presets: listMcpPresets(),
          totalConnected: 0,
          totalTools: 0,
        }))
      }
      default:
        return Promise.resolve(queryErrorPush(id, req.what, 'bad-request', `未知的查询类别：${String(req.what)}`))
    }
  }
}
