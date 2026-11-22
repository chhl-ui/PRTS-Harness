/**
 * Tier 1 会话开场冻结快照（P1-b / ADR-03 / ADR-11）。
 *
 * 在会话首步把长期稳定上下文（`mem_facts.pinned = 1` 核心事实/规则 + 活跃主题目录 `mem_topics`）
 * 拼成确定性文本并按内容哈希生成 `version`；`assembly.ts` 将其按 `sessionId` 冻结在进程内，
 * 会话中途不再改写前缀，保持 Prompt Cache 命中率。
 */
import { sha256hex } from '../chain/index.ts'
import type { MemoryStore } from '../memory/index.ts'
import { defaultEstimateTokens } from './token-budget.ts'

export interface Tier1SnapshotEntry {
  id: string
  version?: string
  tokens: number
}

export interface Tier1Snapshot {
  version: string
  text: string
  entries: readonly Tier1SnapshotEntry[]
}

export interface BuildTier1SnapshotOptions {
  maxPinned?: number
  maxTopics?: number
  maxPolicyRules?: number
  maxWorldStates?: number
  /** 仅收录 pinned 或 owner-stated 规则/状态，跳过 model-inferred（按查询在 Tier 3 动态检索）。 */
  trustedOnly?: boolean
  estimateTokens?: (text: string) => number
}

export function buildTier1SnapshotFromMemory(
  store: Pick<MemoryStore, 'listPinnedFacts' | 'listTopics'>
    & Partial<Pick<MemoryStore, 'listPolicyRules' | 'listWorldStates'>>,
  opts: BuildTier1SnapshotOptions = {},
): Tier1Snapshot | null {
  const estimate = opts.estimateTokens ?? defaultEstimateTokens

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
  const maxPolicyRules = opts.maxPolicyRules ?? 20
  let policyRules: ReturnType<MemoryStore['listPolicyRules']> = []
  if (typeof store.listPolicyRules === 'function') {
    try {
      policyRules = store.listPolicyRules({
        limit: trustedOnly ? Math.max(200, maxPolicyRules) : maxPolicyRules,
      })
      if (trustedOnly) {
        policyRules = policyRules
          .filter((r) => r.pinned || r.confirmationBasis === 'owner-stated')
          .slice(0, maxPolicyRules)
      }
    } catch {
      policyRules = []
    }
  }

  const maxWorldStates = opts.maxWorldStates ?? 20
  let worldStates: ReturnType<MemoryStore['listWorldStates']> = []
  if (typeof store.listWorldStates === 'function') {
    try {
      worldStates = store.listWorldStates({
        limit: trustedOnly ? Math.max(200, maxWorldStates) : maxWorldStates,
      })
      if (trustedOnly) {
        worldStates = worldStates
          .filter((s) => s.pinned || s.confirmationBasis === 'owner-stated')
          .slice(0, maxWorldStates)
      }
    } catch {
      worldStates = []
    }
  }

  if (pinned.length === 0 && topics.length === 0 && policyRules.length === 0 && worldStates.length === 0) return null

  const lines: string[] = ['[长期稳定上下文·Tier1]（会话开场冻结，会话期间保持稳定）：']
  const rawEntries: Array<{ id: string; text: string }> = []

  if (pinned.length > 0) {
    lines.push('已钉住的核心事实/规则：')
    for (const fact of pinned) {
      const slotTag = fact.slot !== null && fact.slot !== '' ? `[${fact.slot}] ` : ''
      const line = `- ${slotTag}${fact.subject} ${fact.predicate} ${fact.object}`
      lines.push(line)
      rawEntries.push({ id: fact.factId, text: line })
    }
  }

  if (topics.length > 0) {
    const summary = topics.map((t) => `${t.topic}(${t.entryCount})`).join('、')
    const line = `活跃主题目录：${summary}`
    lines.push(line)
    rawEntries.push({ id: 'topic-dir', text: summary })
  }

  if (policyRules.length > 0) {
    lines.push('偏好与行为规则（PolicyMem）：')
    for (const rule of policyRules) {
      const line = `- [${rule.domain}] ${rule.ruleText}`
      lines.push(line)
      rawEntries.push({ id: rule.ruleId, text: line })
    }
  }

  if (worldStates.length > 0) {
    lines.push('当前世界状态（WorldModel）：')
    for (const st of worldStates) {
      const line = `- [${st.slotKey}] ${st.subject}: ${st.currentValue}`
      lines.push(line)
      rawEntries.push({ id: st.stateId, text: line })
    }
  }

  const text = lines.join('\n')
  const version = sha256hex(text).slice(0, 16)
  const entries: Tier1SnapshotEntry[] = rawEntries.map((item) => ({
    id: item.id,
    version,
    tokens: estimate(item.text),
  }))

  return { version, text, entries }
}
