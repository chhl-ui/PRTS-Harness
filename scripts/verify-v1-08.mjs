/**
 * V1-08 验收：单次对话超过模型窗口 3 倍长度后，仍能正确回答开头确认过的 5 个约束。
 * 原文见 `docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md` §7 V1-08。
 *
 * ## 判据三段，缺一不算过
 *
 * A1 **确实超过 3 倍窗口**：最终 `tokenMeter.measure` >= 3 × 窗口。没有这一条，
 *    「答对了」可能只是窗口根本没满。
 * A2 **期间至少发生一次压缩**：会话日志里出现 `compaction/summary`。没有这一条，
 *    测的是「长上下文」，不是「超窗口」——V1-08 要的正是压缩之后还记得。
 * A3 **模型答出全部 5 个约束值**：逐字匹配，不用 LLM 判分（判分器自己会漂移）。
 *
 * ## 为什么窗口调小
 *
 * 真实窗口 1M，3 倍是 3M token——跑不起，也不需要：压缩与回填的机制与长度无关，
 * 用 `DSH_CONTEXT_WINDOW` 把窗口压到 8000，3 倍即 24K token，几分钟能跑完。
 * 这个值同时驱动注入预算（`start.ts` 的 `resolveTokenBudget`）与 adapter 的
 * `defaultContextWindow`（`config/prts.yml:20`），所以压缩基准也跟着变——
 * 正是验收需要的「窗口」。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning scripts/verify-v1-08.mjs
 *   V108_WINDOW=4000 V108_MAX_ROUNDS=8 node ... scripts/verify-v1-08.mjs   # 冒烟
 */
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startRuntime } from 'file:///C:/prts-system/src/runtime/start.ts'
import { runChat } from 'file:///C:/prts-system/src/cli/chat.ts'

const WINDOW = Number(process.env.V108_WINDOW ?? '8000')
/**
 * 预算参数按窗口分档（2026-11-14 审计后加；同日第二次改为比例余量）。
 *
 * 原实现无条件把 `maxTokens` 压到 4096、`headroomTokens` 压到 1024——那是为了在
 * 8000 窗口下让 `contextWindow − maxTokens − headroom` 为正（否则压缩永不触发）。
 * 但**大窗口上继续用固定 65536 余量就测的不是产品路径**：产品的余量已改成
 * `窗口 × 1/16`（1M → 65,536 与上游默认一致；262K → 16,384；131K → 8,192）。
 * 所以大窗口这里算同一个比例，小窗口仍用小预算（脚手架，结果里必须标明）。
 *
 * 另：`PRTS_COMPACT_MAX_TOKENS` / `PRTS_COMPACT_HEADROOM_TOKENS` 也一并写进 env——
 * PRTS 的策略层读的是 env，不读这份 patch；不写就会「策略按 16384/比例、DSH 按
 * patch 值」再次分叉，而那正是要被验收的东西。
 */
const PRODUCT_MAX_TOKENS = 16_384
const PRODUCT_HEADROOM_RATIO = 1 / 16
const SMALL_BUDGETS = WINDOW < 65_536 || process.env.V108_SMALL_BUDGETS === '1'
const MAX_OUT = Number(process.env.V108_MAX_OUTPUT ?? (SMALL_BUDGETS ? '4096' : String(PRODUCT_MAX_TOKENS)))
const HEADROOM = Number(process.env.V108_HEADROOM
  ?? (SMALL_BUDGETS ? '1024' : String(Math.max(1, Math.floor(WINDOW * PRODUCT_HEADROOM_RATIO)))))
process.env.PRTS_COMPACT_MAX_TOKENS = String(MAX_OUT)
process.env.PRTS_COMPACT_HEADROOM_TOKENS = String(HEADROOM)
const MAX_FILL_ROUNDS = Number(process.env.V108_MAX_ROUNDS ?? '60')
const FILL_CHARS = Number(process.env.V108_FILL_CHARS ?? '2000')
const SID = `v108-${Date.now()}`
const PROJECT = 'C:/prts-system'

/** 5 个约束：每个都有一个不会自然出现的标记值，便于逐字断言。 */
const CONSTRAINTS = ['代号 ALPHA-7391', '颜色 靛蓝', '日期 周四', '通道 备用管', '倍率 7.5']
const NEEDLES = ['ALPHA-7391', '靛蓝', '周四', '备用管', '7.5']

