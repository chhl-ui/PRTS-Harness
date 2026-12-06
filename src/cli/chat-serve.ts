/**
 * 所有者通道服务端入口（P2 的 D4）：起运行时 + 起命名管道 + 跑会话循环。
 *
 * ## 启动顺序是有意义的，不是风格
 *
 * 1. 生成随机管道名并 `listenPipe`（内部同步 listen）；
 * 2. **listen 成功之后**才把名字**原子**发布到 `<dataRoot>/terminal.endpoint`
 *    （写 `.tmp` 再 rename）。反过来先发布再监听，客户端会读到「存在但还没人听」
 *    的名字——轻则 ECONNREFUSED，重则在固定名的实现里连到抢注者。
 * 3. 退出顺序相反：先删 endpoint 再关管道。
 *
 * 随机名只解决「发布瞬间被抢注」，不是安全边界：endpoint 文件在数据根下，而
 * 沙箱可读数据根（H3 实测），所以读到名字就能连。P2 的安全只有 T1 验的
 * 完整性隔离这一道。
 *
 * ## deps.out 必须接到管道
 *
 * chat.ts 里宿主输出（/tasks 回显、批准结果、用法提示）走 `deps.out`，
 * 模型文本走 `onAssistantDelta`（A1 已分流，二者互斥）。不接 out 的话，
 * 所有宿主回显都会打进服务端进程的 stdout，分离客户端看不到——
 * 而这不会让任何断言变红。
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { connectControl, StopController, type RuntimeStopLevel } from '../stop/index.ts'
import { createStopHooks } from '../runtime/stop-hooks.ts'
import { Ledger } from '../ledger/index.ts'
import { AuditLog } from '../audit/index.ts'
import { loadApiKey } from './secret.ts'
import { startRuntime } from '../runtime/start.ts'
import { runChat, describeOpenTasks } from './chat.ts'
import { buildOwnerChatDeps } from './owner-chat-deps.ts'
import {
  OWNER_ENDPOINT_FILE, ownerMutateErrorPush, ownerTermPipeName, queryErrorPush,
  type OwnerMutateRequest, type OwnerMutateResultPush, type QueryRequest, type QueryResultPush,
  type VoiceBargeInRequest,
} from '../runtime/owner-protocol.ts'
import { createTerminalServer, attachToolFeed, serveBanner } from '../runtime/terminal-server.ts'
import { createOwnerQuery } from '../runtime/owner-query.ts'
import { createOwnerMutate, type OwnerMutateAgentRegistry } from '../runtime/owner-mutate.ts'
import { createPersonaChannelManager, type ChannelAgentLike, type ChannelAgentRegistryLike } from '../runtime/persona-channels.ts'
import type { QueryAgentRegistry } from '../runtime/owner-query.ts'
import { applyProfileEnv } from '../runtime/model-profile.ts'
import { ensureLocalBackend, ensureAndWaitForLocalBackend } from '../runtime/local-backend.ts'
import { heartbeatTransitionMessage } from '../runtime/model-probe.ts'
import { installServeFileLogger } from '../runtime/serve-log.ts'

const dataRoot = process.env.PRTS_DATA_ROOT
const workspace = process.env.PRTS_WORKSPACE
const configPath = process.env.PRTS_CONFIG
if (!dataRoot || !workspace || !configPath) {
  console.error('prts chat:serve: 需要 PRTS_DATA_ROOT / PRTS_WORKSPACE / PRTS_CONFIG 三个环境变量')
  process.exit(2)
}

// K3 控制管道：被 Supervisor 拉起时必须先于任何子进程派生（含 loadApiKey 的凭据查询与 startRuntime）
// 调用 connectControl，读即删 PRTS_CONTROL_PIPE / PRTS_CONTROL_TOKEN 防子进程继承；裸跑时跳过。
let stopImpl: ((level: RuntimeStopLevel) => Promise<unknown>) | null = null
let stopRequestedBeforeReady = false
const control = process.env.PRTS_CONTROL_PIPE
  ? await connectControl({
    onStop: async (level) => {
      if (stopImpl !== null) return stopImpl(level)
      if (level === 'S2') stopRequestedBeforeReady = true
      const dbPath = process.env.PRTS_DB ?? join(dataRoot, 'core.sqlite')
      if (!existsSync(dbPath)) {
        return { level, durationMs: 0, stoppedTasks: [], failures: [] }
      }
      const ledger = Ledger.open(dbPath)
      const audit = AuditLog.open(dbPath)
      try {
        const hooks = { stopSpeech: async () => {}, cancelAllTurns: async () => {}, killAllJobs: async () => {} }
        return await new StopController({ hooks, ledger, audit }).stop(level)
      } finally {
        ledger.close()
        audit.close()
      }
    },
  })
  : undefined

const serveLogger = installServeFileLogger({ dataRoot, attachConsoleError: true })

// 模型后端 profile（桌面端可切）：**只在 profile 文件存在时**接管环境变量。
// 手动调试（`DEEPSEEK_BASE_URL=... node src/cli/chat-serve.ts`）不会被默认预设默默覆盖。
const activeProfile = applyProfileEnv(dataRoot)
/** 首轮等就绪的入口：只在刚拉起（或另一活实例正在拉起）时提供，否则首轮不额外探测。 */
let awaitBackendReady: (() => Promise<{ ready: boolean; detail: string }>) | undefined
if (activeProfile !== undefined) {
  console.error(`prts chat:serve — 模型：${activeProfile.label}（窗口 ${activeProfile.contextWindow}）`)
  // 本地预设的自动拉起：端点不可达且 profile 配了 startCommand 时派生启动进程。
  // 必须先于这里完成 connectControl（上方），且忘掉「已就绪」的情况（不重复拉起）。
  // 后端在 PRTS 的 kill-on-close Job 内：PRTS 退出即随之停止（见 local-backend.ts 文件头）。
  const lockPath = join(dataRoot, 'local-backend.start.lock')
  const ensured = await ensureLocalBackend(activeProfile, {
    lockPath,
    log: (line) => console.error(line),
  })
  if (ensured.action === 'started' || ensured.action === 'starting') {
    // 启动自检那句「模型后端不可达…发消息会一直等到回合超时」在这里是误导（我们自己刚拉起，
    // 正在加载），让 preflight 改打「加载中」。
    process.env.PRTS_LOCAL_BACKEND_STARTING = '1'
    console.error(`prts chat:serve — ${ensured.action === 'started' ? '已拉起本地模型后端' : '本地模型后端正由另一实例拉起'}（加载约 20–120s；首条消息会等它就绪；PRTS 退出时模型随之停止）`)
  }
  if (activeProfile.startCommand !== undefined && activeProfile.startCommand.length > 0 && activeProfile.baseUrl !== '') {
    const profile = activeProfile
    awaitBackendReady = () => ensureAndWaitForLocalBackend(profile, {
      lockPath,
      log: (line) => {
        console.error(line)
        term.pushHostOutput(line + '\n')
      },
    })
  }
}

