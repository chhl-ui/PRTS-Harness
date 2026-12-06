/**
 * 后台巩固调度（P1-3）：空闲时把 live turn 巩固成关联图与事实。
 *
 * ## 为什么必须有它
 *
 * 巩固此前只有 CLI 手动入口（`prts memory consolidate / extract-facts`），运行时
 * 零调度——生产库里永远只有对话原文，没有实体/事实，`mem_facts` 空转，「纠正了
 * 还答旧值」（V1-06 F10）的修复链路第一段就断在这里。
 *
 * ## 触发与预算
 *
 * - 挂 `agent/turn-stopping`：回合结束后 idle 毫秒无事发生才跑——巩固不能跟
 *   用户回合抢事件循环（规则巩固是同步 SQL，跑在进程内）。
 * - 启动时先 kick 一次：上次关机留下的积压不用等第一轮对话。
 * - 每次运行有独立预算（rulesMaxTurns / factsLimit）：到顶即停，`budget` 状态
 *   会安排紧接着的下一轮，积压期间逐步消化而不是一次跑死。
 * - 随时可取消：`dispose()` 中止当前运行（ AbortSignal 只在批边界生效，
 *   不留下半成品——巩固管线的既有不变量）。
 *
 * ## 模型阶段的可有可无
 *
 * 规则巩固零成本、必跑；事实抽取要调本地 Ollama。探活失败（Ollama 没起、
 * 端口不通）时**跳过模型阶段而不是报错**——本地模型是加分项不是前置条件，
 * 降级期间规则图照长，检索照常工作。探活结果缓存，避免每轮一次 HTTP。
 *
 * 所有失败只写 stderr——巩固是后台事，绝不能影响前台对话。
 */
import type { CostArbiter } from '../cost/index.ts'
import { runReflector, type Embedder, type MemoryStore, type PersonaScope, type TextGenerator } from '../memory/index.ts'
import type { LocalGpuMutex } from './gpu-mutex.ts'

export interface MemorySchedulerDeps {
  store: MemoryStore
  /** 事件总线（agent/turn-stopping）。不给也能用——只能靠 runOnce 手动触发。 */
  events?: { on(name: string, fn: (payload: unknown) => void): () => void }
  /** 惰性取生成器：Ollama 探活不过时返回 undefined，本次只跑规则巩固。 */
  generator?: () => Promise<TextGenerator | undefined>
  /**
   * 惰性取向量后端（Wave 2）：与 generator 独立——嵌入（bge-m3）与事实
   * 抽取（q38）是两个模型，探活/可用性各自判定。缺席时跳过嵌入阶段。
   */
  embedder?: () => Promise<Embedder | undefined>
  /** 本机 GPU 硬互斥锁（P1-f）：前台流式期间让路并延后重排，不触发 generator/embedder。 */
  gpuMutex?: LocalGpuMutex
  /** 五路预算仲裁器（P1-f）：`cognitive-compile` 桶准入与用量记账。 */
  arbiter?: CostArbiter
  /** 是否在空闲轮次顺带执行 P1-e 认知投影编译，默认 false。 */
  compileCognitive?: boolean
  /**
   * 情绪效价（-1..1）提供者（可选接收来源 turn 的发生时刻 `atMs`）。
   * **记忆库不 import 情感库**，所以由装配层接线；缺席或返回 undefined 时事实落 0.5（旧行为）。
   * 见 `memory/lifecycle.ts:importanceFromValence`。
   */
  currentValence?: (atMs?: number) => number | undefined
  /** P2-A：将来源会话 id 映射为观察人格域（未提供时落 'shared'）。 */
  resolveSessionPersonaScope?: (sessionId: string) => PersonaScope
  /** 回合结束后多少毫秒视为空闲，默认 3000。 */
  idleMs?: number
  /**
   * 每次运行规则巩固的 turn 预算，默认 `DEFAULT_RULES_MAX_TURNS`（500）。
   * `0` = 显式关掉规则巩固这一路（`runOnce` 整段跳过，不把 0 传给 `consolidateRules`）。
   */
  rulesMaxTurns?: number
  /**
   * 每次运行事实抽取处理的 turn 数，默认 `DEFAULT_FACTS_LIMIT`（20）。
   * `0` = 显式关掉事实抽取这一路（连 `generator` 都不调用）。
   */
  factsLimit?: number
  /** 事实抽取每批条数，默认 10。 */
  factsBatch?: number
  /**
   * 每次运行补向量的条数上限，默认 200。kinds 固定 ['fact','profile','turn']：
   * 生产 live 库量级小（日均数十 turn），turn 是必须含的——「咖啡→拿铁」
   * 这类语义缺口在 turn 正文里，不是 fact 里。
   */
  embedLimit?: number
  log?: (msg: string) => void
}

