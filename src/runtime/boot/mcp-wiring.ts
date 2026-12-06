/**
 * 启动期受管 MCP Client 加载器（复用 `@deepseek-ai/dsh-mcp-client`）。
 *
 * - 只加载 `<dataRoot>/mcp-servers.json` 中由所有者启用的条目；
 * - 单个 MCP Server 连接失败绝不阻断 PRTS 启动（记录错误状态供 UI/CLI 查看）；
 * - 所有注册出的 `mcp__<serverName>__*` 工具均经 K2a `Authority.guard` 与
 *   `EgressFirewall` 管控，且不计入 `prts_*` 45 工具上限；
 * - `dispose()` 依次销毁所有 Cordis fork，确保 stdio 子进程干净退出不留孤儿。
 */
import type { Context } from '@deepseek-ai/cordis'
import * as mcpClientPlugin from '@deepseek-ai/dsh-mcp-client'
import type { Authority } from '../../authority/index.ts'
import {
  listMcpPresets,
  readMcpConfig,
  resolveMcpCwd,
  resolveMcpSecretEnv,
  type McpPreset,
  type McpServerEntry,
  type McpTrustLevel,
} from '../mcp-registry.ts'

export type McpServerRuntimeState = 'disabled' | 'connected' | 'error'

export interface McpServerStatusView {
  serverName: string
  enabled: boolean
  transport: McpServerEntry['transport']
  trust: McpTrustLevel
  state: McpServerRuntimeState
  tools: string[]
  readOnlyTools?: string[]
  description?: string
  command?: string
  url?: string
  error?: string
  missingSecrets?: string[]
}

export interface McpRuntimeSnapshot {
  servers: McpServerStatusView[]
  presets: readonly McpPreset[]
  totalConnected: number
  totalTools: number
}

export interface McpRuntimeHandle {
  snapshot(): McpRuntimeSnapshot
  toolNames(): string[]
  isReadOnlyTool(toolName: string): boolean
  trustOfTool(toolName: string): { serverName: string; trust: McpTrustLevel; taintOnHit: boolean } | undefined
  dispose(): Promise<void>
}

interface ToolsViewLike {
  definitions?(): readonly Array<{ name: string }>[number][]
}

function discoverToolsForServer(ctx: Context, serverName: string): string[] {
  const tools = (ctx as unknown as { get(name: string): unknown }).get('tools') as ToolsViewLike | undefined
  const prefix = `mcp__${serverName}__`
  return (tools?.definitions?.() ?? [])
    .map((d) => d.name)
    .filter((n) => n.startsWith(prefix))
    .sort()
}

