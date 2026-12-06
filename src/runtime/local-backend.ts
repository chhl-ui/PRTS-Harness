/**
 * 本地模型后端的自动拉起（生命周期**跟随 PRTS**）。
 *
 * 背景：PRTS 的本地预设（Strata / llama.cpp）此前只做探活，端点没起时只打印
 * 「模型后端不可达」，要求博士先手动执行启动脚本。这里补上「启动时顺手拉起」。
 *
 * ## 生命周期：跟随 PRTS，不是脱离
 *
 * 2026-12-05 实测：`chat-serve` 跑在 supervisor 的 **kill-on-close Job Object** 内
 * （`src/supervisor/job-host.ts`），Node 的 `detached: true` 在 Windows 上**逃不出 Job**
 * ——它只影响控制台/CTRL 处理，不带 `CREATE_BREAKAWAY_FROM_JOB`。所以派生出来的后端
 * 必然随 PRTS（serve 一代 / 守护进程 / 桌面端）退出而被杀。这不是缺陷而是选定的口径：
 * 不留孤儿进程占 20 GiB 显存 + 44 GiB 提交。代价是每次启动 PRTS 都要重新加载（实测 ~20s）。
 *
 * ## 租约必须带持有者 pid（只比 mtime 会挡住拉起）
 *
 * 后端既然跟随 PRTS，上一代退出时它一定已经死了。旧实现只看锁文件 mtime（120s TTL），
 * 于是「上一代刚退出、这一代马上启动」会判定成「另一实例正在拉起」而**不拉起**——
 * 2026-12-05 08:29:36 那一代正是这样带着死端点启动，用户看到的就是「模型根本没被拉起」。
 * 现在租约记 `{ pid, at }`：持有者进程不在了，租约立即失效。读不出 pid 的旧格式同样作废。
 *
 * ## 加载窗口
 *
 * 拉起后端到就绪有 20–120s。这期间发消息会挂到回合超时（默认 120s），所以入口把
 * `waitForLocalBackend` 接到首轮之前（见 `chat.ts` 的 `awaitBackendReady`）：等就绪再发，
 * 期间打进度。**不在 `startRuntime` 之前阻塞等待**——桌面端 `prts:serve-restart` 只给
 * 新端点 25s，阻塞启动会把它打成「未在 25s 内发布端点」。
 *
 * ## 引擎互斥（16 GB 卡只装得下一个本地模型）
 *
 * 2026-12-05 17:08 实测：桌面端在 strata 预设下又拉了 llama-server（18080，~14 GiB，detached
 * 不在 Job 内），随后 strata 启动时 `only 0 MiB free … shrinking the expert cache` 并静默死掉。
 * 所以派生前先停掉**其他本地预设**里 baseUrl 不同、且 `/v1/models` 可达的引擎：只看
 * `MODEL_PROFILES` 里写死的回环端口，只在它确实是 LLM 服务时动手（按端口查 PID → taskkill /T /F）。
 *
 * ## 提前失败
 *
 * 派生的启动进程（`cmd /c *.cmd` 前台跑引擎）非零退出 = 引擎已死：`waitForLocalBackend`
 * 立即返回，不再等满 180s。退出码 0 不快速失败（可能是自行转后台的启动器）。
 *
 * 约束：
 * - 只认代码内固定的 `profile.startCommand`，不接受模型或用户拼接的命令；
 * - 调用方必须在 `connectControl` 之后调用（K3 红线：派生子进程前先接管控制管道）；
 * - 端点已可达时绝不重复拉起。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { MODEL_PROFILES, type ModelProfile } from './model-profile.ts'

/** 只依赖 `unref()` 的最小子集，测试可注入替身；真实 ChildProcess 额外提供 `once('exit')` 清理租约。 */
export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: { detached: boolean; stdio: 'ignore'; windowsHide: boolean },
) => {
  unref: () => void
  once?: (event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void) => unknown
}

/** 拉起租约：持有者 pid + 写入时刻。 */
interface StartLease {
  pid: number
  at: number
}

export interface EnsureLocalBackendOptions {
  fetchImpl?: typeof fetch
  spawnImpl?: SpawnLike
  /** 探活超时（ms），默认 2500。 */
  probeTimeoutMs?: number
  /** 拉起租约文件；两代入口共享同一路径时避免重复拉起。 */
  lockPath?: string
  /** 租约有效期（ms），默认 120000。持有者进程已死时租约不看 TTL，立即失效。 */
  lockTtlMs?: number
  now?: () => number
  /** 进程存活判定（默认 `process.kill(pid, 0)`）；测试可注入。 */
  pidAlive?: (pid: number) => boolean
  /** 参与互斥检查的预设（默认 `MODEL_PROFILES`）。 */
  conflictProfiles?: readonly ModelProfile[]
  /** 停掉监听某回环端口的进程（默认 netstat 查 PID + taskkill）；测试必须注入。 */
  stopListener?: (port: number) => Promise<{ stopped: boolean; detail: string }>
  sleepImpl?: (ms: number) => Promise<void>
  log?: (line: string) => void
}