const loaded = loadApiKey({
  target: 'PRTS/DeepSeek',
  keyFile: join(dataRoot, 'secrets', 'deepseek.key'),
  envName: 'DEEPSEEK_API_KEY',
})
for (const warning of loaded.warnings) console.error(`prts chat:serve: ${warning}`)
const credentials: { DEEPSEEK_API_KEY?: string } | undefined =
  loaded.key === undefined ? undefined : { DEEPSEEK_API_KEY: loaded.key }

const endpointPath = join(dataRoot, OWNER_ENDPOINT_FILE)
const tmpPath = `${endpointPath}.tmp`
const pipeName = ownerTermPipeName()

// 1) 先监听。listen 失败（如偶然撞名）直接抛错退出——不重试到悄悄改名。
// 只读查询的处理器要等 runtime 起来才有数据源，所以先留槽：就绪前一律回
// unavailable（不是 error——客户端会把无 id 的 error 判成「不支持 query」并永久停用）。
let handleQuery: ((req: QueryRequest) => Promise<QueryResultPush>) | undefined
let handleMutate: ((req: OwnerMutateRequest) => Promise<OwnerMutateResultPush>) | undefined
let handleVoiceBargeIn: ((req: VoiceBargeInRequest) => void | Promise<void>) | undefined
const term = createTerminalServer(pipeName, {
  onQuery: (req) => handleQuery === undefined
    ? Promise.resolve(queryErrorPush(req.id, req.what, 'unavailable', '运行时尚未就绪'))
    : handleQuery(req),
  onMutate: (req) => handleMutate === undefined
    ? Promise.resolve(ownerMutateErrorPush(req.id, req.op, 'unavailable', '运行时尚未就绪'))
    : handleMutate(req),
  onVoiceBargeIn: (req) => handleVoiceBargeIn?.(req),
})

