/**
 * K3 生产守护入口（`npm run chat:supervised`）：
 * 在 Windows kill-on-close Job Object 内拉起 `src/cli/chat-serve.ts`，提供进程外分级停止、
 * 心跳 Watchdog 与崩溃限额重启，并将所有者停止管道原子发布至 `<dataRoot>/supervisor.endpoint`。
 *
 * K5 manifest 完整性校验默认 opt-in：仅当显式设置 `PRTS_INTEGRITY_MANIFEST` 时启用，
 * 避免开发期未重签 manifest 阻塞日常启动。
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Supervisor, type SupervisorConfig } from '../supervisor/index.ts'
import { ownerPipeName } from '../supervisor/protocol.ts'

export const SUPERVISOR_ENDPOINT_FILE = 'supervisor.endpoint'
export const DEFAULT_HEARTBEAT_MS = 5000
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_RESTARTS = 3
export const DEFAULT_RESTART_WINDOW_MS = 60_000

export interface ParsedSupervisorEnv {
  dataRoot: string
  workspace: string
  configPath: string
  heartbeatMs: number
  heartbeatTimeoutMs: number
  maxRestarts: number
  restartWindowMs: number
  integrityManifestPath?: string
  integrityInstallRoot?: string
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

export function parseSupervisorEnv(env: Record<string, string | undefined>): ParsedSupervisorEnv {
  const dataRoot = env.PRTS_DATA_ROOT?.trim()
  const workspace = env.PRTS_WORKSPACE?.trim()
  const configPath = env.PRTS_CONFIG?.trim()
  if (!dataRoot || !workspace || !configPath) {
    throw new Error('prts chat:supervised: 需要 PRTS_DATA_ROOT / PRTS_WORKSPACE / PRTS_CONFIG 三个环境变量')
  }
  const heartbeatMs = parsePositiveInt(env.PRTS_HEARTBEAT_MS, DEFAULT_HEARTBEAT_MS)
  const heartbeatTimeoutMs = parsePositiveInt(
    env.PRTS_HEARTBEAT_TIMEOUT_MS,
    Math.max(DEFAULT_HEARTBEAT_TIMEOUT_MS, heartbeatMs * 3),
  )
  const maxRestarts = parsePositiveInt(env.PRTS_SUPERVISOR_MAX_RESTARTS, DEFAULT_MAX_RESTARTS)
  const restartWindowMs = parsePositiveInt(env.PRTS_SUPERVISOR_WINDOW_MS, DEFAULT_RESTART_WINDOW_MS)
  const manifest = env.PRTS_INTEGRITY_MANIFEST?.trim()
  const installRoot = env.PRTS_INTEGRITY_INSTALL_ROOT?.trim()
  return {
    dataRoot,
    workspace,
    configPath,
    heartbeatMs,
    heartbeatTimeoutMs,
    maxRestarts,
    restartWindowMs,
    ...(manifest ? { integrityManifestPath: manifest, integrityInstallRoot: installRoot || process.cwd() } : {}),
  }
}

export function buildSupervisorConfig(
  parsed: ParsedSupervisorEnv,
  opts: { cwd: string; ownerPipeShortName: string; nodePath?: string },
): SupervisorConfig {
  const config: SupervisorConfig = {
    dataRoot: parsed.dataRoot,
    workspace: parsed.workspace,
    configPath: parsed.configPath,
    ownerPipeName: opts.ownerPipeShortName,
    runtime: {
      command: opts.nodePath ?? process.execPath,
      args: ['--disable-warning=ExperimentalWarning', 'src/cli/chat-serve.ts'],
      cwd: opts.cwd,
    },
    timeouts: {
      heartbeatMs: parsed.heartbeatMs,
      heartbeatTimeoutMs: parsed.heartbeatTimeoutMs,
    },
    restart: {
      maxRestarts: parsed.maxRestarts,
      windowMs: parsed.restartWindowMs,
    },
  }
  if (parsed.integrityManifestPath !== undefined) {
    config.integrity = {
      installRoot: parsed.integrityInstallRoot ?? opts.cwd,
      manifestPath: parsed.integrityManifestPath,
      entries: () => [],
    }
  }
  return config
}

async function runSupervisorMain(): Promise<void> {
  let parsed: ParsedSupervisorEnv
  try {
    parsed = parseSupervisorEnv(process.env)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(2)
  }

  const shortName = `serve-${process.pid}-${Date.now().toString(36)}`
  const fullOwnerPipe = ownerPipeName(shortName)
  const config = buildSupervisorConfig(parsed, { cwd: process.cwd(), ownerPipeShortName: shortName })
  const endpointPath = join(parsed.dataRoot, SUPERVISOR_ENDPOINT_FILE)
  const tmpPath = `${endpointPath}.tmp`

  const supervisor = await Supervisor.start(config)
  mkdirSync(parsed.dataRoot, { recursive: true })
  writeFileSync(
    tmpPath,
    JSON.stringify({ ownerPipe: fullOwnerPipe, pid: process.pid, startedAt: Date.now() }),
    'utf8',
  )
  renameSync(tmpPath, endpointPath)
  console.error(`prts chat:supervised — 守护进程已启动（pid=${process.pid}，端点=${endpointPath}）`)

  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.error(`prts chat:supervised — 收到 ${signal}，正在执行 K3 分级停机…`)
    try { rmSync(endpointPath, { force: true }) } catch { /* 已删 */ }
    try { await supervisor.shutdown() } finally {
      process.exit(0)
    }
  }

  process.on('SIGINT', () => { void shutdown('SIGINT') })
  process.on('SIGTERM', () => { void shutdown('SIGTERM') })

  // 监测所有者经控制管道下发 S2/S3 停机（state 转 stopped-by-owner）或重启耗尽（failed），
  // 退出守护进程并清理 endpoint，避免死壳常驻。
  const watcher = setInterval(() => {
    const st = supervisor.status()
    if (st.state === 'stopped-by-owner' || st.state === 'failed') {
      clearInterval(watcher)
      if (!shuttingDown) {
        shuttingDown = true
        console.error(`prts chat:supervised — 守护状态进入 ${st.state}，清理并退出`)
        if (existsSync(endpointPath)) {
          try { rmSync(endpointPath, { force: true }) } catch { /* 已删 */ }
        }
        void supervisor.shutdown().finally(() => {
          process.exit(st.state === 'failed' ? 1 : 0)
        })
      }
    }
  }, 500)
  watcher.unref?.()
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  void runSupervisorMain().catch((err) => {
    console.error(`prts chat:supervised — 启动失败：${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
