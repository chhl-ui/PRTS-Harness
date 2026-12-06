/**
 * 所有者受管 MCP Server 配置注册表（`<dataRoot>/mcp-servers.json`）。
 *
 * 安全边界（架构需求 §4.2）：
 * - 配置文件位于受保护的 `dataRoot` 内，模型永不可写，只能经所有者通道
 *   （`/mcp` CLI 或 `owner/mutate`）增删改启停；
 * - 敏感凭据通过 `envSecretKeys` 引用 `<dataRoot>/secrets/<key>.key` 在启动期
 *   动态注入子进程 env，绝不把明文凭据写进 `mcp-servers.json` 或聊天/审计日志；
 * - 预置模板（含官方 `@playwright/mcp` 浏览器模板）全部默认 `enabled: false`，
 *   只有博士显式启用才拉起外部进程。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

export const MCP_SERVERS_FILE = 'mcp-servers.json'
const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/
const SECRET_KEY_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/
const DEFAULT_TOOL_TIMEOUT_MS = 60_000

export type McpTransportKind = 'stdio' | 'streamable-http'
export type McpTrustLevel = 'owner' | 'external'

export interface McpServerEntry {
  serverName: string
  enabled: boolean
  transport: McpTransportKind
  /** `stdio` 必填：可执行文件名或路径（不经过 shell 解释）。 */
  command?: string
  args?: string[]
  /** `stdio` 可选工作目录；缺省回落至 PRTS workspace。 */
  cwd?: string
  /** 非敏感静态环境变量（敏感值请改用 `envSecretKeys`）。 */
  env?: Record<string, string>
  /**
   * 密钥文件映射：`{ ENV_VAR_NAME: 'secret-name' }` → 读取 `<dataRoot>/secrets/<secret-name>.key`
   * 写入子进程 env（`stdio`）或展开为 HTTP Header（暂仅用于 stdio env）。
   */
  envSecretKeys?: Record<string, string>
  /** `streamable-http` 必填：MCP 端点 http(s) URL。 */
  url?: string
  headers?: Record<string, string>
  /** 信任级别：默认 `'external'`。 */
  trust: McpTrustLevel
  /** 调用命中后是否给会话自动打 `external` 污点（默认 false，同学术检索/网页工具一致）。 */
  taintOnHit?: boolean
  /**
   * 由所有者显式声明为只读无副作用的原始工具名列表（如 `['read_info', 'get_balance']`）。
   * 命中列表的工具在受污染会话中保留已有持久 Grant（仍受 K2a 授权与 EgressFirewall 约束）；
   * 未列入的 MCP 工具一律 fail-closed 视为高危变更，受污染时强制旁路持久 Grant 升为逐次 Ask。
   */
  readOnlyTools?: string[]
  /** 单次工具调用超时（ms），默认 60_000。 */
  toolCallTimeoutMs?: number
  /** 人类可读说明（桌面端与 `/mcp` 展示）。 */
  description?: string
}

export interface McpPreset {
  id: string
  title: string
  description: string
  entry: McpServerEntry
}

export interface McpConfigFile {
  format: 'prts-mcp/1'
  servers: McpServerEntry[]
}

