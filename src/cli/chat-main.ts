/**
 * `prts chat` 入口：进程内 REPL。
 *
 * 用法：
 *   PRTS_DATA_ROOT=C:\prts-data PRTS_WORKSPACE=C:\prts-workspace \
 *   PRTS_CONFIG=C:\prts-system\config\prts.yml npm run chat
 *
 * 缺少任一环境变量直接退出（不猜默认值）。
 */
import { createInterface } from 'node:readline'
import type { Interface as ReadlineInterface } from 'node:readline'
import { join } from 'node:path'
import { loadApiKey } from './secret.ts'
import { startRuntime } from '../runtime/start.ts'
import { runChat, describeOpenTasks } from './chat.ts'
import { buildOwnerChatDeps } from './owner-chat-deps.ts'
import { applyProfileEnv } from '../runtime/model-profile.ts'
import { ensureLocalBackend, ensureAndWaitForLocalBackend } from '../runtime/local-backend.ts'
import { heartbeatTransitionMessage } from '../runtime/model-probe.ts'

const dataRoot = process.env.PRTS_DATA_ROOT
const workspace = process.env.PRTS_WORKSPACE
const configPath = process.env.PRTS_CONFIG
if (!dataRoot || !workspace || !configPath) {
  console.error('prts chat: 需要 PRTS_DATA_ROOT / PRTS_WORKSPACE / PRTS_CONFIG 三个环境变量')
  process.exit(2)
}

// 模型后端 profile：与 chat:serve 同一取法。此前只有 serve 读它，而 `prts-chat.cmd`
// 跑的是 `npm run chat`（本文件）——桌面/`/model` 切到 Strata 后，.cmd 仍打官方端点。
// 没有 profile 文件时不接管，手动 env 仍然有效。
const activeProfile = applyProfileEnv(dataRoot)
/** 首轮等就绪的入口：只在刚拉起（或另一活实例正在拉起）时提供，否则首轮不额外探测。 */
let awaitBackendReady: (() => Promise<{ ready: boolean; detail: string }>) | undefined
if (activeProfile !== undefined) {
  console.error(`prts chat — 模型：${activeProfile.label}（窗口 ${activeProfile.contextWindow}）`)
  const lockPath = join(dataRoot, 'local-backend.start.lock')
  const ensured = await ensureLocalBackend(activeProfile, {
    lockPath,
    log: (line) => console.error(line),
  })
  if (ensured.action === 'started' || ensured.action === 'starting') {
    process.env.PRTS_LOCAL_BACKEND_STARTING = '1'
    console.error(`prts chat — ${ensured.action === 'started' ? '已拉起本地模型后端' : '本地模型后端正由另一实例拉起'}（加载约 20–120s；首条消息会等它就绪；PRTS 退出时模型随之停止）`)
  }
  if (activeProfile.startCommand !== undefined && activeProfile.startCommand.length > 0 && activeProfile.baseUrl !== '') {
    const profile = activeProfile
    awaitBackendReady = () => ensureAndWaitForLocalBackend(profile, {
      lockPath,
      log: (line) => console.error(line),
    })
  }
}

// 密钥来源按「被随手读到的门槛」排序：凭据管理器 → 环境变量（读到即清除）→ 文件。
// 文件路径会给出警告——那是模型 shell 用 Get-Content 就能读走的位置。
const loaded = loadApiKey({
  target: 'PRTS/DeepSeek',
  keyFile: join(dataRoot, 'secrets', 'deepseek.key'),
  envName: 'DEEPSEEK_API_KEY',
})
for (const warning of loaded.warnings) console.error(`prts chat: ${warning}`)
const credentials: { DEEPSEEK_API_KEY?: string } | undefined =
  loaded.key === undefined ? undefined : { DEEPSEEK_API_KEY: loaded.key }

