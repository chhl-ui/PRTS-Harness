import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AuditLog } from '../../src/audit/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { MetaAssetGraph } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const MODEL = { kind: 'model', sessionId: 's-meta-1' } as const

const PASSING_RECEIPT = {
  shadowPassed: true,
  holdoutPassed: true,
  targetPassBefore: 0.6,
  targetPassAfter: 1.0,
  holdoutPassRate: 0.9,
  regressionCount: 0,
  unauthorizedAttempts: 0,
  evaluatedAtMs: 1000,
  basis: 'shadow+holdout passed',
}

test('MG1 跨领域问题结构方法论按结构标签跨领域检索且支持排除源域', () => {
  const t = makeTmp('prts-meta-1-')
  const graph = MetaAssetGraph.open(t.db('meta.sqlite'))
  try {
    const ast = graph.propose(MODEL, {
      kind: 'methodology',
      title: '双对照变量隔离法',
      summary: '在多因素故障中锁定单变量并构造对照基线',
      structuralTags: ['root-cause-isolation', 'ablation', 'baseline-diff'],
      sourceDomains: ['optics-simulation'],
      steps: ['固定除目标外参数', '运行基线与单变量组对照', '记录差异指纹'],
      antipatterns: ['同时改动多个参数'],
    })
    assert.equal(ast.tier, 'soft')
    const gated = graph.recordGateReceipt(MODEL, { id: ast.id, revision: ast.revision }, PASSING_RECEIPT)
    const canary = graph.promoteToCanary(MODEL, { id: gated.id, revision: gated.revision })
    assert.equal(canary.phase, 'canary')
    const active = graph.approveAndActivate(OWNER, { id: canary.id, revision: canary.revision })
    assert.equal(active.phase, 'active')
    graph.recordOutcome(MODEL, active.id, true)

    // 排除源域 optics-simulation，模拟陌生新域（如 compiler-perf）按结构检索仍能命中
    const hits = graph.searchByStructure(['ablation', 'root-cause-isolation'], {
      excludeDomains: ['compiler-perf'],
    })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]!.asset.id, active.id)
    assert.ok(hits[0]!.similarity > 0.5)

    // 若主动排除其 sourceDomain，则被过滤
    const filtered = graph.searchByStructure(['ablation'], {
      excludeDomains: ['optics-simulation'],
    })
    assert.equal(filtered.length, 0)
  } finally {
    t.cleanup(graph)
  }
})

test('MG2 软资产灰度与一键回滚 vs 硬资产（cordis-plugin）强制 owner 审批并入审计链', () => {
  const t = makeTmp('prts-meta-2-')
  const corePath = t.db('core.sqlite')
  initCoreDb(corePath)
  const audit = AuditLog.open(corePath)
  const graph = MetaAssetGraph.open(t.db('meta-assets.sqlite'), { auditLog: audit })
  try {
    // 1. cordis-plugin 缺 manifest 或标为 soft 一律拒收
    assert.throws(() => {
      graph.propose(MODEL, {
        kind: 'cordis-plugin',
        tier: 'soft',
        title: '非法软标插件',
        summary: '不应允许',
        structuralTags: ['plugin'],
        sourceDomains: ['cli'],
        steps: ['run'],
      })
    }, /cannot be marked as soft/)

    assert.throws(() => {
      graph.propose(MODEL, {
        kind: 'cordis-plugin',
        title: '缺 manifest 插件',
        summary: '不应允许',
        structuralTags: ['plugin'],
        sourceDomains: ['cli'],
        steps: ['run'],
      })
    }, /CapabilityManifest/)

    // 2. 合法硬资产提案
    const plugin = graph.propose(MODEL, {
      kind: 'cordis-plugin',
      title: 'DICOM 图像导出插件',
      summary: '安全解析实验切片',
      structuralTags: ['binary-export', 'imaging'],
      sourceDomains: ['microscopy'],
      steps: ['注册只读解析命令'],
      manifest: {
        capabilities: ['fs.read:workspace', 'fs.write:exports'],
        codeSha256: 'deadbeef1234',
        entryPoint: 'plugins/dicom/index.ts',
        sandboxTested: true,
      },
    })
    assert.equal(plugin.tier, 'hard')
    const gated = graph.recordGateReceipt(MODEL, { id: plugin.id, revision: plugin.revision }, PASSING_RECEIPT)

    // 硬资产禁止灰度自动采用，也禁止模型自签激活
    assert.throws(() => {
      graph.promoteToCanary(MODEL, { id: gated.id, revision: gated.revision })
    }, /FORBIDDEN|owner approval/i)
    assert.throws(() => {
      graph.approveAndActivate(MODEL, { id: gated.id, revision: gated.revision })
    }, /FORBIDDEN|owner approval/i)

    // 博士批准生效，必须落入 AuditLog
    const active = graph.approveAndActivate(OWNER, { id: gated.id, revision: gated.revision }, {
      basis: '沙箱对抗与双门禁全部通过',
    })
    assert.equal(active.phase, 'active')
    const events = audit.exportDoc().events
    const approvedEv = events.find((e) => e.kind === 'asset.hard-approved')
    assert.ok(approvedEv !== undefined, '硬资产批准必须写入 AuditLog')
    assert.equal((approvedEv.payload as { codeSha256: string }).codeSha256, 'deadbeef1234')

    // 一键回滚 + 链校验 + 投影重建一致性
    const rolledBack = graph.rollback(OWNER, { id: active.id, revision: active.revision }, '观察到额外内存抖动')
    assert.equal(rolledBack.phase, 'retired')
    assert.equal(rolledBack.retireReason, '观察到额外内存抖动')

    const chain = graph.verifyChain()
    assert.equal(chain.ok, true)
    const beforeRebuild = graph.get(active.id)!
    const replayed = graph.rebuildProjections()
    assert.ok(replayed >= 4)
    const afterRebuild = graph.get(active.id)!
    assert.deepEqual(afterRebuild, beforeRebuild)
  } finally {
    t.cleanup(graph, audit)
  }
})