/** 本进程派生的启动进程的退出记录，按规范化 baseUrl 索引；供 `waitForLocalBackend` 提前失败。 */
const spawnedExits = new Map<string, { code: number | null; signal: NodeJS.Signals | null }>()

function normBase(url: string): string {
  return url.replace(/\/+$/, '')
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

function loopbackPort(base: string): number | undefined {
  try {
    const u = new URL(base)
    if (!LOOPBACK_HOSTS.has(u.hostname)) return undefined
    const port = Number(u.port === '' ? (u.protocol === 'https:' ? 443 : 80) : u.port)
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined
  } catch {
    return undefined
  }
}

function execFileText(cmd: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, [...args], { windowsHide: true, timeout: timeoutMs }, (_err, stdout) => {
      resolve(typeof stdout === 'string' ? stdout : '')
    })
  })
}

/** 从 `netstat -ano -p TCP` 输出里取监听指定端口的 PID（导出供测试）。 */
export function parseListeningPids(netstat: string, port: number): number[] {
  const pids = new Set<number>()
  for (const line of netstat.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 5 || cols[0] !== 'TCP' || cols[3] !== 'LISTENING') continue
    if (!cols[1].endsWith(`:${port}`)) continue
    const pid = Number(cols[4])
    if (Number.isInteger(pid) && pid > 0) pids.add(pid)
  }
  return [...pids]
}

async function defaultStopListener(port: number): Promise<{ stopped: boolean; detail: string }> {
  if (process.platform !== 'win32') return { stopped: false, detail: '仅 Windows 自动停止' }
  const pids = parseListeningPids(await execFileText('netstat', ['-ano', '-p', 'TCP'], 5000), port)
    .filter((pid) => pid !== process.pid)
  if (pids.length === 0) return { stopped: false, detail: `未找到监听 ${port} 的进程` }
  for (const pid of pids) {
    await execFileText('taskkill', ['/PID', String(pid), '/T', '/F'], 8000)
  }
  return { stopped: true, detail: `pid ${pids.join(',')}` }
}