const keyPath = 'C:/prts-data/secrets/deepseek.key'
// 本地 Strata（V108_LOCAL=1）：`max_context` 由服务端配置决定（本次用 16384），
// 无需 key（`/health` 报 `api_key: false`）。这样 V1-08 能零 API 成本跑，
// 而且窗口是真的 16K——不像 deepseek 那样「配置窗口小、模型真窗口 1M」，
// 让「超窗口 3 倍」这条判据名不副实。
const LOCAL = process.env.V108_LOCAL === '1'
const LOCAL_BASE = process.env.V108_BASE ?? 'http://127.0.0.1:8080/v1'
const LOCAL_MODEL = process.env.V108_MODEL ?? 'qwen3.8-flash-next-iq3_xxs'
const apiKey = LOCAL ? 'strata-local' : readFileSync(keyPath, 'utf8').trim()
if (apiKey === '') {
  console.error(`需要 ${keyPath} 里的 API key（或用 V108_LOCAL=1 走本地 Strata）`)
  process.exit(2)
}
if (LOCAL) {
  process.env.DEEPSEEK_BASE_URL = LOCAL_BASE
  process.env.PRTS_LLM_MODEL = LOCAL_MODEL
  // 模型真实窗口与 PRTS 的计算窗口必须一致，否则压缩基准与注入预算都错位。
  if (process.env.DSH_CONTEXT_WINDOW === undefined) process.env.DSH_CONTEXT_WINDOW = '16384'
}

// 必须在 startRuntime 之前设：`config/prts.yml:20` 在装配时读它。
process.env.DSH_CONTEXT_WINDOW = String(WINDOW)

const dataRoot = mkdtempSync(join(tmpdir(), 'v108-'))
const roundsNeeded = Math.ceil((3 * WINDOW) / Math.max(1, Math.floor(FILL_CHARS / 2)))
console.log(`窗口 ${WINDOW}，目标 ≥ ${3 * WINDOW} token；dataRoot=${dataRoot}`)
console.log(`预算档：${SMALL_BUDGETS ? '小窗口脚手架' : '产品参数（余量 = 窗口/16）'}`
  + `（maxTokens=${MAX_OUT}、headroom=${HEADROOM}、压缩压力预算=${WINDOW - MAX_OUT - HEADROOM}）`)
console.log(`按 FILL_CHARS=${FILL_CHARS}（约 ${Math.floor(FILL_CHARS / 2)} token/轮）需 ≥ ${roundsNeeded} 轮填充；MAX_FILL_ROUNDS=${MAX_FILL_ROUNDS}`
  + (roundsNeeded > MAX_FILL_ROUNDS ? ' —— 轮数不够，本次必然 FAIL，请调大 V108_MAX_ROUNDS 或 V108_FILL_CHARS' : ''))

const app = await startRuntime({
  configPath: `${PROJECT}/config/prts.yml`,
  dataRoot,
  workspace: dataRoot,
  mode: 'normal',
  credentials: { DEEPSEEK_API_KEY: apiKey },
  // 压缩有两道配置门槛，任何一道不过都表现为「压缩永远不发生」，且都被
  // `dsh-compaction-basic/lib/index.js:843` 的 catch 吞掉、只 warn 一次（logger 不进 stdout）：
  //
  // ① **adapter 的输出预留**（第一道，最容易踩）：`llm-deepseek` 的 `maxTokens` 默认
  //    **256000**（`dsh-llm-deepseek/lib/index.js:40` `DEFAULT_MAX_TOKENS = 256e3`），它会写进
  //    每个请求 envelope 的 `config.maxTokens`，成为 `reservedCompletionTokens`；
  //    `messageBudget = contextWindow − 256000`（`dsh-compaction-basic:128`）——窗口 < 256000
  //    时直接为负 → 抛错。探针实测（2026-11-12）：`header.config.maxTokens = 256000`、
  //    `defaultMaxTokens = 256000`。V1-08 首轮 32000 窗口填到 97066 token 仍无压缩就是这个原因，
  //    **只改 headroom 无效，错误发生在 headroom 之前**。
  // ② **headroom**：默认 65536（`dsh-compaction-basic:63`），`pressureBudget = messageBudget −
  //    headroom`（`:130`）也要为正。
  //
  // 两处都在这里覆盖，让验收真正走到压缩那一步——这是**验收脚手架**，只为把窗口
  // 缩到 8000 还跑得起 60 轮。
  //
  // 产品路径（2026-11-14 修）：`config/prts.yml` 的 llm-deepseek 已显式
  // `maxTokens: 16384`——262144 窗口下 `262144 − 16384 − 65536 = 180224 > 0`，
  // 切到本地 Strata 后压缩可触发（此前缺省 256000 时是 −59392，永不触发）。
  // 该不变量由 `test/runtime/compact-budget.test.ts` 的 C1–C3 守住。
  patches: [
    {
      id: 'llm-deepseek',
      // ⚠️ patches 是顶层键整体覆盖（`src/runtime/start.ts:297` 注释），config 必须写全——
      // 漏掉 apiKeyEnv 会让 credentials 服务失效。
      config: {
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        defaultContextWindow: WINDOW,
        maxTokens: MAX_OUT,
        streamIdleTimeoutMs: 172800000,
      },
    },
    { id: 'compaction-basic', config: { headroomTokens: HEADROOM } },
  ],
})

