/**
 * 每轮自动注入记忆：把「无意识回忆」接进生产链路。
 *
 * ## 为什么挂在 `agent/pre-step`
 *
 * 记忆要有用，模型得在**这一轮开始前**看到相关历史。三条候选通道实测排除：
 * - `system-prompt/assemble`：`AssembleContext` 只有 scope/signal（外加 agent），
 *   拿不到本轮用户消息；而 `inbox.claim()` 在 assemble 之前就把消息移出了队列。
 * - `agent/request`：`LlmCallConfig` 只有 provider/model，类型注释明确写了
 *   「cannot mutate messages」。
 * - `agent/pre-step`：payload 带 `messages: UserMessage[]`（本轮已认领的消息），
 *   `next()` 返回 `{kind:'enter', messages}`，**可以安全追加**——dsh-agent-loop 自己
 *   就是这么把 runtime context 投影成一条消息的（`lib/index.js:909-919`）。
 *
 * ## 两条纪律
 *
 * 1. **先 `await next()` 再在其返回值上追加**，不要自己造 messages：默认实现里
 *    还有 system-prompt 的 context 投影，自造会把它们丢掉。
 * 2. **整段包 try/catch，失败只打日志**：记忆是辅助，检索崩了不能让人这一轮说不了话。
 *
 * 注入用 `role: 'user'` 而不是 system：DSH 的 system prompt 由 system-prompt 服务
 * 独占，绕过它会被 `complete` section 的恢复语义吞掉；user 角色是 harness 自己
 * 注入 runtime context 时用的同一条通道。
 */
import { randomUUID } from 'node:crypto'
import { renderReading, visiblePersonaScopes } from '../memory/index.ts'
import { applyRerank, type Reranker } from '../memory/rerank.ts'
import { fitToBudget } from './token-budget.ts'
import type { Embedder, MemoryHit, MemoryStore, PersonaScope, ReadingDeps } from '../memory/index.ts'