export interface MemorySchedulerStats {
  runs: number
  rulesTurns: number
  factsTurns: number
  factsAdded: number
  /** 连续跳过模型阶段的次数（探活不过）。 */
  modelSkips: number
  /** 嵌入阶段累计补成的向量条数与失败条数。 */
  embedded: number
  embedFailed: number
  /** 本机 GPU 硬互斥锁让路次数。 */
  gpuDeferred: number
  /** 预算仲裁器拒绝次数。 */
  budgetSkipped: number
  lastError: string | null
  lastRunAtMs: number | null
  running: boolean
}

export interface MemoryScheduler {
  /** 立刻跑一轮（不等 idle）。已在跑时排队——返回的 Promise 代表「已排上」。 */
  runOnce(): Promise<void>
  stats(): MemorySchedulerStats
  /**
   * 停表并**等在飞的一轮收口**（有上限，见 `DISPOSE_WAIT_MS`）。
   *
   * 为什么必须返回 Promise：装配层是「先 dispose 再关库」。若这里只停定时器就返回，
   * 在飞的那一轮会在库关闭之后继续访问 store——真机 `/exit` 后的
   * `memory scheduler run failed: database is not open` 就是这个竞态。
   */
  dispose(): Promise<void>
}

/** `dispose()` 等在飞一轮的上限：模型调用可能很长，退出不能被它拖死。 */
export const DISPOSE_WAIT_MS = 5_000

/** 规则巩固单轮 turn 预算的默认值。 */
export const DEFAULT_RULES_MAX_TURNS = 500
/** 事实抽取单轮 turn 数的默认值。 */
export const DEFAULT_FACTS_LIMIT = 20

/**
 * 解析规则巩固的单轮 turn 预算（`PRTS_CONSOLIDATE_RULES_MAX`）。
 *
 * `0` 的语义是「关掉规则巩固这一路」。为什么不能复用 `start.ts` 的 `envNum`：
 * 它要求 `raw > 0`，0 会被静默回落成 500——配了「关」实际得到「按默认开」
 * （`docs/TODO.md` §L L3）。消费端必须**整段跳过**而不是把 0 传进
 * `consolidateRules`：传 0 会让它返回 `stopped: 'budget'`，进而排 500ms 的下一轮，
 * 空转到永远。负数 / 小数 / 非数回落默认——它们不是「关掉」，是配错了。
 */
export function parseRulesMaxTurns(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_RULES_MAX_TURNS
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_RULES_MAX_TURNS
}

/**
 * 解析事实抽取单轮处理的 turn 数（`PRTS_CONSOLIDATE_FACTS_MAX`）。
 *
 * `0` 的语义是「关掉事实抽取这一路」：`runOnce` 在 `factsLimit === 0` 时连
 * `generator` 都不调用——探活也是一次 HTTP，关掉的一路不该还有任何动作，
 * 更不该把「关闭」记成 `modelSkips`（那是模型缺席的计数）。`docs/TODO.md` §L L4。
 */
export function parseFactsLimit(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_FACTS_LIMIT
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_FACTS_LIMIT
}