/** 预置常用外部 MCP 模板（默认均不自动启用，由博士一键添加/开启）。 */
export const MCP_PRESETS: readonly McpPreset[] = [
  {
    id: 'playwright',
    title: 'Playwright 受控浏览器',
    description: '微软官方 @playwright/mcp（独立隔离浏览器上下文，不碰主浏览器 Cookie；支持打开网页、快照、点击、填表与截图）',
    entry: {
      serverName: 'playwright',
      enabled: false,
      transport: 'stdio',
      command: process.platform === 'win32' ? 'npx.cmd' : 'npx',
      args: ['-y', '@playwright/mcp@latest', '--isolated'],
      trust: 'external',
      taintOnHit: false,
      toolCallTimeoutMs: 60_000,
      description: '受控浏览器操作（Playwright MCP，隔离会话）',
    },
  },
  {
    id: 'github',
    title: 'GitHub 协作（Issue / PR / 仓库）',
    description: '官方 GitHub MCP Server（凭据从 secrets/github.key 注入 GITHUB_PERSONAL_ACCESS_TOKEN）',
    entry: {
      serverName: 'github',
      enabled: false,
      transport: 'stdio',
      command: process.platform === 'win32' ? 'npx.cmd' : 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      envSecretKeys: { GITHUB_PERSONAL_ACCESS_TOKEN: 'github' },
      trust: 'external',
      taintOnHit: false,
      toolCallTimeoutMs: 45_000,
      description: 'GitHub Issue / PR / 代码检索',
    },
  },
  {
    id: 'fetch',
    title: 'MCP Fetch 抓取器',
    description: '官方 MCP Fetch Server（需本机可用 uvx）',
    entry: {
      serverName: 'fetch',
      enabled: false,
      transport: 'stdio',
      command: 'uvx',
      args: ['mcp-server-fetch'],
      trust: 'external',
      taintOnHit: false,
      toolCallTimeoutMs: 45_000,
      description: '外部网页抓取（MCP Fetch）',
    },
  },
]

export function listMcpPresets(): readonly McpPreset[] {
  return MCP_PRESETS.map((p) => ({
    ...p,
    entry: cloneEntry(p.entry),
  }))
}

export function findMcpPreset(id: string): McpPreset | undefined {
  const key = id.trim().toLowerCase()
  const hit = MCP_PRESETS.find((p) => p.id === key || p.entry.serverName === key)
  return hit === undefined ? undefined : { ...hit, entry: cloneEntry(hit.entry) }
}

function cloneEntry(e: McpServerEntry): McpServerEntry {
  return {
    ...e,
    ...(e.args === undefined ? {} : { args: [...e.args] }),
    ...(e.env === undefined ? {} : { env: { ...e.env } }),
    ...(e.envSecretKeys === undefined ? {} : { envSecretKeys: { ...e.envSecretKeys } }),
    ...(e.headers === undefined ? {} : { headers: { ...e.headers } }),
    ...(e.readOnlyTools === undefined ? {} : { readOnlyTools: [...e.readOnlyTools] }),
  }
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

function sanitizeReadOnlyTools(raw: unknown, serverName: string): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new Error(`mcp(${serverName}): readOnlyTools 必须是字符串数组`)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new Error(`mcp(${serverName}): readOnlyTools 元素必须是字符串`)
    }
    const name = item.trim()
    if (name === '' || name.length > 128 || CONTROL_CHAR_RE.test(name)) {
      throw new Error(`mcp(${serverName}): readOnlyTools 含非法工具名 "${String(item)}"`)
    }
    if (!seen.has(name)) {
      seen.add(name)
      out.push(name)
    }
  }
  return out
}

function sanitizeStringRecord(raw: unknown, field: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`mcp: ${field} 必须是键值对象`)
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k.trim() === '' || typeof v !== 'string') {
      throw new Error(`mcp: ${field}.${k} 必须是非空键与字符串值`)
    }
    out[k] = v
  }
  return out
}

