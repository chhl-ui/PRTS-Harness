import { isAbsolute, resolve } from 'node:path'
import { raise } from './errors.ts'
import { cap } from './capability.ts'
import { normalizePath } from './paths.ts'
import type { Capability } from './types.ts'

function absFilePath(args: unknown, tool: string): string {
  if (args === null || typeof args !== 'object') {
    raise('INVALID_INPUT', `${tool}: args must be an object`)
  }
  const p = (args as { file_path?: unknown }).file_path
  if (typeof p !== 'string' || p.trim() === '') {
    raise('INVALID_INPUT', `${tool}: file_path must be a non-empty string`)
  }
  return normalizePath(p) // 非绝对路径在这里抛 INVALID_INPUT
}

/**
 * 工具名里出现这些词就当作联网动作（K2b）。
 *
 * 判据是「宁可误判成 net，不可漏判」：误判的代价是多重一次审批，
 * 漏判的代价是一次 fetch 把记忆库里的对话带出去且没有任何人知道。
 */
const NET_TOOL = /(?:^|[^a-z])(web|search|fetch|http|crawl|browser|net|api)(?:[^a-z]|$)/i

/**
 * 第三方代理类联网工具：真实出站是代理服务本身，不是参数里的目标站点。
 *
 * 为什么必须单独登记：`netHost` 只能从参数里找 url/href/uri/endpoint。
 * `prts_web_search` 的参数只有 query/limit，取不到 host 就退化成 `net:*`；
 * 而 `hostAllowed('*')` 恒 false（authority.ts:114），白名单对它永远不生效，
 * 审批提示上也看不出要连哪个站。
 *
 * `prts_web_fetch` 虽然带 url，但抓页面是 Firecrawl 代取——本机连接的仍然是
 * api.firecrawl.dev。按目标站授权等于对着错的边界做判定。
 */
const PROXY_NET_HOSTS: Record<string, string> = {
  prts_web_search: 'api.firecrawl.dev',
  prts_web_fetch: 'api.firecrawl.dev',
  web_search: 'html.duckduckgo.com',
}

/** 学术检索工具根据参数静态决定真实出站域名（绝不退化为 net:*）。 */
function academicNetCaps(args: unknown): Capability[] {
  const a = (args !== null && typeof args === 'object' ? args : {}) as Record<string, unknown>
  const arxivId = typeof a.arxivId === 'string' ? a.arxivId.trim() : ''
  const doi = typeof a.doi === 'string' ? a.doi.trim() : ''
  const source = typeof a.source === 'string' ? a.source.trim() : ''
  if (arxivId !== '') return [cap.net('export.arxiv.org')]
  if (doi !== '') return [cap.net('api.crossref.org')]
  if (source === 'arxiv') return [cap.net('export.arxiv.org')]
  if (source === 'crossref') return [cap.net('api.crossref.org')]
  return [cap.net('export.arxiv.org'), cap.net('api.crossref.org')]
}

/**
 * 已知纯本地只读工具，名称恰好命中 NET_TOOL 的 `search` 词根但绝无网络出站。
 * 命中 external 文献后的污点隔离由 `src/runtime/kb-tools.ts` 通过 `markSessionTainted` 负责。
 */
const LOCAL_NON_NET_TOOLS: ReadonlySet<string> = new Set([
  'prts_kb_search',
])

/** 从参数里尽力取 host；取不到返回 `*`（表示「任意域名」，仍会走授权判定）。 */
function netHost(args: unknown): string {
  if (args !== null && typeof args === 'object') {
    const a = args as Record<string, unknown>
    for (const key of ['url', 'href', 'uri', 'endpoint']) {
      const v = a[key]
      if (typeof v !== 'string' || v.trim() === '') continue
      try {
        // hostname 而不是 host：端口不该参与授权比较（同一域名的 :443 与 :8080 是同一方）。
        return new URL(v).hostname === '' ? '*' : new URL(v).hostname
      } catch { /* 不是合法 URL，试下一个字段 */ }
    }
  }
  return '*'
}

/**
 * DSH rc.2 工具参数名（已核实，见 PR/AGENTS 报告）：
 * read/read_image/write/edit → file_path；pwsh → command；working_directory → 可选 cd。
 */
export interface ApplyPatchOp {
  kind: 'add' | 'update' | 'delete'
  path: string
  moveTo?: string
}

/**
 * 解析 Codex `apply_patch` 的全部操作目标路径（Stage 2 工具补齐 3）。
 * 任何畸形/空路径/缺定界符/无操作补丁一律抛 INVALID_INPUT（fail-closed）。
 */
