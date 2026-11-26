/**
 * Stage 2 · V1-09 端到端 L3 硬能力插件演练（cordis-plugin）：
 * 提案（合法 CapabilityManifest + sandboxTested: true）→ 双门禁 + Pareto 通过 →
 * 绝不自动进 canary / 绝不被模型或 sweep 激活 → 博士 owner approveAndActivate 并落 AuditLog →
 * 安全 rollback 回退 → 链校验与投影重建一致性。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { AuditLog } from '../../src/audit/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { MetaAssetGraph, type ReplaySample } from '../../src/skills/index.ts'
import { runRsiEvolutionCycle, sweepMetaAssetMetabolism } from '../../src/skills/rsi-runner.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const MODEL = { kind: 'model', sessionId: 's-drill' } as const

test('V109-1 L3 cordis-plugin 完整审批/落链/回退演练', async () => {
  const t = makeTmp('prts-v109-drill-')
  const core = t.db('core.sqlite')
  initCoreDb(core)
  const audit = AuditLog.open(core)
  const graph = MetaAssetGraph.open(t.db('meta-assets.sqlite'), { auditLog: audit })
  try {
    const codeSha256 = createHash('sha256').update('export function apply() {}').digest('hex')
    const plugin = graph.propose(MODEL, {
      kind: 'cordis-plugin',
      title: 'Spectrum FITS Exporter',
      summary: '只读解析光谱文件并导出 CSV 摘要',
      structuralTags: ['spectrum-export', 'csv-converter'],
      sourceDomains: ['spectroscopy'],
      steps: ['注册只读解析器', '在沙箱内校验输出 CSV'],
      manifest: {
        capabilities: ['fs.read:workspace', 'fs.write:exports'],
        codeSha256,
        entryPoint: 'plugins/spectrum-fits/index.ts',
        sandboxTested: true,
      },
    })
    assert.equal(plugin.tier, 'hard')
    assert.equal(plugin.phase, 'candidate')

    const samples: ReplaySample[] = [
      { id: 's1', domain: 'spectroscopy', kind: 'target', input: 'fits-1' },
      { id: 'h1', domain: 'daily-accounting', kind: 'holdout', input: 'cross-1' },
    ]
    const cycle = await runRsiEvolutionCycle({
      graph,
      auditLog: audit,
      assetId: plugin.id,
      samples,
      evaluator: (s, withAsset) => ({
        passed: s.kind === 'target' ? withAsset : true,
        wallMs: withAsset ? 400 : 1000,
        toolErrors: 0,
      }),
    })
    assert.equal(cycle.status, 'awaiting-owner-approval')
    assert.equal(cycle.asset.phase, 'candidate', '硬资产绝不自动进 canary')
    assert.equal(cycle.asset.gateReceipt?.paretoPassed, true)

    // 1. 禁止自动进 canary、禁止模型激活、禁止 sweep 自动激活
    assert.throws(() => graph.promoteToCanary(OWNER, { id: plugin.id, revision: cycle.asset.revision }), /owner approval/)
    assert.throws(() => graph.approveAndActivate(MODEL, { id: plugin.id, revision: cycle.asset.revision }), /owner approval/)
    const sw = sweepMetaAssetMetabolism(graph)
    assert.equal(sw.entries.length, 0)
    assert.equal(graph.get(plugin.id)!.phase, 'candidate')

    // 2. 博士 owner 显式批准激活 → AuditLog 写入 asset.hard-approved
    const active = graph.approveAndActivate(OWNER, { id: plugin.id, revision: cycle.asset.revision }, {
      basis: 'V1-09 演练：沙箱与双门禁全部通过，博士批准启用',
    })
    assert.equal(active.phase, 'active')
    const approved = audit.exportDoc().events.find((e) => e.kind === 'asset.hard-approved')
    assert.ok(approved !== undefined)
    assert.equal((approved.payload as { assetId: string; codeSha256: string }).assetId, plugin.id)
    assert.equal((approved.payload as { codeSha256: string }).codeSha256, codeSha256)

    // 3. 安全回退退役 + 双链校验 + 投影重建一致性
    const rolled = graph.rollback(OWNER, { id: active.id, revision: active.revision }, '演练收尾安全回退')
    assert.equal(rolled.phase, 'retired')
    assert.equal(graph.verifyChain().ok, true)
    assert.equal(audit.verifyChain().ok, true)

    const snapBefore = graph.get(plugin.id)!
    graph.rebuildProjections()
    assert.deepEqual(graph.get(plugin.id), snapBefore)
  } finally { t.cleanup(graph, audit) }
})