export interface MemoryInjectionDeps {
  store: MemoryStore
  /** 注入条数上限，默认 5。 */
  limit?: number
  /**
   * 事实卡独立名额（默认 0 = 旧行为不变）。
   *
   * >0 时事实（`kind:'fact'`，T1-a 会话卡也走这里）**不占 `limit` 内名额**，
   * 最多另取 N 条追加。原因是 2026-11-24 qa-60 实测：卡与 turn 抢同一批名额，
   * gold turn 覆盖从 22/60 掉到 1/60，5 题因此退化；给卡独立名额后
   * turn 的注入面回到基线，卡只做增量。
   *
   * 生产由 `PRTS_FACT_QUOTA` 打开（默认 0）。
   */
  factQuota?: number
  /**
   * 交叉编码器精排器（`PRTS_RERANK=1` 时由 start.ts 传入）。
   *
   * 只重排候选、不新增命中：候选池内召回是硬上限，它解决的是「答案在池里、
   * 但排不进 5 个注入名额」。未传或抛错时保持原有顺序，注入照常发生。
   */
  reranker?: Reranker
  /** 短于这么多字符的查询不检索：两个字的噪声大于信息，默认 4。 */
  minQueryChars?: number
  /**
   * 向量语义路（Wave 2）：惰性取 embedder——Ollama 探活不过时返回
   * undefined，本轮退化为纯字面检索。嵌入失败同样降级，不阻断注入。
   * 与更正钉住互补：pin 保证更正句必进，语义路补「咖啡→拿铁」这类
   * 零字面重叠的普通查询。
   */
  embedder?: () => Promise<Embedder | undefined>
  /**
   * 语义路余弦下限，默认 0.25：store 默认 0 会把余弦 0 的正交噪声也拉进
   * 融合（`sim >= 0` 全收），小库里噪声会占满 topK。bge-m3 中文短文本上
   * 无关对通常 <0.3、弱相关 ≥0.35——0.25 保弱命中、挡真噪声，可调。
   */
  semanticMinSim?: number
  /**
   * 更正钉住名额（默认 2）：近期带更正标记的 user turn 不经检索直接占位。
   * 存在的理由是 V1-06 F10——「我最近改喝拿铁了」没有「咖啡」二字，BM25
   * 在「我喝咖啡有什么习惯」下召不回它，模型于是答了旧值。在语义检索
   * 落地之前，更正句是宁可多注也不能漏的信号。占 limit 内名额：
   * 钉住的优先级高于字面命中，但总量不超限（上下文成本不变）。
   */
  correctionPins?: number
  /** 更正标记的回看窗口，默认 30 天。 */
  correctionWindowMs?: number
  /**
   * ③ token 预算（`docs/context-assembly-status.md:17`）。undefined = 不限制，
   * 保持旧行为不变。由 `start.ts` 用 `resolveTokenBudget` 算好后传入；
   * 测试可传固定值。预算不够时**整条丢弃**（不截断：半句话比不注入更坏）。
   */
  budget?: {
    maxTokens: number
    /** 估算一段文本的 token；缺省 `ceil(chars / 2)`（中文约 1 字 1 token，英文约 4 字符 1 token 的折中）。 */
    estimateTokens?: (text: string) => number
  }
  /**
   * 注入成功后的旁路观测（M→E「想起」情绪挂这里，DESIGN-07 D2）。
   * 回调必须自吞异常：本模块的 catch 会丢掉整段注入，情绪不能成为记忆的
   * 新失败面。调用点仍兜一层——与 recordOnce 的独立 try/catch 同一理由。
   */
  onHits?(hits: readonly MemoryHit[], ctx: { sessionId: string; nowMs: number }): void
  /**
   * 时钟注入（测试用）；缺省 `Date.now`。
   *
   * 为什么需要：冷却类断言若用真实时钟，并发跑全量时两次调用间隔会超过冷却窗口，
   * 测试随机红（2026-11-14 全量实测：ME7 的 50ms 窗口被负载跑穿，冷却内也写了第二条）。
   * 注入后由测试逐毫秒推进，边界可精确断言。
   */
  now?: () => number
  /**
   * 是否允许本会话自己的 turn 进入注入面；默认 `false`（保持既有行为）。
   *
   * 为什么需要这个开关：默认过滤的依据是「已在上下文里」，而**会话被 DSH 压缩后
   * 这个前提就不成立**——早期内容已被移出上下文，过滤却还在，两层叠加等于早期
   * 约束彻底消失，只能靠模型主动调 `prts_memory_recall`（V1-18 实测自管侧 0/100，
   * 指望不上）。
   *
   * 由调用方判断「上下文是否已到压缩线」后传入（`start.ts` 用压缩决策驱动）。
   * 打开后仍保留「本轮原话」那条兜底过滤，不会把刚说的重复带回来。
   *
   * 求值处已包 try/catch：开关抛错按 `false` 处理，不让它成为装配的新失败面。
   *
   * **按会话判定**（2026-11-14 修正）：参数是当前会话 id，不是全局布尔。此前
   * 任一会话压缩后所有会话都放开——时钟离屏会话与子任务会话也会被顺带打开，
   * 那既不是它们需要的，也改变了注入口径。
   */
  includeOwnSession?: (sessionId: string) => boolean
  /** 认知编译器 Tier 3 配额（默认全 0 保持兼容，start.ts 默认打开）。 */
  policyQuota?: number
  timelineQuota?: number
  worldStateQuota?: number
  /** M2：温层归档观察（`mem_observations.tier='archived'`）独立名额，默认 0。 */
  obsQuota?: number
  /** P2-A：按会话解析当前人格域，用于隔离 `mem_observations` 检索。 */
  personaScopeForSession?: (sessionId: string) => PersonaScope | undefined
  policyMinSim?: number
  worldStateMinSim?: number
  /** 在注入消息前拼入相关 PolicyMem / WorldModel / Timeline 紧凑摘要，默认 false。 */
  includeCognitiveContext?: boolean
  /** 跨链去重（WP2）：排除本会话已在主动回忆等其他链呈现过的记忆 id。 */
  excludeHitIds?: (sessionId: string) => ReadonlySet<string> | undefined
  /** 跨链去重（WP2）：回传本步实际注入的记忆 id，供主动回忆跳过重复项。 */
  onInjectedIds?: (sessionId: string, ids: readonly string[]) => void
}

export interface MemoryInjection {
  dispose(): void
}

