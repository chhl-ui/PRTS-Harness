/**
 * Windows 嵌套 ConPTY 下 `pwsh` 的沙箱受限非 PTY 管道回退。
 *
 * 背景：
 * 在 IDE / CI / 代理宿主等外层已存在 ConPTY 的终端树中，DSH `dsh-tool-pwsh-persistent`
 * 内部再次创建 ConPTY 会触发 `Error: PTY shell exited during startup`。
 *
 * 安全红线（与 `docs/guides/sandbox-and-owner-channel.md` 同源）：
 * - 在 `read-only` / `workspace-write` 档位下**必须**经 `ctx.sandbox.confine(argv, policy, signal)`
 *   包装后执行，与 ConPTY 路径共享同一 AppContainer（U3 读隔离）与 local ACL（K2b 写隔离）；
 * - `ctx.sandbox` 缺失或 `confine()` 抛错一律 fail-closed 返回错误，绝不降级成无沙箱直跑；
 * - 仅当会话显式处于 `danger-full-access` 档位时绕过 `confine`。
 */
import { spawn, spawnSync } from 'node:child_process'
import { resolvePwshExecutable } from '../sandbox/pwsh-bin.ts'

export type PwshMode = 'auto' | 'pipe' | 'pty'

export interface PipeSandboxPolicy {
  mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  workspaceRoot: string
}

export interface PipeConfinedArgv {
  argv: readonly string[]
  env?: Record<string, string | undefined>
  dispose?: () => void | Promise<void>
}

export interface PipeSandboxLike {
  confine(
    argv: readonly string[],
    policy: PipeSandboxPolicy,
    signal?: AbortSignal,
  ): Promise<PipeConfinedArgv>
}

export interface PwshPipeToolResult {
  isError: boolean
  value: string
  content: Array<{ type: 'text'; text: string }>
}

export interface RunConfinedPwshPipeOptions {
  command: string
  workspace: string
  cwd?: string
  sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access'
  sandbox: PipeSandboxLike | undefined
  timeoutMs?: number
  signal?: AbortSignal
  maxOutputBytes?: number
}

const PTY_STARTUP_FAILURE_RE = /PTY shell exited during startup/i
const DEFAULT_PIPE_TIMEOUT_MS = 60_000
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024

export function resolvePwshMode(raw?: string): PwshMode {
  const v = raw?.trim().toLowerCase()
  if (v === 'pipe' || v === 'pty' || v === 'auto') return v
  return 'auto'
}

function extractText(result: unknown): string {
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

export function isPtyStartupFailureResult(result: unknown): boolean {
  if (result === null || typeof result !== 'object') return false
  if ((result as { isError?: unknown }).isError !== true) return false
  return PTY_STARTUP_FAILURE_RE.test(extractText(result))
}

function makeErrorResult(message: string): PwshPipeToolResult {
  const text = message.startsWith('Error:') ? message : `Error: ${message}`
  return {
    isError: true,
    value: text,
    content: [{ type: 'text', text }],
  }
}

function makeOkResult(text: string): PwshPipeToolResult {
  return {
    isError: false,
    value: text,
    content: [{ type: 'text', text }],
  }
}

function killProcessTreeBestEffort(pid: number | undefined): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 3000,
      })
    } catch { /* ignore */ }
  }
}

/**
 * 经由 `ctx.sandbox.confine`（非 danger-full-access 强制）以纯管道方式执行单次 PowerShell 命令。
 */
