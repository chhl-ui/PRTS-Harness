/**
 * `/tasks` 与启动提示的任务清单渲染（2026-11-14 真实任务循环第 5 轮）。
 *
 * ## 为什么改这两处
 *
 * 五轮演练下来账本里堆了 6 个未结任务，而 `/tasks` 只打印 `id  phase` 两列
 * （`chat.ts:807`）——博士看到 `task-08b79bd0  verifying` 根本不知道它是什么、
 * 做到哪、有没有悬空步骤，只能逐个 `prts_task_get`。启动提示 `describeOpenTasks`
 * 更窄：只列 `draft/active/blocked`，**verifying 完全不出现**——而实测堆积的正是
 * verifying（等裁决）任务。
 *
 * 判据：一条任务行至少要说清「是谁、什么状态、做到哪一步、有没有卡住的步骤」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { describeOpenTasks, runChat } from '../../src/cli/chat.ts'
import { Ledger } from '../../src/ledger/index.ts'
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

interface Seeded {
  ledger: Ledger
  activeId: string
  verifyingId: string
}

/** A：active、两步（一成功一 unknown，模拟中断）；B：verifying、零步。 */
function seed(dataRoot: string): Seeded {
  mkdirSync(dataRoot, { recursive: true })
  const dbPath = join(dataRoot, 'core.sqlite')
  initCoreDb(dbPath)
  const ledger = Ledger.open(dbPath)

  const a = ledger.create(OWNER, {
    title: '中断在步骤中途的盘点任务', objective: '统计 md 行数', acceptance: { kind: 'owner-confirm' },
  })
  const active = ledger.activate(OWNER, { id: a.id, revision: a.revision })
  ledger.beginStep(OWNER, active.id, { stepNo: 1, name: 's1', idempotent: true })
  ledger.endStep(OWNER, active.id, 1, { status: 'succeeded' })
  ledger.beginStep(OWNER, active.id, { stepNo: 2, name: 's2', idempotent: true })
  ledger.recoverOnStartup() // #2 → unknown

  const b = ledger.create(OWNER, {
    title: '已声称完成等裁决的任务', objective: 'x', acceptance: { kind: 'owner-confirm' },
  })
  const bActive = ledger.activate(OWNER, { id: b.id, revision: b.revision })
  ledger.claimDone(OWNER, { id: bActive.id, revision: bActive.revision })

  return { ledger, activeId: active.id, verifyingId: bActive.id }
}

test('TL1 /tasks：每行说清 id、相位、步骤进度（含 unknown）、标题', async () => {
  const t = makeTmp('prts-tasks-list-')
  try {
    const dataRoot = join(t.dir, 'data')
    const { ledger, activeId, verifyingId } = seed(dataRoot)
    try {
      const text = await chat(dataRoot, 'sess-1', ledger, ['/tasks'])
      assert.ok(text.includes(activeId), `缺 active 任务 id：${text}`)
      assert.ok(text.includes(verifyingId), `缺 verifying 任务 id：${text}`)
      assert.match(text, /1\/2 步/, `没显示步骤进度：${text}`)
      assert.match(text, /1 unknown/, `没标出悬空步骤：${text}`)
      assert.ok(text.includes('中断在步骤中途的盘点任务'), `没显示标题：${text}`)
      assert.match(text, /verifying/, `没显示相位：${text}`)
      assert.match(text, /\/accept/, `没给裁决入口：${text}`)
    } finally { ledger.close() }
  } finally { t.cleanup() }
})

test('TL2 describeOpenTasks：verifying 也算未结（此前被漏掉）', () => {
  const t = makeTmp('prts-tasks-list-')
  try {
    const dataRoot = join(t.dir, 'data')
    const { ledger, verifyingId } = seed(dataRoot)
    try {
      const text = describeOpenTasks(ledger)
      assert.ok(text.includes(verifyingId),
        `verifying 任务没出现在未结清单里——它正是等博士裁决的那一类：${text}`)
      assert.match(text, /未结任务 2 个/, `未结计数应把 verifying 算进去：${text}`)
      assert.ok(text.includes('已声称完成等裁决的任务'), `缺标题：${text}`)
    } finally { ledger.close() }
  } finally { t.cleanup() }
})
