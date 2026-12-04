/**
 * L3 受管插件启动加载器（`src/runtime/boot/l3-plugins.ts`）：
 *
 * - 仅扫描 `MetaAssetGraph` 中 `kind === 'cordis-plugin' && phase === 'active'` 的已批准硬资产；
 * - 加载前二次校验 `manifest.json`、`computeL3PluginSha256` 哈希锁与 `scanL3PluginSource` 静态红线；
 * - 单插件损坏或被篡改仅跳过并告警，绝不阻断 PRTS 核心启动。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveWorkspacePath, type Authority } from '../../authority/index.ts'
import type { MetaAssetGraph } from '../../skills/meta-graph.ts'
import {
  computeL3PluginSha256,
  l3ManagedRoot,
  l3PluginDir,
  L3_TOOL_NAME_PREFIX,
  scanL3PluginSource,
  validateL3PluginManifest,
  type L3PluginApi,
  type L3ToolDefinition,
} from '../l3-plugin-contract.ts'
import { extractPluginIdFromEntryPoint } from '../l3-plugin-factory.ts'
import type { ToolRegistry } from '../task-tools.ts'

export interface ManagedL3PluginsResult {
  names: string[]
  loadedIds: string[]
  skipped: Array<{ id: string; reason: string }>
  dispose(): void
}

export async function loadManagedL3Plugins(
  tools: ToolRegistry,
  opts: {
    dataRoot: string
    workspace: string
    authority: Pick<Authority, 'protectedRootPaths'>
    metaAssets?: MetaAssetGraph
    onWarning?: (msg: string) => void
  },
): Promise<ManagedL3PluginsResult> {
  const names: string[] = []
  const loadedIds: string[] = []
  const skipped: Array<{ id: string; reason: string }> = []
  const offs: Array<() => void> = []

  if (opts.metaAssets === undefined) {
    return { names, loadedIds, skipped, dispose: () => {} }
  }

  const managedRoot = l3ManagedRoot(opts.dataRoot)
  const protectedRoots = [...opts.authority.protectedRootPaths(), opts.dataRoot]
  const api: L3PluginApi = {
    workspace: opts.workspace,
    resolveWorkspacePath: (relOrAbsPath: string) =>
      resolveWorkspacePath(relOrAbsPath, {
        workspace: opts.workspace,
        protectedRoots,
        paramName: 'path',
        label: 'L3插件路径',
      }),
  }

  const activePlugins = opts.metaAssets.list({ kind: 'cordis-plugin', phase: 'active' })
  for (const asset of activePlugins) {
    let pluginId = asset.id
    try {
      if (asset.tier !== 'hard' || asset.manifest === undefined) {
        throw new Error('missing hard CapabilityManifest')
      }
      if (!asset.manifest.sandboxTested) {
        throw new Error('sandboxTested must be true')
      }
      pluginId = extractPluginIdFromEntryPoint(asset.manifest.entryPoint)
      const dir = l3PluginDir(managedRoot, pluginId)
      const manifestRaw = readFileSync(join(dir, 'manifest.json'), 'utf8')
      const indexSource = readFileSync(join(dir, 'index.ts'), 'utf8')

      const mRes = validateL3PluginManifest(JSON.parse(manifestRaw))
      if (!mRes.ok) throw new Error(mRes.error)
      if (mRes.manifest.id !== pluginId) {
        throw new Error(`manifest.id '${mRes.manifest.id}' !== '${pluginId}'`)
      }

      const actualSha = computeL3PluginSha256(manifestRaw, indexSource)
      if (actualSha !== asset.manifest.codeSha256) {
        throw new Error(`sha256 mismatch (expected ${asset.manifest.codeSha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`)
      }

      const scan = scanL3PluginSource(indexSource, { isTest: false })
      if (!scan.ok) {
        throw new Error(`redline violation: ${scan.violations.join('; ')}`)
      }

      const modUrl = `${pathToFileURL(join(dir, 'index.ts')).href}?v=${actualSha.slice(0, 12)}`
      const mod = await import(modUrl) as { createPluginTool?: (a: L3PluginApi) => L3ToolDefinition }
      if (typeof mod.createPluginTool !== 'function') {
        throw new Error('plugin module must export createPluginTool(api)')
      }

      const def = mod.createPluginTool(api)
      if (!def || typeof def.name !== 'string' || !def.name.startsWith(L3_TOOL_NAME_PREFIX)) {
        throw new Error(`tool name must start with ${L3_TOOL_NAME_PREFIX}`)
      }
      if (def.name !== mRes.manifest.toolName) {
        throw new Error(`tool name '${def.name}' !== manifest.toolName '${mRes.manifest.toolName}'`)
      }

      const off = tools.register({
        name: def.name,
        description: def.description,
        parameters: def.parameters,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args: unknown, value: unknown) => [
            { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) },
          ],
        },
        execute: async (args: unknown) => def.execute((args ?? {}) as Record<string, unknown>),
      })
      offs.push(off)
      names.push(def.name)
      loadedIds.push(pluginId)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      skipped.push({ id: pluginId, reason })
      opts.onWarning?.(`L3 plugin '${pluginId}' skipped: ${reason}`)
    }
  }

  return {
    names,
    loadedIds,
    skipped,
    dispose: () => {
      for (const off of offs) {
        try { off() } catch { /* ignore */ }
      }
    },
  }
}
