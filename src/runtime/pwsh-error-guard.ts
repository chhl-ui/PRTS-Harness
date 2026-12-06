/**
 * Phase 1B：PowerShell 持久终端错误透出包装器与非零退出码识别。
 *
 * 背景：
 * `@deepseek-ai/dsh-tool-pwsh-persistent` 内部用
 * `try { Invoke-Expression "..."; $__ok = $? } catch { $__ok = $false }`
 * 包装命令，导致 PowerShell 语法解析错误（ParseException）与终止错误被 `catch` 静默吞掉，
 * 模型只能看到裸 `[exit code: 1]` 且 `isError: false`。
 *
 * 本模块在不修改 `node_modules` 的前提下，在 PRTS 侧 `tools/execute`（`Authority.guard` 之后）
 * 对 `pwsh` 命令做 UTF-16LE Base64 + 点源 `[scriptblock]::Create(...)` 包装：
 * - 解析期异常在 `try` 内部触发并被 `catch` 捕获，通过 `[Console]::Error.WriteLine` 透出根因与位置；
 * - 点源 `.` 保留持久 shell 的 `cwd` / `$env:` / 变量状态；
 * - Base64 彻底规避引号、反斜杠、换行、中文与 here-string 转义破坏；
 * - `finally` 还原原始冻结的 `exec.arguments`，确保 `tools/result`、循环检测与审计看到的仍是原命令。
 */

import { resolveSandboxMode } from './authority-wiring.ts'
import {
  isPtyStartupFailureResult,
  resolvePwshMode,
  runConfinedPwshPipe,
  type PipeSandboxLike,
  type PwshMode,
} from './pwsh-pipe-fallback.ts'

const NON_ZERO_EXIT_RE =
  /(?:\[exit code: (-?[1-9]\d*)\]|\[shell exited: code (-?[1-9]\d*)\](?:\r?\nThe persistent pwsh shell was reset[^\n]*)?)$/

const ANY_EXIT_RE =
  /(?:\[exit code: (-?\d+)\]|\[shell exited: code (-?\d+)\](?:\r?\nThe persistent pwsh shell was reset[^\n]*)?)$/

