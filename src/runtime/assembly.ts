/**
 * Wave 1 装配器：在最外层观测七条 `agent/pre-step` 注入链，统一计费、按优先级整链裁剪，
 * 并写一条装配总账。
 *
 * ## 为什么必须最先注册
 *
 * Cordis 的 waterfall 是「先注册 = 最外层」
 * （`node_modules/@deepseek-ai/cordis/src/events.ts:234-243`：`next()` 用 `cbs.shift()`
 * 推进到下一个注册的 handler）。只有最外层的 `await next()` 才在其余七条链全部追加完
 * 之后返回，也只有它能看到完整的 `decision.messages`。注册点见 `src/runtime/start.ts`
 * 七条注入器之前。
 *
 * ## 为什么不用 `fitToBudget`
 *
 * 它是「保序前缀 + break」语义（`src/runtime/token-budget.ts:126-134`）：一条胖注入
 * 超预算就会连带丢掉后面所有链的候选。这里按**链**裁剪——从最低优先级整链移除，
 * 直到总量落进预算；memory 最后被裁。链级裁剪可归因（`droppedChains` 记下是谁被裁），
 * 不会把别的链饿死。
 *
 * ## 纪律
 *
 * - 记录失败只吞掉，不影响本轮装配（与 `memory-inject` 的 `recordOnce` 同一条）。
 * - 不动非注入消息（用户消息、DSH runtime context 等 id 不匹配任何前缀）。
 * - 不传预算 = 不裁，保持旧行为。
 */
import type { ContextManifestEntry, RecordInjectionInput } from '../memory/types.ts'
import { DEFAULT_EPHEMERAL_CHAINS } from './ephemeral-tail.ts'
import type { Tier1Snapshot } from './tier1-snapshot.ts'
import { defaultEstimateTokens } from './token-budget.ts'

export { DEFAULT_EPHEMERAL_CHAINS } from './ephemeral-tail.ts'
export type { Tier1Snapshot, Tier1SnapshotEntry } from './tier1-snapshot.ts'

export interface AssemblyBudget {
  maxTokens: number
  /** 估算一段文本的 token；缺省 `ceil(chars / 2)`（与 memory-inject 同一口径）。 */
  estimateTokens?: (text: string) => number
}

export interface AssemblyStepContext {
  sessionId: string
  turn: number
  step: number
  tier0Tokens: number
  tier1Tokens: number
  tier2Tokens: number
  usedTokens: number
}

export interface AssemblyDeps {
  /**
   * 总预算。传函数时在每次装配时求值——`start.ts` 里真正的预算在注册点之后才算出，
   * 且未来可能随会话/模型/Tier 0–2 实际占用变化。
   */
  budget?: AssemblyBudget | ((ctx: AssemblyStepContext) => AssemblyBudget | undefined)
  /** 估测 Tier 0（system prompt + 工具 Schema）的 token 占用。 */
  estimateTier0Tokens?: (payload: unknown) => number
  /** 估测 Tier 2（会话历史对话窗，不含 tier1-）的 token 占用。 */
  estimateTier2Tokens?: (payload: unknown, currentMessages: readonly unknown[]) => number
  /**
   * 会话开场构造 Tier 1 冻结快照（P1-b）。同一 `sessionId` 只调用一次并冻结，
   * 会话期间不再更新内容以保护 Prompt Cache 前缀。
   */
  buildTier1?: (sessionId: string) => Tier1Snapshot | null | undefined
  /** 读取该会话最近一次观测到的模型 `cache_read_tokens`。 */
  lastCacheReadTokens?: (sessionId: string) => number | undefined
  /** 写装配总账；抛错不得影响本轮装配。 */
  record?: (input: RecordInjectionInput) => void
  /**
   * 本轮**最终保留**的注入链回调（保留的链标识 + 会话 id）。
   *
   * 为什么需要：有些链的留痕必须发生在「消息真的进了本轮 messages」之后
   * （`intent-trigger.ts` 的 `markDelivered`，见其头注释）。只有装配器知道
   * 裁剪之后到底剩了哪几条链，所以回调只能挂在这里。
   *
   * 回调**在两条 return 路径之前**触发：不裁时（`kept === messages`）也必须回调，
   * 否则预算充裕的生产默认路径（`DSH_CONTEXT_WINDOW` 默认 1e6）永远不留痕，
   * 意图会被每轮重复提醒。
   *
   * 抛错不得影响本轮装配。
   */
  onDelivered?: (chains: readonly string[], sessionId: string) => void
  /**
   * `skill` 与 `meta-asset` 两条流程建议链同时命中时的合并 token 上限。
   * 仅当同一 step 两者并发存在且合计超限时触发，优先裁掉未经双门禁的旧 `skill` 链，
   * 保留 `meta-asset` 链；单链存在时不触发。
   */
  advisoryMaxTokens?: number
  /** 裁剪顺序，低 → 高。默认 proactive 最先、memory 最后。 */
  dropOrder?: readonly string[]
  /** 走易失尾块通道（不写 session.v4.jsonl）的 Tier 3 链标识，默认 `DEFAULT_EPHEMERAL_CHAINS`。 */
  ephemeralChains?: readonly string[]
  /**
   * 接收本步裁剪后需通过易失尾块通道发送的消息（不含持久化链）。
   * 传入本回调即开启分流；抛错时自动回落为保留进 `decision.messages`。
   */
  onEphemeralTail?: (sessionId: string, messages: readonly unknown[]) => void
}

