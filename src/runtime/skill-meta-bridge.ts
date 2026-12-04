/**
 * 双轨技能融合桥（`skills.sqlite` ↔ `meta-assets.sqlite`）：
 *
 * 1. 识别高频/有效但尚未进入 `MetaAssetGraph` 的活跃自采技能，一键提名为 `candidate`；
 * 2. 当同源 `meta-asset` 经跨领域双门禁转正 `active` 后，自动抑制旧 `skill` 重复注入，
 *    避免两条链在 `assembly.ts` 互相挤占 800-token 建议配额。
 */
import type { AssetActor, MetaAssetGraph, MetaAssetSnapshot } from '../skills/meta-graph.ts'
import type { SkillId, SkillSnapshot } from '../skills/types.ts'
import type { SkillStore } from '../skills/store.ts'
import { extractStructuralQueryTags } from './meta-asset-inject.ts'

export const SKILL_SOURCE_REF_PREFIX = 'skill:'

export interface PromotableSkillSummary {
  id: string
  title: string
  trigger: string
  adoptedBy: string
}

function existingSkillSourceIds(metaAssets: MetaAssetGraph): Set<string> {
  const ids = new Set<string>()
  for (const a of metaAssets.list()) {
    for (const ref of a.sourceRefs) {
      if (ref.startsWith(SKILL_SOURCE_REF_PREFIX)) {
        ids.add(ref.slice(SKILL_SOURCE_REF_PREFIX.length))
      }
    }
  }
  return ids
}

export function findPromotableSkills(
  skills: Pick<SkillStore, 'list' | 'adoptedBy'>,
  metaAssets: MetaAssetGraph,
): PromotableSkillSummary[] {
  const bridged = existingSkillSourceIds(metaAssets)
  const out: PromotableSkillSummary[] = []
  for (const sk of skills.list({ phase: 'active' })) {
    if (bridged.has(sk.id)) continue
    const actor = skills.adoptedBy(sk.id)
    const adoptedBy = actor === undefined
      ? 'unknown'
      : actor.kind === 'owner'
        ? 'owner'
        : `model:${actor.sessionId}`
    out.push({
      id: sk.id,
      title: sk.title,
      trigger: sk.trigger,
      adoptedBy,
    })
  }
  return out
}

export function proposeSkillPromotion(
  skills: Pick<SkillStore, 'get'>,
  metaAssets: MetaAssetGraph,
  skillId: string,
  actor: AssetActor,
): MetaAssetSnapshot {
  const sk: SkillSnapshot | undefined = skills.get(skillId as SkillId)
  if (sk === undefined) {
    throw new Error(`skill-meta-bridge: skill ${skillId} not found`)
  }
  if (sk.phase !== 'active') {
    throw new Error(`skill-meta-bridge: skill ${skillId} is '${sk.phase}', expected 'active'`)
  }
  const tags = extractStructuralQueryTags(`${sk.title}\n${sk.trigger}\n${sk.steps.join('\n')}`)
  return metaAssets.propose(actor, {
    kind: 'skill',
    tier: 'soft',
    title: sk.title,
    summary: sk.trigger,
    structuralTags: tags.length > 0 ? tags : ['general-skill'],
    sourceDomains: ['skill-bridge'],
    steps: sk.steps,
    antipatterns: sk.pitfalls ?? [],
    sourceRefs: [`${SKILL_SOURCE_REF_PREFIX}${sk.id}`],
  })
}

export function supersededSkillIdsFromMetaAssets(metaAssets: MetaAssetGraph): Set<string> {
  const ids = new Set<string>()
  for (const a of metaAssets.list({ phase: 'active' })) {
    for (const ref of a.sourceRefs) {
      if (ref.startsWith(SKILL_SOURCE_REF_PREFIX)) {
        ids.add(ref.slice(SKILL_SOURCE_REF_PREFIX.length))
      }
    }
  }
  return ids
}
