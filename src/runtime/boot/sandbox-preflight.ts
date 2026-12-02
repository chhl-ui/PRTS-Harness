/**
 * 运行时启动前检查与预装配（自 `src/runtime/start.ts` 抽出）：
 * - 沙箱后端判定、WO/ACL 预授与 `.git` 只读保护；
 * - 人格库预开与哈希链校验；
 * - DSH `bootPatches` 组装与缺失插件静态检查；
 * - 模型后端探活与装配窗口收敛（`DSH_CONTEXT_WINDOW`）。
 */
import { mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { appContainerProfileName } from '../../sandbox/provider.ts'
import {
  ensureWorkspaceWriteOwner,
  prematerializeLocalWriteGrant,
  protectSubpathLocal,
  protectSubpathAppContainer,
} from '../../sandbox/workspace-acl.ts'
import { readIsolationWarning } from '../../sandbox/backend-warning.ts'
import { deriveAppContainerSid } from '../../sandbox/appcontainer.ts'
import { DEFAULT_READ_ONLY_SUBPATHS } from '../../authority/index.ts'
import { PersonaStore } from '../../persona/index.ts'
import { clampContextWindow, probeModelBackend, startupProbeWarning, type ModelBackendStatus } from '../model-probe.ts'
import { isLocalLoopbackBaseUrl } from '../anthropic-sse-compat.ts'

export interface BootAclOps {
  ensureWO?: typeof ensureWorkspaceWriteOwner
  prematerializeLocal?: typeof prematerializeLocalWriteGrant
  protectLocal?: typeof protectSubpathLocal
  protectAC?: typeof protectSubpathAppContainer
}

export interface BootPreflightOptions {
  configPath: string
  dataRoot: string
  workspace: string
  patches?: unknown[]
  aclOps?: BootAclOps
}

export interface BootPreflightResult {
  backend: 'local' | 'appcontainer'
  aclContainerSids: readonly string[]
  appContainerProfile: string
  persona: PersonaStore | undefined
  backendLine: string
  bootPatches: unknown[]
  modelProbe: () => Promise<ModelBackendStatus>
  startupProbe: ModelBackendStatus
}

export function createAppReady() {
  let ready = false
  const listeners = new Set<() => void>()
  return {
    service: {
      onReady(listener: () => void) {
        if (ready) { listener(); return () => {} }
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    commit() {
      if (ready) return
      ready = true
      for (const l of listeners) l()
      listeners.clear()
    },
  }
}

/** boot 失败时把 `cause.errors` 里的插件明细挪到顶层 message。 */
export async function bootWithDiagnostics<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    const items = (err as { cause?: { errors?: unknown[] } }).cause?.errors
    if (!Array.isArray(items) || items.length === 0) throw err
    const lines = items.slice(0, 5).map((x) => {
      const msg = String((x as { message?: unknown })?.message ?? x)
      return `  - ${msg.split('\n')[0]}`
    })
    const more = items.length > 5 ? `\n  …另有 ${items.length - 5} 条` : ''
    const wrapped = new Error(`${err.message}\n失败插件（${items.length}）：\n${lines.join('\n')}${more}`)
    ;(wrapped as { cause?: unknown }).cause = err
    throw wrapped
  }
}

/** config 里声明了、但模块解析不到的插件（DSH 默认静默）。 */
export function unrunnablePlugins(configPath: string): string[] {
  let text: string
  try {
    text = readFileSync(resolve(configPath), 'utf8')
  } catch {
    return []
  }
  const names = [...text.matchAll(/^\s*name:\s*'([^']+)'/gm)].map((m) => m[1]!)
  const req = createRequire(pathToFileURL(resolve(configPath)))
  const missing: string[] = []
  for (const name of names) {
    try {
      req.resolve(name)
    } catch {
      missing.push(name)
    }
  }
  return missing
}

export async function runBootPreflight(o: BootPreflightOptions): Promise<BootPreflightResult> {
  const backend = process.env.PRTS_SANDBOX_BACKEND === 'appcontainer' ? 'appcontainer' : 'local'
  const readIsolationNotice = readIsolationWarning(backend, o.dataRoot)
  if (readIsolationNotice !== undefined) console.warn(readIsolationNotice)

  const appContainerProfile = appContainerProfileName()
  const aclOps = {
    ensureWO: o.aclOps?.ensureWO ?? ensureWorkspaceWriteOwner,
    prematerializeLocal: o.aclOps?.prematerializeLocal ?? prematerializeLocalWriteGrant,
    protectLocal: o.aclOps?.protectLocal ?? protectSubpathLocal,
    protectAC: o.aclOps?.protectAC ?? protectSubpathAppContainer,
  }
  if (backend === 'local') {
    try {
      await aclOps.ensureWO(o.workspace)
    } catch (error) {
      console.warn(
        `[prts] workspace WRITE_OWNER 授权失败：${error instanceof Error ? error.message : String(error)}`
        + `——shell 在该 workspace 上可能起不来。管理员可执行：`
        + `icacls "${o.workspace}" /grant "%USERNAME%:(OI)(CI)(WO)"`
        + `（或换用 PRTS_SANDBOX_BACKEND=appcontainer）。`,
      )
    }
    try {
      aclOps.prematerializeLocal(o.workspace)
    } catch (error) {
      console.warn(
        `[prts] workspace local AclWriteGrant 预物化失败：${error instanceof Error ? error.message : String(error)}`
        + '（将回落至首次 shell 懒物化）。',
      )
    }
  }

  const aclContainerSids = backend === 'appcontainer'
    ? [deriveAppContainerSid(appContainerProfile)]
    : []
  for (const sub of DEFAULT_READ_ONLY_SUBPATHS) {
    if (backend === 'local') await aclOps.protectLocal(o.workspace, sub)
    else for (const sid of aclContainerSids) await aclOps.protectAC(o.workspace, sub, sid)
  }

  let persona: PersonaStore | undefined
  let personaPrefix = ''
  try {
    mkdirSync(o.dataRoot, { recursive: true })
    persona = PersonaStore.open(process.env.PRTS_PERSONA_DB ?? join(o.dataRoot, 'persona.sqlite'))
    const chain = persona.verifyChain()
    if (!chain.ok) {
      console.error(`[prts] persona chain broken at seq ${chain.brokenAtSeq} — 回落到 config 的 personaPrefix`)
      persona.close()
      persona = undefined
    } else {
      personaPrefix = persona.renderPrefix()
    }
  } catch (error) {
    console.error(`[prts] persona store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  const bootPatches = [...(o.patches ?? [])]
  let backendLine = ''
  if (personaPrefix !== '') {
    const llmModel = process.env.PRTS_LLM_MODEL ?? 'deepseek-chat'
    const llmBase = process.env.DEEPSEEK_BASE_URL ?? ''
    backendLine = llmBase === ''
      ? `\n运行时事实：当前推理后端为 DeepSeek 官方 API（${llmModel}）。`
      : `\n运行时事实：当前推理后端为本地模型服务 ${llmBase}（${llmModel}），非 DeepSeek 官方 API。`
    bootPatches.push({
      id: 'system-prompt',
      config: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
  }
  if (backend === 'appcontainer') bootPatches.push({ id: 'sandbox', disabled: true })
  if (isLocalLoopbackBaseUrl(process.env.DEEPSEEK_BASE_URL) && process.env.PRTS_LOCAL_VISION !== '1') {
    const hasToolFsPatch = bootPatches.some(
      (p) => p !== null && typeof p === 'object' && (p as { id?: unknown }).id === 'tool-fs',
    )
    if (!hasToolFsPatch) {
      bootPatches.push({
        id: 'tool-fs',
        config: { read: true, readImage: false, write: true, edit: true },
      })
    }
  }

  const missingPlugins = unrunnablePlugins(o.configPath)
  if (missingPlugins.length > 0) {
    const detail = `prts: config 声明了 ${missingPlugins.length} 个无法解析的插件：\n  ${missingPlugins.join('\n  ')}`
    if (process.env.PRTS_STRICT_PLUGINS === '1') {
      throw new Error(`${detail}\n（PRTS_STRICT_PLUGINS=1，按配置错误处理）`)
    }
    console.warn(`${detail}\n（这些插件不会激活，对应功能将缺失；设 PRTS_STRICT_PLUGINS=1 可让启动直接失败）`)
  }

  process.env.DSH_HOME = join(o.dataRoot, 'dsh-home')
  process.env.PRTS_WORKSPACE = o.workspace

  const modelProbe = (): Promise<ModelBackendStatus> => probeModelBackend()
  const startupProbe = await modelProbe()
  const probeWarning = startupProbeWarning(startupProbe)
  if (probeWarning !== null) console.error(probeWarning)

  const windowClamp = clampContextWindow(Number(process.env.DSH_CONTEXT_WINDOW ?? '1000000'), startupProbe)
  if (windowClamp.note !== null) {
    console.error(windowClamp.note)
    process.env.DSH_CONTEXT_WINDOW = String(windowClamp.window)
  }

  return {
    backend,
    aclContainerSids,
    appContainerProfile,
    persona,
    backendLine,
    bootPatches,
    modelProbe,
    startupProbe,
  }
}
