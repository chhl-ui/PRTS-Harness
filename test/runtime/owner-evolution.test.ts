/**
 * Phase 4A · 所有者通道 RSI 查询 (`query('evolution')`) 与直操 (`evolution.capture` / `evolution.reflect` / `evolution.sync-skills`) 回归（OE1–OE3）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AuditLog } from '../../src/audit/index.ts'
import { openCostStore } from '../../src/cost/index.ts'
import { EpisodeStore } from '../../src/runtime/episode-recorder.ts'
import { createOwnerMutate } from '../../src/runtime/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner-query.ts'
import { runL3PluginFactory } from '../../src/runtime/l3-plugin-factory.ts'
import { MetaAssetGraph, SkillStore } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

test('OE1 query(evolution) 返回调度器、月度预算、脱敏待审批列表、影响审计与可升级旧技能', async () => {
  const t = makeTmp('prts-oe-1-')
  const episodes = EpisodeStore.open(t.db('episodes.sqlite'))
  const metaAssets = MetaAssetGraph.open(t.db('meta-assets.sqlite'))
  const skills = SkillStore.open(t.db('skills.sqlite'))
  const cost = openCostStore(t.db('cost.sqlite'))

  try {
    episodes.record({
      episodeId: 'ep-priv-1',
      sessionId: 'sess-priv',
      domain: 'unbound-work',
      structuralTags: ['multi-step-script'],
      privacyTier: 'private',
      modelProfileId: 'sage-a1.5-q4',
      outcomeVerdict: 'partial',
      failureSignatures: ['NONZERO_EXIT'],
      wallMs: 3200,
      promptTokens: 100,
      completionTokens: 50,
      cacheReadTokens: 0,
      costUsd: 0,
      toolCalls: 4,
      toolErrors: 1,
      reworkCount: 1,
      injectedAssetIds: [],
      toolTraces: [{ seq: 1, toolName: 'pwsh', ok: false, errorCode: 'NONZERO_EXIT', errorSummary: 'exit 1', durationMs: 50 }],
      transcriptRef: 'C:\\Users\\Doctor\\private-notes.md',
    })

    const skId = skills.propose(OWNER, {
      title: '先探活再跑批',
      trigger: '连接外部仪器前先做单步探活',
      steps: ['先执行探活脚本', '确认返回 200 后再跑批'],
    })
    const sk0 = skills.get(skId)!
    const ev = skills.evaluate(OWNER, { id: sk0.id, revision: sk0.revision }, { verdict: 'adopt', basis: 'ok' })
    skills.adopt(OWNER, { id: ev.id, revision: ev.revision })

    const q = createOwnerQuery({
      sessionsRoot: t.dir,
      currentSessionId: () => 'primary-1',
      episodes,
      metaAssets,
      skills,
      cost,
      evolutionScheduler: {
        stats: () => ({
          runs: 2, sweepsApplied: 1, proposalsCreated: 0, llmReflectRuns: 0, llmReflectProposals: 0,
          gpuDeferred: 0, workDeferred: 0, budgetSkipped: 0, lastRunAtMs: 1000, lastLlmReflectAtMs: null, lastError: null, running: false,
        }),
      },
    })

    const res = await q({ type: 'query', id: 'q1', what: 'evolution' })
    assert.equal(res.ok, true)
    if (res.ok) {
      const data = res.data as any
      assert.equal(data.scheduler.runs, 2)
      assert.equal(data.counts.privateEpisodes, 1)
      assert.equal(data.pendingCaptures.length, 1)
      assert.equal(data.pendingCaptures[0].rawEpisodeId, 'ep-priv-1')
      assert.ok(!JSON.stringify(data.pendingCaptures).includes('private-notes.md'))
      assert.equal(data.promotableSkills.length, 1)
      assert.equal(data.promotableSkills[0].id, skId)
    }
  } finally {
    t.cleanup(cost, skills, metaAssets, episodes)
  }
})

test('OE2 owner/mutate evolution.capture 脱敏入池、evolution.sync-skills 迁移技能、evolution.reflect 异步触发', async () => {
  const t = makeTmp('prts-oe-2-')
  const episodes = EpisodeStore.open(t.db('episodes.sqlite'))
  const metaAssets = MetaAssetGraph.open(t.db('meta-assets.sqlite'))
  const skills = SkillStore.open(t.db('skills.sqlite'))
  const auditLog = AuditLog.open(t.db('audit.sqlite'))
  const patches: Array<{ domain: string; op: string }> = []

  try {
    episodes.record({
      episodeId: 'ep-priv-cap',
      sessionId: 'sess-priv',
      domain: 'unbound-work',
      structuralTags: ['code-refactor'],
      privacyTier: 'private',
      modelProfileId: 'sage-a1.5-q4',
      outcomeVerdict: 'pass',
      failureSignatures: [],
      wallMs: 2100,
      promptTokens: 100,
      completionTokens: 50,
      cacheReadTokens: 0,
      costUsd: 0,
      toolCalls: 3,
      toolErrors: 0,
      reworkCount: 0,
      injectedAssetIds: [],
      toolTraces: [{ seq: 1, toolName: 'read', ok: true, durationMs: 10 }],
      transcriptRef: 'C:\\secret\\doc.txt',
    })

    const skId = skills.propose(OWNER, {
      title: '先读后改',
      trigger: '修改文件前先 read 确认行号',
      steps: ['read 目标区段', '再 edit'],
    })
    const sk0 = skills.get(skId)!
    const ev = skills.evaluate(OWNER, { id: sk0.id, revision: sk0.revision }, { verdict: 'adopt', basis: 'ok' })
    skills.adopt(OWNER, { id: ev.id, revision: ev.revision })

    let reflectCalled = false
    const mutate = createOwnerMutate({
      episodes,
      metaAssets,
      skills,
      auditLog,
      currentSessionId: () => 'primary-1',
      onPatch: (p) => { patches.push({ domain: p.domain, op: p.op }) },
      runEvolutionReflect: async () => {
        reflectCalled = true
        return {
          llmCalled: true,
          analyzedEpisodes: 1,
          proposalsCreated: 1,
          critiqueDroppedCount: 0,
          spentUsd: 0.001,
          model: 'deepseek-chat',
          abortedByBudget: false,
        }
      },
    })

    const capRes = await mutate({
      type: 'owner/mutate',
      id: 'm1',
      op: 'evolution.capture',
      args: { episodeIds: ['ep-priv-cap'] },
    })
    assert.equal(capRes.ok, true)
    assert.equal(episodes.count({ excludePrivate: true }), 1, '已批准脱敏记录应写入 synthetic')
    assert.ok(!JSON.stringify(episodes.list({ excludePrivate: true })).includes('doc.txt'))

    const syncRes = await mutate({
      type: 'owner/mutate',
      id: 'm2',
      op: 'evolution.sync-skills',
      args: {},
    })
    assert.equal(syncRes.ok, true)
    assert.equal(metaAssets.list({ phase: 'candidate' }).length, 1)

    const refRes = await mutate({
      type: 'owner/mutate',
      id: 'm3',
      op: 'evolution.reflect',
      args: { maxProposals: 2 },
    })
    assert.equal(refRes.ok, true)
    assert.equal(reflectCalled, true)
    assert.equal(patches.filter((p) => p.domain === 'skills').length, 3)
  } finally {
    t.cleanup(auditLog, skills, metaAssets, episodes)
  }
})

test('OE3 owner/query(evolution).l3Plugins + l3.draft / l3.approve / l3.disable 全流程', async () => {
  const t = makeTmp('prts-oe-3-')
  const episodes = EpisodeStore.open(t.db('episodes.sqlite'))
  const metaAssets = MetaAssetGraph.open(t.db('meta-assets.sqlite'))
  const skills = SkillStore.open(t.db('skills.sqlite'))
  const auditLog = AuditLog.open(t.db('audit.sqlite'))

  try {
    const q = createOwnerQuery({
      sessionsRoot: t.dir,
      dataRoot: t.dir,
      currentSessionId: () => 'primary-1',
      episodes,
      metaAssets,
      skills,
    })
    const mutate = createOwnerMutate({
      dataRoot: t.dir,
      episodes,
      metaAssets,
      skills,
      auditLog,
      currentSessionId: () => 'primary-1',
      runL3Draft: (req) => runL3PluginFactory({
        dataRoot: t.dir,
        metaAssets,
        request: req,
        generator: {
          model: 'mock-coder',
          async generateBundle() {
            return {
              manifestJson: JSON.stringify({
                id: req.pluginId,
                name: req.title,
                version: '1.0.0',
                description: req.specification,
                entryPoint: 'index.ts',
                toolName: `prts_ext_${req.pluginId.replace(/-/g, '_')}`,
                capabilities: ['fs.read:workspace'],
              }, null, 2),
              indexTs: "export function createPluginTool() { return { name: 'prts_ext_hello_ext', description: 'hi', parameters: {}, execute: () => ({ ok: true }) } }",
              indexTestTs: "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { createPluginTool } from './index.ts'\ntest('ok', () => { assert.equal(createPluginTool().execute({}).ok, true) })",
            }
          },
        },
      }),
    })

    const draftRes = await mutate({
      type: 'owner/mutate',
      id: 'l3-m1',
      op: 'l3.draft',
      args: { pluginId: 'hello-ext', title: 'Hello 扩展', specification: '返回 ok' },
    })
    assert.equal(draftRes.ok, true)

    const q1 = await q({ type: 'query', id: 'q-l3-1', what: 'evolution' })
    assert.equal(q1.ok, true)
    if (q1.ok) {
      const l3 = (q1.data as any).l3Plugins
      assert.equal(l3.pending.length, 1)
      assert.equal(l3.pending[0].toolName, 'prts_ext_hello_ext')
      assert.ok(l3.pending[0].sourcePreview.includes('createPluginTool'))
    }

    const pendingAsset = metaAssets.list({ kind: 'cordis-plugin', phase: 'candidate' })[0]!
    const appRes = await mutate({
      type: 'owner/mutate',
      id: 'l3-m2',
      op: 'l3.approve',
      args: { assetId: pendingAsset.id, expectedRevision: pendingAsset.revision },
    })
    assert.equal(appRes.ok, true)
    assert.equal(metaAssets.get(pendingAsset.id)!.phase, 'active')

    const disRes = await mutate({
      type: 'owner/mutate',
      id: 'l3-m3',
      op: 'l3.disable',
      args: { assetId: pendingAsset.id, expectedRevision: metaAssets.get(pendingAsset.id)!.revision },
    })
    assert.equal(disRes.ok, true)
    assert.equal(metaAssets.get(pendingAsset.id)!.phase, 'retired')
  } finally {
    t.cleanup(auditLog, skills, metaAssets, episodes)
  }
})
