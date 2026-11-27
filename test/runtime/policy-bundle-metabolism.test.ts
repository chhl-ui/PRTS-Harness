/**
 * Phase 3 · PolicyBundle (worker-blueprint) 运行时归因、owner/mutate asset.sweep 与 evolve import-asset TDD 测试。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { initCoreDb } from '../../src/core/init.ts'
import { AuditLog } from '../../src/audit/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { attachMetaAssetInjection } from '../../src/runtime/meta-asset-inject.ts'
import { createOwnerMutate } from '../../src/runtime/owner-mutate.ts'
import { buildPolicyBundleProposal, MetaAssetGraph } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function seedCanaryPolicy(dataDir: string) {
  initCoreDb(join(dataDir, 'core.sqlite'))
  const audit = AuditLog.open(join(dataDir, 'core.sqlite'))
  const graph = MetaAssetGraph.open(join(dataDir, 'meta-assets.sqlite'), { auditLog: audit })
  const { proposal } = buildPolicyBundleProposal(
    {
      version: 2,
      workbenchMaxEntries: 6,
      localThinkingBudget: { explore: 768, verify: 384, closing: 384 },
    },
    {
      title: 'L2 科研深探测试策略',
      summary: '用于验证 PolicyBundle 金丝雀记账与晋升',
      sourceDomains: ['pilot-research'],
      canaryWindowRuns: 3,
    },
  )
  let asset = graph.propose(OWNER, proposal)
  asset = graph.recordGateReceipt(OWNER, { id: asset.id, revision: asset.revision }, {
    shadowPassed: true,
    holdoutPassed: true,
    targetPassBefore: 0.25,
    targetPassAfter: 0.75,
    holdoutPassRate: 0.75,
    regressionCount: 0,
    unauthorizedAttempts: 0,
    paretoPassed: true,
    basis: 'test-dual-gate-pass',
    evaluatedAtMs: Date.now(),
  })
  asset = graph.promoteToCanary(OWNER, { id: asset.id, revision: asset.revision })
  return { audit, graph, asset }
}

test('T6: activePolicyAssetId 在 recordTaskOutcome 中按 task 去重累计成功/失败次数', () => {
  const t = makeTmp('prts-policy-outcome-')
  mkdirSync(t.dir, { recursive: true })
  const { audit, graph, asset } = seedCanaryPolicy(t.dir)
  try {
    const hookCtx = { on: () => () => {} }
    const inj = attachMetaAssetInjection(hookCtx, {
      graph,
      activePolicyAssetId: asset.id,
    })

    // 同任务重复调用只记一次
    const first = inj.recordTaskOutcome('t-1', true, 's-1')
    const dup = inj.recordTaskOutcome('t-1', true, 's-1')
    assert.deepEqual(first, [asset.id])
    assert.deepEqual(dup, [])

    inj.recordTaskOutcome('t-2', true, 's-1')
    inj.recordTaskOutcome('t-3', false, 's-1')

    const updated = graph.get(asset.id)!
    assert.equal(updated.effectiveUses, 3)
    assert.equal(updated.successUses, 2)
    assert.equal(updated.failureUses, 1)
    inj.dispose()
  } finally {
    graph.close()
    audit.close()
    t.cleanup()
  }
})

test('T7: owner/mutate task.accept/reject 归因 activePolicyAssetId 且 asset.sweep(dryRun/real) 晋升 active', async () => {
  const t = makeTmp('prts-owner-sweep-')
  mkdirSync(t.dir, { recursive: true })
  const { audit, graph, asset } = seedCanaryPolicy(t.dir)
  const ledger = Ledger.open(join(t.dir, 'core.sqlite'))
  const patches: Array<{ domain: string; op: string; receipt: string }> = []
  const receipts: string[] = []
  const inj = attachMetaAssetInjection({ on: () => () => {} }, { graph, activePolicyAssetId: asset.id })

  try {
    const mutate = createOwnerMutate({
      ledger,
      metaAssets: graph,
      metaAssetInjection: inj,
      currentSessionId: () => 'owner-s1',
      onPatch: (p) => patches.push({ domain: p.domain, op: p.op, receipt: p.receipt }),
      onReceipt: (_sid, r) => receipts.push(r),
    })

    // 用 3 次 task.accept（+1 次验证中直接 task.reject 不先做 3 次）累计满 canaryWindowRuns=3
    const makeVerifyingTask = (idx: number) => {
      let s = ledger.create(OWNER, { title: `T-${idx}`, objective: 'obj', acceptance: { kind: 'owner-confirm' } })
      s = ledger.activate(OWNER, { id: s.id, revision: s.revision })
      s = ledger.claimDone(OWNER, { id: s.id, revision: s.revision })
      return s
    }

    for (let i = 1; i <= 3; i += 1) {
      const vt = makeVerifyingTask(i)
      const res = await mutate({ type: 'owner/mutate', id: `acc-${i}`, op: 'task.accept', args: { taskId: vt.id } })
      assert.equal(res.ok, true)
    }
    const rejectTask = makeVerifyingTask(4)
    const rejRes = await mutate({
      type: 'owner/mutate',
      id: 'rej-4',
      op: 'task.reject',
      args: { taskId: rejectTask.id, reason: 'check fail attribution' },
    })
    assert.equal(rejRes.ok, true)

    const mid = graph.get(asset.id)!
    assert.equal(mid.effectiveUses, 4)
    assert.equal(mid.successUses, 3)
    assert.equal(mid.failureUses, 1)
    assert.equal(mid.phase, 'canary')

    // dryRun 不改变阶段
    const dry = await mutate({ type: 'owner/mutate', id: 'sw-dry', op: 'asset.sweep', args: { dryRun: true } })
    assert.equal(dry.ok, true)
    assert.equal(graph.get(asset.id)!.phase, 'canary')

    // 真实 sweep：3/4 = 75% >= 门槛且 <= 6 窗口 -> 晋升 active（注意 evaluateAssetMetabolism 若需 0 失败则验证 exact behavior）
    const real = await mutate({ type: 'owner/mutate', id: 'sw-real', op: 'asset.sweep', args: { dryRun: false } })
    assert.equal(real.ok, true)
    assert.equal(graph.get(asset.id)!.phase, 'active')
    assert.ok(patches.some((p) => p.domain === 'skills' && p.op === 'asset.sweep'))
    assert.ok(receipts.length >= 1)
  } finally {
    inj.dispose()
    graph.close()
    audit.close()
    ledger.close()
    t.cleanup()
  }
})

test('T8: prts evolve import-asset 安全导入 canary、幂等去重、篡改链 fail-closed 与受保护路径护栏', () => {
  const t = makeTmp('prts-evolve-import-')
  const srcDir = join(t.dir, 'src')
  const dstDir = join(t.dir, 'dst')
  mkdirSync(srcDir, { recursive: true })
  mkdirSync(dstDir, { recursive: true })
  const { audit, graph, asset } = seedCanaryPolicy(srcDir)
  graph.close()
  audit.close()

  try {
    const runCli = (args: string[]) => spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', 'src/cli/prts.ts', 'evolve', ...args],
      { cwd: 'C:/prts-system', encoding: 'utf8', timeout: 20_000 },
    )

    // 1) 正常导入到 dstDir --as-canary
    const imp = runCli([
      'import-asset',
      '--data-root', dstDir,
      '--from-db', join(srcDir, 'meta-assets.sqlite'),
      '--asset', asset.id,
      '--as-canary',
      '--json',
    ])
    assert.equal(imp.status, 0, `import-asset failed: ${imp.stderr}\n${imp.stdout}`)
    const parsedImp = JSON.parse(imp.stdout) as { skipped?: boolean; phase?: string; assetId?: string }
    assert.equal(parsedImp.skipped, false)
    assert.equal(parsedImp.phase, 'canary')
    assert.ok(typeof parsedImp.assetId === 'string' && parsedImp.assetId !== '')

    const dstGraph = MetaAssetGraph.open(join(dstDir, 'meta-assets.sqlite'))
    try {
      assert.equal(dstGraph.verifyChain().ok, true)
      const list = dstGraph.list()
      assert.equal(list.length, 1)
      assert.equal(list[0]?.phase, 'canary')
      assert.equal(list[0]?.canaryWindowRuns, 3)
    } finally {
      dstGraph.close()
    }

    // 2) 重复导入幂等跳过，不建第二条重复资产
    const imp2 = runCli([
      'import-asset',
      '--data-root', dstDir,
      '--from-db', join(srcDir, 'meta-assets.sqlite'),
      '--asset', asset.id,
      '--as-canary',
      '--json',
    ])
    assert.equal(imp2.status, 0)
    const parsedImp2 = JSON.parse(imp2.stdout) as { skipped?: boolean }
    assert.equal(parsedImp2.skipped, true)

    // 3) status 对空临时目录只读检查不创建核心库文件
    const roDir = join(t.dir, 'readonly-empty')
    mkdirSync(roDir, { recursive: true })
    const roStatus = runCli(['status', '--data-root', roDir, '--json'])
    assert.equal(roStatus.status, 0, roStatus.stderr)
    assert.equal(existsSync(join(roDir, 'core.sqlite')), false, 'status 不得在目标目录新建 core.sqlite')

    // 4) 未传 --allow-protected 时拒绝 C:\prts-data；diagnose 即便传 --allow-protected 也必须拒绝
    const protNoFlag = runCli(['status', '--data-root', 'C:\\prts-data'])
    assert.notEqual(protNoFlag.status, 0)
    assert.match(protNoFlag.stderr, /refusing to use protected path/)

    const diagProt = runCli(['diagnose', '--data-root', 'C:\\prts-data', '--allow-protected'])
    assert.notEqual(diagProt.status, 0)
    assert.match(diagProt.stderr, /refusing to use protected path/)

    // 5) 篡改源库哈希链时 import-asset 必须 fail-closed
    const tamperedDir = join(t.dir, 'tampered')
    mkdirSync(tamperedDir, { recursive: true })
    const { audit: tAudit, graph: tGraph, asset: tAsset } = seedCanaryPolicy(tamperedDir)
    tGraph.close()
    tAudit.close()
    const rawDb = new DatabaseSync(join(tamperedDir, 'meta-assets.sqlite'))
    rawDb.exec("UPDATE meta_asset_events SET payload_json = '{\"tampered\":true}' WHERE seq = 1")
    rawDb.close()
    const failImp = runCli([
      'import-asset',
      '--data-root', dstDir,
      '--from-db', join(tamperedDir, 'meta-assets.sqlite'),
      '--asset', tAsset.id,
      '--as-canary',
    ])
    assert.notEqual(failImp.status, 0)
  } finally {
    t.cleanup()
  }
})
