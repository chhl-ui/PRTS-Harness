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
import { listSessions } from './session-table.ts'
import { findForOwner } from '../memory/forget-flow.ts'
import { queryErrorPush, queryResultPush } from './owner-protocol.ts'
import type { QueryRequest, QueryResultPush } from './owner-protocol.ts'
import type { Ledger } from '../ledger/index.ts'
import type { MemoryStore } from '../memory/index.ts'
import type { PersonaStore } from '../persona/index.ts'
import type { PriestessNoteStore, SilenceBudget } from '../proactive/index.ts'
import type { MetaAssetGraph } from '../skills/index.ts'
import type { DeviceTwinRegistry } from '../devices/index.ts'
import { listSelectableProfiles, readProfile, resolveProfile } from './model-profile.ts'
import type { ClosureSentinel } from './closure-sentinel.ts'
import { checkCostGate, startOfLocalDay, type CostCapConfig } from '../cost/gate.ts'
import type { CostStore } from '../cost/types.ts'
import type { KbStore } from '../kb/index.ts'
import { buildTrialReport } from './trial-report.ts'
import type { ExplorationRunner, ExplorationStore } from '../exploration/index.ts'
import type { RouteController } from './route-controller.ts'
import type { BackgroundActorPool } from './background-actors.ts'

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
      case 'sessions':
        return Promise.resolve(queryResultPush(id, req.what, {
          currentSessionId: deps.currentSessionId(),
          sessions: listSessions({
            sessionsRoot: deps.sessionsRoot,
            ...(deps.agents === undefined ? {} : { agents: deps.agents }),
          }),
        }))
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
        return Promise.resolve(queryResultPush(id, req.what, {
          active: deps.persona.activePreset() ?? null,
          presets: deps.persona.listPresets(),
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
        return Promise.resolve(queryResultPush(id, req.what, {
          profile: activeProfile.id,
          profileLabel: activeProfile.label,
          contextWindow: activeProfile.contextWindow,
          profiles: listSelectableProfiles(),
          model,
          reasoningEffort: currentSel?.reasoningEffort ?? 'high',
          efforts: ['off', 'low', 'high', 'max'],
          ...(routing === undefined ? {} : { routing }),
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
        const win = deps.cost.summary({
          ...(cfg.capUsd === undefined ? {} : { capUsd: cfg.capUsd }),
          ...(cfg.sinceMs === undefined ? {} : { sinceMs: cfg.sinceMs }),
        })
        const today = deps.cost.summary({ sinceMs: startOfLocalDay(Date.now()) })
        const gate = checkCostGate(deps.cost, cfg)
        return Promise.resolve(queryResultPush(id, req.what, {
          model: win.model,
          consolidation: win.consolidation,
          totalUsd: win.totalUsd,
          todayUsd: today.totalUsd,
          capUsd: cfg.capUsd ?? null,
          sinceMs: cfg.sinceMs ?? null,
          gate,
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
      default:
        return Promise.resolve(queryErrorPush(id, req.what, 'bad-request', `未知的查询类别：${String(req.what)}`))
    }
  }
}
