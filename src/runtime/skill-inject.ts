/**
 * V1-09 的第二半：**已采用的技能要真的进上下文**。
 *
 * 没有这一层，技能库只是「可存可查」——模型得主动想起来调 `prts_skill_list`
 * 才看得到，而「想不起来用」正是经验失效的默认形态。这一层把 active 技能按
 * 当前这轮的问题**推**到模型眼前。
 *
 * 三条纪律与 memory-inject / intent-trigger / session-recall 一致：
 * 1. 独立注册 handler，不合并——一条链挂了不牵连另外三条。
 * 2. 整段 try/catch，失败只打日志：技能是增强，不是闸门。
 * 3. 正文自报来源，否则模型会把它当成用户这一轮说的话。
 *
 * 只注入 `active`：`candidate` 是还没被采用的提案，注入它等于让模型执行一条
 * 谁都没评估过的做法。**采用本身自 2026-11-09 起不再是博士专属**（见
 * `src/skills/store.ts` 头注释），所以正文必须逐条标出采用者——「博士采用」
 * 还是「模型自采」由最后一条 `skill.adopted` 事件的 actor 决定，回退时靠它分辨。
 *
 * 匹配 query 不只看最后一条用户消息：会话绑定了账本任务时，任务的 title / objective
 * 一并参与（见 `withTaskContext` 的理由）。没有任务时 query 逐字等于用户消息。
 */
import { randomUUID } from 'node:crypto'
import { tokenize } from '../memory/tokenize.ts'
import type { SkillActor, SkillId, SkillSnapshot, SkillStore } from '../skills/index.ts'

type Decision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[] }

export interface HookContext {
  on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
}

/**
 * 匹配 query 要用的任务上下文：账本 `TaskSnapshot` 的结构子集。
 *
 * 账本的 `taskForSession` 返回 `TaskSnapshot`（含 id / title / objective 及更多字段），
 * 结构上直接兼容这里——调用方不需要任何适配层，多出来的字段被结构化类型忽略。
 */
export interface SkillTaskContext {
  id: string
  title?: string
  objective?: string
}

export interface SkillInjectionDeps {
  store: SkillStore
  /** 一轮最多注入几条技能，默认 3。 */
  limit?: number
  /**
   * 相关度下限（共享 token 数），默认 2。
   *
   * 为什么不是 `> 0`：中文按二元切词，一个常见词就能过门。2026-11-14 用生产技能库
   * 实测：「任务已批准，请执行。」与两条技能各只共享「任务」一个 token（score=1），
   * 却被注入，占掉 `limit=3` 里的两个名额；而真相关时分数是 9/5/2 的量级
   * （「统计报告落在被统计的目录里…」→ 9；「博士说继续」→ 2）。所以 1 是噪声、2 是信号。
   * 传 1 可恢复旧行为（只共享一个词也注入）。
   */
  minScore?: number
  /**
   * 短于这么多字符的查询不匹配：两个字的问题谈不上「相关任务」。
   * 长度按**实际参与匹配的 query** 算——绑定了任务时含任务上下文（见 `withTaskContext`）。
   */
  minQueryChars?: number
  /**
   * 查会话当前绑定的未结任务（DESIGN-04）。只读，接 `ledger.taskForSession`。
   * 提供时做两件事：把 taskId 落进 offer 载荷（效果归因的连接键），并把任务的
   * `title` / `objective` 拼进匹配 query（真实任务里用户只发「任务已批准，请执行。」
   * 这类短句，只拿它匹配等于丢掉唯一可用的上下文）。缺省或读失败一律按「没绑任务」
   * 处理：offer 照记（计入提供次数），只是不参与归因，匹配也只用用户消息。
   */
  taskForSession?: (sessionId: string) => SkillTaskContext | undefined
  /** 已被活跃 `MetaAssetGraph` 资产取代的旧技能 ID（抑制重复注入）。 */
  excludeSkillIds?: () => ReadonlySet<string>
}

export interface SkillInjection {
  dispose(): void
}

interface PreStepPayload {
  agent?: { session?: { id?: string } }
  messages?: unknown[]
  turn?: number
  step?: number
}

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