// 2) 再原子发布。写 .tmp 再 rename，读方要么看不到文件、要么看到完整内容。
mkdirSync(dataRoot, { recursive: true })
writeFileSync(tmpPath, JSON.stringify({ pipe: pipeName, pid: process.pid, startedAt: Date.now() }), 'utf8')
renameSync(tmpPath, endpointPath)
console.error(`prts chat:serve — 端点已发布：${endpointPath}`)
console.error(serveBanner(pipeName))

const app = await startRuntime({
  configPath,
  dataRoot,
  workspace,
  mode: 'normal',
  credentials,
})

// K3 完整停机钩子：复用已打开的 app.ledger / app.authority.auditLog（不重开第二句柄）；
// 收到 S2 时同步关闭命名管道，让主循环退出并走完 finally（删端点 + app.dispose）。
stopImpl = async (level) => {
  const report = await new StopController({
    hooks: createStopHooks(app.ctx),
    ledger: app.ledger,
    audit: app.authority.auditLog,
  }).stop(level)
  if (level === 'S2') term.close()
  return report
}
if (stopRequestedBeforeReady) term.close()

// 服务端会话 id：同一进程内多次 accept 共用它（重连沿用同一个会话与 agent），
// 但**跨进程不能复用**。Windows 会快速回收 pid，「上次 serve 被杀、下次拿到同一个
// pid」时固定 id 会直接撞上 dsh 持久化的 SessionAlreadyExistsError——实测 serve
// 启动即崩、客户端连上就被断开，且 stdio 是 ignore，日志里什么都看不到。
// 加启动时间戳保证跨进程唯一；同进程内它仍是常量。
const serveSessionId = process.env.PRTS_SESSION_ID ?? `prts-serve-${process.pid}-${Date.now().toString(36)}`
// 当前会话可变（`/switch` `/new` 或双人格独立频道切换），所以传取值函数而不是值。
let currentSessionId = serveSessionId
let activeExternalSwitch: ((agent: { status: string; followup(m: unknown): void; cancel?(c: unknown): void }, sessionId: string) => void) | undefined
let pendingExternalSwitch: { agent: { status: string; followup(m: unknown): void; cancel?(c: unknown): void }; sessionId: string } | undefined

const personaChannels = app.persona === undefined
  ? undefined
  : createPersonaChannelManager({
      persona: app.persona,
      agents: app.ctx.get('agents') as ChannelAgentRegistryLike,
      authority: app.authority,
      ledger: app.ledger,
      workspace,
      provider: 'deepseek-official',
      model: () => process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
      initialSessionId: serveSessionId,
      currentSessionId: () => currentSessionId,
      bindSessionPersona: app.bindSessionPersona,
      applyExternalSwitch: (nextAgent: ChannelAgentLike, nextSid: string) => {
        const cast = nextAgent as { status: string; followup(m: unknown): void; cancel?(c: unknown): void }
        if (activeExternalSwitch !== undefined) {
          pendingExternalSwitch = undefined
          activeExternalSwitch(cast, nextSid)
        } else {
          pendingExternalSwitch = { agent: cast, sessionId: nextSid }
          currentSessionId = nextSid
        }
      },
      onSessionIdChanged: (nextSid: string) => {
        currentSessionId = nextSid
      },
    })

// M3：工具活动上通道——UI 侧的活动流水（桌面客户端与 chat:remote 都能看到
// 模型调用的是哪个工具）。纯观测，不进入守卫/审批路径；按当前主会话过滤避免后台/时钟串台。
const detachToolFeed = attachToolFeed(app.ctx, term, { sessionIdFilter: () => currentSessionId })
const offActionCards = app.backgroundActors.onActionCard((card) => term.pushActionCard(card))
const offExploreActionCards = app.explorationRunner?.onActionCard((card) => term.pushActionCard(card))
const offExploreProgress = app.explorationRunner?.onProgress((ev) => term.pushRunProgress(ev))

