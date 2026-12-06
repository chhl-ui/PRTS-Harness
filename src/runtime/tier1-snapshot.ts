/**
 * Tier 1 会话开场冻结快照（P1-b / ADR-03 / ADR-11）。
 *
 * 在会话首步把长期稳定上下文（`mem_facts.pinned = 1` 核心事实/规则 + 活跃主题目录 `mem_topics`）
 * 拼成确定性文本并按内容哈希生成 `version`；`assembly.ts` 将其按 `sessionId` 冻结在进程内，
 * 会话中途不再改写前缀，保持 Prompt Cache 命中率。
 */
import { sha256hex } from '../chain/index.ts'
import { visiblePersonaScopes, type MemoryStore, type PersonaScope } from '../memory/index.ts'
import { defaultEstimateTokens } from './token-budget.ts'

export interface Tier1SnapshotEntry {
  id: string
  version?: string
  tokens: number
}

export interface Tier1IncludedIds {
  factIds: readonly string[]
  worldStateIds: readonly string[]
  policyRuleIds: readonly string[]
  obsIds: readonly string[]
}

export interface Tier1Snapshot {
  version: string
  text: string
  entries: readonly Tier1SnapshotEntry[]
  includedIds?: Tier1IncludedIds
}

export interface BuildTier1SnapshotOptions {
  maxPinned?: number
  maxTopics?: number
  maxPolicyRules?: number
  maxWorldStates?: number
  maxObservations?: number
  maxInferredWorldStates?: number
  maxInferredPolicyRules?: number
  /** 仅收录 pinned 或 owner-stated 规则/状态，跳过 model-inferred（按查询在 Tier 3 动态检索）。 */
  trustedOnly?: boolean
  /** M2：在独立免责分区收录高置信（>=0.75）且非 external 的推断态环境与偏好。 */
  includeInferred?: boolean
  /** M2：收录热层观察日志（mem_observations active/reflected，硬拦截 external）并渲染时间脚手架。 */
  includeObservations?: boolean
  /** P2-A：当前会话所属人格域；提供时仅收录 `shared + 该人格` 的观察日志。 */
  personaScope?: PersonaScope
  /** 用于生成确定性相对时间脚手架的锚点时间戳，默认 Date.now()。 */
  nowMs?: number
  estimateTokens?: (text: string) => number
}