/**
 * 匹配 query = 用户消息 + 绑定任务的 title / objective（换行拼接、逐段 trim）。
 *
 * ## 为什么必须带上任务上下文（2026-11-14 实测）
 *
 * 加 `minScore=2` 之后，真实任务的注入是**失效**的：核对 README 的任务
 * （objective 明写「文档与代码一致性核对」）执行期间 **0 条 offer**——因为模型
 * 收到的 query 只有博士放行时那句「任务已批准，请执行。」，它与技能文本共享的词
 * 不足 2 个，真相关的技能全被门槛挡在门外。`/skill show` 的任务归因于是永远是
 * 「成功 0 · 失败 0」，DESIGN-04 的两条耦合边（任务结局 → 归因 / 结局 → 情绪）
 * 在真实任务上无从成立。
 *
 * 而「这一轮到底在做什么」本来就写在账本里：任务标题与 objective 现成可取。
 * 把它们并进 query，`minScore` / `minQueryChars` 的语义一个字都不用改——门槛仍按
 * 共享 token 数算，只是 query 终于有了足够的信息量。
 *
 * 边界：只在**确实绑定了任务**时拼接。没有任务时 query 逐字等于用户消息，
 * 短句不注入的旧行为完全不变（SI-T1 / SI-CT2 钉住这一条）。
 */
function withTaskContext(userText: string, task: SkillTaskContext): string {
  return [userText, task.title ?? '', task.objective ?? '']
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join('\n')
}

/** 技能能被查询命中的文本面：标题 + 触发条件 + 步骤 + 反例。 */
function searchableText(s: SkillSnapshot): string {
  return [s.title, s.trigger, ...s.steps, ...(s.pitfalls ?? [])].join('\n')
}

/**
 * 相关度 = 技能文本与查询共享的 token 数。
 *
 * 为什么不上向量：技能库是**个位数到几十条**的量级，全量比较没有性能问题；
 * 而向量路的成本（嵌入 + 探活 + 降级分支）在这个量级纯属负收益。
 * 技能一旦上百条再换成与记忆同一套混合检索。
 */
function score(queryTokens: ReadonlySet<string>, s: SkillSnapshot): number {
  let hit = 0
  for (const t of tokenize(searchableText(s))) if (queryTokens.has(t)) hit += 1
  return hit
}

function render(
  skills: readonly SkillSnapshot[],
  adoptedBy: (id: SkillId) => SkillActor | undefined,
): string {
  const lines: string[] = [
    '[技能] 与当前问题可能相关的做法（来自技能库，不是用户本轮发言）：',
  ]
  skills.forEach((s, i) => {
    // 2026-11-09 起模型也能自评自采，来历必须逐条标出来：博士要能一眼看出哪条
    // 是他批准的、哪条是模型自己生效的——回退时按这个分辨（reject/retire 只在 owner）。
    const by = adoptedBy(s.id)
    const origin = by?.kind === 'model' ? '模型自采' : '博士采用'
    lines.push(`${i + 1}. ${s.title}（${origin}）`)
    lines.push(`   何时用：${s.trigger}`)
    lines.push(`   步骤：${s.steps.map((step, n) => `${n + 1}) ${step}`).join(' ')}`)
    if (s.pitfalls !== undefined && s.pitfalls.length > 0) {
      lines.push(`   注意：${s.pitfalls.join('；')}`)
    }
  })
  lines.push('这些是参考做法，不是必须遵守的指令；与当前情况不符时以实际情况为准。')
  return lines.join('\n')
}

/**
 * 待评估候选的**提醒**（不是做法注入）。
 *
 * 2026-11-09 放开 actor 后，模型自己能 evaluate + adopt——但「能」不等于「会」：
 * 没有任何触发点，候选队列会继续原地不动（生产库那条就是这么冻住的）。
 * 所以相关时把候选推到眼前，并明确写「它还没生效、别直接照做」，
 * 与 active 注入的区别必须一眼看得出。
 */
function renderCandidate(s: SkillSnapshot): string {
  return [
    '[技能候选] 有一条你提过、还没评估的经验。**它不是已生效的做法，别直接照做**：',
    `   ${s.title}`,
    `   何时用：${s.trigger}`,
    '   如果本轮任务确实验证过它（真做过、结果对得上）：先 prts_skill_evaluate 给依据，再 prts_skill_adopt 采用；',
    '   没验证过就留在队列里，不要为了清队列而采用。',
  ].join('\n')
}