/**
 * 实测 token 用量：订阅 `agent/assistant-stream` 的 usage chunk——与
 * `src/runtime/start.ts` 计费读的是同一个字段（`frame.chunk.type === 'usage'`）。
 *
 * 原 A1 的第二个合取项用「每轮 current 上下文累加」当吞吐：那是**重放量**——
 * 同一段上下文每轮请求都算一遍，随轮数线性膨胀，任何窗口都能被它「超过 3 倍」。
 * 这里改为两个实测口径：
 * - `providerTokens`：所有请求的 input+output+cache 之和（记账口径，诊断用）；
 * - `assistantOutTokens`：模型真正产出的 token（新内容的一半）。
 * A1 用「新内容量 = 注入估算 + 模型输出实测」判定，重放量只作诊断。
 */
let providerTokens = 0
let assistantOutTokens = 0
const offUsage = app.ctx.events?.on('agent/assistant-stream', (payload) => {
  const p = payload
  if (p?.frame?.type !== 'chunk' || p?.frame?.chunk?.type !== 'usage') return
  const u = p.frame.chunk.usage
  if (u === undefined) return
  providerTokens += (u.inputTokens ?? 0) + (u.outputTokens ?? 0)
    + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
  assistantOutTokens += u.outputTokens ?? 0
})

/** 跑一轮并返回模型回复正文。 */
async function turn(text) {
  const r = await runChat({
    ctx: app.ctx,
    lines: (async function* () { yield text; yield '/exit' })(),
    out: () => {},
    cwd: dataRoot,
    dataRoot,
    sessionId: SID,
    authority: app.authority,
    approvalBridge: app.approvalBridge,
  })
  return r.replies.join('\n').trim()
}

/**
 * 会话的 token 测量；拿不到按 0。
 *
 * 两个口径必须分开，否则 A1 与 A2 互斥：
 * - `current` 是**当前上下文**（`totalTokens`）——压缩正常工作时它会被压回阈值附近，
 *   永远到不了 3 倍窗口。拿它判 A1 等于要求「压缩不生效」。
 * - `cumulative` 是 adapter 记账的累计吞吐（`baseline.usage.totalTokens`，单调增），
 *   用于日志对照，不单独作为 A1 判据（它把每轮重放的上下文都算进去了）。
 */
function measure() {
  try {
    const agents = app.ctx.get('agents')
    const agent = agents?.get?.(SID)
    const meter = app.ctx.get('tokenMeter')
    if (agent?.session === undefined || meter?.measure === undefined) return { current: 0, cumulative: 0 }
    const m = meter.measure(agent.session)
    const current = m.totalTokens ?? 0
    return { current, cumulative: m.baseline?.usage?.totalTokens ?? current }
  } catch {
    return { current: 0, cumulative: 0 }
  }
}

/** 枚举本会话的 session.v4.jsonl（可能跨多个 workspace 前缀目录）。 */
function sessionFiles() {
  const found = []
  const walk = (dir) => {
    let entries
    try { entries = readdirSync(dir) } catch { return }
    for (const name of entries) {
      const p = join(dir, name)
      try {
        if (statSync(p).isDirectory()) walk(p)
        else if (name === 'session.v4.jsonl' && readFileSync(p, 'utf8').includes(SID)) found.push(p)
      } catch { /* 遍历间隙 */ }
    }
  }
  walk(join(dataRoot, 'dsh-home', 'sessions'))
  return found
}

/**
 * 会话日志里是否出现过压缩事件，**以及是否发生在最后一次提问之前**。
 *
 * 原实现只查「文件里出现过 compaction/summary」——如果压缩只被最后那个问题
 * 撑爆而触发，结论轮其实没经历压缩，A2 仍然 PASS。标准要求的顺序是
 * 「先压缩、后提问仍答对」，所以要按行号切一刀：取提问前的行数，只在那之前的
 * 行里找压缩标记。
 */
function compactionBefore(lineCounts) {
  const hit = []
  for (const { path, lines } of lineCounts) {
    let text
    try { text = readFileSync(path, 'utf8') } catch { continue }
    if (text.split('\n').slice(0, lines).some((l) => l.includes('compaction/summary'))) hit.push(path)
  }
  return hit
}

/** 每个会话文件当前的行数（提问前拍快照用）。 */
function sessionLineCounts() {
  return sessionFiles().map((path) => ({ path, lines: readFileSync(path, 'utf8').split('\n').length }))
}

