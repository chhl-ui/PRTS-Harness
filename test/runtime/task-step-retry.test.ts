/**
 * SR：unknown 步骤的模型侧收口入口（`prts_task_step_retry`）。
 *
 * ## 为什么需要这个工具
 *
 * 2026-11-14 中断-接回演练（本地 Strata）：长任务跑到第 2 步 `step_begin` 之后
 * kill serve，重启时 `recoverOnStartup` 把该步骤标成 `unknown`。模型接回后想
 * `step_end` 收口，被拒 `step 3 is not 'started'`——它只能重新 `step_begin` 一个
 * **新号**步骤（账本里于是 #3 unknown 永久悬空、业务步骤重复出现于 #3 与 #5）。
 *
 * 库层其实早就有正确的动作：`retryUnknownStep` 把 unknown 打回 started
 * （`ledger.ts:691`，L4-crash-recovery.test.ts 已覆盖「idempotent → model 可 retry、
 * 非 idempotent → 只有 owner 可 retry」）。缺的只是**工具面**——机制在库里，
 * 模型够不着。这也是本仓反复出现的缺陷类型：机制存在 ≠ 能被执行者用上。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Ledger } from '../../src/ledger/index.ts'
import { LEDGER_TOOL_NAMES, createStepAllocator, createTaskTools } from '../../src/runtime/task-tools.ts'
import { makeTmp } from '../support/tmp.ts'

interface FakeDef {
  name: string
  execute(args: unknown, exec: unknown): Promise<unknown>
}

test('SR1 unknown 步骤：模型侧工具可重开并收口，不必另发新号', async () => {
  const t = makeTmp('prts-step-retry-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const ledger = Ledger.open(t.db('ledger.sqlite'))
  try {
    const owner = { kind: 'owner' } as const
    const created = ledger.create(owner, {
      title: '演练', objective: '验证 unknown 步骤能收口', acceptance: { kind: 'owner-confirm' },
    })
    const active = ledger.activate(owner, { id: created.id, revision: created.revision })
    ledger.bindSession(owner, { id: active.id, revision: active.revision }, 'sess-1')

    // 造一个 unknown 步骤：begin（idempotent）+ 恢复扫描 → unknown。
    ledger.beginStep(owner, active.id, { stepNo: 1, name: 'step-verify', idempotent: true })
    const recovered = ledger.recoverOnStartup()
    assert.equal(recovered.length, 1, '恢复扫描应命中刚 begin 的步骤')
    assert.equal(ledger.steps(active.id).find((s) => s.stepNo === 1)?.status, 'unknown')

    const defs = new Map<string, FakeDef>()
    const registry = {
      register: (d: FakeDef) => { defs.set(d.name, d); return () => {} },
    }
    const tools = createTaskTools(registry as never, {
      ledger,
      allocator: createStepAllocator(ledger),
      workspace: ws,
      authority: { protectedRootPaths: () => [] },
    })
    try {
      assert.ok(tools.names.includes('prts_task_step_retry'),
        `工具面缺 prts_task_step_retry：${tools.names.join(', ')}`)
      assert.ok(LEDGER_TOOL_NAMES.has('prts_task_step_retry'),
        'retry 未登记进 LEDGER_TOOL_NAMES——它会被自动记账，步骤序列被工具自身的写操作驱动')

      const exec = { callId: 'c1', agent: { session: { id: 'sess-1' } } }
      const retry = defs.get('prts_task_step_retry')
      assert.ok(retry !== undefined, '注册表里没有 retry 定义')
      await retry.execute({ stepNo: 1 }, exec)
      assert.equal(ledger.steps(active.id).find((s) => s.stepNo === 1)?.status, 'started',
        'retry 之后该步骤必须回到 started（否则 endStep 仍然收不了口）')

      const end = defs.get('prts_task_step_end')
      assert.ok(end !== undefined)
      await end.execute({ stepNo: 1, status: 'succeeded' }, exec)
      assert.equal(ledger.steps(active.id).find((s) => s.stepNo === 1)?.status, 'succeeded',
        'step_end 收口失败——业务步骤号被浪费，账本会带着 unknown 悬空')
      assert.equal(ledger.steps(active.id).length, 1,
        '不该为同一个业务步骤另发新号')
    } finally { tools.dispose() }
  } finally { t.cleanup(ledger) }
})

test('SR2 非 unknown 的步骤：retry 被拒且错误信息给出处置方向', async () => {
  const t = makeTmp('prts-step-retry2-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const ledger = Ledger.open(t.db('ledger.sqlite'))
  try {
    const owner = { kind: 'owner' } as const
    const created = ledger.create(owner, {
      title: '演练2', objective: 'x', acceptance: { kind: 'owner-confirm' },
    })
    const active = ledger.activate(owner, { id: created.id, revision: created.revision })
    ledger.bindSession(owner, { id: active.id, revision: active.revision }, 'sess-1')
    ledger.beginStep(owner, active.id, { stepNo: 1, name: 's1', idempotent: true })
    ledger.endStep(owner, active.id, 1, { status: 'succeeded' })

    const defs = new Map<string, FakeDef>()
    const registry = { register: (d: FakeDef) => { defs.set(d.name, d); return () => {} } }
    const tools = createTaskTools(registry as never, {
      ledger, allocator: createStepAllocator(ledger), workspace: ws,
      authority: { protectedRootPaths: () => [] },
    })
    try {
      const retry = defs.get('prts_task_step_retry')
      assert.ok(retry !== undefined)
      await assert.rejects(
        async () => retry.execute({ stepNo: 1 }, { callId: 'c2', agent: { session: { id: 'sess-1' } } }),
        /succeeded|not 'unknown'|不是 unknown/,
        '对已成功步骤 retry 必须拒绝，且错误里要点名它现在的状态',
      )
    } finally { tools.dispose() }
  } finally { t.cleanup(ledger) }
})