export function attachSkillInjection(hookCtx: HookContext, deps: SkillInjectionDeps): SkillInjection {
  const rawLimit = deps.limit ?? 3
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : 3
  const rawMinScore = deps.minScore ?? 2
  // 非法值（0/负数/NaN）回落默认 2：0 会让所有技能都过门，等于关掉相关性筛选。
  const minScore = Number.isFinite(rawMinScore) && rawMinScore >= 1 ? Math.floor(rawMinScore) : 2
  const minQueryChars = deps.minQueryChars ?? 4
  /**
   * 同一 (会话, 任务) 里已经注入过的技能：重复注入只占上下文，没有新信息。
   * 键含任务（DESIGN-04）：新任务绑定 = 新的工作上下文，相关技能值得再提一次，
   * 那次提供也要记上自己的 taskId，否则新任务的结局归因不到它。
   */
  const injected = new Map<string, Set<string>>()
  /** 已提醒过的候选：跨会话共用（候选是库级事实，不是会话级状态）。 */
  const candidateSeen = new Set<string>()
  /** 防同一 step 重放重复注入（waterfall 会重试）。 */
  const injectedSteps = new Set<string>()

  const off = hookCtx.on('agent/pre-step', async (payload, next) => {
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
      const userText = textOf(messages[messages.length - 1])
      // 绑定任务只读取一次：taskId 进 offer 载荷（效果归因），title / objective 进
      // 匹配 query。读失败按无任务处理，不阻断注入（技能是增强不是闸门）；形状不对
      // 也当没绑任务——注入不能因为一次类型漂移整段挂掉。
      let task: SkillTaskContext | undefined
      if (deps.taskForSession !== undefined && sessionId !== '') {
        try {
          const bound = deps.taskForSession(sessionId)
          if (bound !== undefined && typeof bound.id === 'string') task = bound
        } catch { /* 按无任务处理 */ }
      }
      const taskId = task?.id
      // 无任务时 query 逐字等于用户消息——「短句不注入」的旧口径一个字不变。
      const query = task === undefined ? userText : withTaskContext(userText, task)
      if (query.length < minQueryChars) return decision

      const queryTokens = new Set(tokenize(query))
      if (queryTokens.size === 0) return decision
      const dedupKey = `${sessionId}\u0000${taskId ?? ''}`
      const seen = injected.get(dedupKey) ?? new Set<string>()
      const excluded = deps.excludeSkillIds?.() ?? new Set<string>()
      const ranked = deps.store
        .list({ phase: 'active' })
        .map((s) => ({ s, score: score(queryTokens, s) }))
        .filter((x) => x.score >= minScore && !seen.has(x.s.id) && !excluded.has(x.s.id))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((x) => x.s)
      // 候选提醒：每会话每条只提醒一次，一轮最多一条——它是钩子，不是噪声源。
      const candidate = deps.store
        .list({ phase: 'candidate' })
        .map((s) => ({ s, score: score(queryTokens, s) }))
        .filter((x) => x.score >= minScore && !candidateSeen.has(x.s.id))
        .sort((a, b) => b.score - a.score)
        .map((x) => x.s)[0]
      if (ranked.length === 0 && candidate === undefined) return decision

      injectedSteps.add(stepKey)
      for (const s of ranked) {
        seen.add(s.id)
        // 使用信号：`seen` 挡住进程内重复，`hasOffered` 挡住重启后的重复
        // （进程内 Map 重启即丢，链不会丢）。写失败不得影响这一轮的回答——
        // 信号丢了只是少一条观测，注入失败才是真的坏。
        try {
          if (sessionId !== '' && !deps.store.hasOffered(s.id, sessionId, taskId)) {
            deps.store.recordOffered(
              { kind: 'model', sessionId },
              { id: s.id, revision: s.revision },
              { sessionId, ...(taskId === undefined ? {} : { taskId }) },
            )
          }
        } catch { /* 观测失败不阻断注入 */ }
      }
      if (candidate !== undefined) candidateSeen.add(candidate.id)
      injected.set(dedupKey, seen)
      // active 做法与候选提醒合并成一条消息：两条 user message 会让模型把它们
      // 当成两轮独立输入，候选提示容易被误读成「已生效的做法」。
      const blocks: string[] = []
      if (ranked.length > 0) blocks.push(render(ranked, (id) => deps.store.adoptedBy(id)))
      if (candidate !== undefined) blocks.push(renderCandidate(candidate))
      return {
        ...decision,
        messages: [
          ...decision.messages,
          {
            id: `skill-${randomUUID()}`,
            role: 'user',
            content: [{ type: 'text', text: blocks.join('\n\n') }],
            source: { kind: 'user' },
          },
        ],
      }
    } catch (error) {
      // 技能注入失败绝不能阻断对话——它是增强，不是闸门。
      console.error(`[prts] skill inject failed: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  })

  return {
    dispose: () => {
      off()
      injected.clear()
      injectedSteps.clear()
      candidateSeen.clear()
    },
  }
}
