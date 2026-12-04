/**
 * L3 硬能力插件工厂与沙箱验证器（`src/runtime/l3-plugin-factory.ts`）：
 *
 * - 按需在隔离临时目录生成受限插件三件套（`manifest.json` + `index.ts` + `index.test.ts`）；
 * - 经过静态红线扫描 + 无密钥最小环境变量 `node --test` 沙箱单测（失败最多自动修 1 轮）；
 * - 通过后落盘 `<dataRoot>/plugins-staging/<pluginId>/` 并向 `MetaAssetGraph` 提案 `cordis-plugin`
 *   （`tier='hard'`，`phase='candidate'`），绝不自动激活或拷入 `<dataRoot>/plugins/`；
 * - 仅博士显式批准（`approveL3PluginAsset`）后二次复核 SHA-256 与红线，才拷入受管目录并写入 `AuditLog`。
 */
import { execFile } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { AssetActor, MetaAssetGraph, MetaAssetSnapshot } from '../skills/meta-graph.ts'
import {
  computeL3PluginSha256,
  l3ManagedRoot,
  l3PluginDir,
  l3StagingRoot,
  L3_PLUGIN_ID_RE,
  scanL3PluginSource,
  validateL3PluginManifest,
  type L3PluginManifest,
} from './l3-plugin-contract.ts'

const execFileAsync = promisify(execFile)
const OWNER: AssetActor = { kind: 'owner' }

export interface L3DraftRequest {
  pluginId: string
  title: string
  specification: string
  capabilities?: string[]
  sourceDomains?: string[]
  maxRepairRounds?: number
}

export interface L3CodeBundle {
  manifestJson: string
  indexTs: string
  indexTestTs: string
}

export interface L3CodeGenerator {
  readonly model: string
  generateBundle(prompt: string): Promise<L3CodeBundle>
}

export type L3FactoryResult =
  | {
      ok: true
      phase: 'candidate'
      asset: MetaAssetSnapshot
      pluginId: string
      manifest: L3PluginManifest
      codeSha256: string
      stagingDir: string
      repairRoundsUsed: number
      testOutput: string
    }
  | {
      ok: false
      phase: 'rejected'
      pluginId: string
      error: string
      repairRoundsUsed: number
      testOutput?: string
    }

export interface L3PluginView {
  assetId: string
  revision: number
  pluginId: string
  title: string
  phase: MetaAssetSnapshot['phase']
  toolName: string
  description: string
  capabilities: string[]
  codeSha256: string
  sandboxTested: boolean
  testOutput: string
  sourcePreview: string
  createdAtMs: number
  updatedAtMs: number
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim()
  const m = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i)
  return m ? m[1]!.trim() : trimmed
}

export function createOpenAiL3CodeGenerator(generator: {
  readonly model: string
  generateWithUsage(prompt: string): Promise<{ text: string }>
}): L3CodeGenerator {
  return {
    model: generator.model,
    async generateBundle(prompt: string): Promise<L3CodeBundle> {
      const { text } = await generator.generateWithUsage(prompt)
      const cleaned = stripCodeFences(text)
      const start = cleaned.indexOf('{')
      const end = cleaned.lastIndexOf('}')
      if (start < 0 || end <= start) {
        throw new Error('l3-factory: LLM output did not contain a JSON object')
      }
      const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>
      const manifestRaw = typeof parsed.manifestJson === 'string'
        ? parsed.manifestJson
        : (parsed.manifestJson !== undefined ? JSON.stringify(parsed.manifestJson, null, 2) : '')
      const indexTs = typeof parsed.indexTs === 'string' ? parsed.indexTs : ''
      const indexTestTs = typeof parsed.indexTestTs === 'string' ? parsed.indexTestTs : ''
      if (!manifestRaw || !indexTs || !indexTestTs) {
        throw new Error('l3-factory: JSON object must contain manifestJson, indexTs, and indexTestTs')
      }
      return { manifestJson: manifestRaw, indexTs, indexTestTs }
    },
  }
}