interface HookContext {
  on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void
}

type Decision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[] }

/**
 * 注入消息 id 前缀 → 链标识。与七条注入器的 `id: \`<prefix>-${randomUUID()}\`` 同源
 * （memory-inject.ts:285 / skill-inject.ts:140 / intent-trigger.ts:106 /
 * emotion-inject.ts:73 / session-recall.ts:242 / task-reminder.ts:204 /
 * proactive-recall.ts:286），外加 Tier 1 开场冻结快照 `tier1-`。
 */
const PREFIX_TO_CHAIN: readonly (readonly [string, string])[] = [
  ['tier1-', 'tier1'],
  ['mem-', 'memory'],
  ['skill-', 'skill'],
  ['meta-asset-', 'meta-asset'],
  ['explore-board-', 'explore-board'],
  ['intent-', 'intent'],
  ['mood-', 'emotion'],
  ['recall-', 'session-recall'],
  ['task-reminder-', 'task-reminder'],
  ['task-wb-', 'task-workbench'],
  ['loop-hint-', 'loop-hint'],
  ['proactive-', 'proactive'],
]

/** 裁剪顺序：低 → 高。memory 是记忆主通道，最后才动。Tier 1 冻结快照不在 Tier 3 裁剪名单内。 */
const DEFAULT_DROP_ORDER: readonly string[] = [
  'proactive', 'task-reminder', 'intent', 'emotion', 'session-recall', 'skill', 'meta-asset', 'explore-board', 'task-workbench', 'loop-hint', 'memory',
]

export interface Assembly {
  clearSession(sessionId: string): void
  tier1VersionFor(sessionId: string): string | undefined
  dispose(): void
}

function idOf(message: unknown): string | undefined {
  const id = (message as { id?: unknown } | undefined)?.id
  return typeof id === 'string' ? id : undefined
}

function chainOf(message: unknown): string | undefined {
  const id = idOf(message)
  if (id === undefined) return undefined
  for (const [prefix, chain] of PREFIX_TO_CHAIN) {
    if (id.startsWith(prefix)) return chain
  }
  return undefined
}

/** 从一条消息里抽可见文本。content 可能是字符串，也可能是 ContentBlock[]。 */
function textOf(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (
      block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        ? String((block as { text?: unknown }).text ?? '')
        : ''
    ))
    .join(' ')
}

function nonNegativeFinite(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
}