const WRAPPED_PWSH_RE =
  /^try \{ \$__prts_cmd = \[System\.Text\.Encoding\]::Unicode\.GetString\(\[System\.Convert\]::FromBase64String\('([A-Za-z0-9+/=]+)'\)\); \$__prts_sb = \[scriptblock\]::Create\(\$__prts_cmd\); \. \$__prts_sb \} catch \{/

const UNKNOWN_PTY_SESSION_RE = /unknown PTY session\b/i
const CONPTY_BLANK_FAST_NEEDLE = ' '.repeat(64)

/**
 * 裁剪 Windows ConPTY 切换代码页（如 `chcp 65001`）时刷出的整屏空白填充（如 `2×160×40 = 12800` 空格），
 * 保留正常缩进与表格排版。
 */
export function sanitizeConptyOutput(text: string): string {
  if (text.length < 128 || !text.includes(CONPTY_BLANK_FAST_NEEDLE)) return text
  return text
    .replace(/^(?:[ ]{128,}\r?\n?)+/, '')
    .replace(/\r?\n[ ]{128,}/g, '\n')
    .replace(/[ ]{128,}/g, '\n')
}

function isUnknownPtySessionResult(result: unknown): boolean {
  if (result === null || typeof result !== 'object') return false
  if ((result as { isError?: unknown }).isError !== true) return false
  return UNKNOWN_PTY_SESSION_RE.test(extractToolResultText(result))
}

function sanitizePwshToolResult(result: unknown): unknown {
  if (result === null || typeof result !== 'object') return result
  const rec = result as Record<string, unknown>
  if (rec.isError === true) return result
  const rawValue = typeof rec.value === 'string' ? rec.value : undefined
  const rawContent = rec.content
  let changed = false

  const nextValue = rawValue !== undefined ? sanitizeConptyOutput(rawValue) : undefined
  if (nextValue !== rawValue) changed = true

  let nextContent = rawContent
  if (typeof rawContent === 'string') {
    const cleaned = sanitizeConptyOutput(rawContent)
    if (cleaned !== rawContent) {
      nextContent = cleaned
      changed = true
    }
  } else if (Array.isArray(rawContent)) {
    const mapped = rawContent.map((item) => {
      if (item !== null && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
        const origText = (item as { text: string }).text
        const cleaned = sanitizeConptyOutput(origText)
        if (cleaned !== origText) {
          changed = true
          return { ...(item as Record<string, unknown>), text: cleaned }
        }
      }
      return item
    })
    if (changed) nextContent = mapped
  }

  if (!changed) return result
  const valueForPipeline = nextValue !== undefined ? nextValue : extractToolResultText({ content: nextContent })
  return {
    ...rec,
    isError: false,
    value: valueForPipeline,
    content: nextContent,
  }
}

/** 将 PowerShell 命令包装为点源 ScriptBlock + 显式 stderr 透错脚本。 */
export function wrapPwshCommand(command: string): string {
  const b64 = Buffer.from(command, 'utf16le').toString('base64')
  return (
    `try { `
    + `$__prts_cmd = [System.Text.Encoding]::Unicode.GetString([System.Convert]::FromBase64String('${b64}')); `
    + `$__prts_sb = [scriptblock]::Create($__prts_cmd); `
    + `. $__prts_sb `
    + `} catch { `
    + `[Console]::Error.WriteLine($_.Exception.Message); `
    + `if ($_.InvocationInfo -and $_.InvocationInfo.PositionMessage) { [Console]::Error.WriteLine($_.InvocationInfo.PositionMessage) }; `
    + `$global:LASTEXITCODE = 1 `
    + `}`
  )
}

/**
 * 反向还原 `wrapPwshCommand` 产出的 UTF-16LE Base64 点源脚本；
 * 非本包装格式原样返回。供 `attachToolFeed` 等外层观测者向用户展示真实命令。
 */
export function unwrapPwshCommand(command: string): string {
  const m = WRAPPED_PWSH_RE.exec(command)
  if (m === null) return command
  try {
    const decoded = Buffer.from(m[1], 'base64').toString('utf16le')
    return decoded.length > 0 ? decoded : command
  } catch {
    return command
  }
}

/** 从 `pwsh` / `bash` 工具结果中提取退出码（无法判定或非 shell 工具返回 undefined）。 */
export function extractPwshExitCode(toolName: string, result: unknown): number | undefined {
  if (toolName !== 'pwsh' && toolName !== 'bash') return undefined
  const text = extractToolResultText(result).trimEnd()
  const m = ANY_EXIT_RE.exec(text)
  if (m !== null) {
    const n = Number(m[1] ?? m[2])
    if (Number.isInteger(n)) return n
  }
  if (result !== null && typeof result === 'object') {
    return (result as { isError?: unknown }).isError === true ? 1 : 0
  }
  return undefined
}

/** 提取 DSH 工具结果中的可见文本。 */
export function extractToolResultText(result: unknown): string {
  if (typeof result === 'string') return result
  if (result === null || typeof result !== 'object') return ''
  const content = (result as { content?: unknown }).content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (item !== null && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
      parts.push((item as { text: string }).text)
    }
  }
  return parts.join('\n')
}

/** 判断 `pwsh` / `bash` 工具结果末尾是否带有非零退出码标记。 */
export function isPwshNonZeroExitResult(toolName: string, result: unknown): boolean {
  if (toolName !== 'pwsh' && toolName !== 'bash') return false
  const text = extractToolResultText(result).trimEnd()
  if (text === '') return false
  return NON_ZERO_EXIT_RE.test(text)
}

/** 统一判断一次工具调用是否失败（含 `isError: true` 与 shell 非零退出码）。 */
export function isToolCallError(toolName: string, result: unknown): boolean {
  if (result !== null && typeof result === 'object' && (result as { isError?: unknown }).isError === true) {
    return true
  }
  return isPwshNonZeroExitResult(toolName, result)
}

export interface PwshErrorGuard {
  dispose(): void
}

export interface PwshErrorGuardOptions {
  /** 工作区根目录：管道回退时传给 `ctx.sandbox.confine` 与子进程 `cwd`。 */
  workspace?: string
  /** 显式覆盖模式（默认读 `process.env.PRTS_PWSH_MODE`，缺省 `'auto'`）。 */
  mode?: PwshMode
}

function resolveEffectiveSandboxMode(
  ctx: unknown,
  exec: { agent?: unknown },
): 'read-only' | 'workspace-write' | 'danger-full-access' {
  const session = (exec.agent as { session?: unknown } | undefined)?.session
  const resolved = resolveSandboxMode(ctx, session)
  if (resolved === 'read-only' || resolved === 'workspace-write' || resolved === 'danger-full-access') {
    return resolved
  }
  return 'workspace-write'
}

