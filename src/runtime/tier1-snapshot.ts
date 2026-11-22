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
  estimateTokens?: (text: string) => number
}

export function buildTier1SnapshotFromMemory(
  store: Pick<MemoryStore, 'listPinnedFacts' | 'listTopics'>,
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

  if (pinned.length === 0 && topics.length === 0) return null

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

  const text = lines.join('\n')
  const version = sha256hex(text).slice(0, 16)
  const entries: Tier1SnapshotEntry[] = rawEntries.map((item) => ({
    id: item.id,
    version,
    tokens: estimate(item.text),
  }))

  return { version, text, entries }
}
