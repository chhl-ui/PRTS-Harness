/**
 * `/step-retry <taskId> <stepNo>`：owner 侧把 unknown 步骤重开。
 *
 * ## 为什么需要它（2026-11-14 中断-接回演练第 3 轮实测）
 *
 * 模型显式 `prts_task_step_begin` 时**不会传 `idempotent`**（参数说明是「重跑是否安全，
 * 默认 false」，它不知道也不该猜），于是账本里模型的步骤全是 `idempotent=0`。而
 * `retryUnknownStep` 对非幂等步骤只放行 owner（`ledger.ts:691`，L4 测试钉住的不变量）。
 *
 * 演练里模型接回后两次尝试都被拒：
 * - `prts_task_step_retry {stepNo:3}` → `step 3 is not idempotent; only owner may retry`
 * - `prts_task_step_end {stepNo:3}` → `step 3 is not 'started'`
 * 它只能重新 begin 一个新号，`#3` 永久悬空（本次账本 9 步里 1 条 unknown）。
 * 模型在 note 里报得很清楚（「需要你重试或裁决」），但博士**没有任何命令能重试**——
 * 和 `/task-bind` 之前那条「看得见、动不了」是同一类缺口。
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

/** 造一个 active 任务 + 一个 non-idempotent、随后被恢复标 unknown 的步骤。 */
function seed(dataRoot: string): { ledger: Ledger; taskId: TaskId } {
  mkdirSync(dataRoot, { recursive: true })
  const dbPath = join(dataRoot, 'core.sqlite')
  initCoreDb(dbPath)
  const ledger = Ledger.open(dbPath)
  const created = ledger.create(OWNER, {
    title: '中断在步骤中途的任务', objective: 'x', acceptance: { kind: 'owner-confirm' },
  })
  const active = ledger.activate(OWNER, { id: created.id, revision: created.revision })
  ledger.bindSession(OWNER, { id: active.id, revision: active.revision }, 'sess-1')
  // 关键：idempotent=false（模型的 step_begin 默认就是它）
  ledger.beginStep(OWNER, active.id, { stepNo: 1, name: 'step2-verify', idempotent: false })
  const recovered = ledger.recoverOnStartup()
  assert.equal(recovered.length, 1, 'seed 构造失败：恢复扫描没命中')
  return { ledger, taskId: active.id }
}

async function chat(dataRoot: string, sessionId: string, ledger: Ledger, cmds: string[]): Promise<string> {
  const printed: string[] = []
  await runChat({
    ctx: fakeCtx(sessionId),
    lines: lines(...cmds, '/exit'),
    out: (s) => printed.push(s),
    cwd: dataRoot,
    dataRoot,
    ledger,
    sessionId,
  })
  return printed.join('')
}

test('SRC1 /step-retry：unknown → started，之后可正常收口', async () => {
  const t = makeTmp('prts-step-retry-cmd-')
  try {
    const dataRoot = join(t.dir, 'data')
    const { ledger, taskId } = seed(dataRoot)
    try {
      const statusOf = (): string | undefined =>
        ledger.steps(taskId).find((s) => s.stepNo === 1)?.status
      assert.equal(statusOf(), 'unknown', '前置：步骤应处于 unknown')

      const text = await chat(dataRoot, 'sess-1', ledger, [`/step-retry ${taskId} 1`])
      assert.match(text, /重开|started|已重试|已恢复/, `应有成功回执，实际：${text}`)
      assert.equal(statusOf(), 'started', '命令必须把步骤真的打回 started')

      // 收口链路：owner 能 endStep 了
      ledger.endStep(OWNER, taskId, 1, { status: 'succeeded' })
      assert.equal(statusOf(), 'succeeded')
    } finally { ledger.close() }
  } finally { t.cleanup() }
})

test('SRC2 /step-retry 用法错误与未知步骤：明确报错、不改账本', async () => {
  const t = makeTmp('prts-step-retry-cmd-')
  try {
    const dataRoot = join(t.dir, 'data')
    const { ledger, taskId } = seed(dataRoot)
    try {
      const noArgs = await chat(dataRoot, 'sess-1', ledger, ['/step-retry'])
      assert.match(noArgs, /用法.*\/step-retry/, `缺参数应给用法，实际：${noArgs}`)

      const badStep = await chat(dataRoot, 'sess-1', ledger, [`/step-retry ${taskId} 99`])
      assert.match(badStep, /99|not found|不存在/, `未知步骤应点名，实际：${badStep}`)

      const badTask = await chat(dataRoot, 'sess-1', ledger, ['/step-retry task-doesnotexist 1'])
      assert.match(badTask, /任务|不存在|not found/i, `未知任务应报错，实际：${badTask}`)
      assert.equal(ledger.steps(taskId).find((s) => s.stepNo === 1)?.status, 'unknown',
        '失败的命令不得改动账本')
    } finally { ledger.close() }
  } finally { t.cleanup() }
})

/** 造一个 **verifying** 任务 + unknown 步骤（模拟：模型已 claim_done，账本带悬空步骤）。 */
function seedVerifying(dataRoot: string): { ledger: Ledger; taskId: TaskId } {
  mkdirSync(dataRoot, { recursive: true })
  const dbPath = join(dataRoot, 'core.sqlite')
  initCoreDb(dbPath)
  const ledger = Ledger.open(dbPath)
  const created = ledger.create(OWNER, {
    title: '声称完成但带着悬空步骤', objective: 'x', acceptance: { kind: 'owner-confirm' },
  })
  const active = ledger.activate(OWNER, { id: created.id, revision: created.revision })
  ledger.bindSession(OWNER, { id: active.id, revision: active.revision }, 'sess-1')
  ledger.beginStep(OWNER, active.id, { stepNo: 1, name: 'step2-verify', idempotent: false })
  const pre = ledger.get(active.id)
  ledger.claimDone(OWNER, { id: pre.id, revision: pre.revision })
  const recovered = ledger.recoverOnStartup()
  assert.equal(recovered.length, 1, 'seed 构造失败：恢复扫描没命中')
  return { ledger, taskId: active.id }
}

test('SRC3 verifying 任务：owner 仍可重开 unknown（步骤门在 verifying 下对 owner 放行）', async () => {
  const t = makeTmp('prts-step-retry-cmd-')
  try {
    const dataRoot = join(t.dir, 'data')
    const { ledger, taskId } = seedVerifying(dataRoot)
    try {
      assert.equal(ledger.get(taskId).phase, 'verifying', '前置：任务应在 verifying')
      const text = await chat(dataRoot, 'sess-1', ledger, [`/step-retry ${taskId} 1`])
      assert.match(text, /重开|started/, `应有成功回执，实际：${text}`)
      assert.equal(ledger.steps(taskId).find((s) => s.stepNo === 1)?.status, 'started')
    } finally { ledger.close() }
  } finally { t.cleanup() }
})

test('SRC4 /step-end：owner 在 verifying 下把 started 步骤闭合', async () => {
  const t = makeTmp('prts-step-retry-cmd-')
  try {
    const dataRoot = join(t.dir, 'data')
    const { ledger, taskId } = seedVerifying(dataRoot)
    try {
      await chat(dataRoot, 'sess-1', ledger, [`/step-retry ${taskId} 1`])
      const text = await chat(dataRoot, 'sess-1', ledger, [`/step-end ${taskId} 1 succeeded`])
      assert.match(text, /已结束|succeeded/, `应有闭合回执，实际：${text}`)
      assert.equal(ledger.steps(taskId).find((s) => s.stepNo === 1)?.status, 'succeeded')
    } finally { ledger.close() }
  } finally { t.cleanup() }
})