function fallbackTier2Tokens(
  payload: unknown,
  currentMessages: readonly unknown[],
  estimate: (text: string) => number,
): number {
  const session = (payload as { agent?: { session?: { deriveMessages?: () => unknown[] } } } | undefined)?.agent?.session
  if (typeof session?.deriveMessages !== 'function') return 0
  let derived: unknown[]
  try {
    derived = session.deriveMessages()
  } catch {
    return 0
  }
  if (!Array.isArray(derived)) return 0
  const currentIds = new Set<string>()
  for (const m of currentMessages) {
    const id = idOf(m)
    if (id !== undefined) currentIds.add(id)
  }
  let total = 0
  for (const m of derived) {
    const id = idOf(m)
    if (id !== undefined && (id.startsWith('tier1-') || currentIds.has(id))) continue
    total += estimate(textOf(m))
  }
  return total
}

export function attachAssembly(hookCtx: HookContext, deps: AssemblyDeps = {}): Assembly {
  const dropOrder = deps.dropOrder ?? DEFAULT_DROP_ORDER
  const frozenTier1 = new Map<string, { snapshot: Tier1Snapshot | null; injected: boolean }>()

  const off = hookCtx.on('agent/pre-step', async (payload, next) => {
    const decision = await next() as Decision
    const p = payload as { agent?: { session?: { id?: string } }; turn?: number; step?: number }
    const sessionId = p.agent?.session?.id ?? ''
    if (decision.kind !== 'enter' || !Array.isArray(decision.messages)) {
      if (sessionId !== '' && deps.onEphemeralTail !== undefined) {
        try {
          deps.onEphemeralTail(sessionId, [])
        } catch { /* 清理失败不影响拒签返回 */ }
      }
      return decision
    }
    try {
      const turn = typeof p.turn === 'number' ? p.turn : -1
      const step = typeof p.step === 'number' ? p.step : -1

      // 1) Tier 1 会话开场冻结：仅在首次见到该 sessionId 时快照一次；若非空且尚未注入，插到 Tier 3 之前。
      let workingMessages = decision.messages
      if (deps.buildTier1 !== undefined && sessionId !== '') {
        let state = frozenTier1.get(sessionId)
        if (state === undefined) {
          let snap: Tier1Snapshot | null = null
          try {
            snap = deps.buildTier1(sessionId) ?? null
          } catch {
            snap = null
          }
          state = { snapshot: snap, injected: false }
          frozenTier1.set(sessionId, state)
        }
        if (state.snapshot !== null && state.snapshot.text.trim() !== '' && !state.injected) {
          const tier1Msg = {
            id: `tier1-${state.snapshot.version}`,
            role: 'user',
            content: [{ type: 'text', text: state.snapshot.text }],
            source: { kind: 'user' },
          }
          const firstTier3Idx = workingMessages.findIndex((m) => {
            const ch = chainOf(m)
            return ch !== undefined && ch !== 'tier1'
          })
          if (firstTier3Idx >= 0) {
            workingMessages = [
              ...workingMessages.slice(0, firstTier3Idx),
              tier1Msg,
              ...workingMessages.slice(firstTier3Idx),
            ]
          } else {
            workingMessages = [...workingMessages, tier1Msg]
          }
          state.injected = true
        }
      }

      const frozenState = sessionId === '' ? undefined : frozenTier1.get(sessionId)
      const tier1Snapshot = frozenState?.snapshot ?? null

      // 2) Tier 0–2 实际占用估算（不触发二次 buildTier1）。
      const preEstimate = (typeof deps.budget === 'object' ? deps.budget.estimateTokens : undefined) ?? defaultEstimateTokens
      let tier0Tokens = 0
      if (deps.estimateTier0Tokens !== undefined) {
        try {
          tier0Tokens = nonNegativeFinite(deps.estimateTier0Tokens(payload))
        } catch {
          tier0Tokens = 0
        }
      }
      const tier1Tokens = tier1Snapshot === null ? 0 : preEstimate(tier1Snapshot.text)
      let tier2Tokens = 0
      if (deps.estimateTier2Tokens !== undefined) {
        try {
          tier2Tokens = nonNegativeFinite(deps.estimateTier2Tokens(payload, workingMessages))
        } catch {
          tier2Tokens = 0
        }
      } else {
        tier2Tokens = fallbackTier2Tokens(payload, workingMessages, preEstimate)
      }
      const usedTokens = tier0Tokens + tier1Tokens + tier2Tokens

      const budget = typeof deps.budget === 'function'
        ? deps.budget({ sessionId, turn, step, tier0Tokens, tier1Tokens, tier2Tokens, usedTokens })
        : deps.budget
      const estimate = budget?.estimateTokens ?? defaultEstimateTokens

      // 3) Tier 3 识别与按链裁剪（永不裁非注入消息与 tier1）。
      const entries = workingMessages.map((message) => ({ message, chain: chainOf(message) }))
      const tier3Injected = entries.filter((e) => e.chain !== undefined && e.chain !== 'tier1')
      const chains = [...new Set(tier3Injected.map((e) => e.chain as string))]
      const usedChars = tier3Injected.reduce((n, e) => n + textOf(e.message).length, 0)

      let kept = entries
      const dropped: string[] = []
      if (
        deps.advisoryMaxTokens !== undefined
        && Number.isFinite(deps.advisoryMaxTokens)
        && deps.advisoryMaxTokens > 0
      ) {
        const hasSkill = kept.some((e) => e.chain === 'skill')
        const hasMeta = kept.some((e) => e.chain === 'meta-asset')
        if (hasSkill && hasMeta) {
          const combined = kept
            .filter((e) => e.chain === 'skill' || e.chain === 'meta-asset')
            .reduce((n, e) => n + estimate(textOf(e.message)), 0)
          if (combined > deps.advisoryMaxTokens) {
            kept = kept.filter((e) => e.chain !== 'skill')
            dropped.push('skill')
          }
        }
      }
      const tier3CostOf = (list: typeof entries): number => list
        .filter((e) => e.chain !== undefined && e.chain !== 'tier1')
        .reduce((n, e) => n + estimate(textOf(e.message)), 0)
      if (budget !== undefined) {
        let used = tier3CostOf(kept)
        for (const chain of dropOrder) {
          if (used <= budget.maxTokens) break
          if (!kept.some((e) => e.chain === chain)) continue
          kept = kept.filter((e) => e.chain !== chain)
          dropped.push(chain)
          used = tier3CostOf(kept)
        }
      }
      const tier3Tokens = tier3CostOf(kept)
      const retained = chains.filter((c) => !dropped.includes(c))

      // 3.5) 易失尾块分流：仅对裁剪后仍保留、且属于 ephemeralSet 的 Tier 3 链执行；
      // 抛错则回落为持久化进 decision.messages，绝不静默吞掉注入。
      const ephemeralEnabled = deps.onEphemeralTail !== undefined && sessionId !== ''
      const ephemeralSet = ephemeralEnabled ? new Set(deps.ephemeralChains ?? DEFAULT_EPHEMERAL_CHAINS) : undefined
      let finalEntries = kept
      let tailTransferred = false
      if (ephemeralSet !== undefined) {
        const ephemeralKept = kept.filter((e) => e.chain !== undefined && ephemeralSet.has(e.chain))
        try {
          deps.onEphemeralTail!(sessionId, ephemeralKept.map((e) => e.message))
          tailTransferred = true
          finalEntries = kept.filter((e) => e.chain === undefined || !ephemeralSet.has(e.chain))
        } catch {
          tailTransferred = false
          finalEntries = kept
        }
      }
      const deliveredEphemeralChains = ephemeralSet !== undefined
        ? (tailTransferred ? retained.filter((c) => ephemeralSet.has(c)) : [])
        : undefined

      // 4) 构造完整 Context Manifest（仅元数据，绝不含正文）。
      const manifestEntries: ContextManifestEntry[] = []
      if (tier0Tokens > 0) {
        manifestEntries.push({ id: 'tier0-system', chain: 'tier0', tier: 0, tokens: tier0Tokens, kept: true })
      }
      if (tier1Snapshot !== null) {
        if (tier1Snapshot.entries.length > 0) {
          for (const item of tier1Snapshot.entries) {
            manifestEntries.push({
              id: item.id,
              chain: 'tier1',
              tier: 1,
              version: item.version ?? tier1Snapshot.version,
              tokens: item.tokens,
              kept: true,
            })
          }
        } else {
          manifestEntries.push({
            id: `tier1-${tier1Snapshot.version}`,
            chain: 'tier1',
            tier: 1,
            version: tier1Snapshot.version,
            tokens: tier1Tokens,
            kept: true,
          })
        }
      }
      if (tier2Tokens > 0) {
        manifestEntries.push({ id: 'tier2-history', chain: 'tier2', tier: 2, tokens: tier2Tokens, kept: true })
      }
      const droppedSet = new Set(dropped)
      for (const e of tier3Injected) {
        const ch = e.chain as string
        const isKept = !droppedSet.has(ch)
        const delivery = ephemeralSet !== undefined
          ? (tailTransferred && ephemeralSet.has(ch) ? 'ephemeral-tail' : 'persistent')
          : undefined
        manifestEntries.push({
          id: idOf(e.message) ?? `${ch}-unknown`,
          chain: ch,
          tier: 3,
          tokens: estimate(textOf(e.message)),
          kept: isKept,
          ...(isKept ? {} : { dropReason: 'budget' }),
          ...(delivery === undefined ? {} : { delivery }),
        })
      }

      let cacheReadTokens: number | undefined
      if (deps.lastCacheReadTokens !== undefined && sessionId !== '') {
        try {
          const v = deps.lastCacheReadTokens(sessionId)
          if (typeof v === 'number' && Number.isFinite(v) && v >= 0) cacheReadTokens = v
        } catch {
          cacheReadTokens = undefined
        }
      }

      // 单独 try/catch：观测失败不得退化成「注入消失」（与 memory-inject 的 recordOnce 同一条）。
      try {
        deps.record?.({
          sessionId,
          turn,
          step,
          injected: chains.length,
          hitIds: [],
          kinds: {},
          usedChars,
          limit: 0,
          outcome: 'injected',
          chain: 'assembly',
          chains,
          droppedChains: dropped,
          ...(deliveredEphemeralChains === undefined ? {} : { ephemeralChains: deliveredEphemeralChains }),
          ...(budget === undefined ? {} : { budgetTokens: budget.maxTokens }),
          tierTokens: {
            tier0: tier0Tokens,
            tier1: tier1Tokens,
            tier2: tier2Tokens,
            tier3: tier3Tokens,
          },
          ...(tier1Snapshot === null ? {} : { tier1Version: tier1Snapshot.version }),
          entries: manifestEntries,
          ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
        })
      } catch { /* 观测失败不阻断装配 */ }

      // 投递确认：只报**裁剪之后仍在**的链。单独 try/catch——回调失败不能让装配崩，
      // 更不能退化成「注入消失」。
      try {
        deps.onDelivered?.(retained, sessionId)
      } catch { /* 投递确认失败不阻断装配 */ }

      const finalMessages = finalEntries.map((e) => e.message)
      if (
        finalMessages.length === decision.messages.length
        && workingMessages === decision.messages
        && finalMessages.every((m, idx) => m === decision.messages[idx])
      ) {
        return decision
      }
      return { ...decision, messages: finalMessages }
    } catch {
      // 装配器自身崩了不能阻断对话：退回未裁剪的 decision。
      return decision
    }
  })

  return {
    clearSession(sessionId: string): void {
      frozenTier1.delete(sessionId)
      try {
        deps.onEphemeralTail?.(sessionId, [])
      } catch { /* ignore */ }
    },
    tier1VersionFor(sessionId: string): string | undefined {
      return frozenTier1.get(sessionId)?.snapshot?.version
    },
    dispose(): void {
      frozenTier1.clear()
      off()
    },
  }
}