/** 严格校验并归一化单条 MCP Server 配置；不合法抛 Error。 */
export function validateMcpServerEntry(raw: unknown): McpServerEntry {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('mcp: 服务器配置必须是对象')
  }
  const o = raw as Record<string, unknown>
  const serverName = typeof o.serverName === 'string' ? o.serverName.trim() : ''
  if (!SERVER_NAME_RE.test(serverName)) {
    throw new Error(`mcp: serverName 不合法（仅允许 1–32 位字母/数字/_/-）：${String(o.serverName)}`)
  }
  const transport = o.transport === 'stdio' || o.transport === 'streamable-http' ? o.transport : undefined
  if (transport === undefined) {
    throw new Error(`mcp(${serverName}): transport 必须是 'stdio' 或 'streamable-http'`)
  }
  const enabled = typeof o.enabled === 'boolean' ? o.enabled : false
  const trust: McpTrustLevel = o.trust === 'owner' ? 'owner' : 'external'
  const taintOnHit = typeof o.taintOnHit === 'boolean' ? o.taintOnHit : false
  const readOnlyTools = sanitizeReadOnlyTools(o.readOnlyTools, serverName)
  const description = typeof o.description === 'string' && o.description.trim() !== ''
    ? o.description.trim().slice(0, 240)
    : undefined

  let toolCallTimeoutMs: number | undefined
  if (o.toolCallTimeoutMs !== undefined) {
    const n = Number(o.toolCallTimeoutMs)
    if (!Number.isFinite(n) || n < 1_000 || n > 600_000) {
      throw new Error(`mcp(${serverName}): toolCallTimeoutMs 必须在 1000..600000 之间`)
    }
    toolCallTimeoutMs = Math.floor(n)
  }

  const envSecretKeys = sanitizeStringRecord(o.envSecretKeys, 'envSecretKeys')
  if (envSecretKeys !== undefined) {
    for (const [envVar, keyName] of Object.entries(envSecretKeys)) {
      if (!SECRET_KEY_NAME_RE.test(keyName)) {
        throw new Error(`mcp(${serverName}): envSecretKeys.${envVar} 的密钥文件名不合法：${keyName}`)
      }
    }
  }

  if (transport === 'stdio') {
    const command = typeof o.command === 'string' ? o.command.trim() : ''
    if (command === '') {
      throw new Error(`mcp(${serverName}): stdio 传输必须指定 command`)
    }
    let args: string[] = []
    if (o.args !== undefined) {
      if (!Array.isArray(o.args) || !o.args.every((x) => typeof x === 'string')) {
        throw new Error(`mcp(${serverName}): args 必须是字符串数组`)
      }
      args = [...o.args]
    }
    const cwd = typeof o.cwd === 'string' && o.cwd.trim() !== '' ? o.cwd.trim() : undefined
    const env = sanitizeStringRecord(o.env, 'env')
    return {
      serverName,
      enabled,
      transport,
      command,
      args,
      ...(cwd === undefined ? {} : { cwd }),
      ...(env === undefined ? {} : { env }),
      ...(envSecretKeys === undefined ? {} : { envSecretKeys }),
      trust,
      taintOnHit,
      ...(readOnlyTools === undefined ? {} : { readOnlyTools }),
      toolCallTimeoutMs: toolCallTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
      ...(description === undefined ? {} : { description }),
    }
  }

  const rawUrl = typeof o.url === 'string' ? o.url.trim() : ''
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl)
  } catch {
    throw new Error(`mcp(${serverName}): streamable-http 传输必须提供合法 URL`)
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`mcp(${serverName}): URL 只允许 http/https，收到 ${parsedUrl.protocol}`)
  }
  const headers = sanitizeStringRecord(o.headers, 'headers')
  return {
    serverName,
    enabled,
    transport,
    url: parsedUrl.toString(),
    ...(headers === undefined ? {} : { headers }),
    ...(envSecretKeys === undefined ? {} : { envSecretKeys }),
    trust,
    taintOnHit,
    ...(readOnlyTools === undefined ? {} : { readOnlyTools }),
    toolCallTimeoutMs: toolCallTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
    ...(description === undefined ? {} : { description }),
  }
}

export function mcpConfigPath(dataRoot: string): string {
  return join(dataRoot, MCP_SERVERS_FILE)
}

/** 读取 `<dataRoot>/mcp-servers.json`；文件不存在或损坏时安全回落为空列表（绝不阻断启动）。 */
export function readMcpConfig(dataRoot: string): McpServerEntry[] {
  const path = mcpConfigPath(dataRoot)
  if (!existsSync(path)) return []
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { servers?: unknown }
    if (!Array.isArray(raw?.servers)) return []
    const out: McpServerEntry[] = []
    const seen = new Set<string>()
    for (const item of raw.servers) {
      try {
        const entry = validateMcpServerEntry(item)
        if (seen.has(entry.serverName)) continue
        seen.add(entry.serverName)
        out.push(entry)
      } catch { /* 单条畸形条目跳过，不拖垮其余配置 */ }
    }
    return out
  } catch {
    return []
  }
}