export async function attachManagedMcpServers(opts: {
  ctx: Context
  dataRoot: string
  workspace: string
  authority: Authority
  onWarning?: (msg: string) => void
}): Promise<McpRuntimeHandle> {
  const entries = readMcpConfig(opts.dataRoot)
  const serverMeta = new Map<string, { entry: McpServerEntry; state: McpServerRuntimeState; error?: string; missingSecrets?: string[] }>()
  const forks: Array<{ serverName: string; dispose(): Promise<void> | void }> = []

  for (const entry of entries) {
    if (!entry.enabled) {
      serverMeta.set(entry.serverName, { entry, state: 'disabled' })
      continue
    }

    const { env: secretEnv, missing } = resolveMcpSecretEnv(opts.dataRoot, entry.envSecretKeys)
    if (missing.length > 0) {
      const msg = `mcp(${entry.serverName}): 缺少密钥文件 secrets/${missing.join(', ')}.key，已跳过连接`
      opts.onWarning?.(msg)
      serverMeta.set(entry.serverName, {
        entry,
        state: 'error',
        error: msg,
        missingSecrets: missing,
      })
      continue
    }

    const pluginConfig = entry.transport === 'stdio'
      ? {
          transport: 'stdio' as const,
          serverName: entry.serverName,
          command: entry.command ?? '',
          args: entry.args ?? [],
          env: { ...(entry.env ?? {}), ...secretEnv },
          cwd: resolveMcpCwd(entry.cwd, opts.workspace),
          toolCallTimeoutMs: entry.toolCallTimeoutMs ?? 60_000,
          failOnStartupError: true,
          reconnect: { enabled: true, initialDelayMs: 2_000, maxDelayMs: 30_000, maxAttempts: 3 },
        }
      : {
          transport: 'streamable-http' as const,
          serverName: entry.serverName,
          url: entry.url ?? '',
          headers: entry.headers ?? {},
          toolCallTimeoutMs: entry.toolCallTimeoutMs ?? 60_000,
          failOnStartupError: true,
          reconnect: { enabled: true, initialDelayMs: 2_000, maxDelayMs: 30_000, maxAttempts: 3 },
        }

    let fork: (PromiseLike<unknown> & { dispose(): Promise<void> | void }) | undefined
    try {
      fork = opts.ctx.plugin(mcpClientPlugin as never, pluginConfig as never) as unknown as (
        PromiseLike<unknown> & { dispose(): Promise<void> | void }
      )
      // Cordis ForkScope 是 Thenable：`await fork` 等 async apply() 完成（含初始连接与 tools/list）；
      // 加有界启动超时（上限 30s，兼顾 npx 首次双次探测启动与单点防卡死），结束立即清定时器。
      const startupTimeoutMs = Math.min(entry.toolCallTimeoutMs ?? 60_000, 30_000)
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.resolve(fork),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`startup timed out after ${startupTimeoutMs}ms`)), startupTimeoutMs)
            timer.unref?.()
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
      forks.push({ serverName: entry.serverName, dispose: () => fork!.dispose() })
      serverMeta.set(entry.serverName, { entry, state: 'connected' })
    } catch (error) {
      // 启动失败必须立即销毁该 fork，防止后台 reconnect 定时器拖住进程或反复刷错。
      try { await fork?.dispose() } catch { /* ignore */ }
      const errMsg = error instanceof Error ? error.message : String(error)
      opts.onWarning?.(`mcp(${entry.serverName}) 启动连接失败（不影响核心运行）：${errMsg}`)
      serverMeta.set(entry.serverName, { entry, state: 'error', error: errMsg })
    }
  }

  // 汇总所有者显式声明的只读 MCP 工具，注册到 Authority 污点矩阵（fail-closed：未声明一律视为写变更）。
  const readOnlyToolSet = new Set<string>()
  for (const [serverName, meta] of serverMeta) {
    if (meta.state !== 'connected') continue
    const prefix = `mcp__${serverName}__`
    for (const raw of meta.entry.readOnlyTools ?? []) {
      const fullName = raw.startsWith(prefix) ? raw : `${prefix}${raw}`
      readOnlyToolSet.add(fullName)
    }
  }
  opts.authority.setReadOnlyMcpTools(readOnlyToolSet)

  // 对显式声明 `taintOnHit: true` 且 `trust === 'external'` 的 MCP Server，在工具返回后打 external 污点。
  const events = (opts.ctx as unknown as {
    events?: { on(name: string, fn: (exec: unknown, result: unknown) => void): () => void }
  }).events
  const offTaintHook = events?.on('tools/result', (execution: unknown, result: unknown) => {
    try {
      const res = result as { isError?: boolean } | undefined
      if (res?.isError === true) return
      const exec = execution as { name?: unknown; agent?: { session?: { id?: string } } } | undefined
      const toolName = typeof exec?.name === 'string' ? exec.name : ''
      const sid = exec?.agent?.session?.id
      if (!toolName.startsWith('mcp__') || typeof sid !== 'string' || sid === '') return
      const info = trustOfTool(toolName)
      if (info !== undefined && info.trust === 'external' && info.taintOnHit) {
        opts.authority.markSessionTainted(sid, {
          source: `mcp:${info.serverName}`,
          note: `external MCP tool result: ${toolName}`,
        })
      }
    } catch { /* 污点观测失败不阻断返回 */ }
  })

  function trustOfTool(toolName: string): { serverName: string; trust: McpTrustLevel; taintOnHit: boolean } | undefined {
    if (!toolName.startsWith('mcp__')) return undefined
    const rest = toolName.slice('mcp__'.length)
    const idx = rest.indexOf('__')
    if (idx <= 0) return undefined
    const serverName = rest.slice(0, idx)
    const meta = serverMeta.get(serverName)
    if (meta === undefined) return { serverName, trust: 'external', taintOnHit: false }
    return {
      serverName,
      trust: meta.entry.trust,
      taintOnHit: meta.entry.taintOnHit === true,
    }
  }

  function snapshot(): McpRuntimeSnapshot {
    // 合并磁盘最新配置（如刚刚通过 UI 增删启停、尚未重启）与当前运行态
    const diskEntries = readMcpConfig(opts.dataRoot)
    const seen = new Set<string>()
    const servers: McpServerStatusView[] = []
    let totalConnected = 0
    let totalTools = 0

    for (const entry of diskEntries) {
      seen.add(entry.serverName)
      const runtime = serverMeta.get(entry.serverName)
      const state: McpServerRuntimeState = runtime === undefined
        ? (entry.enabled ? 'error' : 'disabled')
        : runtime.state
      const tools = state === 'connected' ? discoverToolsForServer(opts.ctx, entry.serverName) : []
      if (state === 'connected') totalConnected += 1
      totalTools += tools.length
      servers.push({
        serverName: entry.serverName,
        enabled: entry.enabled,
        transport: entry.transport,
        trust: entry.trust,
        state,
        tools,
        ...(entry.readOnlyTools === undefined ? {} : { readOnlyTools: [...entry.readOnlyTools] }),
        ...(entry.description === undefined ? {} : { description: entry.description }),
        ...(entry.command === undefined ? {} : { command: entry.command }),
        ...(entry.url === undefined ? {} : { url: entry.url }),
        ...(runtime?.error === undefined
          ? (runtime === undefined && entry.enabled ? { error: '已启用，重启服务后生效' } : {})
          : { error: runtime.error }),
        ...(runtime?.missingSecrets === undefined ? {} : { missingSecrets: runtime.missingSecrets }),
      })
    }

    return {
      servers,
      presets: listMcpPresets(),
      totalConnected,
      totalTools,
    }
  }

  function toolNames(): string[] {
    const tools = (opts.ctx as unknown as { get(name: string): unknown }).get('tools') as ToolsViewLike | undefined
    return (tools?.definitions?.() ?? [])
      .map((d) => d.name)
      .filter((n) => n.startsWith('mcp__'))
      .sort()
  }

  function isReadOnlyTool(toolName: string): boolean {
    return readOnlyToolSet.has(toolName.trim())
  }

  let disposed = false
  return {
    snapshot,
    toolNames,
    isReadOnlyTool,
    trustOfTool,
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      readOnlyToolSet.clear()
      try { opts.authority.setReadOnlyMcpTools([]) } catch { /* ignore */ }
      try { offTaintHook?.() } catch { /* ignore */ }
      for (let i = forks.length - 1; i >= 0; i -= 1) {
        try {
          await forks[i]!.dispose()
        } catch { /* ignore individual fork cleanup error */ }
      }
      forks.length = 0
    },
  }
}
