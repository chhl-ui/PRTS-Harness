/**
 * Stage E3 · `explorationPolicy.triggerMode` 工作台瞬态注入接线测试：
 * - `manual`: 即使卡住/返工也保持静默；
 * - `on-stuck`: 初始静默，触发 stuck / steps>=4 / lastRejection 时注入探索建议；
 * - `adaptive`: 多输入(>=4)或 steps>=2 时注入，已有产物/证据或已有活跃探索单时不重复提醒；
 * - 深度=1 / 开关安全红线：子智能体与 hasExplorationTools=false 永不收到诱导；
 * - `attachAssembly` + `DEFAULT_EPHEMERAL_CHAINS`: 含探索建议的 `task-wb-*` 只入 `onEphemeralTail`，不写入持久化消息流。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { EvidenceRecord, StepRecord, TaskId, TaskSnapshot } from '../../src/ledger/index.ts'
import { attachAssembly, DEFAULT_EPHEMERAL_CHAINS } from '../../src/runtime/assembly.ts'
import { attachTaskWorkbenchInjection } from '../../src/runtime/task-workbench-inject.ts'

type Decision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[] }
type Handler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

function makeHookCtx() {
  const handlers: Handler[] = []
  return {
    ctx: {
      on(_name: string, fn: Handler): () => void {
        handlers.push(fn)
        return () => { const i = handlers.indexOf(fn); if (i >= 0) handlers.splice(i, 1) }
      },
    },
    async dispatch(payload: unknown): Promise<Decision> {
      let i = 0
      const next = (): Promise<unknown> => {
        const h = handlers[i++]
        if (h === undefined) {
          const claimed = (payload as { messages?: unknown[] }).messages ?? []
          return Promise.resolve({ kind: 'enter', messages: [...claimed] })
        }
        return h(payload, next)
      }
      return await next() as Decision
    },
  }
}

function makeTask(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  const now = Date.now()
  return {
    id: 'task-tm-1' as TaskId,
    revision: 1,
    title: '多模块调查任务',
    objective: '排查多输入并交付分析结果',
    phase: 'active',
    acceptance: { kind: 'owner-confirm' },
    budget: {},
    usage: { costUsd: 0, rounds: 1, ms: 100 },
    resume: { lastCompletedStep: 0, open: [], next: null },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeSteps(count: number): StepRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    taskId: 'task-tm-1' as TaskId,
    stepNo: i + 1,
    name: 'read',
    status: 'succeeded',
    idempotent: true,
  }))
}

function textOf(d: Decision): string {
  assert.equal(d.kind, 'enter')
  if (d.kind !== 'enter') return ''
  assert.equal(d.messages.length, 2)
  return (d.messages[1] as { content: Array<{ text: string }> }).content[0]!.text
}

test('TM1: triggerMode=manual 即使受阻/返工也不注入探索建议', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-tm1-'))
  try {
    const hook = makeHookCtx()
    const wb = attachTaskWorkbenchInjection(hook.ctx, {
      workspace: ws,
      explorationTriggerMode: 'manual',
      hasExplorationTools: true,
      isStuckSession: () => true,
      ledger: {
        taskForSession: () => makeTask({ lastRejection: '前次失败' }),
        steps: () => makeSteps(5),
        evidence: () => [],
      },
    })
    const txt = textOf(await hook.dispatch({ agent: { session: { id: 'lead-1' } }, messages: [{ id: 'u1' }] }))
    wb.dispose()
    assert.doesNotMatch(txt, /探索建议\(/)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('TM2: triggerMode=on-stuck 初始静默，在 stuck / steps>=4 / lastRejection 时注入', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-tm2-'))
  try {
    let stuckFlag = false
    let stepCount = 1
    let lastRejection: string | undefined
    const hook = makeHookCtx()
    const wb = attachTaskWorkbenchInjection(hook.ctx, {
      workspace: ws,
      explorationTriggerMode: 'on-stuck',
      hasExplorationTools: true,
      isStuckSession: () => stuckFlag,
      ledger: {
        taskForSession: () => makeTask(lastRejection === undefined ? {} : { lastRejection }),
        steps: () => makeSteps(stepCount),
        evidence: () => [],
      },
    })

    // 初始 1 步、无阻塞：静默
    assert.doesNotMatch(textOf(await hook.dispatch({ agent: { session: { id: 'lead-1' } }, messages: [{ id: 'u1' }] })), /探索建议\(on-stuck\)/)

    // 触发 loop detected
    stuckFlag = true
    assert.match(textOf(await hook.dispatch({ agent: { session: { id: 'lead-1' } }, messages: [{ id: 'u2' }] })), /探索建议\(on-stuck\).*prts_explore_start/)

    // 靠 steps>=4 触发
    stuckFlag = false
    stepCount = 4
    assert.match(textOf(await hook.dispatch({ agent: { session: { id: 'lead-1' } }, messages: [{ id: 'u3' }] })), /探索建议\(on-stuck\)/)

    // 靠 lastRejection 触发
    stepCount = 1
    lastRejection = '指标偏差'
    assert.match(textOf(await hook.dispatch({ agent: { session: { id: 'lead-1' } }, messages: [{ id: 'u4' }] })), /探索建议\(on-stuck\)/)
    wb.dispose()
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('TM3: triggerMode=adaptive 响应多输入与 steps>=2，已有产物或活跃探索单时静默', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-tm3-'))
  try {
    writeFileSync(join(ws, 'a.txt'), 'a', 'utf8')
    writeFileSync(join(ws, 'b.txt'), 'b', 'utf8')
    writeFileSync(join(ws, 'c.txt'), 'c', 'utf8')
    writeFileSync(join(ws, 'd.txt'), 'd', 'utf8')

    let activeRun = false
    const evList: EvidenceRecord[] = []
    const hook = makeHookCtx()
    const wb = attachTaskWorkbenchInjection(hook.ctx, {
      workspace: ws,
      explorationTriggerMode: 'adaptive',
      hasExplorationTools: true,
      hasActiveExplorationRun: () => activeRun,
      ledger: {
        taskForSession: () => makeTask(),
        steps: () => makeSteps(0),
        evidence: () => evList,
      },
    })

    // inputs.total = 4 -> 注入 adaptive 提示
    assert.match(
      textOf(await hook.dispatch({ agent: { session: { id: 'lead-1' } }, messages: [{ id: 'u1' }] })),
      /探索建议\(adaptive\).*phase="scout", wait=true/,
    )

    // 已有活跃探索单 -> 不重复注入
    activeRun = true
    assert.doesNotMatch(
      textOf(await hook.dispatch({ agent: { session: { id: 'lead-1' } }, messages: [{ id: 'u2' }] })),
      /探索建议\(adaptive\)/,
    )

    // 已有 out/ 产物 -> 不诱导重新发散
    activeRun = false
    mkdirSync(join(ws, 'out'), { recursive: true })
    writeFileSync(join(ws, 'out/res.json'), '{}', 'utf8')
    assert.doesNotMatch(
      textOf(await hook.dispatch({ agent: { session: { id: 'lead-1' } }, messages: [{ id: 'u3' }] })),
      /探索建议\(adaptive\)/,
    )
    wb.dispose()
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('TM4: 子智能体（深度=1）与 hasExplorationTools=false 永不收到探索诱导', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-tm4-'))
  try {
    const hook = makeHookCtx()
    const wbNoTool = attachTaskWorkbenchInjection(hook.ctx, {
      workspace: ws,
      explorationTriggerMode: 'adaptive',
      hasExplorationTools: false,
      ledger: {
        taskForSession: () => makeTask({ lastRejection: 'retry' }),
        steps: () => makeSteps(5),
        evidence: () => [],
      },
    })
    assert.doesNotMatch(textOf(await hook.dispatch({ agent: { session: { id: 'lead-1' } }, messages: [{ id: 'u1' }] })), /探索建议\(/)
    wbNoTool.dispose()

    const hookSub = makeHookCtx()
    const wbSub = attachTaskWorkbenchInjection(hookSub.ctx, {
      workspace: ws,
      explorationTriggerMode: 'adaptive',
      hasExplorationTools: true,
      isSubagentSession: (sid) => sid.startsWith('subtask-'),
      ledger: {
        taskForSession: () => makeTask({ lastRejection: 'retry' }),
        steps: () => makeSteps(5),
        evidence: () => [],
      },
    })
    assert.doesNotMatch(textOf(await hookSub.dispatch({ agent: { session: { id: 'subtask-1' } }, messages: [{ id: 'u1' }] })), /探索建议\(/)
    assert.match(textOf(await hookSub.dispatch({ agent: { session: { id: 'lead-1' } }, messages: [{ id: 'u2' }] })), /探索建议\(adaptive\)/)
    wbSub.dispose()
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('TM5: 含探索建议的 task-wb-* 经 DEFAULT_EPHEMERAL_CHAINS 仅入 onEphemeralTail（不写持久化日志）', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-tm5-'))
  try {
    const hook = makeHookCtx()
    const tails: unknown[][] = []
    const assembly = attachAssembly(hook.ctx as never, {
      ephemeralChains: DEFAULT_EPHEMERAL_CHAINS,
      onEphemeralTail: (_sid, msgs) => { tails.push([...msgs]) },
    })
    const wb = attachTaskWorkbenchInjection(hook.ctx, {
      workspace: ws,
      explorationTriggerMode: 'adaptive',
      hasExplorationTools: true,
      ledger: {
        taskForSession: () => makeTask(),
        steps: () => makeSteps(2),
        evidence: () => [],
      },
    })

    const decision = await hook.dispatch({
      agent: { session: { id: 'lead-eph' } },
      turn: 1,
      step: 0,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
    wb.dispose()
    assembly.dispose()

    assert.equal(decision.kind, 'enter')
    assert.equal(decision.kind === 'enter' ? decision.messages.length : -1, 1)
    assert.equal(tails.length, 1)
    const tailText = (tails[0]![0] as { content: Array<{ text: string }> }).content[0]!.text
    assert.match(tailText, /探索建议\(adaptive\)/)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})
