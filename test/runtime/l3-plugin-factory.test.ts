/**
 * L3 硬能力插件工厂、静态红线扫描、沙箱单测与受管加载器回归（L3-1～L3-5）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AuditLog } from '../../src/audit/index.ts'
import { Authority } from '../../src/authority/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { loadManagedL3Plugins } from '../../src/runtime/boot/l3-plugins.ts'
import { l3ManagedRoot, l3PluginDir, scanL3PluginSource } from '../../src/runtime/l3-plugin-contract.ts'
import {
  approveL3PluginAsset,
  disableL3PluginAsset,
  runL3PluginFactory,
  type L3CodeGenerator,
} from '../../src/runtime/l3-plugin-factory.ts'
import type { ToolRegistry } from '../../src/runtime/task-tools.ts'
import { MetaAssetGraph } from '../../src/skills/index.ts'
import { makeTmp } from '../support/tmp.ts'

function makeMockTools(): ToolRegistry & { get(name: string): { execute(args: unknown): Promise<unknown> } | undefined } {
  const map = new Map<string, { execute(args: unknown): Promise<unknown> }>()
  return {
    register(def: { name: string; execute(args: unknown): Promise<unknown> }) {
      map.set(def.name, def)
      return () => { map.delete(def.name) }
    },
    get(name: string) { return map.get(name) },
  }
}

test('L3-1 scanL3PluginSource 硬拒高危模块/动态执行/越界导入，放行合规工作区工具', () => {
  const badChild = scanL3PluginSource(`import { exec } from 'node:child_process'\nexport function createPluginTool() {}`)
  assert.equal(badChild.ok, false)
  assert.ok(badChild.violations.some((v) => v.includes('node:child_process')))

  const badEval = scanL3PluginSource(`export function f() { return eval('1+1') }`)
  assert.equal(badEval.ok, false)
  assert.ok(badEval.violations.some((v) => v.includes('eval')))

  const badParent = scanL3PluginSource(`import { x } from '../../ledger/ledger.ts'`)
  assert.equal(badParent.ok, false)
  assert.ok(badParent.violations.some((v) => v.includes('parent directory')))

  const badEnv = scanL3PluginSource(`const k = process.env.DEEPSEEK_API_KEY`)
  assert.equal(badEnv.ok, false)
  assert.ok(badEnv.violations.some((v) => v.includes('process.env')))

  const good = scanL3PluginSource([
    "import { readFileSync } from 'node:fs'",
    'export function createPluginTool(api) {',
    '  return { name: "prts_ext_demo", description: "ok", parameters: {}, execute: (a) => readFileSync(api.resolveWorkspacePath(a.path), "utf8") }',
    '}',
  ].join('\n'))
  assert.equal(good.ok, true, `unexpected violations: ${good.violations.join(', ')}`)
})

function makeValidBundle(pluginId: string, toolName: string) {
  return {
    manifestJson: JSON.stringify({
      id: pluginId,
      name: 'Line Counter Ext',
      version: '1.0.0',
      description: '统计工作区文本文件行数',
      entryPoint: 'index.ts',
      toolName,
      capabilities: ['fs.read:workspace'],
    }, null, 2),
    indexTs: [
      "import { readFileSync } from 'node:fs'",
      'export function createPluginTool(api) {',
      '  return {',
      `    name: '${toolName}',`,
      "    description: '统计文本行数',",
      "    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },",
      '    execute: (args) => {',
      '      const abs = api.resolveWorkspacePath(String(args.path))',
      "      const lines = readFileSync(abs, 'utf8').split(/\\r?\\n/).length",
      '      return { path: abs, lines }',
      '    },',
      '  }',
      '}',
    ].join('\n'),
    indexTestTs: [
      "import { test } from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'",
      "import { tmpdir } from 'node:os'",
      "import { join } from 'node:path'",
      "import { createPluginTool } from './index.ts'",
      "test('counts lines', () => {",
      "  const dir = mkdtempSync(join(tmpdir(), 'l3-ext-'))",
      '  try {',
      "    writeFileSync(join(dir, 'a.txt'), 'x\\ny\\nz', 'utf8')",
      '    const tool = createPluginTool({ workspace: dir, resolveWorkspacePath: (p) => join(dir, p) })',
      "    const res = tool.execute({ path: 'a.txt' })",
      '    assert.equal(res.lines, 3)',
      '  } finally {',
      '    rmSync(dir, { recursive: true, force: true })',
      '  }',
      '})',
    ].join('\n'),
  }
}

test('L3-2 runL3PluginFactory 失败自动修 1 轮后通过沙箱单测，仅建 candidate 不激活也不拷入受管目录', async () => {
  const t = makeTmp('prts-l3-2-')
  const metaAssets = MetaAssetGraph.open(t.db('meta-assets.sqlite'))
  let calls = 0
  const generator: L3CodeGenerator = {
    model: 'mock-coder',
    async generateBundle() {
      calls += 1
      if (calls === 1) {
        // Attempt 1 fails static redline scan
        return {
          manifestJson: makeValidBundle('line-counter', 'prts_ext_line_counter').manifestJson,
          indexTs: "import { execSync } from 'node:child_process'\nexport function createPluginTool() { return execSync('echo 1') }",
          indexTestTs: "import { test } from 'node:test'\ntest('noop', () => {})",
        }
      }
      return makeValidBundle('line-counter', 'prts_ext_line_counter')
    },
  }

  try {
    const res = await runL3PluginFactory({
      dataRoot: t.dir,
      metaAssets,
      generator,
      request: {
        pluginId: 'line-counter',
        title: '行数统计插件',
        specification: '统计工作区文件行数',
      },
    })
    assert.equal(res.ok, true, res.ok ? '' : `factory failed: ${res.error}`)
    if (res.ok) {
      assert.equal(res.repairRoundsUsed, 1)
      assert.equal(res.asset.kind, 'cordis-plugin')
      assert.equal(res.asset.tier, 'hard')
      assert.equal(res.asset.phase, 'candidate')
      assert.equal(res.asset.manifest?.sandboxTested, true)
      assert.equal(existsSync(join(res.stagingDir, 'index.ts')), true)
      assert.equal(existsSync(l3PluginDir(l3ManagedRoot(t.dir), 'line-counter')), false, '未批准绝不拷入受管目录')
    }
  } finally {
    t.cleanup(metaAssets)
  }
})

test('L3-3/4/5 未批准不加载 → 批准落盘写 AuditLog 并挂载执行 → 篡改拒载 → 禁用移除', async () => {
  const t = makeTmp('prts-l3-3-')
  const core = t.db('core.sqlite')
  initCoreDb(core)
  const audit = AuditLog.open(core)
  const metaAssets = MetaAssetGraph.open(t.db('meta-assets.sqlite'), { auditLog: audit })
  const dataDir = join(t.dir, 'data')
  const wsDir = join(t.dir, 'ws')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(wsDir, { recursive: true })
  writeFileSync(join(wsDir, 'sample.txt'), 'a\nb\nc\nd', 'utf8')
  const authority = Authority.open(core, { workspaceRoots: [wsDir], protectedRoots: [dataDir] })

  try {
    const generator: L3CodeGenerator = {
      model: 'mock-coder',
      async generateBundle() {
        return makeValidBundle('line-counter', 'prts_ext_line_counter')
      },
    }
    const res = await runL3PluginFactory({
      dataRoot: dataDir,
      metaAssets,
      generator,
      request: { pluginId: 'line-counter', title: '行数统计插件', specification: '统计行数' },
    })
    assert.equal(res.ok, true, res.ok ? '' : `factory failed: ${res.error}`)
    if (!res.ok) return

    // L3-3a: candidate 绝不挂载
    const toolsBefore = makeMockTools()
    const loadBefore = await loadManagedL3Plugins(toolsBefore, {
      dataRoot: dataDir, workspace: wsDir, authority, metaAssets,
    })
    assert.deepEqual(loadBefore.names, [])
    loadBefore.dispose()

    // L3-3b: 博士批准落盘 + 写 AuditLog + 挂载执行
    const approved = approveL3PluginAsset({
      dataRoot: dataDir,
      metaAssets,
      assetId: res.asset.id,
      expectedRevision: res.asset.revision,
    })
    assert.equal(approved.asset.phase, 'active')
    assert.ok(audit.exportDoc().events.some((e) => e.kind === 'asset.hard-approved'))

    const toolsAfter = makeMockTools()
    const warnings: string[] = []
    const loadAfter = await loadManagedL3Plugins(toolsAfter, {
      dataRoot: dataDir, workspace: wsDir, authority, metaAssets, onWarning: (m) => warnings.push(m),
    })
    assert.deepEqual(loadAfter.names, ['prts_ext_line_counter'])
    assert.deepEqual(warnings, [])
    const execOut = await toolsAfter.get('prts_ext_line_counter')!.execute({ path: 'sample.txt' }) as { lines: number }
    assert.equal(execOut.lines, 4)
    loadAfter.dispose()

    // L3-4: 篡改受管目录源码 → 启动时哈希校验拦截并跳过，不崩核心
    const managedIndex = join(approved.managedDir, 'index.ts')
    writeFileSync(managedIndex, `${readFileSync(managedIndex, 'utf8')}\n// tampered`, 'utf8')
    const toolsTampered = makeMockTools()
    const tamperWarnings: string[] = []
    const loadTampered = await loadManagedL3Plugins(toolsTampered, {
      dataRoot: dataDir, workspace: wsDir, authority, metaAssets, onWarning: (m) => tamperWarnings.push(m),
    })
    assert.deepEqual(loadTampered.names, [])
    assert.equal(loadTampered.skipped.length, 1)
    assert.ok(tamperWarnings[0]!.includes('sha256 mismatch'))
    loadTampered.dispose()

    // L3-5: 禁用退役并移除受管目录
    const disabled = disableL3PluginAsset({
      dataRoot: dataDir,
      metaAssets,
      assetId: approved.asset.id,
      expectedRevision: approved.asset.revision,
    })
    assert.equal(disabled.asset.phase, 'retired')
    assert.equal(existsSync(approved.managedDir), false)
  } finally {
    t.cleanup(authority, metaAssets, audit)
  }
})