export async function runConfinedPwshPipe(opts: RunConfinedPwshPipeOptions): Promise<PwshPipeToolResult> {
  if (opts.signal?.aborted) {
    return makeErrorResult('pwsh pipe execution aborted')
  }

  const utf8Script = [
    '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    opts.command,
  ].join('\n')
  const encoded = Buffer.from(utf8Script, 'utf16le').toString('base64')
  const pwshBin = resolvePwshExecutable()
  const rawArgv = [pwshBin, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]

  let confined: PipeConfinedArgv | undefined
  let spawnArgv: readonly string[] = rawArgv
  let spawnEnv: NodeJS.ProcessEnv = process.env

  if (opts.sandboxMode !== 'danger-full-access') {
    if (opts.sandbox === undefined || typeof opts.sandbox.confine !== 'function') {
      return makeErrorResult(
        `sandbox service unavailable for pwsh pipe fallback (mode=${opts.sandboxMode}); refusing unconfined execution`,
      )
    }
    try {
      confined = await opts.sandbox.confine(
        rawArgv,
        { mode: opts.sandboxMode, workspaceRoot: opts.workspace },
        opts.signal,
      )
      spawnArgv = confined.argv
      if (confined.env !== undefined) {
        spawnEnv = { ...process.env, ...confined.env }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return makeErrorResult(`sandbox confine failed for pwsh pipe fallback: ${msg}`)
    }
  }

  if (spawnArgv.length === 0) {
    try { await confined?.dispose?.() } catch { /* ignore */ }
    return makeErrorResult('sandbox confine returned empty argv')
  }

  const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? opts.timeoutMs
    : DEFAULT_PIPE_TIMEOUT_MS
  const maxBytes = typeof opts.maxOutputBytes === 'number' && opts.maxOutputBytes > 0
    ? opts.maxOutputBytes
    : DEFAULT_MAX_OUTPUT_BYTES

  try {
    return await new Promise<PwshPipeToolResult>((resolvePromise) => {
      const child = spawn(spawnArgv[0], spawnArgv.slice(1), {
        cwd: opts.cwd ?? opts.workspace,
        env: spawnEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })

      const chunks: Buffer[] = []
      let totalBytes = 0
      let truncated = false
      let settled = false
      let timedOut = false
      let aborted = false

      const finish = (res: PwshPipeToolResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
        resolvePromise(res)
      }

      const appendChunk = (buf: Buffer) => {
        if (truncated) return
        if (totalBytes + buf.length > maxBytes) {
          const remain = Math.max(0, maxBytes - totalBytes)
          if (remain > 0) chunks.push(buf.subarray(0, remain))
          totalBytes = maxBytes
          truncated = true
        } else {
          chunks.push(buf)
          totalBytes += buf.length
        }
      }

      child.stdout?.on('data', (d: Buffer | string) => {
        appendChunk(Buffer.isBuffer(d) ? d : Buffer.from(d, 'utf8'))
      })
      child.stderr?.on('data', (d: Buffer | string) => {
        appendChunk(Buffer.isBuffer(d) ? d : Buffer.from(d, 'utf8'))
      })

      const onAbort = () => {
        aborted = true
        killProcessTreeBestEffort(child.pid)
        try { child.kill() } catch { /* ignore */ }
      }
      if (opts.signal !== undefined) {
        opts.signal.addEventListener('abort', onAbort, { once: true })
      }

      const timer = setTimeout(() => {
        timedOut = true
        killProcessTreeBestEffort(child.pid)
        try { child.kill() } catch { /* ignore */ }
      }, timeoutMs)
      timer.unref?.()

      child.on('error', (err) => {
        finish(makeErrorResult(`pwsh pipe spawn failed: ${err.message}`))
      })

      child.on('close', (code) => {
        let output = Buffer.concat(chunks).toString('utf8').replace(/\r\n/g, '\n').trimEnd()
        if (truncated) {
          output = output ? `${output}\n[output truncated]` : '[output truncated]'
        }
        if (aborted) {
          finish(makeErrorResult('pwsh pipe execution aborted'))
          return
        }
        if (timedOut) {
          const msg = output
            ? `pwsh pipe timed out after ${timeoutMs}ms\n${output}`
            : `pwsh pipe timed out after ${timeoutMs}ms`
          finish(makeErrorResult(msg))
          return
        }
        const exitCode = typeof code === 'number' ? code : 1
        if (exitCode !== 0) {
          const withCode = output ? `${output}\n[exit code: ${exitCode}]` : `[exit code: ${exitCode}]`
          finish(makeOkResult(withCode))
          return
        }
        finish(makeOkResult(output))
      })
    })
  } finally {
    try { await confined?.dispose?.() } catch { /* ignore */ }
  }
}
