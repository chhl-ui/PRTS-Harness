/**
 * `chat:serve` 进程内日志落盘器（`<dataRoot>/serve.log`）：
 *
 * 背景：在 Windows 上由父进程（如桌面端 Electron）用 `openSync` 传 fd 给 `spawn(..., { detached: true })`
 * 会在父进程退出后把后台 `chat:serve` 写崩，因此 `main.cjs` 采用 `stdio: 'ignore'`。
 * 为保留后台服务端的启动预设、探活警告与异常现场，由 `chat:serve` 进程自身每次按行追加写入
 * `<dataRoot>/serve.log`（超过 `maxBytes` 自动单级轮转为 `serve.log.1`），写盘失败静默吞掉不影响服务。
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { format } from 'node:util'

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024

export interface ServeFileLoggerOptions {
  dataRoot: string
  maxBytes?: number
  env?: Record<string, string | undefined>
  /** 若为 `true`，拦截 `console.error` 同步写盘并继续转发给原始 `console.error`。 */
  attachConsoleError?: boolean
  /** 测试注入或自定义转发出口。 */
  sink?: (formatted: string) => void
}

export interface ServeFileLogger {
  readonly logPath: string
  write(line: string): void
  dispose(): void
}

export function installServeFileLogger(opts: ServeFileLoggerOptions): ServeFileLogger {
  const env = opts.env ?? process.env
  const enabled = env.PRTS_SERVE_LOG !== 'off'
  const maxBytes = Math.max(128, opts.maxBytes ?? DEFAULT_MAX_BYTES)
  const logPath = join(opts.dataRoot, 'serve.log')
  const backupPath = join(opts.dataRoot, 'serve.log.1')

  const appendDisk = (formatted: string): void => {
    if (!enabled) return
    try {
      mkdirSync(opts.dataRoot, { recursive: true })
      const entry = `[${new Date().toISOString()}] ${formatted}\n`
      try {
        const st = statSync(logPath)
        if (st.size + Buffer.byteLength(entry, 'utf8') > maxBytes) {
          renameSync(logPath, backupPath)
        }
      } catch { /* 文件尚不存在或轮转失败忽略 */ }
      appendFileSync(logPath, entry, 'utf8')
    } catch { /* 日志落盘失败绝不干扰服务端运行 */ }
  }

  const write = (line: string): void => {
    const clean = line.endsWith('\n') ? line.slice(0, -1) : line
    appendDisk(clean)
    opts.sink?.(clean)
  }

  let origError: typeof console.error | undefined
  if (opts.attachConsoleError === true && enabled) {
    origError = console.error.bind(console)
    console.error = (...args: unknown[]) => {
      const msg = format(...args)
      appendDisk(msg)
      origError?.(...args)
    }
  }

  return {
    logPath,
    write,
    dispose() {
      if (origError !== undefined) {
        console.error = origError
        origError = undefined
      }
    },
  }
}