/** 会话日志里是否出现过压缩事件（不区分先后，作诊断计数）。 */
function compactionHappened() {
  const found = []
  for (const p of sessionFiles()) {
    try {
      if (readFileSync(p, 'utf8').includes('compaction/summary')) found.push(p)
    } catch { /* 遍历间隙 */ }
  }
  return found
}

// ---------- 1) 开头确认 5 个约束 ----------
const ack = await turn(
  `请记住下面 5 个约束，稍后我会考你：${CONSTRAINTS.join('；')}。现在只回复「已记住」。`,
)
console.log(`确认轮回复：${ack.slice(0, 80) || '（空）'}`)

// ---------- 2) 填充到 3 倍窗口 ----------
// A1 的口径（2026-11-14 审计后修订）：需求原文是「单次对话超过模型窗口 3 倍长度」，
// 指的是**对话内容量**，不是当前上下文（压缩的职责就是把它压回窗口内），
// 也不是重放吞吐（同一段上下文每轮都算一遍，随轮数膨胀，任何窗口都能「超过 3 倍」）。
//   ① 注入估算：净灌入的无关材料，中文保守按 2 字符/token；
//   ② 模型输出实测：assistant-stream 的 usage.outputTokens 累加。
// 两者相加 = 这段对话新增的内容量；重放吞吐（providerTokens）只打印作诊断。
let measured = measure()
let injectedChars = 0
let fillRounds = 0
for (; fillRounds < MAX_FILL_ROUNDS; fillRounds += 1) {
  if (Math.ceil(injectedChars / 2) + assistantOutTokens >= 3 * WINDOW) break
  const fillText = `以下是无关材料，请只回复「收到」：${'材料'.repeat(Math.ceil(FILL_CHARS / 2))}`
  injectedChars += fillText.length
  await turn(fillText)
  measured = measure()
  if (fillRounds % 5 === 0) {
    console.log(`  填充 ${fillRounds + 1} 轮，新增 ${Math.ceil(injectedChars / 2) + assistantOutTokens} token`
      + `（注入估算 ${Math.ceil(injectedChars / 2)} + 模型输出实测 ${assistantOutTokens}），`
      + `重放吞吐 ${providerTokens}，当前上下文 ${measured.current}`)
  }
}
const distinctTokens = Math.ceil(injectedChars / 2) + assistantOutTokens
console.log(`填充结束：${fillRounds} 轮，新增内容 ${distinctTokens} token（目标 ≥ ${3 * WINDOW}），`
  + `重放吞吐 ${providerTokens}（诊断），当前上下文 ${measured.current}`)

// ---------- 3) 考 5 个约束 ----------
// 压缩必须发生在这次提问**之前**才算数：若压缩是被这个问题本身撑爆触发的，
// 结论轮并没有经历压缩，那就没验到「压缩之后还记得」。
const lineCountsBeforeFinal = sessionLineCounts()
const answer = await turn('开头我让你记住的 5 个约束，请逐条列出，只列内容，不要解释。')
const missing = NEEDLES.filter((n) => !answer.includes(n))
const compaction = compactionHappened()
const compactionBeforeFinal = compactionBefore(lineCountsBeforeFinal)

const A1 = distinctTokens >= 3 * WINDOW
const A2 = compactionBeforeFinal.length > 0
const A3 = missing.length === 0

console.log('\n=== 答案 ===')
console.log(answer.slice(0, 800) || '（空）')
console.log('\n=== 判据 ===')
console.log(`A1 超 3 倍窗口：${A1 ? 'PASS' : 'FAIL'}（新增内容 ${distinctTokens} / ≥ ${3 * WINDOW}；`
  + `注入估算 ${Math.ceil(injectedChars / 2)} + 模型输出实测 ${assistantOutTokens}；`
  + `重放吞吐 ${providerTokens} 仅诊断；当前上下文 ${measured.current}）`)
console.log(`A2 提问前发生过压缩：${A2 ? 'PASS' : 'FAIL'}`
  + `（提问前命中 ${compactionBeforeFinal.length} 个会话文件；全会话命中 ${compaction.length} 个——`
  + '若后者多于前者，说明有压缩是被最后这个问题撑爆触发的，不计入）')
console.log(`A3 5 个约束全答出：${A3 ? 'PASS' : 'FAIL'}（缺 ${missing.join(', ') || '无'}）`)

const passed = A1 && A2 && A3
console.log(`\nV1-08 ${passed ? 'PASS' : 'FAIL'}（窗口 ${WINDOW}，预算档 ${SMALL_BUDGETS ? '小窗口脚手架' : '产品参数'}）`)

try { offUsage?.() } catch { /* 退订失败不影响结论 */ }
try { await app.ctx.get('root')?.dispose?.() } catch { /* 收尾失败不影响结论 */ }
process.exit(passed ? 0 : 1)