async function probeOk(fetchImpl: typeof fetch, base: string, timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetchImpl(`${base}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) })
    return res.ok
  } catch {
    return false
  }
}

/** 停掉占着显存的其他本地引擎（见文件头「引擎互斥」）。不抛。 */
async function stopConflictingBackends(
  base: string,
  fetchImpl: typeof fetch,
  probeTimeoutMs: number,
  opts: EnsureLocalBackendOptions,
): Promise<void> {
  const stop = opts.stopListener ?? defaultStopListener
  const sleep = opts.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }))
  const seen = new Set<string>([base])
  for (const p of opts.conflictProfiles ?? MODEL_PROFILES) {
    if (p.baseUrl === '') continue
    const other = normBase(p.baseUrl)
    if (seen.has(other)) continue
    seen.add(other)
    const port = loopbackPort(other)
    if (port === undefined) continue
    if (!await probeOk(fetchImpl, other, probeTimeoutMs)) continue
    try {
      const r = await stop(port)
      opts.log?.(`[prts] 另一本地引擎占着显存（${other}）：${r.stopped ? `已停止（${r.detail}）` : `未能停止（${r.detail}）`}`)
      if (!r.stopped) continue
      // 等端口释放（显存随进程退出归还），最多 ~10s
      for (let i = 0; i < 20 && await probeOk(fetchImpl, other, probeTimeoutMs); i++) await sleep(500)
    } catch (e) {
      opts.log?.(`[prts] 停止冲突引擎失败（${other}）：${String((e as Error | undefined)?.message ?? e)}`)
    }
  }
}

export interface EnsureLocalBackendResult {
  action: 'skipped' | 'ready' | 'starting' | 'started' | 'failed'
  detail: string
}

/** `process.kill(pid, 0)` 探存活：抛错即不在；`EPERM` 表示存在但无权限，按活着算。 */
function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as { code?: unknown }).code === 'EPERM'
  }
}

/** 读租约；读不出 / 旧格式（纯毫秒数）/ 字段不合法一律返回 undefined（= 当失效）。 */
function readLease(path: string): StartLease | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const pid = (parsed as { pid?: unknown }).pid
    const at = (parsed as { at?: unknown }).at
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined
    if (typeof at !== 'number' || !Number.isFinite(at)) return undefined
    return { pid, at }
  } catch {
    return undefined
  }
}

/** 仅当租约仍属于当前进程时删掉它，避免误删其他活实例持有的租约。 */
function clearOwnLease(lockPath: string | undefined, ownerPid: number): void {
  if (lockPath === undefined) return
  try {
    const lease = readLease(lockPath)
    if (lease !== undefined && lease.pid === ownerPid) {
      rmSync(lockPath, { force: true })
    }
  } catch {
    // 清理失败不影响主流程
  }
}

/**
 * 确保本地后端可用：先探活，已可达直接返回；不可达且**有活着的持有者**持租约则不重复拉起；
 * 否则派生 `startCommand` 并立即返回（加载由 `waitForLocalBackend` 等）。
 */
export async function ensureLocalBackend(
  profile: ModelProfile,
  opts: EnsureLocalBackendOptions = {},
): Promise<EnsureLocalBackendResult> {
  const argv = profile.startCommand
  if (argv === undefined || argv.length === 0) {
    return { action: 'skipped', detail: '该预设没有本地启动命令' }
  }
  if (profile.baseUrl === '') {
    return { action: 'skipped', detail: '该预设没有本地端点' }
  }
  const base = normBase(profile.baseUrl)
  const fetchImpl = opts.fetchImpl ?? fetch
  const probeTimeoutMs = Math.max(250, Math.floor(opts.probeTimeoutMs ?? 2500))
  if (await probeOk(fetchImpl, base, probeTimeoutMs)) return { action: 'ready', detail: `${base} 已就绪` }

  const now = opts.now ?? Date.now
  const pidAlive = opts.pidAlive ?? defaultPidAlive
  const lockTtlMs = Math.max(1000, Math.floor(opts.lockTtlMs ?? 120_000))
  if (opts.lockPath !== undefined) {
    try {
      const lease = readLease(opts.lockPath)
      if (lease !== undefined && pidAlive(lease.pid) && now() - lease.at < lockTtlMs) {
        return { action: 'starting', detail: `另一实例（pid ${lease.pid}）正在拉起` }
      }
      mkdirSync(dirname(opts.lockPath), { recursive: true })
      writeFileSync(opts.lockPath, JSON.stringify({ pid: process.pid, at: now() }), 'utf8')
    } catch {
      // 租约写不进去不阻断拉起（只是少一层去重）
    }
  }

  if (opts.spawnImpl === undefined && isAbsolute(argv[0]) && !existsSync(argv[0])) {
    const detail = `启动脚本不存在：${argv[0]}`
    opts.log?.(`[prts] 本地后端拉起失败：${detail}`)
    clearOwnLease(opts.lockPath, process.pid)
    return { action: 'failed', detail }
  }

  await stopConflictingBackends(base, fetchImpl, probeTimeoutMs, opts)

  const spawnImpl: SpawnLike = opts.spawnImpl
    ?? ((command, args, options) => spawn(command, args, options))
  try {
    const isCmd = process.platform === 'win32' && /\.cmd$/i.test(argv[0])
    const child = isCmd
      ? spawnImpl('cmd.exe', ['/c', ...argv], { detached: true, stdio: 'ignore', windowsHide: true })
      : spawnImpl(argv[0], argv.slice(1), { detached: true, stdio: 'ignore', windowsHide: true })
    spawnedExits.delete(base)
    child.once?.('exit', (code, signal) => {
      spawnedExits.set(base, { code, signal })
      clearOwnLease(opts.lockPath, process.pid)
    })
    child.unref()
    const line = `[prts] 本地后端不可达（${base}），已拉起：${argv.join(' ')}`
    opts.log?.(line)
    return { action: 'started', detail: line }
  } catch (e) {
    clearOwnLease(opts.lockPath, process.pid)
    const detail = String((e as Error | undefined)?.message ?? e)
    opts.log?.(`[prts] 本地后端拉起失败：${detail}`)
    return { action: 'failed', detail }
  }
}

export interface WaitForLocalBackendOptions {
  fetchImpl?: typeof fetch
  /** 总等待上限（ms），默认 180000。 */
  timeoutMs?: number
  /** 轮询间隔（ms），默认 2000。 */
  intervalMs?: number
  /** 进度行间隔（ms），默认 15000。 */
  progressEveryMs?: number
  /** 若提供，就绪或超时后清理本进程持有的启动租约，避免阻断后续重拉。 */
  lockPath?: string
  now?: () => number
  sleepImpl?: (ms: number) => Promise<void>
  log?: (line: string) => void
}

export interface WaitForLocalBackendResult {
  ready: boolean
  waitedMs: number
  detail: string
}

/**
 * 等本地后端就绪（`GET {base}/v1/models` 返回 2xx）。
 *
 * 绝不抛：超时只返回 `ready:false` + 一句原因，由调用方决定是否继续发这一轮。
 * 没有本地端点（官方预设）时直接 ready，不探测。
 */
export async function waitForLocalBackend(
  profile: ModelProfile,
  opts: WaitForLocalBackendOptions = {},
): Promise<WaitForLocalBackendResult> {
  const base = normBase(profile.baseUrl)
  if (base === '') return { ready: true, waitedMs: 0, detail: '无本地端点' }
  const fetchImpl = opts.fetchImpl ?? fetch
  const now = opts.now ?? Date.now
  const sleep = opts.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }))
  const timeoutMs = Math.max(0, Math.floor(opts.timeoutMs ?? 180_000))
  const intervalMs = Math.max(50, Math.floor(opts.intervalMs ?? 2_000))
  const progressEveryMs = Math.max(1_000, Math.floor(opts.progressEveryMs ?? 15_000))
  const startedAt = now()
  let nextProgressAt = startedAt + progressEveryMs
  let lastDetail = '尚未探测'
  for (;;) {
    try {
      const res = await fetchImpl(`${base}/v1/models`, { signal: AbortSignal.timeout(2500) })
      if (res.ok) {
        clearOwnLease(opts.lockPath, process.pid)
        const waitedMs = now() - startedAt
        opts.log?.(`[prts] 本地模型后端已就绪（${base}，等待 ${Math.round(waitedMs / 1000)}s）`)
        return { ready: true, waitedMs, detail: `${base} 已就绪` }
      }
      lastDetail = `HTTP ${res.status}`
    } catch (e) {
      lastDetail = e instanceof Error ? e.message : String(e)
    }
    const exited = spawnedExits.get(base)
    if (exited !== undefined && (exited.code !== 0 || exited.signal !== null)) {
      spawnedExits.delete(base)
      clearOwnLease(opts.lockPath, process.pid)
      const waitedMs = now() - startedAt
      const detail = `后端进程已退出（${exited.signal ?? `code ${String(exited.code)}`}），未就绪；请看后端引擎日志`
      opts.log?.(`[prts] 本地模型${detail}`)
      return { ready: false, waitedMs, detail }
    }
    const elapsed = now() - startedAt
    if (elapsed >= timeoutMs) {
      clearOwnLease(opts.lockPath, process.pid)
      const detail = `${Math.round(timeoutMs / 1000)}s 内未就绪（${lastDetail}）`
      opts.log?.(`[prts] 本地模型后端${detail}——本轮消息可能等到回合超时；请看后端引擎日志`)
      return { ready: false, waitedMs: elapsed, detail }
    }
    if (now() >= nextProgressAt) {
      nextProgressAt = now() + progressEveryMs
      opts.log?.(`[prts] 本地模型加载中…（已等待 ${Math.round(elapsed / 1000)}s）`)
    }
    await sleep(Math.min(intervalMs, Math.max(0, timeoutMs - elapsed)))
  }
}

/**
 * 确保本地后端可用并等待其就绪（供 `chat:serve` / `chat` 首轮前调用）。
 *
 * 与单独调 `waitForLocalBackend` 的区别：若服务运行期间后端曾退出或启动时曾就绪后又断开，
 * 这里会在首轮前自动重新拉起；已就绪时零等待、不打多余提示。
 */
export async function ensureAndWaitForLocalBackend(
  profile: ModelProfile,
  opts: EnsureLocalBackendOptions & WaitForLocalBackendOptions = {},
): Promise<WaitForLocalBackendResult> {
  const base = profile.baseUrl.replace(/\/+$/, '')
  if (base === '' || profile.startCommand === undefined || profile.startCommand.length === 0) {
    return { ready: true, waitedMs: 0, detail: '无需自动拉起本地后端' }
  }
  const ensured = await ensureLocalBackend(profile, opts)
  if (ensured.action === 'ready' || ensured.action === 'skipped') {
    return { ready: true, waitedMs: 0, detail: ensured.detail }
  }
  if (ensured.action === 'failed') {
    return { ready: false, waitedMs: 0, detail: ensured.detail }
  }
  opts.log?.('[prts] 正在等待本地模型后端就绪（加载约 20–120s）…')
  return waitForLocalBackend(profile, opts)
}