export function attachMemoryScheduler(deps: MemorySchedulerDeps): MemoryScheduler {
  const idleMs = deps.idleMs ?? 3000
  // 默认值只留一处来源：`parseRulesMaxTurns` / `parseFactsLimit` 与调用方的缺省
  // 都指向同一批导出常量，改默认值不会出现「解析函数返 A、组件缺省用 B」。
  const rulesMaxTurns = deps.rulesMaxTurns ?? DEFAULT_RULES_MAX_TURNS
  const factsLimit = deps.factsLimit ?? DEFAULT_FACTS_LIMIT
  const factsBatch = deps.factsBatch ?? 10
  const embedLimit = deps.embedLimit ?? 200
  const log = deps.log ?? ((msg: string) => console.error(msg))

  const stats: MemorySchedulerStats = {
    runs: 0, rulesTurns: 0, factsTurns: 0, factsAdded: 0,
    modelSkips: 0, embedded: 0, embedFailed: 0,
    gpuDeferred: 0, budgetSkipped: 0,
    lastError: null, lastRunAtMs: null, running: false,
  }
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let queued = false
  let disposed = false
  /** 在飞的一轮：`dispose()` 要等它收口，否则关库顺序会竞态。 */
  let current: Promise<void> | undefined
  /** 当前模型阶段的协作让路控制器：前台新回合到来时中止批边界，立即把 GPU 让给前台。 */
  let activeRunAbort: AbortController | undefined

  const isForegroundEventPayload = (payload: unknown): boolean => {
    const sid = (payload as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id
    if (typeof sid !== 'string' || sid === '') return true
    return !sid.startsWith('prts-clock-') && !sid.startsWith('subtask-')
  }

  const isForegroundBusyNow = (): boolean =>
    deps.gpuMutex !== undefined && (deps.gpuMutex.isForegroundTurnBusy() || deps.gpuMutex.isForegroundBusy())

  const schedule = (delayMs: number): void => {
    if (disposed || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void runOnce()
    }, delayMs)
  }

  const runOnceInner = async (): Promise<void> => {
    running = true
    stats.running = true
    try {
      // 1. 规则巩固：同步、零成本，一次一个预算单位。
      //    `rulesMaxTurns === 0` = 这一路被显式关掉：整段跳过，**不能**把 0 传进
      //    `consolidateRules`——0 预算会返回 `stopped: 'budget'`，末尾随即排 500ms
      //    的下一轮，于是「关掉一路」变成「每 500ms 空转一次」。
      let rulesBudget = false
      if (rulesMaxTurns > 0) {
        const rules = deps.store.consolidateRules({ maxTurns: rulesMaxTurns, signal: abort.signal })
        stats.rulesTurns += rules.turns
        rulesBudget = rules.stopped === 'budget'
      }

      // 2 & 3. 模型/GPU 阶段（事实抽取 + 向量补齐 + 可选认知编译）：
      //          受本机 GPU 硬互斥锁（前台优先让路）与五路预算仲裁器（cognitive-compile）门控。
      const wantsModelOrEmbed = (factsLimit > 0 && deps.generator !== undefined) || deps.embedder !== undefined
      let gpuRelease: (() => void) | undefined
      let arbiterLease: { ok: true; release(): void } | undefined
      let allowModelStages = !abort.signal.aborted

      if (allowModelStages && wantsModelOrEmbed && deps.gpuMutex !== undefined) {
        if (isForegroundBusyNow()) {
          stats.gpuDeferred++
          allowModelStages = false
          schedule(idleMs)
        } else {
          const permit = deps.gpuMutex.tryAcquireBackground('memory-scheduler')
          if (permit === null) {
            stats.gpuDeferred++
            allowModelStages = false
            schedule(idleMs)
          } else {
            gpuRelease = permit
          }
        }
      }

      if (allowModelStages && wantsModelOrEmbed && deps.arbiter !== undefined) {
        const lease = deps.arbiter.acquire('cognitive-compile')
        if (!lease.ok) {
          stats.budgetSkipped++
          allowModelStages = false
          gpuRelease?.()
          gpuRelease = undefined
        } else {
          arbiterLease = lease
        }
      }

      const runAbort = new AbortController()
      const onParentAbort = (): void => { runAbort.abort(abort.signal.reason) }
      if (abort.signal.aborted) runAbort.abort(abort.signal.reason)
      else abort.signal.addEventListener('abort', onParentAbort, { once: true })
      activeRunAbort = runAbort
      let yieldedToForeground = false
      const checkYield = (): boolean => {
        if (abort.signal.aborted) return true
        if (runAbort.signal.aborted || isForegroundBusyNow()) {
          if (!yieldedToForeground) {
            yieldedToForeground = true
            stats.gpuDeferred++
            schedule(idleMs)
          }
          return true
        }
        return false
      }

      try {
        // 2. 事实抽取：生成器可用才跑。生成器自身/抽取失败都不影响规则成果。
        //    `factsLimit === 0` = 这一路被显式关掉：连 `generator` 都不调用（探活也是一次
        //    HTTP），也不记 `modelSkips`——「关闭」不是「模型缺席」。
        let activeGen: TextGenerator | undefined
        if (allowModelStages && factsLimit > 0 && deps.generator !== undefined && !checkYield()) {
          try { activeGen = await deps.generator() } catch { activeGen = undefined }
          if (activeGen === undefined) {
            stats.modelSkips++
          } else if (!checkYield()) {
            const r = await deps.store.consolidateFacts({
              generator: activeGen, limit: factsLimit, batchSize: factsBatch,
              actor: 'system', signal: runAbort.signal,
              // 情绪只在「刚结束一回合」时才对得上（那正是 turn-stopping 触发的这一档）；
              // 启动 kick 补历史时拿到的是当下的情绪，属已知近似——
              // 取舍写在 `memory/lifecycle.ts:importanceFromValence` 的注释里。
              ...(deps.currentValence === undefined ? {} : { emotionValence: deps.currentValence }),
              ...(deps.resolveSessionPersonaScope === undefined ? {} : { resolveSessionPersonaScope: deps.resolveSessionPersonaScope }),
            })
            stats.factsTurns += r.turns
            stats.factsAdded += r.added
            if (r.stop === 'cancelled' && !abort.signal.aborted) {
              checkYield()
            } else if (!checkYield()) {
              // 事实层 backlog 还在或遇到并发冲突中止：排下一轮（若有前台忙会在下轮入口自动延后）。
              if (r.stop === 'budget' || r.stop === 'conflict' || rulesBudget) schedule(500)
              // M2：Observer 完成后按水位线调度后台 Reflector（失败不影响主流程）
              if (!checkYield()) {
                try {
                  await runReflector(deps.store, { generator: activeGen })
                } catch (e) {
                  log(`[prts] memory reflector failed: ${e instanceof Error ? e.message : String(e)}`)
                }
              }
            }
          }
        } else if (rulesBudget && !yieldedToForeground) {
          schedule(500)
        }

        // 2.5 可选认知投影编译（P1-e，仅当显式启用且模型阶段放行、未被前台打断时）
        // 单独 try/catch：编译失败不得阻断随后的向量补齐阶段。
        if (allowModelStages && deps.compileCognitive === true && !checkYield()) {
          try {
            await deps.store.compileCognitiveProjections({
              ...(activeGen === undefined ? {} : { generator: activeGen }),
            })
          } catch (e) {
            log(`[prts] cognitive projection compile failed: ${e instanceof Error ? e.message : String(e)}`)
          }
        }

        // 3. 向量补齐：与模型阶段独立——嵌入后端缺席/失败不拖垮前两段的成果。
        // kinds 显式含 turn：live 库量级小，且「咖啡→拿铁」式语义缺口在 turn 正文里；
        // 开启认知编译时一并补齐 policy_rule 与 world_state，供 Tier 3 语义门控召回。
        if (allowModelStages && deps.embedder !== undefined && !checkYield()) {
          try {
            const emb = await deps.embedder()
            if (emb !== undefined && !checkYield()) {
              const kinds: Array<'fact' | 'profile' | 'turn' | 'policy_rule' | 'world_state'> =
                deps.compileCognitive === true
                  ? ['fact', 'profile', 'turn', 'policy_rule', 'world_state']
                  : ['fact', 'profile', 'turn']
              const r = await deps.store.embedPending({
                embedder: emb, limit: embedLimit, kinds,
              })
              stats.embedded += r.embedded
              stats.embedFailed += r.failed
            }
          } catch (e) {
            stats.embedFailed++
            log(`[prts] memory embed stage failed: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      } finally {
        abort.signal.removeEventListener('abort', onParentAbort)
        if (activeRunAbort === runAbort) activeRunAbort = undefined
        arbiterLease?.release()
        gpuRelease?.()
      }

      stats.runs++
      stats.lastError = null
      stats.lastRunAtMs = Date.now()
    } catch (error) {
      // 巩固失败只记账——绝不往事件 handler 里抛（会污染 agent 的错误通道）。
      stats.lastError = error instanceof Error ? error.message : String(error)
      // dispose 之后（超时仍在飞的那一轮）失败是预期的：库已按顺序关掉。
      // 这时再打日志，等于把「正常退出」写成故障（真机 `/exit` 的两行噪声）。
      if (!disposed) log(`[prts] memory scheduler run failed: ${stats.lastError}`)
    } finally {
      running = false
      stats.running = false
      if (queued && !disposed) {
        queued = false
        schedule(0)
      }
    }
  }

  const offClaimed = deps.events?.on('agent/inbox/claimed', (payload) => {
    if (!isForegroundEventPayload(payload)) return
    // 前台新回合开始：立即取消尚未触发的后台巩固定时器，并在批边界中止正在跑的模型巩固。
    if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    if (activeRunAbort !== undefined && !activeRunAbort.signal.aborted) {
      activeRunAbort.abort(new Error('memory-scheduler: yielded to foreground turn'))
    }
  })

  const off = deps.events?.on('agent/turn-stopping', () => {
    // 每回合都重置 idle 计时：连续对话期间不抢资源。
    if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    schedule(idleMs)
  })

  // 启动 kick：清上次关机留下的积压。
  schedule(idleMs)

  /** 公开入口：准入判定在这里，真正的这一轮在 `runOnceInner`。 */
  const runOnce = (): Promise<void> => {
    if (disposed) return Promise.resolve()
    if (running) { queued = true; return Promise.resolve() }
    const p = runOnceInner()
    current = p
    // 只清自己这一条：排队触发的下一轮会覆盖 current，不能被上一轮的 finally 抹掉。
    // `.catch` 兜底：inner 自己吞了所有异常，但 finally 派生出的 promise 若 reject
    // 会变成未处理拒绝——那会把「退出」写成另一种噪声。
    void p.finally(() => { if (current === p) current = undefined }).catch(() => {})
    return p
  }

  return {
    runOnce,
    stats: () => ({ ...stats }),
    async dispose() {
      disposed = true
      if (timer !== undefined) { clearTimeout(timer); timer = undefined }
      abort.abort()
      offClaimed?.()
      off?.()
      const inflight = current
      if (inflight !== undefined) {
        // 有上限：abort 只在批边界生效，长模型调用不能被无限等；超时后那一轮的
        // 残余失败按 disposed 静默（见 catch 分支）。
        await Promise.race([
          inflight.catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, DISPOSE_WAIT_MS)),
        ])
      }
    },
  }
}

/**
 * 事实抽取后端的一次启动自检结果。
 *
 * 三个字段要能直接照着动作：`url` 是**实际探测的**那一串（配置原样回显不算），
 * `warning` 里点名同一串，照着 curl 复现不需要二次推断。
 */
export interface ConsolidateBackendProbe {
  /** 本次实际选用的后端：只有 `PRTS_CONSOLIDATE_BACKEND === 'openai'` 才走 openai。 */
  backend: 'ollama' | 'openai'
  /** 实际探测的完整 URL——警告里点名同一串，便于直接 curl 复现。 */
  url: string
  ok: boolean
  /** 可达时 `null`；不可达时是一行可操作的中文警告。 */
  warning: string | null
}

export const DEFAULT_LOCAL_OPENAI_BASE = 'http://127.0.0.1:18080/v1'
export const DEFAULT_LOCAL_OPENAI_MODEL = 'qwen4-35b-a3b'
export const LEGACY_STRATA_MODEL = 'qwen3.8-flash-next-iq3_xxs'

function isLocalHttpUrl(raw: string | undefined): raw is string {
  if (typeof raw !== 'string' || raw.trim() === '') return false
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(raw.trim())
}

function toOpenAiV1Base(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`
}

function isLegacyStrataPort(baseUrl: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost):8080(\/|$)/i.test(baseUrl)
}

/**
 * 解析事实巩固（`PRTS_CONSOLIDATE_BACKEND=openai`）的目标端点与模型：
 * - 显式 `PRTS_CONSOLIDATE_BASE` 最优先（去尾斜杠）；
 * - 未显式指定时，若当前主对话 `DEEPSEEK_BASE_URL` 指向本机（如 `:18080`），自动同源复用 `${DEEPSEEK_BASE_URL}/v1`；
 * - 否则回落 `DEFAULT_LOCAL_OPENAI_BASE`（`:18080/v1`）；
 * - 模型保持 opt-in（`PRTS_CONSOLIDATE_MODEL === undefined` 时返 `undefined`）；当环境变量残留已退役的
 *   `qwen3.8-flash-next-iq3_xxs` 且目标端口已非 `:8080` 时，自动迁移至当前本机模型或 `sage-a1.5-q4`。
 */
export function resolveConsolidateOpenAiTarget(
  env: Record<string, string | undefined> = process.env,
): { baseUrl: string; model: string | undefined; migratedFromStrata: boolean } {
  const explicitBase = env.PRTS_CONSOLIDATE_BASE?.trim()
  const baseUrl = explicitBase !== undefined && explicitBase !== ''
    ? explicitBase.replace(/\/+$/, '')
    : isLocalHttpUrl(env.DEEPSEEK_BASE_URL)
      ? toOpenAiV1Base(env.DEEPSEEK_BASE_URL)
      : DEFAULT_LOCAL_OPENAI_BASE

  const rawModel = env.PRTS_CONSOLIDATE_MODEL
  if (rawModel === undefined) {
    return { baseUrl, model: undefined, migratedFromStrata: false }
  }
  const localActiveModel = isLocalHttpUrl(env.DEEPSEEK_BASE_URL) && env.PRTS_LLM_MODEL !== undefined && env.PRTS_LLM_MODEL.trim() !== ''
    ? env.PRTS_LLM_MODEL.trim()
    : DEFAULT_LOCAL_OPENAI_MODEL

  const trimmedModel = rawModel.trim()
  if (trimmedModel === '') {
    return { baseUrl, model: localActiveModel, migratedFromStrata: false }
  }
  if (trimmedModel === LEGACY_STRATA_MODEL && !isLegacyStrataPort(baseUrl)) {
    return { baseUrl, model: localActiveModel, migratedFromStrata: true }
  }
  return { baseUrl, model: trimmedModel, migratedFromStrata: false }
}

/**
 * 解析摘要工具（`prts_memory_summarize`）的 OpenAI 兼容端点与模型：
 * 显式 `PRTS_SUMMARY_BASE` / `PRTS_SUMMARY_MODEL` 优先，其次跟随本地 `DEEPSEEK_BASE_URL` / `PRTS_LLM_MODEL`，
 * 兜底 `127.0.0.1:18080/v1` + `sage-a1.5-q4`。
 */
export function resolveSummaryOpenAiTarget(
  env: Record<string, string | undefined> = process.env,
): { baseUrl: string; model: string } {
  const explicitBase = env.PRTS_SUMMARY_BASE?.trim()
  const baseUrl = explicitBase !== undefined && explicitBase !== ''
    ? explicitBase.replace(/\/+$/, '')
    : isLocalHttpUrl(env.DEEPSEEK_BASE_URL)
      ? toOpenAiV1Base(env.DEEPSEEK_BASE_URL)
      : DEFAULT_LOCAL_OPENAI_BASE

  const explicitModel = env.PRTS_SUMMARY_MODEL?.trim()
  const model = explicitModel !== undefined && explicitModel !== ''
    ? explicitModel
    : isLocalHttpUrl(env.DEEPSEEK_BASE_URL) && env.PRTS_LLM_MODEL !== undefined && env.PRTS_LLM_MODEL.trim() !== ''
      ? env.PRTS_LLM_MODEL.trim()
      : DEFAULT_LOCAL_OPENAI_MODEL

  return { baseUrl, model }
}

/**
 * 事实抽取后端的启动自检（2026-11-14 联调漏检的补丁）。
 *
 * 为什么需要单独探一次：`memory-scheduler` 的模型阶段失败是**静默降级**
 * （`modelSkips++`，事实抽取跳过，规则巩固照跑）。Ollama 没起时前台一切正常，
 * 只有 `fact_cursor_turn_rowid` 停在旧位置——现象是「记忆永远不变事实」，
 * 不探就只能靠手查水位线才发现（2026-11-14 就是这么漏的）。
 *
 * 地址与 `start.ts` 的 `consolidateProbe` 同源（同一组 env、同一组默认值，见
 * `src/runtime/start.ts`「P1-3 后台巩固调度」那段的选后端逻辑）：恰好
 * `PRTS_CONSOLIDATE_BACKEND === 'openai'` 才走 OpenAI 兼容端点（探 `${base}/models`），
 * 其余一律按 Ollama 探 `${PRTS_OLLAMA_URL ?? 'http://127.0.0.1:11434'}/api/version`。
 * 两处默认 base 也对得上 `OpenAIGenerator` / `OllamaGenerator` 的默认值——
 * 探错地址等于不探，所以这里不另立一套默认值。
 *
 * 本函数**绝不 reject、也绝不挂住**：探活是启动路径上的自检，拖垮启动比漏检更糟。
 * 任何 throw / 超时（默认 1500ms：`AbortController` 通知 fetch，外层再加一层硬截止，
 * 防住不理会 signal 的实现）/ 非 2xx 都折算成 `ok: false` + 一行警告。
 * 不接 `start.ts`——接线由主控另做，这里只交付可测的纯函数。
 */
export async function probeConsolidateBackend(opts: {
  env?: Record<string, string | undefined>
  fetchImpl?: typeof fetch
  timeoutMs?: number
} = {}): Promise<ConsolidateBackendProbe> {
  const env = opts.env ?? process.env
  const backend: ConsolidateBackendProbe['backend'] =
    env.PRTS_CONSOLIDATE_BACKEND === 'openai' ? 'openai' : 'ollama'
  const rawBase = backend === 'openai'
    ? resolveConsolidateOpenAiTarget(env).baseUrl
    : env.PRTS_OLLAMA_URL ?? 'http://127.0.0.1:11434'
  const baseUrl = rawBase.replace(/\/+$/, '')
  const path = backend === 'openai' ? '/models' : '/api/version'
  const url = `${baseUrl}${path}`
  const timeoutMs = resolveProbeTimeoutMs(opts.timeoutMs)
  const probe = createOllamaProbe({
    baseUrl,
    path,
    timeoutMs,
    // 自检只探一次；缓存是给「每轮巩固都探」的调用点用的，这里关掉以免
    // 同一进程内两次自检拿到同一份陈旧结论。
    cacheMs: 0,
    ...(opts.fetchImpl === undefined ? {} : { fetchImpl: opts.fetchImpl }),
  })
  let ok = false
  try {
    // `AbortController` 只是「通知」：不理会 signal 的 fetchImpl 能让 `await probe()`
    // 永久挂住，而这是启动路径。外层再压一层硬截止。
    ok = await withDeadline(probe(), timeoutMs)
  } catch {
    // createOllamaProbe 内部已 catch，这一层只为「绝不 reject」留成硬保证。
    ok = false
  }
  return {
    backend,
    url,
    ok,
    warning: ok ? null : formatConsolidateWarning(backend, url),
  }
}

/** 不可达警告的措辞：URL、后果、修复方式三样缺一不可（否则又回到静默跳过）。 */
function formatConsolidateWarning(backend: ConsolidateBackendProbe['backend'], url: string): string {
  const fix = backend === 'openai'
    ? '启动该端点（OpenAI 兼容服务的 GET /models 应返回 200）'
    : '启动 Ollama（默认 http://127.0.0.1:11434，或用 PRTS_OLLAMA_URL 指向别处）'
  return `[prts] 事实抽取后端不可达（${backend} @ ${url}）：事实抽取会在后台静默跳过，检索仍可用；修复：${fix}，或设 PRTS_CONSOLIDATE_BACKEND=openai 并把 PRTS_CONSOLIDATE_BASE 指向本地端点。`
}

/** 启动自检的默认超时：本机端点毫秒级可达，1.5 s 已是「明显没起」的判据。 */
export const DEFAULT_CONSOLIDATE_PROBE_TIMEOUT_MS = 1500

/**
 * 超时归一化。`setTimeout(fn, 0 | NaN | 负数)` 会被当成「立即到期」，把自检变成
 * 「必然不可达」——启动时天天误报比漏检更糟，非法值一律回落默认值。
 */
/** `setTimeout` 的上限（2^31-1 ms）。超过它的值会被 Node 压成 1 ms —— 又一个「必然不可达」。 */
const MAX_PROBE_TIMEOUT_MS = 2_147_483_647

function resolveProbeTimeoutMs(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return DEFAULT_CONSOLIDATE_PROBE_TIMEOUT_MS
  }
  // 3e9 这类值能通过 isFinite/正数检查，却被 setTimeout 压成 1 ms——与「传 0」同一个坑。
  return requested > MAX_PROBE_TIMEOUT_MS ? MAX_PROBE_TIMEOUT_MS : requested
}

/** 硬截止：`AbortController` 只是通知，不理会 signal 的 fetch 仍会挂住调用方。 */
async function withDeadline(pending: Promise<boolean>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 本地生成端点探活器：可用性的带缓存判定。
 *
 * 探活本身是一次 GET，毫秒级；缓存 60 s 让「服务没起」期间的每轮巩固
 * 不至于都等满超时（超时默认 1.5 s，服务不跑时每次都白等）。
 * `path` 默认 Ollama 的 `/api/version`；OpenAI 兼容端点传 `/models`
 * （Strata / llama.cpp / vLLM 都有这个 GET，语义同为「模型已就绪」）。
 */
export interface OllamaProbeFn {
  (): Promise<boolean>
  /** 立即清除探活缓存（用于冷启动后端就绪后马上解锁后台巩固）。 */
  invalidate(): void
}

export function createOllamaProbe(opts: { baseUrl: string; path?: string; timeoutMs?: number; cacheMs?: number; fetchImpl?: typeof fetch }): OllamaProbeFn {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '')
  const path = opts.path ?? '/api/version'
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CONSOLIDATE_PROBE_TIMEOUT_MS
  const cacheMs = opts.cacheMs ?? 60_000
  const negativeCacheMs = Math.min(cacheMs, 5_000)
  const fetchImpl = opts.fetchImpl ?? fetch
  let cached: { up: boolean; at: number } | undefined
  const probe = (async () => {
    if (cached !== undefined) {
      const ttl = cached.up ? cacheMs : negativeCacheMs
      if (Date.now() - cached.at < ttl) return cached.up
    }
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), timeoutMs)
    let up = false
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, { signal: ctrl.signal })
      up = res.ok
    } catch { up = false } finally { clearTimeout(t) }
    cached = { up, at: Date.now() }
    return up
  }) as OllamaProbeFn
  probe.invalidate = () => { cached = undefined }
  return probe
}
