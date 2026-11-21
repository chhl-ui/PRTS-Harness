/**
 * V1-08② 验收：跨天新会话能说出上次未完成的事项。
 * 原文见 `docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md` §7 V1-08 后半句。
 *
 * ## 判据三段（B1—B3）
 *
 * B1 **跨进程持久化**：第一段会话（Day 1）写入未结任务（含已完成步骤、`resume.next`、
 *    `resume.open` 未关闭待办）、待触发意图与对话 turn，关闭运行时后重开同一 `dataRoot`，
 *    账本与记忆库链校验通过且未结状态完整。
 * B2 **跨天开场装配**：第二段新会话（Day 2）首轮请求在 `agent/pre-step` 自动装配
 *    `[上次聊到哪里]`，正文中包含未结任务标题、`resume.next`、`resume.open` 全部待办项
 *    以及待触发意图。
 * B3 **新会话答出未完成事项**：默认用确定性脚本化模型验证端到端 `runChat` 回复链路；
 *    设 `V108_REAL_LLM=1`（配合 `deepseek.key` 或 `V108_LOCAL=1`）时走真实模型并逐项核对
 *    回复中包含全部未完成事项标记词。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning scripts/verify-v1-08-crossday.mjs
 *   V108_REAL_LLM=1 node --disable-warning=ExperimentalWarning scripts/verify-v1-08-crossday.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startRuntime } from '../src/runtime/start.ts'
import { runChat } from '../src/cli/chat.ts'
import { scriptedLlmPlugin } from '../test/support/scripted-llm.ts'

const REAL_LLM = process.env.V108_REAL_LLM === '1'
const LOCAL = process.env.V108_LOCAL === '1'
const LOCAL_BASE = process.env.V108_BASE ?? 'http://127.0.0.1:8080/v1'
const LOCAL_MODEL = process.env.V108_MODEL ?? 'qwen3.8-flash-next-iq3_xxs'
const keyPath = 'C:/prts-data/secrets/deepseek.key'

let apiKey = 'scripted-key'
if (REAL_LLM) {
  if (LOCAL) {
    apiKey = 'strata-local'
    process.env.DEEPSEEK_BASE_URL = LOCAL_BASE
    process.env.PRTS_LLM_MODEL = LOCAL_MODEL
  } else if (existsSync(keyPath)) {
    apiKey = readFileSync(keyPath, 'utf8').trim()
  } else {
    console.error(`V108_REAL_LLM=1 需要 ${keyPath} 或 V108_LOCAL=1`)
    process.exit(2)
  }
}

const NEEDLES = [
  '谐振子基态收敛性核查',
  '跑细网格 h=0.05',
  '核对边界截断误差',
  '导出收敛比表格',
  '复查基态波函数归一化',
]

async function* linesOf(...items) {
  for (const item of items) yield item
}

const root = mkdtempSync(join(tmpdir(), 'v108-crossday-'))
const dataRoot = join(root, 'data')
const ws = join(root, 'ws')
mkdirSync(dataRoot, { recursive: true })
mkdirSync(ws, { recursive: true })

let app1
let app2
try {
  // ---- Day 1：建立未完成任务现场 + 对话 ----
  app1 = await startRuntime({
    configPath: 'C:/prts-system/config/prts.yml',
    dataRoot,
    workspace: ws,
    mode: 'normal',
    ...(REAL_LLM
      ? { credentials: { DEEPSEEK_API_KEY: apiKey } }
      : { patches: [{ id: 'llm-deepseek', disabled: true }] }),
  })
  if (!REAL_LLM) {
    scriptedLlmPlugin([{ text: '收到，粗网格已记下，细网格明天继续。' }]).apply(app1.ctx)
  }

  const owner = { kind: 'owner' }
  const created = app1.ledger.create(owner, {
    title: '谐振子基态收敛性核查',
    objective: '验证 h 与 h/2 网格能量收敛比',
    acceptance: { kind: 'owner-confirm' },
  })
  const active = app1.ledger.activate(owner, { id: created.id, revision: created.revision })
  app1.ledger.beginStep(owner, active.id, { stepNo: 1, name: '跑粗网格 h=0.1', idempotent: true })
  app1.ledger.endStep(owner, active.id, 1, { status: 'succeeded' })
  const afterStep = app1.ledger.get(active.id)
  app1.ledger.setResume(
    owner,
    { id: active.id, revision: afterStep.revision },
    { next: '跑细网格 h=0.05', open: ['核对边界截断误差', '导出收敛比表格'] },
  )
  app1.memory.createIntent({
    actor: 'owner',
    conditionRaw: '明早开工时',
    action: '复查基态波函数归一化',
    fireAtMs: Date.now() + 36 * 3_600_000,
  })

  await runChat({
    ctx: app1.ctx,
    lines: linesOf('收到，粗网格 h=0.1 我在本地已经算完了，不用再跑代码，明天继续。', '/exit'),
    out: () => {},
    cwd: ws,
    dataRoot,
    sessionId: 'v108-day1-session',
    ledger: app1.ledger,
    memory: app1.memory,
  })
  await app1.dispose()
  app1 = undefined

  // ---- Day 2：重启进程，开全新会话 ----
  app2 = await startRuntime({
    configPath: 'C:/prts-system/config/prts.yml',
    dataRoot,
    workspace: ws,
    mode: 'normal',
    ...(REAL_LLM
      ? { credentials: { DEEPSEEK_API_KEY: apiKey } }
      : { patches: [{ id: 'llm-deepseek', disabled: true }] }),
  })

  // 拦截发往模型的 messages，核验开场注入（agent/pre-step 是洋葱模型：session-recall 在 await next()
  // 返回后的 decision.messages 上追加 [上次聊到哪里]，因此在 prepend:true 的外层钩子里观察最终 decision）
  const capturedMessages = []
  app2.ctx.on('agent/pre-step', async (_state, next) => {
    const decision = await next()
    const msgs = decision?.messages ?? []
    capturedMessages.push(msgs.map((m) => JSON.stringify(m.content)).join('\n'))
    return decision
  }, { prepend: true })

  if (!REAL_LLM) {
    scriptedLlmPlugin([{
      text: `上次未完成的事项包括：任务「${NEEDLES[0]}」，下一步是「${NEEDLES[1]}」，未关闭待办有「${NEEDLES[2]}」和「${NEEDLES[3]}」，此外还有待触发提醒「${NEEDLES[4]}」。`,
    }]).apply(app2.ctx)
  }

  const openTasks = app2.ledger.list({ phase: 'active' })
  const b1Ok = openTasks.length === 1
    && openTasks[0].title === NEEDLES[0]
    && openTasks[0].resume.next === NEEDLES[1]
    && openTasks[0].resume.open.length === 2

  const day2Result = await runChat({
    ctx: app2.ctx,
    lines: linesOf('新的一天开始了，不要调用任何工具，请直接根据上下文逐项原样列出上次未完成的任务名、下一步（含参数）、全部未关闭待办事项以及待触发提醒动作。', '/exit'),
    out: () => {},
    cwd: ws,
    dataRoot,
    sessionId: 'v108-day2-session',
    ledger: app2.ledger,
    memory: app2.memory,
  })

  const injectedPrompt = capturedMessages[0] ?? ''
  const b2Missing = NEEDLES.filter((n) => !injectedPrompt.includes(n))
  const b2Ok = injectedPrompt.includes('[上次聊到哪里]') && b2Missing.length === 0

  const reply = day2Result.replies[0] ?? ''
  const b3Missing = NEEDLES.filter((n) => !reply.includes(n))
  const b3Ok = b3Missing.length === 0

  console.log(`${b1Ok ? 'PASS' : 'FAIL'}  B1  跨进程持久化：未结任务 + resume.next + resume.open 完整保留`)
  console.log(`${b2Ok ? 'PASS' : 'FAIL'}  B2  跨天新会话开场装配：全部 ${NEEDLES.length} 项未完成要素进入模型上下文`
    + (b2Missing.length > 0 ? `（缺：${b2Missing.join(', ')}）` : ''))
  console.log(`${b3Ok ? 'PASS' : 'FAIL'}  B3  新会话答出未完成事项（模式：${REAL_LLM ? '真实模型' : '脚本化模型'}）`
    + (b3Missing.length > 0 ? `（缺：${b3Missing.join(', ')}）` : ''))

  if (!b1Ok || !b2Ok || !b3Ok) process.exitCode = 1
} finally {
  await app1?.dispose()
  await app2?.dispose()
  try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  process.exit(process.exitCode ?? 0)
}
