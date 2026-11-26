/**
 * 自有工具路径入参域收敛（AGENTS.md「两类边界：授权判定 ≠ 输入域校验」）。
 *
 * 背景：`classify`（src/authority/classify.ts）对未登记的工具名走 default 返回 `tool:<name>`，
 * 而 start.ts 的 guard 与 pre-execute 只过滤 `fs.*` / `net:` 前缀。任何带文件路径参数但不叫
 * `read`/`write`/`edit` 的 `prts_*` 工具都不经 K2a guard，必须由工具自身调用
 * `resolveWorkspacePath` 做「工作区包含 + protectedRoots 排除」双重硬判。
 *
 * 本文件同时守住两件事：
 * 1. `resolveWorkspacePath` 对相对路径、越界路径、受保护子目录、符号链接逃逸的判定；
 * 2. 全仓 30 个 `prts_*` 工具的 schema 扫描：凡带路径语义的参数名（path/file/dir/root/folder）
 *    必须在已审计白名单内，且对应实现文件必须调用 `resolveWorkspacePath`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveWorkspacePath } from '../../src/authority/index.ts'
import { createTaskTools, type StepAllocator } from '../../src/runtime/task-tools.ts'
import { createSkillTools } from '../../src/runtime/skill-tools.ts'
import { createMemoryTools } from '../../src/runtime/memory-tools.ts'
import { createSessionTools } from '../../src/runtime/session-tools.ts'
import { createIntentTools } from '../../src/runtime/intent-tools.ts'
import { createWebTools } from '../../src/runtime/web-tools.ts'
import { createSubtaskTool } from '../../src/runtime/subtask.ts'
import { createArtifactTools } from '../../src/runtime/artifact-tools.ts'
import { createDocInspectTool } from '../../src/runtime/doc-inspect-tool.ts'
import { makeTmp } from '../support/tmp.ts'

/** 已审计并接入 resolveWorkspacePath 的 (工具名, 参数名) → 实现文件相对路径。 */
const AUDITED_PATH_PARAMS: ReadonlyMap<string, string> = new Map([
  ['prts_task_add_evidence.artifactPath', 'src/runtime/task-tools.ts'],
  ['prts_artifact_check.path', 'src/runtime/artifact-tools.ts'],
  ['prts_doc_inspect.path', 'src/runtime/doc-inspect-tool.ts'],
  ['prts_subtask.contextFiles', 'src/runtime/subtask.ts'],
  ['prts_subtask.denyReadPaths', 'src/runtime/subtask.ts'],
])

const PATH_LIKE_PARAM = /(?:path|file|dir|root|folder)/i