/** 只用到 `on`——与 `spill/wiring.ts` 同构，不把整个 Context 拖进依赖。 */
export interface HookContext {
  on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
}

interface PreStepPayload {
  agent?: { session?: { id?: string } }
  messages?: unknown[]
  turn?: number
  step?: number
}

type Decision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[] }

/** 从一条消息里抽可见文本。content 可能是字符串，也可能是 ContentBlock[]。 */
function textOf(message: unknown): string {
  const m = message as { content?: unknown } | undefined
  const content = m?.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (
      block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        ? String((block as { text?: unknown }).text ?? '')
        : ''
    ))
    .join(' ')
    .trim()
}

/** 归一化后比较：去掉空白与常见标点、统一小写。 */
function normalizeText(s: string): string {
  return s.replace(/\s+/g, '').replace(/[，。？！；：、,.?!;:]/g, '').toLowerCase()
}

/** 命中种类分布，写进注入清单（`InjectionRecord.kinds`）。 */
function countKinds(hits: readonly MemoryHit[]): Record<string, number> {
  const kinds: Record<string, number> = {}
  for (const h of hits) kinds[h.kind] = (kinds[h.kind] ?? 0) + 1
  return kinds
}

/**
 * 注入正文。必须自报来源，否则模型会把它当成用户这一轮说的话。
 *
 * 导出是给评测用的：离线探针必须喂**与生产完全相同**的文本，否则判分口径会漂——
 * 实测过一次（同一批题，带前缀的注入文本判 14/20，裸命中列表判 7/20），
 * 差 7 题全在格式而不是检索。
 *
 * `deps` 缺省时输出与历史版逐字一致的平铺编号列表；给出 `factMeta`/
 * `turnEntities`（`store` 的二阶补查）后进入「阅读」阶段（roadmap P1）：
 * 共享主题/会话的命中归组成卡，组内按时间升序并标出「最新」。
 */
export function renderInjection(hits: MemoryHit[], deps: ReadingDeps = {}): string {
  const r = renderReading(hits, deps)
  const header = r.grouped
    ? '[记忆检索] 与当前问题可能相关的历史记录（已按主题/会话归组；组内按时间排序，「最新」指该主题下最近一次记录，「较早」是更早的陈述。来自长期记忆，不是用户本轮发言）：\n'
    : '[记忆检索] 与当前问题可能相关的历史记录（按相关度排序，来自长期记忆；不是用户本轮发言）：\n'
  return header + r.body
}

/** 注入正文 header 的固定 token 开销：粗估（约 60 个中文字），取 100 留余量。 */
const BUDGET_HEADER_TOKENS = 100
const DEFAULT_POLICY_MIN_SIM = 0.50
const DEFAULT_WORLD_STATE_MIN_SIM = 0.52

