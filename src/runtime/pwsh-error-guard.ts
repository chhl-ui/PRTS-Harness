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

const NON_ZERO_EXIT_RE = /(?:\[exit code: ([1-9]\d*)\]|\[shell exited: code ([1-9]\d*)\])$/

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

/**
 * 挂载 `tools/execute` 包装器：仅在 `pwsh` 执行前包装 `command`，并在 `finally` 还原原始 `arguments`。
 * 须挂在 `ledgerHooks`（循环检测/记账）之后，保证循环检测按原始命令计算指纹。
 */
export function attachPwshErrorGuard(
  ctx: { on(name: string, fn: (exec: unknown, next: () => unknown) => unknown): () => void },
): PwshErrorGuard {
  const off = ctx.on('tools/execute', async (execution: unknown, next: () => unknown) => {
    const exec = execution as { name?: unknown; arguments?: unknown } | undefined
    if (exec === undefined || exec.name !== 'pwsh') return next()
    const origArgs = exec.arguments
    if (origArgs === null || typeof origArgs !== 'object') return next()
    const cmd = (origArgs as { command?: unknown }).command
    if (typeof cmd !== 'string' || cmd.trim() === '') return next()

    const wrapped = wrapPwshCommand(cmd)
    exec.arguments = Object.freeze({
      ...(origArgs as Record<string, unknown>),
      command: wrapped,
    })
    try {
      return await next()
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