export function parseApplyPatchOps(input: string): ApplyPatchOp[] {
  if (typeof input !== 'string' || input.trim() === '') {
    raise('INVALID_INPUT', 'apply_patch: input must be a non-empty string')
  }
  const lines = input.split(/\r?\n/)
  const beginIdx = lines.findIndex((l) => l.trim() === '*** Begin Patch')
  const endIdx = lines.findIndex((l, i) => i > beginIdx && l.trim() === '*** End Patch')
  if (beginIdx < 0 || endIdx < 0) {
    raise('INVALID_INPUT', 'apply_patch: missing *** Begin Patch / *** End Patch markers')
  }
  const ops: ApplyPatchOp[] = []
  for (let i = beginIdx + 1; i < endIdx; i += 1) {
    const line = lines[i]!
    if (line.startsWith('*** Add File:')) {
      const p = line.slice('*** Add File:'.length).trim()
      if (p === '') raise('INVALID_INPUT', 'apply_patch: empty Add File path')
      ops.push({ kind: 'add', path: p })
    } else if (line.startsWith('*** Update File:')) {
      const p = line.slice('*** Update File:'.length).trim()
      if (p === '') raise('INVALID_INPUT', 'apply_patch: empty Update File path')
      const op: ApplyPatchOp = { kind: 'update', path: p }
      const next = lines[i + 1]
      if (next !== undefined && next.startsWith('*** Move to:')) {
        const dest = next.slice('*** Move to:'.length).trim()
        if (dest === '') raise('INVALID_INPUT', 'apply_patch: empty Move to path')
        op.moveTo = dest
        i += 1
      }
      ops.push(op)
    } else if (line.startsWith('*** Delete File:')) {
      const p = line.slice('*** Delete File:'.length).trim()
      if (p === '') raise('INVALID_INPUT', 'apply_patch: empty Delete File path')
      ops.push({ kind: 'delete', path: p })
    } else if (line.startsWith('*** Move to:')) {
      raise('INVALID_INPUT', 'apply_patch: *** Move to: must immediately follow *** Update File:')
    }
  }
  if (ops.length === 0) {
    raise('INVALID_INPUT', 'apply_patch: patch contains no file operations')
  }
  return ops
}

function resolvePatchPath(rawPath: string, cwd: string | undefined): string {
  const target = isAbsolute(rawPath)
    ? rawPath
    : (cwd !== undefined ? resolve(cwd, rawPath) : rawPath)
  return normalizePath(target)
}

export interface ClassifyOptions {
  cwd?: string
  /** 由所有者显式声明为只读无副作用的 MCP 工具判定回调（无 URL 参数时避免被 NET_TOOL 词根误归为 net:*）。 */
  isReadOnlyMcpTool?: (toolName: string) => boolean
}

export function classify(tool: string, args: unknown, opts?: ClassifyOptions): Capability[] {
  switch (tool) {
    case 'read':
    case 'read_image':
      return [cap.fsRead(absFilePath(args, tool))]
    case 'write':
    case 'edit':
      return [cap.fsWrite(absFilePath(args, tool))]
    case 'apply_patch': {
      if (args === null || typeof args !== 'object') {
        raise('INVALID_INPUT', 'apply_patch: args must be an object')
      }
      const ops = parseApplyPatchOps((args as { input?: unknown }).input as string)
      const caps: Capability[] = []
      const seen = new Set<string>()
      const addCap = (c: Capability): void => {
        if (!seen.has(c)) { seen.add(c); caps.push(c) }
      }
      for (const op of ops) {
        const abs = resolvePatchPath(op.path, opts?.cwd)
        if (op.kind === 'delete') {
          addCap(cap.fsDelete(abs))
        } else if (op.kind === 'update' && op.moveTo !== undefined) {
          addCap(cap.fsDelete(abs))
          addCap(cap.fsWrite(resolvePatchPath(op.moveTo, opts?.cwd)))
        } else {
          addCap(cap.fsWrite(abs))
        }
      }
      return caps
    }
    case 'pwsh':
      if (args === null || typeof args !== 'object'
        || typeof (args as { command?: unknown }).command !== 'string'
        || (args as { command: string }).command.trim() === '') {
        raise('INVALID_INPUT', 'pwsh: command must be a non-empty string')
      }
      return [cap.execShell()]
    case 'working_directory':
      // 只改变会话 cwd 状态，不产生文件系统副作用（可切任意已存在目录，见报告说明）
      return []
    case 'prts_academic_search':
      return academicNetCaps(args)
    default:
      if (typeof tool !== 'string' || tool === '') raise('INVALID_INPUT', 'tool must be a non-empty string')
      // K2b：联网类工具归 net（无 grant 即 ask）。放在 tool 之前判，
      // 否则 MCP 的 web_search 之类会一直落到 tool 分支、永远拿不到 net 的授权语义。
      // 代理类先判：它们的 host 由代码决定，不看参数（见 PROXY_NET_HOSTS）。
      // 用 hasOwn 而不是直接索引——模型可以把工具名传成 'constructor' 之类。
      const proxyHost: string | undefined = Object.hasOwn(PROXY_NET_HOSTS, tool)
        ? PROXY_NET_HOSTS[tool]
        : undefined
      if (proxyHost !== undefined) return [cap.net(proxyHost)]
      if (LOCAL_NON_NET_TOOLS.has(tool)) return [cap.tool(tool)]
      if (NET_TOOL.test(tool)) {
        const host = netHost(args)
        // 含显式 URL/host 时一律归 net:<host>（守住 SSRF 与域名出境控制）；
        // 仅当无 URL 参数且已由所有者显式声明为只读 MCP 工具时归 tool:<name>（保留 K2a Grant 语义，避免被 search 词根误判为 net:*）。
        if (host === '*' && tool.startsWith('mcp__') && opts?.isReadOnlyMcpTool?.(tool) === true) {
          return [cap.tool(tool)]
        }
        return [cap.net(host)]
      }
      return [cap.tool(tool)]
  }
}
