/**
 * 斜杠命令的匹配边界：`/reject` 只该匹配 `/reject` 与 `/reject <理由>`，
 * 不该把 `/rejectxxx` 当成 `/reject` 执行。
 *
 * ## 为什么需要这组测试（2026-11-14 PRTS 自己的文档审计发现）
 *
 * 让 PRTS 核对 README 命令表与 `chat.ts` 实现时，它在组三第 3 条指出：
 * `/task-approve`、`/reject`、`/budget` 三条用的是**不带空格的裸前缀**
 * （`chat.ts:1518` / `:1562` / `:1570`），其余 23 条都是
 * `line === 'cmd' || line.startsWith('cmd ')`。按代码判读，`/rejectxxx` 会被判成
 * reject、理由取 `xxx`；`/budgetfoo` 会导致 JSON.parse 失败并报「设置预算失败」。
 *
 * 这不是文档问题而是**代码缺陷**：命令边界依赖「用户不会手滑打错」，而错打的后果
 * 不是一句「未知命令」而是**执行了一个破坏性动作**（`/reject` 会把任务退回 active）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { runChat } from '../../src/cli/chat.ts'
import { Ledger } from '../../src/ledger/index.ts'
import type { TaskId } from '../../src/ledger/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { makeTmp } from '../support/tmp.ts'
import type { Context } from '@deepseek-ai/cordis'

const OWNER = { kind: 'owner' as const }

async function* lines(...xs: string[]): AsyncIterable<string> {
  for (const x of xs) yield x
}

function fakeCtx(agentId: string): Context {
  const agent = {
    status: 'idle',
    followup(): void { /* 宿主命令不触发模型 */ },
    session: { id: agentId, append(): void { /* 不写会话事件 */ } },
  }
  const agents = new Map([[agentId, agent]])
  return {
    get(name: string): unknown {
      if (name === 'agents') {
        return {
          list: () => [...agents.keys()].map((id) => ({ session: { id } })),
          get: (id: string) => agents.get(id),
          async create(): Promise<unknown> { return { agent, dispose: async (): Promise<void> => {} } },
        }
      }
      return undefined
    },
    on(): () => void { return (): void => {} },
  } as unknown as Context
}

async function chat(dataRoot: string, ledger: Ledger, cmds: string[]): Promise<string> {
  const printed: string[] = []
  await runChat({
    ctx: fakeCtx('sess-1'),
    lines: lines(...cmds, '/exit'),
    out: (s) => printed.push(s),
    cwd: dataRoot,
    dataRoot,
    ledger,
    sessionId: 'sess-1',
  })
  return printed.join('')
}

/** 造一个 verifying 任务（`/reject` 唯一能生效的相位）。 */
function seedVerifying(dataRoot: string): { ledger: Ledger; taskId: TaskId } {
  mkdirSync(dataRoot, { recursive: true })
  const dbPath = join(dataRoot, 'core.sqlite')
  initCoreDb(dbPath)
  const ledger = Ledger.open(dbPath)
  const created = ledger.create(OWNER, {
    title: '命令边界测试', objective: 'x', acceptance: { kind: 'owner-confirm' },
  })
  const active = ledger.activate(OWNER, { id: created.id, revision: created.revision })
  ledger.bindSession(OWNER, { id: active.id, revision: active.revision }, 'sess-1')
  const pre = ledger.get(active.id)
  ledger.claimDone(OWNER, { id: pre.id, revision: pre.revision })
  return { ledger, taskId: active.id }
}

test('CB1 `/rejectxxx` 不得被当成 `/reject` 执行（任务相位不变）', async () => {
  const t = makeTmp('prts-cmd-boundary-')
  try {
    const dataRoot = join(t.dir, 'data')
    const { ledger, taskId } = seedVerifying(dataRoot)
    try {
      assert.equal(ledger.get(taskId).phase, 'verifying', '前置：任务应在 verifying')
      const text = await chat(dataRoot, ledger, ['/rejectxxx'])
      assert.equal(ledger.get(taskId).phase, 'verifying',
        `错打一条命令就把任务退回了 active——这就是裸前缀匹配的后果：\n${text}`)
      assert.ok(!text.includes('已拒绝'), `错打的命令产生了 reject 回执：\n${text}`)
    } finally { ledger.close() }
  } finally { t.cleanup() }
})

test('CB2 `/budgetfoo` 不得被当成 `/budget` 执行', async () => {
  const t = makeTmp('prts-cmd-boundary-')
  try {
    const dataRoot = join(t.dir, 'data')
    const { ledger, taskId } = seedVerifying(dataRoot)
    try {
      const text = await chat(dataRoot, ledger, ['/budgetfoo'])
      assert.ok(!/预算/.test(text), `错打的命令触发了预算分支：\n${text}`)
      assert.equal(ledger.get(taskId).phase, 'verifying')
    } finally { ledger.close() }
  } finally { t.cleanup() }
})

test('CB3 `/task-approvexx` 不得被当成 `/task-approve` 执行', async () => {
  const t = makeTmp('prts-cmd-boundary-')
  try {
    const dataRoot = join(t.dir, 'data')
    const { ledger } = seedVerifying(dataRoot)
    try {
      const text = await chat(dataRoot, ledger, ['/task-approvexx'])
      assert.ok(!/批准|approve/i.test(text), `错打的命令触发了 approve 分支：\n${text}`)
    } finally { ledger.close() }
  } finally { t.cleanup() }
})

test('CB4 正确写法仍然生效（对照，防止把边界改死）', async () => {
  const t = makeTmp('prts-cmd-boundary-')
  try {
    const dataRoot = join(t.dir, 'data')
    const { ledger, taskId } = seedVerifying(dataRoot)
    try {
      const text = await chat(dataRoot, ledger, [`/reject 验收不过：数字对不上`])
      assert.match(text, /已拒绝|驳回|rejected/i, `正常的 /reject 必须仍然生效：\n${text}`)
      assert.notEqual(ledger.get(taskId).phase, 'verifying', '正常 /reject 应改变相位')
    } finally { ledger.close() }
  } finally { t.cleanup() }
})