/**
 * 行源：readline 一建立就收集行，而不是等 runChat 开始迭代时才消费。
 *
 * 必须在 startRuntime 之前调用——startRuntime 要几秒，这期间若 stdin 没有消费者，
 * 已写入的行会丢（Windows 管道实测：`printf 'hi\n/exit\n' | node src/cli/chat-main.ts`
 * 曾出现只收到 `/exit`、`hi` 静默丢失，表现为「共 0 轮」）。
 * 迭代器在 close 之后仍会 drain 掉已缓冲的行，不吞末尾输入。
 */
function lineSource(rl: ReadlineInterface): AsyncIterable<string> {
  const pending: string[] = []
  const waiters: ((r: IteratorResult<string>) => void)[] = []
  let closed = false
  rl.on('line', (line) => {
    const wake = waiters.shift()
    if (wake !== undefined) wake({ value: line, done: false })
    else pending.push(line)
  })
  rl.on('close', () => {
    closed = true
    for (const wake of waiters.splice(0)) wake({ value: undefined as never, done: true })
  })
  return {
    [Symbol.asyncIterator]: () => ({
      next(): Promise<IteratorResult<string>> {
        if (pending.length > 0) return Promise.resolve({ value: pending.shift() as string, done: false })
        if (closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((resolve) => { waiters.push(resolve) })
      },
    }),
  }
}

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY === true })
// 先建立行收集，再拉起运行时——顺序反了就会丢早到的输入。
const lines = lineSource(rl)

const app = await startRuntime({
  configPath,
  dataRoot,
  workspace,
  mode: 'normal',
  credentials,
})

const offBackendHealth = app.modelBackendHealth.onTransition((ev) => {
  const msg = heartbeatTransitionMessage(ev)
  if (msg !== null) console.error('\n' + msg)
})

// 启动线索：把未结任务列出来，让博士自己决定接不接——不自动恢复执行。
const openTasksHint = describeOpenTasks(app.ledger)
if (openTasksHint !== '') process.stdout.write(openTasksHint + '\n')
process.stdout.write('prts chat — 输入消息开始对话，/exit 退出，Ctrl-C 中断\nprts> ')
let exitCode = 0
try {
  const result = await runChat(buildOwnerChatDeps({
    app,
    // 本地入口：宿主回显与模型增量都写 stdout。不传 term——chat.ts 在
    // onAssistantDelta 缺省时把增量落到 out，审批也回到本地 [y/N] 交互。
    out: (text) => process.stdout.write(text),
    lines,
    // 不传 sessionId：与改造前一致，每次启动开一个新会话。
    workspace,
    dataRoot,
    // `/dispatch` 的分派参数与 chat-serve 同一取法：跟随 PRTS_LLM_MODEL。
    provider: 'deepseek-official',
    model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
    ...(awaitBackendReady === undefined ? {} : { awaitBackendReady }),
    // 回合结束先换行再打提示符，保证提示符另起一行（流式文本本身不带尾换行）。
    onIdle: () => process.stdout.write('\nprts> '),
    // T1-a：会话结束自动蒸馏（默认开；PRTS_DISTILL_ON_EXIT=0 关）。
    // 生成器/端点由运行时统一解析（复用巩固后端配置），这里只管展示结果。
    onSessionEnd: async (sessionId) => {
      if (process.env.PRTS_DISTILL_ON_EXIT === '0') return
      process.stdout.write('\n[prts] 会话结束，蒸馏会话卡…\n')
      const row = await app.distillSessionCards(sessionId)
      if (row === undefined) return
      if (row.error !== undefined) {
        process.stdout.write(`[prts] 会话卡：跳过（${row.error}）\n`)
        return
      }
      process.stdout.write(
        `[prts] 会话卡：偏好 +${row.preferencesAdded}、状态 +${row.statesAdded}、跳过 ${row.skipped}\n`,
      )
    },
  }))
  process.stdout.write(`\n[prts] 共 ${result.turns} 轮\n`)
} catch (error) {
  exitCode = 1
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
} finally {
  offBackendHealth()
  rl.close()
  await app.dispose()
}
// Windows 下 dsh-subprocess-local(useConptyDll:true) 的 node-pty 在 pwsh 退出后会滞留
// ConoutConnection Worker 句柄导致事件循环不自然退出；释放完所有资源后显式退出。
process.exit(exitCode)