test('TP1 resolveWorkspacePath：工作区内放行，空串 / 越界 / 受保护根 / 符号链接越界一律拒', () => {
  const t = makeTmp('prts-tp1-')
  try {
    const ws = join(t.dir, 'ws')
    const protectedInsideWs = join(ws, '.prts-data')
    const outside = join(t.dir, 'outside')
    mkdirSync(join(protectedInsideWs, 'secrets'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    const okFile = join(ws, 'report.txt')
    writeFileSync(okFile, 'ok', 'utf8')

    const bounds = {
      workspace: ws,
      protectedRoots: [protectedInsideWs],
      paramName: 'artifactPath',
      label: '证据',
    }

    // 1. 相对路径与绝对路径均归一为工作区内绝对路径
    assert.equal(resolveWorkspacePath('report.txt', bounds), okFile)
    assert.equal(resolveWorkspacePath(okFile, bounds), okFile)

    // 2. 空串 / 非字符串被拒
    assert.throws(() => resolveWorkspacePath('', bounds), /artifactPath 必须是非空字符串/)
    assert.throws(() => resolveWorkspacePath('   ', bounds), /artifactPath 必须是非空字符串/)
    assert.throws(() => resolveWorkspacePath(undefined, bounds), /artifactPath 必须是非空字符串/)

    // 3. 工作区外路径（绝对或 .. 相对逃逸）被拒
    assert.throws(() => resolveWorkspacePath(join(outside, 'a.txt'), bounds), /证据必须位于工作区内/)
    assert.throws(() => resolveWorkspacePath('../outside/a.txt', bounds), /证据必须位于工作区内/)

    // 4. 即使物理位置嵌在工作区内，命中 protectedRoots 仍被拒
    assert.throws(
      () => resolveWorkspacePath(join(protectedInsideWs, 'secrets', 'deepseek.key'), bounds),
      /证据不能来自受保护目录/,
    )

    // 5. 符号链接指向区外（具备 symlink 权限时实测）
    const linkPath = join(ws, 'escape-link.txt')
    const outsideTarget = join(outside, 'secret.txt')
    writeFileSync(outsideTarget, 'secret', 'utf8')
    let symlinkCreated = false
    try {
      symlinkSync(outsideTarget, linkPath, 'file')
      symlinkCreated = true
    } catch {
      // Windows 未开开发者模式/非管理员时无 symlink 特权
    }
    if (symlinkCreated) {
      assert.throws(() => resolveWorkspacePath(linkPath, bounds), /证据必须位于工作区内/)
    }
  } finally {
    t.cleanup()
  }
})

test('TP2 全仓 30 个 prts_* 工具 schema 扫描：带路径语义的参数必须登记并调用 resolveWorkspacePath', () => {
  const definitions: Array<{
    name: string
    parameters?: { properties?: Record<string, unknown> }
  }> = []
  const registry = {
    register(def: unknown): () => void {
      definitions.push(def as { name: string; parameters?: { properties?: Record<string, unknown> } })
      return () => {}
    },
  }

  const fakeAllocator: StepAllocator = { next: () => 1 }
  createTaskTools(registry, {
    ledger: {} as never,
    allocator: fakeAllocator,
    workspace: 'C:\\ws',
    authority: { protectedRootPaths: () => [] },
  })
  createSkillTools(registry, { store: {} as never })
  createMemoryTools(registry, { store: {} as never })
  createSessionTools(registry, {})
  createIntentTools(registry, { store: {} as never })
  createWebTools(registry, { apiKey: 'k' })
  createArtifactTools(registry, {
    workspace: 'C:\\ws',
    authority: { protectedRootPaths: () => [] },
  })
  createDocInspectTool(registry, {
    workspace: 'C:\\ws',
    authority: { protectedRootPaths: () => [] },
  })
  createSubtaskTool(registry, {
    ctx: { get: () => undefined },
    authority: {} as never,
    workspace: 'C:\\ws',
    dataRoot: 'C:\\data',
    provider: 'deepseek-official',
    model: 'deepseek-chat',
  })

  assert.equal(definitions.length, 32, `应扫到全部 32 个 prts_* 工具，实得 ${definitions.length}`)

  const foundPathParams: string[] = []
  for (const def of definitions) {
    const props = def.parameters?.properties ?? {}
    for (const param of Object.keys(props)) {
      if (PATH_LIKE_PARAM.test(param)) {
        foundPathParams.push(`${def.name}.${param}`)
      }
    }
  }

  assert.deepEqual(
    foundPathParams.sort(),
    [...AUDITED_PATH_PARAMS.keys()].sort(),
    '新增带 path/file/dir/root/folder 参数的 prts_* 工具必须接入 resolveWorkspacePath 并在本守卫登记',
  )

  for (const [key, relFile] of AUDITED_PATH_PARAMS) {
    const abs = fileURLToPath(new URL(`../../${relFile}`, import.meta.url))
    const src = readFileSync(abs, 'utf8')
    assert.ok(
      src.includes('resolveWorkspacePath('),
      `${key} 的实现文件 ${relFile} 必须调用 resolveWorkspacePath 做路径域收敛`,
    )
  }
})