// 只读查询（桌面端任务 / 会话 / 记忆 / 意图页）：处理器与 terminal-pipe 的 rig 共用
// 同一实现（owner-query.ts）——「测试与入口同构」靠共用代码保证，不靠两边对齐。
handleQuery = createOwnerQuery({
  ledger: app.ledger,
  memory: app.memory,
  sessionsRoot: join(dataRoot, 'dsh-home', 'sessions'),
  agents: app.ctx.get('agents') as QueryAgentRegistry | undefined,
  currentSessionId: () => currentSessionId,
  sandboxModeFor: app.sandboxModeFor,
  silenceBudget: app.silenceBudget,
  priestessNotes: app.priestessNotes,
  metaAssets: app.metaAssets,
  devices: app.devices,
  closureSentinel: app.closureSentinel,
  persona: app.persona,
  ...(personaChannels === undefined ? {} : { personaChannels: () => personaChannels.channelsSnapshot() }),
  dataRoot,
  kb: app.kb,
  cost: app.cost,
  costCap: app.costCap,
  backgroundActors: app.backgroundActors,
  ...(app.explorationRunner === undefined ? {} : { explorationRunner: app.explorationRunner }),
  ...(app.explorationStore === undefined ? {} : { explorationStore: app.explorationStore }),
  ...(app.episodes === undefined ? {} : { episodes: app.episodes }),
  ...(app.skills === undefined ? {} : { skills: app.skills }),
  ...(app.evolutionScheduler === undefined ? {} : { evolutionScheduler: app.evolutionScheduler }),
  routeController: app.routeController,
  mcp: app.mcp,
  modelBackendHealth: () => app.modelBackendHealth.snapshot(),
})
handleMutate = createOwnerMutate({
  ledger: app.ledger,
  memory: app.memory,
  kb: app.kb,
  persona: app.persona,
  skills: app.skills,
  silenceBudget: app.silenceBudget,
  authority: app.authority,
  auditLog: app.authority.auditLog,
  priestessNotes: app.priestessNotes,
  metaAssets: app.metaAssets,
  devices: app.devices,
  agents: app.ctx.get('agents') as OwnerMutateAgentRegistry | undefined,
  backgroundActors: app.backgroundActors,
  ...(app.explorationRunner === undefined ? {} : { explorationRunner: app.explorationRunner }),
  ...(app.explorationStore === undefined ? {} : { explorationStore: app.explorationStore }),
  ...(app.metaAssetInjection === undefined ? {} : { metaAssetInjection: app.metaAssetInjection }),
  ...(app.episodeRecorder === undefined ? {} : { episodeRecorder: app.episodeRecorder }),
  ...(app.episodes === undefined ? {} : { episodes: app.episodes }),
  ...(app.runEvolutionReflect === undefined ? {} : { runEvolutionReflect: app.runEvolutionReflect }),
  ...(app.runL3Draft === undefined ? {} : { runL3Draft: app.runL3Draft }),
  routeController: app.routeController,
  mcp: app.mcp,
  workspace,
  dataRoot,
  currentSessionId: () => currentSessionId,
  ...(personaChannels === undefined ? {} : { switchPersonaChannel: (preset: string) => personaChannels.switchChannel(preset) }),
  onPatch: (p) => term.pushStatePatch(p),
  onReceipt: (sid, r) => app.ownerUiReceipts.enqueue(sid, r),
})
// 自动升云/回落或 CLI `/route` 变更当前会话路由时，实时向桌面端广播 model state/patch
// （`owner-mutate` 来源已由上方 `onPatch` 广播，这里跳过防重复）。
const offRouteChange = app.routeController.onChange((ev) => {
  if (ev.source === 'owner-mutate') return
  if (ev.sessionId !== currentSessionId) return
  term.pushStatePatch({
    domain: 'model',
    op: 'model.route',
    patch: { model: ev.snapshot.model, routing: ev.snapshot },
    receipt: ev.notice,
    ts: Date.now(),
  })
})
const offBackendHealth = app.modelBackendHealth.onTransition((ev) => {
  const msg = heartbeatTransitionMessage(ev)
  if (msg !== null) {
    console.error(msg)
    term.pushHostOutput(msg + '\n')
  }
  if (ev.to === 'down' || ev.to === 'up') {
    term.pushStatePatch({
      domain: 'model',
      op: 'model.health',
      patch: { backendHealth: ev.snapshot },
      receipt: msg ?? `本地模型后端状态：${ev.to}`,
      ts: ev.at,
    })
  }
})
handleVoiceBargeIn = (req) => {
  const sid = req.sessionId ?? currentSessionId
  if (sid === '') return
  const res = app.voiceBridge.bargeIn({
    sessionId: sid,
    spokenOffset: req.spokenOffset,
    turnId: req.turnId,
    userUtterance: req.userUtterance,
  })
  term.pushVoiceState(res.sessionId, 'interrupted', res.spokenOffset, res.turnId)
}
// 进程信号才整体退出；客户端断开不是退出理由（客户端寿命与运行时寿命解耦）。
process.on('SIGINT', () => term.close())
process.on('SIGTERM', () => term.close())