function buildCognitiveContextBlock(
  store: MemoryStore,
  opts: {
    query: string
    queryVector?: number[]
    policyMinSim: number
    worldStateMinSim: number
    maxTokens?: number
    estimateTokens: (text: string) => number
    sessionId?: string
    includeOwnSession?: boolean
    seen?: ReadonlySet<string>
  },
): { text: string; keys: string[] } {
  if (opts.maxTokens !== undefined && opts.maxTokens <= 0) return { text: '', keys: [] }
  const storeAny = store as Partial<Pick<MemoryStore, 'searchPolicyRules' | 'searchWorldStates' | 'queryTimeline'>>
  const semanticOnly = opts.queryVector !== undefined
  const entries: Array<{ key: string; line: string }> = []
  const seen = opts.seen

  if (typeof storeAny.searchPolicyRules === 'function') {
    try {
      const rules = storeAny.searchPolicyRules({
        origins: ['live'],
        text: opts.query,
        ...(opts.queryVector === undefined ? {} : { queryVector: opts.queryVector }),
        minSim: opts.policyMinSim,
        semanticOnly,
        limit: 5,
      })
      for (const r of rules) {
        const key = `cog:policy:${r.ruleId}`
        if (seen?.has(key) === true) continue
        entries.push({ key, line: `- [偏好规则${r.pinned ? '/钉住' : ''} | ${r.domain}] ${r.ruleText}` })
      }
    } catch { /* 单个投影查询失败不影响其他投影或原文注入 */ }
  }

  if (typeof storeAny.searchWorldStates === 'function') {
    try {
      const states = storeAny.searchWorldStates({
        origins: ['live'],
        text: opts.query,
        ...(opts.queryVector === undefined ? {} : { queryVector: opts.queryVector }),
        minSim: opts.worldStateMinSim,
        semanticOnly,
        limit: 6,
      })
      for (const w of states) {
        const key = `cog:ws:${w.stateId}`
        if (seen?.has(key) === true) continue
        entries.push({ key, line: `- [当前状态 | ${w.subject}.${w.slotKey}] ${w.currentValue}` })
      }
    } catch { /* 单个投影查询失败不影响其他投影或原文注入 */ }
  }

  if (typeof storeAny.queryTimeline === 'function') {
    try {
      const events = storeAny.queryTimeline({
        origins: ['live'],
        text: opts.query,
        limit: 6,
      })
      for (const ev of events) {
        if (
          opts.includeOwnSession !== true
          && opts.sessionId !== undefined
          && opts.sessionId !== ''
          && ev.sessionId === opts.sessionId
        ) {
          continue
        }
        const key = `cog:tl:${ev.eventId}`
        if (seen?.has(key) === true) continue
        const when = ev.occurredRaw !== null && ev.occurredRaw !== '' ? ` ${ev.occurredRaw}` : ''
        entries.push({ key, line: `- [相关时间线${when} | ${ev.entityKey}] ${ev.eventSummary}` })
      }
    } catch { /* 单个投影查询失败不影响其他投影或原文注入 */ }
  }

  if (entries.length === 0) return { text: '', keys: [] }
  const header = '[认知记忆摘要]（来自长期认知投影，供优先参考；与原文冲突时以时间标注与原文为准）：'
  if (opts.maxTokens === undefined) {
    return {
      text: [header, ...entries.map((e) => e.line)].join('\n'),
      keys: entries.map((e) => e.key),
    }
  }
  if (opts.estimateTokens(header) > opts.maxTokens) return { text: '', keys: [] }
  const kept: Array<{ key: string; line: string }> = []
  for (const entry of entries) {
    const candidate = [header, ...kept.map((e) => e.line), entry.line].join('\n')
    if (opts.estimateTokens(candidate) <= opts.maxTokens) {
      kept.push(entry)
    }
  }
  return kept.length === 0
    ? { text: '', keys: [] }
    : { text: [header, ...kept.map((e) => e.line)].join('\n'), keys: kept.map((e) => e.key) }
}

const isSyntheticSessionId = (sid?: string): boolean =>
  typeof sid === 'string' && (sid.startsWith('subtask-') || sid.startsWith('prts-clock-'))

