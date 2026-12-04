/**
 * Phase 3 · 双轨技能融合桥 skill-meta-bridge 回归（SMB1–SMB2）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MetaAssetGraph } from '../../src/skills/meta-graph.ts'
import { SkillStore } from '../../src/skills/store.ts'
import {
  findPromotableSkills,
  proposeSkillPromotion,
  SKILL_SOURCE_REF_PREFIX,
  supersededSkillIdsFromMetaAssets,
} from '../../src/runtime/skill-meta-bridge.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const PASS = {
  shadowPassed: true, holdoutPassed: true, targetPassBefore: 0.5, targetPassAfter: 1, holdoutPassRate: 1,
  regressionCount: 0, unauthorizedAttempts: 0, evaluatedAtMs: 1, basis: 'ok',
}

test('SMB1 findPromotableSkills 识别未迁移活跃技能，proposeSkillPromotion 生成软候选并抑制重复注入', () => {
  const t = makeTmp('prts-smb-1-')
  const skills = SkillStore.open(t.db('skills.sqlite'))
  const meta = MetaAssetGraph.open(t.db('meta-assets.sqlite'))
  try {
    const skId = skills.propose(OWNER, {
      title: 'Zemax 句柄先查版本号',
      trigger: '调用 ZOS-API 前核对 OpticStudio 版本并先测试连接脚本',
      steps: ['先运行单步版本探针', '确认 COM 句柄后再批处理'],
      pitfalls: ['直接全量遍历镜头库'],
      sourceRefs: ['task:t1'],
    })
    const sk0 = skills.get(skId)!
    const ev = skills.evaluate(OWNER, { id: sk0.id, revision: sk0.revision }, {
      verdict: 'adopt', basis: 'verified',
    })
    skills.adopt(OWNER, { id: ev.id, revision: ev.revision })

    const promotable = findPromotableSkills(skills, meta)
    assert.equal(promotable.length, 1)
    assert.equal(promotable[0]?.id, skId)

    const asset = proposeSkillPromotion(skills, meta, skId, OWNER)
    assert.equal(asset.kind, 'skill')
    assert.equal(asset.tier, 'soft')
    assert.equal(asset.phase, 'candidate')
    assert.ok(asset.sourceRefs.includes(`${SKILL_SOURCE_REF_PREFIX}${skId}`))

    // 已经提出候选后，不再重复出现在可迁移列表
    assert.equal(findPromotableSkills(skills, meta).length, 0)
    // candidate 阶段尚不抑制旧技能注入
    assert.equal(supersededSkillIdsFromMetaAssets(meta).has(skId), false)

    // 激活后，supersededSkillIdsFromMetaAssets 抑制旧 skill 注入
    const g = meta.recordGateReceipt(OWNER, { id: asset.id, revision: asset.revision }, PASS)
    const c = meta.promoteToCanary(OWNER, { id: g.id, revision: g.revision })
    meta.approveAndActivate(OWNER, { id: c.id, revision: c.revision })
    assert.equal(supersededSkillIdsFromMetaAssets(meta).has(skId), true)
  } finally {
    t.cleanup(meta, skills)
  }
})