/** 原子写入 `<dataRoot>/mcp-servers.json`。 */
export function writeMcpConfig(dataRoot: string, entries: readonly McpServerEntry[]): McpServerEntry[] {
  const validated: McpServerEntry[] = []
  const seen = new Set<string>()
  for (const e of entries) {
    const v = validateMcpServerEntry(e)
    if (seen.has(v.serverName)) {
      throw new Error(`mcp: 重复的 serverName "${v.serverName}"`)
    }
    seen.add(v.serverName)
    validated.push(v)
  }
  mkdirSync(dataRoot, { recursive: true })
  const target = mcpConfigPath(dataRoot)
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  const doc: McpConfigFile = { format: 'prts-mcp/1', servers: validated }
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  renameSync(tmp, target)
  return validated
}

export function upsertMcpServer(dataRoot: string, rawEntry: unknown): McpServerEntry[] {
  const nextEntry = validateMcpServerEntry(rawEntry)
  const existing = readMcpConfig(dataRoot)
  const idx = existing.findIndex((e) => e.serverName === nextEntry.serverName)
  if (idx >= 0) existing[idx] = nextEntry
  else existing.push(nextEntry)
  return writeMcpConfig(dataRoot, existing)
}

export function toggleMcpServer(dataRoot: string, serverName: string, enabled: boolean): McpServerEntry[] {
  const existing = readMcpConfig(dataRoot)
  const hit = existing.find((e) => e.serverName === serverName)
  if (hit === undefined) {
    throw new Error(`mcp: 未找到服务器 "${serverName}"`)
  }
  hit.enabled = enabled
  return writeMcpConfig(dataRoot, existing)
}

export function removeMcpServer(dataRoot: string, serverName: string): McpServerEntry[] {
  const existing = readMcpConfig(dataRoot)
  const next = existing.filter((e) => e.serverName !== serverName)
  if (next.length === existing.length) {
    throw new Error(`mcp: 未找到服务器 "${serverName}"`)
  }
  return writeMcpConfig(dataRoot, next)
}

export function applyMcpPreset(
  dataRoot: string,
  presetId: string,
  opts: { enabled?: boolean; serverName?: string } = {},
): { entry: McpServerEntry; servers: McpServerEntry[] } {
  const preset = findMcpPreset(presetId)
  if (preset === undefined) {
    throw new Error(`mcp: 未知预置模板 "${presetId}"（可选：${MCP_PRESETS.map((p) => p.id).join(', ')}）`)
  }
  const entry: McpServerEntry = {
    ...preset.entry,
    ...(opts.serverName !== undefined ? { serverName: opts.serverName } : {}),
    ...(opts.enabled !== undefined ? { enabled: opts.enabled } : {}),
  }
  const servers = upsertMcpServer(dataRoot, entry)
  return { entry, servers }
}

/**
 * 从 `<dataRoot>/secrets/<name>.key` 安全读取密钥映射为环境变量对象；
 * 缺失的密钥记入 `missing`，绝不把密钥明文暴露给调用方日志。
 */
export function resolveMcpSecretEnv(
  dataRoot: string,
  envSecretKeys: Record<string, string> | undefined,
): { env: Record<string, string>; missing: string[] } {
  const env: Record<string, string> = {}
  const missing: string[] = []
  if (envSecretKeys === undefined) return { env, missing }
  const secretsDir = join(dataRoot, 'secrets')
  for (const [envVar, keyName] of Object.entries(envSecretKeys)) {
    if (!SECRET_KEY_NAME_RE.test(keyName)) {
      missing.push(keyName)
      continue
    }
    const file = join(secretsDir, keyName.endsWith('.key') ? keyName : `${keyName}.key`)
    try {
      const val = readFileSync(file, 'utf8').trim()
      if (val === '') missing.push(keyName)
      else env[envVar] = val
    } catch {
      missing.push(keyName)
    }
  }
  return { env, missing }
}

/** 计算 stdio 子进程的工作目录：显式绝对路径用显式值，否则落回 PRTS workspace。 */
export function resolveMcpCwd(entryCwd: string | undefined, workspace: string): string {
  if (entryCwd !== undefined && entryCwd.trim() !== '' && isAbsolute(entryCwd)) {
    return entryCwd
  }
  return workspace
}