function formatUtcDay(ms: number): string {
  const dt = new Date(ms)
  const y = dt.getUTCFullYear()
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const d = String(dt.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function dayEpoch(ms: number): number {
  return Math.floor(ms / 86_400_000)
}

function relativeDayLabel(eventMs: number, nowMs: number): string {
  const diff = dayEpoch(nowMs) - dayEpoch(eventMs)
  if (diff <= 0) return '今天'
  if (diff === 1) return '昨天'
  return `${diff}天前`
}

export function buildTier1SnapshotFromMemory(
  store: Pick<MemoryStore, 'listPinnedFacts' | 'listTopics'>
    & Partial<Pick<MemoryStore, 'listPolicyRules' | 'listWorldStates' | 'listHotObservations'>>,
  opts: BuildTier1SnapshotOptions = {},
): Tier1Snapshot | null {
  const estimate = opts.estimateTokens ?? defaultEstimateTokens
  const nowMs = opts.nowMs ?? Date.now()

  let pinned: ReturnType<MemoryStore['listPinnedFacts']> = []
  try {
    pinned = store.listPinnedFacts({ limit: opts.maxPinned ?? 30 })
  } catch {
    pinned = []
  }

  let topics: ReturnType<MemoryStore['listTopics']> = []
  try {
    topics = store.listTopics({ limit: opts.maxTopics ?? 15 })
  } catch {
    topics = []
  }

  const trustedOnly = opts.trustedOnly === true
  const includeInferred = opts.includeInferred === true
  const includeObservations = opts.includeObservations === true
  const partitionedMode = includeInferred || includeObservations
  const maxPolicyRules = opts.maxPolicyRules ?? 20
  const maxInferredPolicyRules = opts.maxInferredPolicyRules ?? 8
  const maxWorldStates = opts.maxWorldStates ?? 20
  const maxInferredWorldStates = opts.maxInferredWorldStates ?? 15

  let allPolicyRules: ReturnType<MemoryStore['listPolicyRules']> = []
  if (typeof store.listPolicyRules === 'function') {
    try {
      allPolicyRules = store.listPolicyRules({ limit: Math.max(200, maxPolicyRules) })
    } catch {
      allPolicyRules = []
    }
  }
  const trustedPolicyRules = allPolicyRules
    .filter((r) => (r.pinned || r.confirmationBasis === 'owner-stated') && (!partitionedMode || r.sourceTrust !== 'external'))
    .slice(0, maxPolicyRules)
  const inferredPolicyRules = includeInferred
    ? allPolicyRules
      .filter((r) => !r.pinned && r.confirmationBasis !== 'owner-stated' && r.sourceTrust !== 'external' && r.confidence >= 0.75)
      .slice(0, maxInferredPolicyRules)
    : (!trustedOnly
      ? allPolicyRules
        .filter((r) => !r.pinned && r.confirmationBasis !== 'owner-stated' && (!partitionedMode || r.sourceTrust !== 'external'))
        .slice(0, maxPolicyRules)
      : [])

  let allWorldStates: ReturnType<MemoryStore['listWorldStates']> = []
  if (typeof store.listWorldStates === 'function') {
    try {
      allWorldStates = store.listWorldStates({ limit: Math.max(200, maxWorldStates) })
    } catch {
      allWorldStates = []
    }
  }
  const trustedWorldStates = allWorldStates
    .filter((s) => (s.pinned || s.confirmationBasis === 'owner-stated') && (!partitionedMode || s.sourceTrust !== 'external'))
    .slice(0, maxWorldStates)
  const inferredWorldStates = includeInferred
    ? allWorldStates
      .filter((s) => !s.pinned && s.confirmationBasis !== 'owner-stated' && s.sourceTrust !== 'external')
      .slice(0, maxInferredWorldStates)
    : (!trustedOnly
      ? allWorldStates
        .filter((s) => !s.pinned && s.confirmationBasis !== 'owner-stated' && (!partitionedMode || s.sourceTrust !== 'external'))
        .slice(0, maxWorldStates)
      : [])

  let observations: ReturnType<MemoryStore['listHotObservations']> = []
  if (includeObservations && typeof store.listHotObservations === 'function') {
    try {
      observations = store
        .listHotObservations({
          limit: opts.maxObservations ?? 60,
          includeExternal: false,
          ...(opts.personaScope === undefined ? {} : { personaScopes: visiblePersonaScopes(opts.personaScope) }),
        })
        .filter((o) => o.sourceTrust !== 'external')
    } catch {
      observations = []
    }
  }

  if (
    pinned.length === 0
    && topics.length === 0
    && trustedPolicyRules.length === 0
    && inferredPolicyRules.length === 0
    && trustedWorldStates.length === 0
    && inferredWorldStates.length === 0
    && observations.length === 0
  ) {
    return null
  }

  const lines: string[] = ['[长期稳定上下文·Tier1]（会话开场冻结，会话期间保持稳定）：']
  const rawEntries: Array<{ id: string; text: string }> = []
  const includedFactIds: string[] = []
  const includedWorldStateIds: string[] = []
  const includedPolicyRuleIds: string[] = []
  const includedObsIds: string[] = []

  // 旧调用模式（未传 includeInferred/includeObservations）保持原有小节标题完全向后兼容
  if (!partitionedMode) {
    if (pinned.length > 0) {
      lines.push('已钉住的核心事实/规则：')
      for (const fact of pinned) {
        const slotTag = fact.slot !== null && fact.slot !== '' ? `[${fact.slot}] ` : ''
        const line = `- ${slotTag}${fact.subject} ${fact.predicate} ${fact.object}`
        lines.push(line)
        rawEntries.push({ id: fact.factId, text: line })
        includedFactIds.push(fact.factId)
      }
    }
    if (topics.length > 0) {
      const summary = topics.map((t) => `${t.topic}(${t.entryCount})`).join('、')
      const line = `活跃主题目录：${summary}`
      lines.push(line)
      rawEntries.push({ id: 'topic-dir', text: summary })
    }
    const legacyPolicy = [...trustedPolicyRules, ...inferredPolicyRules].slice(0, maxPolicyRules)
    if (legacyPolicy.length > 0) {
      lines.push('偏好与行为规则（PolicyMem）：')
      for (const rule of legacyPolicy) {
        const line = `- [${rule.domain}] ${rule.ruleText}`
        lines.push(line)
        rawEntries.push({ id: rule.ruleId, text: line })
        includedPolicyRuleIds.push(rule.ruleId)
      }
    }
    const legacyWs = [...trustedWorldStates, ...inferredWorldStates].slice(0, maxWorldStates)
    if (legacyWs.length > 0) {
      lines.push('当前世界状态（WorldModel）：')
      for (const st of legacyWs) {
        const line = `- [${st.slotKey}] ${st.subject}: ${st.currentValue}`
        lines.push(line)
        rawEntries.push({ id: st.stateId, text: line })
        includedWorldStateIds.push(st.stateId)
      }
    }
  } else {
    // 分区 1：已确认核心事实与规则 · 最高信任
    if (pinned.length > 0 || trustedPolicyRules.length > 0 || trustedWorldStates.length > 0) {
      lines.push('[已确认核心事实与规则 · 最高信任]')
      for (const fact of pinned) {
        const slotTag = fact.slot !== null && fact.slot !== '' ? `[${fact.slot}] ` : ''
        const line = `- ${slotTag}${fact.subject} ${fact.predicate} ${fact.object}`
        lines.push(line)
        rawEntries.push({ id: fact.factId, text: line })
        includedFactIds.push(fact.factId)
      }
      for (const rule of trustedPolicyRules) {
        const line = `- [规则/${rule.domain}] ${rule.ruleText}`
        lines.push(line)
        rawEntries.push({ id: rule.ruleId, text: line })
        includedPolicyRuleIds.push(rule.ruleId)
      }
      for (const st of trustedWorldStates) {
        const line = `- [状态/${st.slotKey}] ${st.subject}: ${st.currentValue}`
        lines.push(line)
        rawEntries.push({ id: st.stateId, text: line })
        includedWorldStateIds.push(st.stateId)
      }
    }

    // 分区 2：推断环境与工作偏好（带显式免责边界）
    if (inferredWorldStates.length > 0 || inferredPolicyRules.length > 0) {
      lines.push('[推断环境与工作偏好 · 来自近期对话，与本轮冲突以博士为准]')
      for (const st of inferredWorldStates) {
        const line = `- [${st.slotKey}] ${st.subject}: ${st.currentValue}`
        lines.push(line)
        rawEntries.push({ id: st.stateId, text: line })
        includedWorldStateIds.push(st.stateId)
      }
      for (const rule of inferredPolicyRules) {
        const line = `- [${rule.domain}] ${rule.ruleText}`
        lines.push(line)
        rawEntries.push({ id: rule.ruleId, text: line })
        includedPolicyRuleIds.push(rule.ruleId)
      }
    }

    // 分区 3：近期记忆时间线 · Observational Log（动态相对时间脚手架）
    if (observations.length > 0) {
      lines.push('[近期记忆时间线 · Observational Log]')
      let prevDay: number | null = null
      let prevDayStr = ''
      for (const obs of observations) {
        const ts = obs.eventDateMs ?? obs.observedAtMs
        const curDay = dayEpoch(ts)
        const dayStr = formatUtcDay(ts)
        if (prevDay !== null && curDay - prevDay >= 2) {
          lines.push(`--- [间隔 ${curDay - prevDay} 天] ---`)
        }
        if (dayStr !== prevDayStr) {
          lines.push(`### ${dayStr}（${relativeDayLabel(ts, nowMs)}）`)
          prevDayStr = dayStr
        }
        prevDay = curDay
        const shortId = obs.obsId.slice(0, 8)
        const line = `- [${obs.priority} | ${obs.entityKey}] ${obs.summary} [${shortId}]`
        lines.push(line)
        rawEntries.push({ id: obs.obsId, text: line })
        includedObsIds.push(obs.obsId)
      }
    }

    // 分区 4：记忆主题目录
    if (topics.length > 0) {
      const summary = topics.map((t) => `${t.topic}(${t.entryCount})`).join('、')
      const line = `[记忆主题目录] ${summary}`
      lines.push(line)
      rawEntries.push({ id: 'topic-dir', text: summary })
    }
  }

  const text = lines.join('\n')
  const version = sha256hex(text).slice(0, 16)
  const entries: Tier1SnapshotEntry[] = rawEntries.map((item) => ({
    id: item.id,
    version,
    tokens: estimate(item.text),
  }))

  return {
    version,
    text,
    entries,
    includedIds: {
      factIds: includedFactIds,
      worldStateIds: includedWorldStateIds,
      policyRuleIds: includedPolicyRuleIds,
      obsIds: includedObsIds,
    },
  }
}
