/**
 * `prts_task_step_begin` 的 `idempotent` 说明。
 *
 * ## 为什么不能「智能默认」
 *
 * 2026-11-14 中断-接回演练实测：模型的 `step_begin` 调用**不传** `idempotent`，账本记
 * `idempotent=0`，于是 `retryUnknownStep` 对非幂等步骤只放行 owner（`ledger.ts:691`，
 * L4 钉住的安全不变量）——模型永远无法回收自己的 unknown 步骤，只能另发新号。
 *
 * 按「步骤名/工具名」自动推断（read/pwsh → true、write → false）看着诱人，但**会削弱
 * 那条安全不变量**：重跑写操作可能重复副作用，而系统无法可靠判断一个步骤真的没有副作用
 * （pwsh 里可能包着 `Remove-Item`）。所以不做自动推断，改成**在说明里给出可判断的依据**，
 * 让模型自己在声明时想一次「这一步重跑安不安全」。
 *
 * 判据：说明里必须同时出现「重跑是否安全」、可重跑的判据（读取/核对）、不可重跑的判据
 * （写/删改/副作用）与「省略 = false」的后果——缺任一项，模型就退回「一律省略」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Ledger } from '../../src/ledger/index.ts'
import { createStepAllocator, createTaskTools } from '../../src/runtime/task-tools.ts'
import { makeTmp } from '../support/tmp.ts'

interface FakeDef {
  name: string
  description?: string
  execute(args: unknown, exec: unknown): Promise<unknown>
}

test('SB1 step_begin 的 idempotent 说明给出可判断的依据', () => {
  const t = makeTmp('prts-step-begin-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const ledger = Ledger.open(t.db('ledger.sqlite'))
  try {
    const defs = new Map<string, FakeDef>()
    const registry = { register: (d: FakeDef) => { defs.set(d.name, d); return () => {} } }
    const tools = createTaskTools(registry as never, {
      ledger, allocator: createStepAllocator(ledger), workspace: ws,
      authority: { protectedRootPaths: () => [] },
    })
    try {
      const def = defs.get('prts_task_step_begin')
      assert.ok(def !== undefined, '工具面没有 prts_task_step_begin')
      const d = String(def.description ?? '')
      assert.match(d, /重跑是否安全/, `没说清 idempotent 是什么：${d}`)
      assert.match(d, /读取|核对|查询/, `没给「可以传 true」的判据：${d}`)
      assert.match(d, /写|删改|副作用/, `没给「应该保持 false」的判据：${d}`)
      assert.match(d, /省略/, `没说「省略 = false」的后果：${d}`)
    } finally { tools.dispose() }
  } finally { t.cleanup(ledger) }
})