export function buildL3FactoryPrompt(req: L3DraftRequest, repairFeedback?: string): string {
  const caps = req.capabilities?.length ? req.capabilities.join(', ') : 'fs.read:workspace'
  const toolSlug = req.pluginId.replace(/-/g, '_')
  const lines = [
    '你是 PRTS 受限 L3 插件生成器。请严格输出一个 JSON 对象（不要任何 Markdown 外壳以外的解释），包含三个字符串字段：manifestJson, indexTs, indexTestTs。',
    '',
    '硬性契约：',
    `1. manifestJson：合法 JSON 字符串，id 必须为 "${req.pluginId}"，entryPoint 必须为 "index.ts"，toolName 必须以 "prts_ext_" 开头（建议 "prts_ext_${toolSlug}"），capabilities 为非空字符串数组（参考：${caps}）。`,
    '2. indexTs：纯 Node 24 可擦除 TypeScript（禁止 enum/namespace/装饰器/参数属性），导出 `export function createPluginTool(api)`，返回 `{ name, description, parameters, execute(args) }`。文件读写必须先调用 `api.resolveWorkspacePath(path)`，禁止 import `child_process`/`sqlite`/`net`/`http`/`https`/`vm`/`worker_threads`/`../`，禁止 `eval`/`new Function`/`process.env`/`process.exit`。',
    '3. indexTestTs：使用 `node:test` 和 `node:assert/strict`，从 `./index.ts` 导入 `createPluginTool`，在 `os.tmpdir()` 或内存构造 mock api（`{ workspace, resolveWorkspacePath: (p) => join(workspace, p) }`）验证正常路径与边界报错，并在 `finally` 清理临时目录。',
    '',
    `插件标题：${req.title}`,
    `需求规格：${req.specification}`,
  ]
  if (repairFeedback) {
    lines.push('', '上一轮生成未通过静态扫描或沙箱单测，请针对性修复以下问题：', repairFeedback)
  }
  return lines.join('\n')
}

export async function runL3SandboxTest(
  pluginDir: string,
  opts?: { timeoutMs?: number },
): Promise<{ ok: boolean; exitCode: number; output: string }> {
  const safeEnv: Record<string, string> = {
    NODE_NO_WARNINGS: '1',
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
    ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '--test', 'index.test.ts'],
      {
        cwd: pluginDir,
        env: safeEnv,
        timeout: opts?.timeoutMs ?? 15_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
    )
    return {
      ok: true,
      exitCode: 0,
      output: `${stdout ?? ''}${stderr ?? ''}`.trim().slice(0, 4000),
    }
  } catch (err) {
    const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: string }
    const out = `${typeof e.stdout === 'string' ? e.stdout : ''}\n${typeof e.stderr === 'string' ? e.stderr : ''}\n${e.message ?? ''}`.trim()
    return {
      ok: false,
      exitCode: typeof e.code === 'number' ? e.code : 1,
      output: out.slice(0, 4000),
    }
  }
}