export function attachMemoryInjection(hookCtx: HookContext, deps: MemoryInjectionDeps): MemoryInjection {
  const limit = deps.limit ?? 5
  const factQuota = deps.factQuota ?? 0
  const minQueryChars = deps.minQueryChars ?? 4
  const semanticMinSim = deps.semanticMinSim ?? 0.25
  const policyQuota = deps.policyQuota ?? 0
  const timelineQuota = deps.timelineQuota ?? 0
  const worldStateQuota = deps.worldStateQuota ?? 0
  const obsQuota = deps.obsQuota ?? 0
  const policyMinSim = deps.policyMinSim ?? DEFAULT_POLICY_MIN_SIM
  const worldStateMinSim = deps.worldStateMinSim ?? DEFAULT_WORLD_STATE_MIN_SIM
  const includeCognitiveContext = deps.includeCognitiveContext === true
  const correctionPins = deps.correctionPins ?? 2
  const correctionWindowMs = deps.correctionWindowMs ?? 30 * 86_400_000
  // 防同一 step 重放重复注入（waterfall 重试可对同一步触发多次）。
  // 键必须是 sessionId+turn+step——DSH 每轮 step 归 0（dsh-agent-loop/lib/index.js:955），
  // 只记 step 会把每轮首步都当成「已注入」而跳过，生产上实测变成只有首轮注入。
  const injectedSteps = new Set<string>()
  // 每 session 已注入过的命中 id：注入会以 user/message 持久化进会话日志，
  // 重复注入只是占上下文，没有新信息。进程内状态，重启丢——重启后可能重复注入一次，
  // 可接受。
  const injectedHitIds = new Map<string, Set<string>>()
  // M1：每会话每 factId 最多强化 1 次，防止长会话内反复注入同一事实虚增 access_count。
  const reinforcedFactIds = new Map<string, Set<string>>()
  // 已写过装配记录的 step。注入与跳过共用这一个去重集合：`injectedSteps` 只在
  // 注入成功时登记，跳过路径没有它，waterfall 重放会对同一步重复留痕。
  const recordedSteps = new Set<string>()

  /**
   * 写一条装配记录。
   *
   * **单独的 try/catch**：外层那个 catch 会 `return decision`，记录失败若落进它，
   * 已经算好的注入也会跟着消失——观测不得成为新的失败面。
   * 先登记再写：写失败不重试，避免链写不进去时每轮刷屏。
   */
  const recordOnce = (stepKey: string, input: Parameters<MemoryStore['recordInjection']>[0]): void => {
    if (recordedSteps.has(stepKey)) return
    recordedSteps.add(stepKey)
    try {
      deps.store.recordInjection(input)
    } catch (error) {
      console.error(`[prts] injection record failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const off = hookCtx.on('agent/pre-step', async (payload, next) => {
    // next() 在 try 外：它自己的失败是真故障，不能被这里的兜底吞掉。
    const decision = await next() as Decision
    try {
      if (decision.kind !== 'enter') return decision

      const p = payload as PreStepPayload
      const sessionId = p.agent?.session?.id ?? ''
      const turn = typeof p.turn === 'number' ? p.turn : -1
      const step = typeof p.step === 'number' ? p.step : -1
      const stepKey = `${sessionId}:${turn}:${step}`
      if (injectedSteps.has(stepKey)) return decision

      const messages = p.messages ?? []
      if (messages.length === 0) return decision
      const query = textOf(messages[messages.length - 1])
      if (query.length < minQueryChars) {
        // 这一轮本该装配、但查询太短没检索。记下来，否则将来标定预算的样本
        // 只会留下「装了东西」的轮次，系统性偏向「记忆总是够用」。
        recordOnce(stepKey, {
          sessionId, turn, step, injected: 0, hitIds: [], kinds: {}, usedChars: 0, limit,
          outcome: 'skipped', reason: 'query-too-short',
        })
        return decision
      }

      // 本轮问题自己也在库里：`agent/inbox/claimed` 在 pre-step 之前就把这条 user
      // 消息落成了 turn，检索会把它当「历史记录」带回来——既占名额又对模型零信息。
      // 真机实测见过注入里第 2 条就是本轮原话。（保留作兜底：本会话 turn 过滤已覆盖它。）
      const queryKey = normalizeText(query)
      const seen = injectedHitIds.get(sessionId) ?? new Set<string>()
      let externalExcluded: ReadonlySet<string> | undefined
      if (deps.excludeHitIds !== undefined) {
        try { externalExcluded = deps.excludeHitIds(sessionId) } catch { externalExcluded = undefined }
      }
      // 压缩后回填开关：默认关（本会话 turn 已在上下文里）。上下文到压缩线时由
      // `start.ts` 打开，让被压掉的早期内容重新可注入。抛错按关闭处理——
      // 它不能成为装配的新失败面。
      let includeOwnSession = false
      if (deps.includeOwnSession !== undefined) {
        try { includeOwnSession = deps.includeOwnSession(sessionId) === true } catch { includeOwnSession = false }
      }
      // 三层过滤：1) 本会话自己的 turn（已在上下文里；代价：会话被 DSH 压缩后，
      //   早期同会话内容只能靠 prts_memory_recall 工具找回，注入不再带回——工具侧
      //   不做此过滤）2) 本会话已注入过的命中 id 3) 本轮原话（兜底）。
      // search 多取 limit*3 补齐过滤损耗，再截回 limit。
      let queryVector: number[] | undefined
      if (deps.embedder !== undefined) {
        try {
          const emb = await deps.embedder()
          if (emb !== undefined) queryVector = (await emb.embed([query]))[0]
        } catch { /* 嵌入失败降级为纯字面检索，不阻断对话 */ }
      }
      const sessionPersonaScope = deps.personaScopeForSession?.(sessionId)
      const ranked = deps.store
        .search({
          text: query, limit: limit * 3, includeOrigin: ['live'],
          // 摘要路默认 quota=0（store.ts:1190「不开摘要路时基线一字不变」）。
          // 不在这里显式开，`mem_summaries` 写得再对也永远进不了上下文——
          // 那等于生产者白接。给 2 条：摘要压得比 turn 紧，冷启动时比碎片有用；
          // 具体去留仍由下面的精排决定。
          summaryQuota: 2,
          ...(policyQuota > 0 ? { policyQuota, policyMinSim } : {}),
          ...(timelineQuota > 0 ? { timelineQuota } : {}),
          ...(worldStateQuota > 0 ? { worldStateQuota, worldStateMinSim } : {}),
          ...(obsQuota > 0 ? { obsQuota } : {}),
          ...(sessionPersonaScope === undefined ? {} : { personaScopes: visiblePersonaScopes(sessionPersonaScope) }),
          ...(queryVector === undefined ? {} : { queryVector, semanticTopK: limit * 3, semanticMinSim }),
        })
        .filter((h) => h.kind !== 'turn' || !isSyntheticSessionId(h.sessionId))
        .filter((h) => h.kind !== 'turn' || h.sessionId !== sessionId || includeOwnSession)
        .filter((h) => !seen.has(h.id) && !(externalExcluded?.has(h.id) ?? false))
        .filter((h) => h.kind !== 'turn' || normalizeText(h.text) !== queryKey)
      // 精排（交叉编码器）：只重排 ranked，更正钉住（pinned）永远保持最前。
      // 依据：产品口径 @5 28.8% → 38.1%（+22 题，McNemar p=0.0000），
      // 见 docs/memory-recall-criteria-retest-2026-11-03.md 第九节。
      // 失败一律回落原顺序——记忆可以少几条精排，不能因为精排器挂了就不注入。
      let ordered = ranked
      if (deps.reranker !== undefined && ranked.length > 1) {
        try {
          const scores = await deps.reranker.score(query, ranked.map((h) => h.text))
          ordered = applyRerank(ranked, scores)
        } catch (error) {
          console.error(`[prts] memory rerank failed — 用原始顺序: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      // 更正钉住：近 30 天带更正标记的 user turn 直接进名额，排在字面命中之前。
      // 已过滤同会话（它在上下文里）与已注入过的 id。
      const pinned = correctionPins <= 0 ? [] : deps.store
        .recentCorrections({ sinceMs: Date.now() - correctionWindowMs, limit: correctionPins, excludeSessionId: sessionId })
        .filter((h) => !seen.has(h.id) && !(externalExcluded?.has(h.id) ?? false))
      const pinnedIds = new Set(pinned.map((h) => h.id))
      const base = [...pinned, ...ordered.filter((h) => !pinnedIds.has(h.id))]
      // 事实独立名额：turn 照旧占 limit，事实另取 factQuota 条。
      // 默认 0 时走原路径（事实与 turn 同池竞争），旧行为一字不变。
      const selected = factQuota <= 0
        ? base.slice(0, limit)
        : [
          ...base.filter((h) => h.kind !== 'fact').slice(0, limit),
          ...base.filter((h) => h.kind === 'fact').slice(0, factQuota),
        ]
      const estimateTokens = deps.budget?.estimateTokens ?? ((text: string) => Math.ceil(text.length / 2))
      const cogMaxTokens = deps.budget === undefined
        ? undefined
        : Math.min(400, Math.floor(Math.max(0, deps.budget.maxTokens - BUDGET_HEADER_TOKENS) * 0.4))
      const cognitive = includeCognitiveContext
        ? buildCognitiveContextBlock(deps.store, {
          query,
          ...(queryVector === undefined ? {} : { queryVector }),
          policyMinSim,
          worldStateMinSim,
          ...(cogMaxTokens === undefined ? {} : { maxTokens: cogMaxTokens }),
          estimateTokens,
          sessionId,
          includeOwnSession,
          seen,
        })
        : { text: '', keys: [] }
      const cognitiveBlock = cognitive.text
      const cognitiveTokens = cognitiveBlock === '' ? 0 : estimateTokens(cognitiveBlock)
      // ③ 预算裁剪：header 与可选认知摘要先从预算里扣掉，避免「装了 N 条但算不下 header」。
      // 未传 budget 且未开认知摘要 = 不限制（旧行为一字不变，默认接线前结果与历史一致）。
      const hits = deps.budget === undefined
        ? selected
        : fitToBudget(
          selected,
          Math.max(0, deps.budget.maxTokens - BUDGET_HEADER_TOKENS - cognitiveTokens),
          (h) => estimateTokens(h.text),
        ).kept
      if (hits.length === 0 && cognitiveBlock === '') {
        recordOnce(stepKey, {
          sessionId, turn, step, injected: 0, hitIds: [], kinds: {}, usedChars: 0, limit,
          outcome: 'skipped', reason: selected.length === 0 ? 'no-hit' : 'budget',
        })
        return decision
      }

      injectedSteps.add(stepKey)
      for (const h of hits) seen.add(h.id)
      for (const k of cognitive.keys) seen.add(k)
      injectedHitIds.set(sessionId, seen)
      let text = cognitiveBlock
      if (hits.length > 0) {
        // 阅读阶段（roadmap P1）：补查 fact 元数据与 turn 实体提及，
        // 把命中组织成主题/会话卡。失败降级平铺——归组是增强不是闸门。
        let reading: ReadingDeps = {}
        const factIds = hits.filter((h) => h.kind === 'fact').map((h) => h.id)
        const turnIds = hits.filter((h) => h.kind === 'turn').map((h) => h.id)
        try {
          reading = {
            ...(factIds.length > 0 ? { factMeta: deps.store.factMeta(factIds) } : {}),
            ...(turnIds.length > 0 ? { turnEntities: deps.store.turnEntities(turnIds) } : {}),
          }
        } catch { /* 元数据补查失败退回平铺注入 */ }
        const renderedHits = renderInjection(hits, reading)
        text = cognitiveBlock === '' ? renderedHits : `${cognitiveBlock}\n\n${renderedHits}`
      }
      const injected = {
        id: `mem-${randomUUID()}`,
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      }
      // 装配清单（⑧）：只观测，不做裁剪。位置在 seen 登记之后、返回之前——
      // 此刻 hits 就是正文里的那几条，所以清单与正文天然同源。
      recordOnce(stepKey, {
        sessionId,
        turn,
        step,
        injected: hits.length,
        hitIds: hits.map((h) => h.id),
        kinds: countKinds(hits),
        // 与将来预算标定的口径同源：渲染后的完整正文，含自报来源的 header。
        usedChars: text.length,
        limit,
        outcome: 'injected',
      })
      // 旁路观测（想起情绪）、轻度强化（M1）与跨链去重同步：独立 try/catch——回调抛错不能把已算好的注入丢掉。
      if (hits.length > 0) {
        const injectedFacts = hits.filter((h) => h.kind === 'fact').map((h) => h.id)
        if (injectedFacts.length > 0) {
          try {
            const reinforced = reinforcedFactIds.get(sessionId) ?? new Set<string>()
            const fresh = injectedFacts.filter((id) => !reinforced.has(id))
            if (fresh.length > 0) {
              for (const id of fresh) reinforced.add(id)
              reinforcedFactIds.set(sessionId, reinforced)
              deps.store.reinforceFacts({ actor: 'system', factIds: fresh })
            }
          } catch { /* 强化失败不影响注入主路径 */ }
        }
        try { deps.onInjectedIds?.(sessionId, hits.map((h) => h.id)) } catch { /* 跨链同步失败不影响注入 */ }
        try { deps.onHits?.(hits, { sessionId, nowMs: (deps.now ?? Date.now)() }) } catch { /* 契约上回调自吞，这里是结构性兜底 */ }
      }
      return { ...decision, messages: [...decision.messages, injected] }
    } catch (error) {
      console.error(`[prts] memory inject failed: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  })

  return {
    dispose: () => {
      injectedSteps.clear()
      injectedHitIds.clear()
      reinforcedFactIds.clear()
      off()
    },
  }
}