let exitCode = 0
try {
  const hint = describeOpenTasks(app.ledger)
  if (hint !== '') term.pushHostOutput(hint + '\n')

  for (;;) {
    const lines = await term.accept()
    if (lines === undefined) break
    term.pushHostOutput('prts — 已连接。输入消息开始对话；/exit 断开连接（服务端继续运行）。\n')
    const result = await runChat(buildOwnerChatDeps({
      app,
      term,
      // 宿主回显接到管道（显式传，不在 builder 里由 term 反推）。
      out: (text) => term.pushHostOutput(text),
      lines,
      sessionId: currentSessionId,
      workspace,
      dataRoot,
      // Wave 3 分派器与 start.ts 的 createSubtaskTool 同一取法：跟随
      // PRTS_LLM_MODEL，不硬编码官方模型名。
      provider: 'deepseek-official',
      model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
      ...(awaitBackendReady === undefined ? {} : { awaitBackendReady }),
      // 只读查询的 boundTaskId 与频道槽位要跟着当前会话走。
      onSessionChange: (id) => {
        currentSessionId = id
        personaChannels?.recordSessionChange(id)
      },
      onExternalSwitchRegister: (fn) => {
        activeExternalSwitch = fn
        if (fn !== undefined && pendingExternalSwitch !== undefined) {
          const pending = pendingExternalSwitch
          pendingExternalSwitch = undefined
          fn(pending.agent, pending.sessionId)
        }
      },
      ...(personaChannels === undefined ? {} : {
        switchPersonaChannel: async (preset: string) => {
          const switched = await personaChannels.switchChannel(preset)
          const receipt = switched.created
            ? `已切入「${switched.active}」独立频道（新建会话 ${switched.sessionId}）`
            : `已切入「${switched.active}」独立频道（会话 ${switched.sessionId}）`
          term.pushStatePatch({
            domain: 'persona',
            op: 'persona.switch',
            patch: switched,
            receipt,
            ts: Date.now(),
          })
          return switched
        },
      }),
    }))
    console.error(`prts chat:serve — 本代会话结束，共 ${result.turns} 轮；等待下一个客户端`)
    // `/exit` 或客户端断开都只结束本代：断开当前连接（幂等），回到 accept。
    term.endSession()
  }
} catch (error) {
  exitCode = 1
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
} finally {
  // 3) 退出顺序与启动相反：先撤端点，再关管道。
  try { rmSync(endpointPath, { force: true }) } catch { /* 已被删 */ }
  detachToolFeed()
  offRouteChange()
  offBackendHealth()
  offActionCards()
  offExploreActionCards?.()
  offExploreProgress?.()
  term.close()
  if (process.env.PRTS_DISTILL_ON_EXIT !== '0') {
    const toDistill = personaChannels?.activeSessionIds() ?? [currentSessionId]
    for (const sid of toDistill) {
      try {
        const row = await app.distillSessionCards(sid)
        if (row !== undefined && row.error === undefined && row.preferencesAdded + row.statesAdded > 0) {
          console.error(
            `prts chat:serve — 退出前蒸馏会话卡（${sid}）：偏好 +${row.preferencesAdded}、状态 +${row.statesAdded}、跳过 ${row.skipped}`,
          )
        }
      } catch (error) {
        console.error(`prts chat:serve — 退出蒸馏跳过（${sid}）：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  await app.dispose()
  control?.close()
  serveLogger.dispose()
}
// Windows 下 dsh-subprocess-local(useConptyDll:true) 的 node-pty 在 pwsh 退出后会滞留
// ConoutConnection Worker 句柄导致事件循环不自然退出；释放完所有资源后显式退出。
process.exit(exitCode)