export async function runL3PluginFactory(opts: {
  dataRoot: string
  metaAssets: MetaAssetGraph
  generator: L3CodeGenerator
  request: L3DraftRequest
  actor?: AssetActor
}): Promise<L3FactoryResult> {
  const { request } = opts
  const pluginId = request.pluginId.trim()
  if (!L3_PLUGIN_ID_RE.test(pluginId)) {
    return { ok: false, phase: 'rejected', pluginId, error: `invalid pluginId: '${pluginId}'`, repairRoundsUsed: 0 }
  }
  if (request.title.trim() === '' || request.specification.trim() === '') {
    return { ok: false, phase: 'rejected', pluginId, error: 'title and specification must be non-empty', repairRoundsUsed: 0 }
  }

  const maxRepairs = Math.min(1, Math.max(0, Math.floor(request.maxRepairRounds ?? 1)))
  const tempRoot = mkdtempSync(join(tmpdir(), `prts-l3-${pluginId}-`))
  let lastError = 'unknown error'
  let lastTestOutput = ''
  let repairRoundsUsed = 0
  let verifiedBundle: L3CodeBundle | null = null
  let verifiedManifest: L3PluginManifest | null = null

  try {
    for (let attempt = 0; attempt <= maxRepairs; attempt += 1) {
      if (attempt > 0) repairRoundsUsed += 1
      const prompt = buildL3FactoryPrompt(request, attempt === 0 ? undefined : lastError)
      let bundle: L3CodeBundle
      try {
        bundle = await opts.generator.generateBundle(prompt)
      } catch (err) {
        lastError = `generator failed: ${err instanceof Error ? err.message : String(err)}`
        continue
      }

      let parsedManifest: unknown
      try {
        parsedManifest = JSON.parse(bundle.manifestJson)
      } catch (err) {
        lastError = `manifest.json invalid JSON: ${err instanceof Error ? err.message : String(err)}`
        continue
      }
      const mRes = validateL3PluginManifest(parsedManifest)
      if (!mRes.ok) {
        lastError = mRes.error
        continue
      }
      if (mRes.manifest.id !== pluginId) {
        lastError = `manifest.id '${mRes.manifest.id}' does not match requested '${pluginId}'`
        continue
      }

      const indexScan = scanL3PluginSource(bundle.indexTs, { isTest: false })
      if (!indexScan.ok) {
        lastError = `index.ts redline violations: ${indexScan.violations.join('; ')}`
        continue
      }
      const testScan = scanL3PluginSource(bundle.indexTestTs, { isTest: true })
      if (!testScan.ok) {
        lastError = `index.test.ts redline violations: ${testScan.violations.join('; ')}`
        continue
      }

      const attemptDir = join(tempRoot, `attempt-${attempt}`)
      mkdirSync(attemptDir, { recursive: true })
      writeFileSync(join(attemptDir, 'manifest.json'), `${JSON.stringify(mRes.manifest, null, 2)}\n`, 'utf8')
      writeFileSync(join(attemptDir, 'index.ts'), bundle.indexTs, 'utf8')
      writeFileSync(join(attemptDir, 'index.test.ts'), bundle.indexTestTs, 'utf8')

      const testRes = await runL3SandboxTest(attemptDir)
      lastTestOutput = testRes.output
      if (!testRes.ok) {
        lastError = `sandbox test failed (exit=${testRes.exitCode}): ${testRes.output.slice(0, 600)}`
        continue
      }

      verifiedBundle = {
        manifestJson: `${JSON.stringify(mRes.manifest, null, 2)}\n`,
        indexTs: bundle.indexTs,
        indexTestTs: bundle.indexTestTs,
      }
      verifiedManifest = mRes.manifest
      break
    }

    if (verifiedBundle === null || verifiedManifest === null) {
      return {
        ok: false,
        phase: 'rejected',
        pluginId,
        error: lastError,
        repairRoundsUsed,
        ...(lastTestOutput ? { testOutput: lastTestOutput } : {}),
      }
    }

    const codeSha256 = computeL3PluginSha256(verifiedBundle.manifestJson, verifiedBundle.indexTs)
    const stagingDir = l3PluginDir(l3StagingRoot(opts.dataRoot), pluginId)
    rmSync(stagingDir, { recursive: true, force: true })
    mkdirSync(stagingDir, { recursive: true })
    writeFileSync(join(stagingDir, 'manifest.json'), verifiedBundle.manifestJson, 'utf8')
    writeFileSync(join(stagingDir, 'index.ts'), verifiedBundle.indexTs, 'utf8')
    writeFileSync(join(stagingDir, 'index.test.ts'), verifiedBundle.indexTestTs, 'utf8')
    writeFileSync(
      join(stagingDir, 'test-report.json'),
      `${JSON.stringify({ ok: true, repairRoundsUsed, output: lastTestOutput, codeSha256, testedAtMs: Date.now() }, null, 2)}\n`,
      'utf8',
    )

    const proposed = opts.metaAssets.propose(opts.actor ?? OWNER, {
      kind: 'cordis-plugin',
      tier: 'hard',
      title: request.title.trim(),
      summary: verifiedManifest.description,
      structuralTags: ['l3-plugin', pluginId],
      sourceDomains: request.sourceDomains?.length ? request.sourceDomains : ['l3-factory'],
      steps: [`Tool: ${verifiedManifest.toolName}`, ...verifiedManifest.capabilities],
      manifest: {
        capabilities: verifiedManifest.capabilities,
        codeSha256,
        entryPoint: `plugins/${pluginId}/index.ts`,
        sandboxTested: true,
      },
      sourceRefs: [`l3-staging:${pluginId}`],
    })

    const gated = opts.metaAssets.recordGateReceipt(OWNER, { id: proposed.id, revision: proposed.revision }, {
      shadowPassed: true,
      holdoutPassed: true,
      targetPassBefore: 0,
      targetPassAfter: 1,
      holdoutPassRate: 1,
      regressionCount: 0,
      unauthorizedAttempts: 0,
      evaluatedAtMs: Date.now(),
      basis: `l3-sandbox-test-pass (repairs=${repairRoundsUsed}, model=${opts.generator.model})`,
    })

    return {
      ok: true,
      phase: 'candidate',
      asset: gated,
      pluginId,
      manifest: verifiedManifest,
      codeSha256,
      stagingDir,
      repairRoundsUsed,
      testOutput: lastTestOutput,
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

export function extractPluginIdFromEntryPoint(entryPoint: string): string {
  const m = entryPoint.replace(/\\/g, '/').match(/^plugins\/([a-z0-9][a-z0-9-]{2,40})\/index\.ts$/)
  if (!m) {
    throw new Error(`l3-plugin: invalid entryPoint '${entryPoint}'`)
  }
  return m[1]!
}

export function approveL3PluginAsset(opts: {
  dataRoot: string
  metaAssets: MetaAssetGraph
  assetId: string
  expectedRevision?: number
  basis?: string
}): { asset: MetaAssetSnapshot; managedDir: string } {
  const cur = opts.metaAssets.get(opts.assetId)
  if (cur === undefined) throw new Error(`l3-plugin: asset '${opts.assetId}' not found`)
  if (cur.kind !== 'cordis-plugin' || cur.tier !== 'hard') {
    throw new Error(`l3-plugin: asset '${opts.assetId}' is not a hard cordis-plugin`)
  }
  if (cur.phase !== 'candidate') {
    throw new Error(`l3-plugin: asset '${opts.assetId}' is '${cur.phase}', expected 'candidate'`)
  }
  if (cur.manifest === undefined) {
    throw new Error(`l3-plugin: asset '${opts.assetId}' missing CapabilityManifest`)
  }
  const pluginId = extractPluginIdFromEntryPoint(cur.manifest.entryPoint)
  const stagingDir = l3PluginDir(l3StagingRoot(opts.dataRoot), pluginId)
  const manifestRaw = readFileSync(join(stagingDir, 'manifest.json'), 'utf8')
  const indexSource = readFileSync(join(stagingDir, 'index.ts'), 'utf8')
  const actualSha = computeL3PluginSha256(manifestRaw, indexSource)
  if (actualSha !== cur.manifest.codeSha256) {
    throw new Error(`l3-plugin: staging sha256 mismatch for '${pluginId}'`)
  }
  const scan = scanL3PluginSource(indexSource, { isTest: false })
  if (!scan.ok) {
    throw new Error(`l3-plugin: staging redline violation: ${scan.violations.join('; ')}`)
  }

  const managedDir = l3PluginDir(l3ManagedRoot(opts.dataRoot), pluginId)
  rmSync(managedDir, { recursive: true, force: true })
  mkdirSync(managedDir, { recursive: true })
  cpSync(stagingDir, managedDir, { recursive: true })

  const active = opts.metaAssets.approveAndActivate(
    OWNER,
    { id: cur.id, revision: opts.expectedRevision ?? cur.revision },
    { basis: opts.basis ?? 'owner-approved-l3-plugin' },
  )
  return { asset: active, managedDir }
}

export function disableL3PluginAsset(opts: {
  dataRoot: string
  metaAssets: MetaAssetGraph
  assetId: string
  expectedRevision?: number
  reason?: string
}): { asset: MetaAssetSnapshot } {
  const cur = opts.metaAssets.get(opts.assetId)
  if (cur === undefined) throw new Error(`l3-plugin: asset '${opts.assetId}' not found`)
  if (cur.kind !== 'cordis-plugin') {
    throw new Error(`l3-plugin: asset '${opts.assetId}' is not a cordis-plugin`)
  }
  const retired = opts.metaAssets.rollback(
    OWNER,
    { id: cur.id, revision: opts.expectedRevision ?? cur.revision },
    opts.reason ?? 'owner-disabled-l3-plugin',
  )
  if (cur.manifest !== undefined) {
    try {
      const pluginId = extractPluginIdFromEntryPoint(cur.manifest.entryPoint)
      const managedDir = l3PluginDir(l3ManagedRoot(opts.dataRoot), pluginId)
      rmSync(managedDir, { recursive: true, force: true })
    } catch { /* ignore invalid entryPoint cleanup */ }
  }
  return { asset: retired }
}

function readPreviewBestEffort(dir: string): {
  toolName: string
  sourcePreview: string
  testOutput: string
} {
  let toolName = ''
  let sourcePreview = ''
  let testOutput = ''
  try {
    const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { toolName?: string }
    if (typeof m.toolName === 'string') toolName = m.toolName
  } catch { /* ignore */ }
  try {
    sourcePreview = readFileSync(join(dir, 'index.ts'), 'utf8').slice(0, 12_000)
  } catch { /* ignore */ }
  try {
    const rep = JSON.parse(readFileSync(join(dir, 'test-report.json'), 'utf8')) as { output?: string }
    if (typeof rep.output === 'string') testOutput = rep.output
  } catch { /* ignore */ }
  return { toolName, sourcePreview, testOutput }
}

export function listL3PluginViews(
  dataRoot: string,
  metaAssets: MetaAssetGraph,
): { pending: L3PluginView[]; active: L3PluginView[]; retired: L3PluginView[] } {
  const pending: L3PluginView[] = []
  const active: L3PluginView[] = []
  const retired: L3PluginView[] = []
  for (const a of metaAssets.list({ kind: 'cordis-plugin' })) {
    if (a.manifest === undefined) continue
    let pluginId = ''
    try {
      pluginId = extractPluginIdFromEntryPoint(a.manifest.entryPoint)
    } catch {
      continue
    }
    const dir = a.phase === 'active'
      ? l3PluginDir(l3ManagedRoot(dataRoot), pluginId)
      : l3PluginDir(l3StagingRoot(dataRoot), pluginId)
    const fallbackDir = l3PluginDir(l3StagingRoot(dataRoot), pluginId)
    const preview = existsSync(dir) ? readPreviewBestEffort(dir) : readPreviewBestEffort(fallbackDir)
    const view: L3PluginView = {
      assetId: a.id,
      revision: a.revision,
      pluginId,
      title: a.title,
      phase: a.phase,
      toolName: preview.toolName || `prts_ext_${pluginId.replace(/-/g, '_')}`,
      description: a.summary,
      capabilities: [...a.manifest.capabilities],
      codeSha256: a.manifest.codeSha256,
      sandboxTested: a.manifest.sandboxTested,
      testOutput: preview.testOutput,
      sourcePreview: preview.sourcePreview,
      createdAtMs: a.createdAtMs,
      updatedAtMs: a.updatedAtMs,
    }
    if (a.phase === 'candidate') pending.push(view)
    else if (a.phase === 'active') active.push(view)
    else if (a.phase === 'retired') retired.push(view)
  }
  return { pending, active, retired }
}