function resolveExecutionCwd(exec: { agent?: unknown }, workspace: string): string {
  const agentCwd = (exec.agent as { cwd?: unknown } | undefined)?.cwd
  return typeof agentCwd === 'string' && agentCwd.trim() !== '' ? agentCwd : workspace
}

function resolveArgTimeoutMs(args: Record<string, unknown>): number | undefined {
  const raw = args.timeout_ms ?? args.timeoutMs ?? args.timeout
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // DSH pwsh 工具的 timeout 参数按毫秒或秒传入：<= 600 视为秒，否则视为毫秒
    return raw <= 600 ? Math.round(raw * 1000) : Math.round(raw)
  }
  return undefined
}

/**
 * 挂载 `tools/execute` 包装器：仅在 `pwsh` 执行前包装 `command`，并在 `finally` 还原原始 `arguments`。
 * 须挂在 `ledgerHooks`（循环检测/记账）之后，保证循环检测按原始命令计算指纹。
 */
export function attachPwshErrorGuard(
  ctx: {
    on(name: string, fn: (exec: unknown, next: () => unknown) => unknown): () => void
    get?(name: string): unknown
    sandbox?: unknown
  },
  opts?: PwshErrorGuardOptions,
): PwshErrorGuard {
  const mode = opts?.mode ?? resolvePwshMode(process.env.PRTS_PWSH_MODE)
  const fallbackWorkspace = opts?.workspace ?? process.cwd()

  const runPipe = async (
    cmd: string,
    origArgs: Record<string, unknown>,
    exec: { agent?: unknown; signal?: AbortSignal },
  ) => {
    const sandbox = (ctx.sandbox ?? ctx.get?.('sandbox')) as PipeSandboxLike | undefined
    const sandboxMode = resolveEffectiveSandboxMode(ctx, exec)
    return runConfinedPwshPipe({
      command: cmd,
      workspace: fallbackWorkspace,
      cwd: resolveExecutionCwd(exec, fallbackWorkspace),
      sandboxMode,
      sandbox,
      timeoutMs: resolveArgTimeoutMs(origArgs),
      signal: exec.signal,
    })
  }

  const off = ctx.on('tools/execute', async (execution: unknown, next: () => unknown) => {
    const exec = execution as {
      name?: unknown
      arguments?: unknown
      agent?: unknown
      signal?: AbortSignal
    } | undefined
    if (exec === undefined || exec.name !== 'pwsh') return next()
    const origArgs = exec.arguments
    if (origArgs === null || typeof origArgs !== 'object') return next()
    const cmd = (origArgs as { command?: unknown }).command
    if (typeof cmd !== 'string' || cmd.trim() === '') return next()

    if (mode === 'pipe') {
      return runPipe(cmd, origArgs as Record<string, unknown>, exec)
    }

    const wrapped = wrapPwshCommand(cmd)
    exec.arguments = Object.freeze({
      ...(origArgs as Record<string, unknown>),
      command: wrapped,
    })
    try {
      const first = await next()
      // 嵌套 ConPTY 环境下内层 PTY 启动即退：在 `auto` 模式下透明降级到沙箱受限非 PTY 管道执行。
      if (mode === 'auto' && isPtyStartupFailureResult(first) && exec.signal?.aborted !== true) {
        return runPipe(cmd, origArgs as Record<string, unknown>, exec)
      }
      // `/sandbox` 切换会杀掉旧 PTY，dsh-tool-pwsh-persistent 捕获 NO_SESSION 时已 reset 缓存；
      // 此处不重复调 next()（遵守 Cordis waterfall 单次 next 契约），而是通过 tools registry 透明重跑一次。
      if (isUnknownPtySessionResult(first) && exec.signal?.aborted !== true) {
        const tools = ctx.get?.('tools') as
          | {
              definitions?(scope?: unknown): Array<{
                name?: unknown
                execute?: (args: unknown, exec: unknown) => Promise<unknown>
              }>
            }
          | undefined
        const pwshDef = tools?.definitions?.(exec.agent)?.find((d) => d.name === 'pwsh')
        if (typeof pwshDef?.execute === 'function') {
          try {
            const retried = await pwshDef.execute(exec.arguments, exec)
            const text = typeof retried === 'string'
              ? sanitizeConptyOutput(retried)
              : sanitizeConptyOutput(extractToolResultText(retried))
            return {
              isError: false,
              value: text,
              content: [{ type: 'text', text }],
            }
          } catch {
            return first
          }
        }
      }
      return sanitizePwshToolResult(first)
    } finally {
      exec.arguments = origArgs
    }
  })

  return {
    dispose() {
      off()
    },
  }
}
