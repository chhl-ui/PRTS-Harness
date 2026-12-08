/**
 * 当前任务工作台瞬态注入（`src/runtime/task-workbench-inject.ts`）测试（TW1–TW10）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { attachAssembly, DEFAULT_EPHEMERAL_CHAINS } from '../../src/runtime/assembly.ts'
import { attachTaskWorkbenchInjection } from '../../src/runtime/task-workbench-inject.ts'
import type { EvidenceRecord, StepRecord, TaskId, TaskSnapshot } from '../../src/ledger/index.ts'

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
    id: 'task-tw-1' as TaskId,
    revision: 3,
    title: '线性回归分析',
    objective: '清洗 data/raw.csv 并输出 summary.json 与 report.md',
    phase: 'active',
    acceptance: { kind: 'owner-confirm' },
    budget: {},
    usage: { costUsd: 0, rounds: 1, ms: 100 },
    resume: { lastCompletedStep: 1, open: ['生成图表'], next: '登记证据并 claim_done' },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeStep(stepNo: number): StepRecord {
  return {
    taskId: 'task-tw-1' as TaskId,
    stepNo,
    name: 'pwsh',
    status: 'succeeded',
    idempotent: false,
  }
}

function makeEvidence(path: string): EvidenceRecord {
  return {
    taskId: 'task-tw-1' as TaskId,
    artifactPath: path,
    sha256: 'abc123',
    producedBy: 'pwsh',
    recordedAt: Date.now(),
  }
}

test('TW1: active 任务注入 [当前任务工作台]，含 taskId/workspace/objective/steps/evidence/resume.next', async () => {
  const hook = makeHookCtx()
  const task = makeTask()
  const wb = attachTaskWorkbenchInjection(hook.ctx, {
    workspace: 'C:\\ws-tw1',
    ledger: {
      taskForSession: (sid) => (sid === 's1' ? task : undefined),
      steps: () => [makeStep(1), makeStep(2)],
      evidence: () => [makeEvidence('C:\\ws-tw1\\out\\summary.json')],
    },
  })

  const decision = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u1' }] })
  wb.dispose()

  assert.equal(decision.kind, 'enter')
  if (decision.kind !== 'enter') return
  assert.equal(decision.messages.length, 2)
  const injected = decision.messages[1] as { id: string; content: Array<{ text: string }> }
  assert.ok(injected.id.startsWith('task-wb-'))
  const text = injected.content[0]!.text
  assert.match(text, /\[当前任务工作台\]/)
  assert.match(text, /task-tw-1/)
  assert.match(text, /C:\\ws-tw1/)
  assert.match(text, /清洗 data\/raw\.csv/)
  assert.match(text, /已记 2 步 \| 已登记证据 1 件（summary\.json）/)
  assert.match(text, /续做起点: 登记证据并 claim_done/)
  assert.match(text, /prts_task_add_evidence 与 prts_task_claim_done/)
})

test('TW2: 未绑定任务或 done/cancelled 任务不注入', async () => {
  const hook = makeHookCtx()
  const tasks: Record<string, TaskSnapshot | undefined> = {
    none: undefined,
    done: makeTask({ phase: 'done' }),
    cancelled: makeTask({ phase: 'cancelled' }),
  }
  const wb = attachTaskWorkbenchInjection(hook.ctx, {
    workspace: 'C:\\ws-tw2',
    ledger: {
      taskForSession: (sid) => tasks[sid],
      steps: () => [],
      evidence: () => [],
    },
  })

  for (const sid of ['none', 'done', 'cancelled']) {
    const decision = await hook.dispatch({ agent: { session: { id: sid } }, messages: [{ id: 'u1' }] })
    assert.equal(decision.kind, 'enter')
    assert.equal(decision.kind === 'enter' ? decision.messages.length : -1, 1, `${sid} 不应注入工作台`)
  }
  wb.dispose()
})

test('TW3: 配合 attachAssembly + DEFAULT_EPHEMERAL_CHAINS，task-wb-* 分流到 onEphemeralTail', async () => {
  const hook = makeHookCtx()
  const ephemeralBatches: Array<{ sid: string; msgs: readonly unknown[] }> = []
  const records: unknown[] = []
  const assembly = attachAssembly(hook.ctx as never, {
    ephemeralChains: DEFAULT_EPHEMERAL_CHAINS,
    onEphemeralTail: (sid, msgs) => { ephemeralBatches.push({ sid, msgs }) },
    record: (r) => { records.push(r) },
  })
  const wb = attachTaskWorkbenchInjection(hook.ctx, {
    workspace: 'C:\\ws-tw3',
    ledger: {
      taskForSession: () => makeTask(),
      steps: () => [],
      evidence: () => [],
    },
  })

  const decision = await hook.dispatch({
    agent: { session: { id: 's-ephem' } },
    turn: 1,
    step: 0,
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })
  wb.dispose()
  assembly.dispose()

  assert.equal(decision.kind, 'enter')
  assert.equal(decision.kind === 'enter' ? decision.messages.length : -1, 1, 'task-wb-* 不应留在持久化 messages')
  assert.equal(ephemeralBatches.length, 1)
  assert.equal(ephemeralBatches[0]!.msgs.length, 1)
  const tailId = (ephemeralBatches[0]!.msgs[0] as { id: string }).id
  assert.ok(tailId.startsWith('task-wb-'))
  const rec = records[0] as { chains?: string[]; ephemeralChains?: string[] }
  assert.ok(rec.chains?.includes('task-workbench'))
  assert.ok(rec.ephemeralChains?.includes('task-workbench'))
})

test('TW4: ledger.taskForSession 抛错时不阻断 agent/pre-step', async () => {
  const hook = makeHookCtx()
  const wb = attachTaskWorkbenchInjection(hook.ctx, {
    workspace: 'C:\\ws-tw4',
    ledger: {
      taskForSession: () => { throw new Error('sqlite busy') },
      steps: () => [],
      evidence: () => [],
    },
  })

  const decision = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u1' }] })
  wb.dispose()
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.kind === 'enter' ? decision.messages.length : -1, 1)
})

test('TW5: 探测 out/ 已有产物且 evidence=0 时输出收尾提醒，有证据后不再提醒', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-tw5-'))
  try {
    mkdirSync(join(ws, 'out'), { recursive: true })
    writeFileSync(join(ws, 'out/summary.json'), '{"ok":true}', 'utf8')
    let evList: EvidenceRecord[] = []
    const hook = makeHookCtx()
    const wb = attachTaskWorkbenchInjection(hook.ctx, {
      workspace: ws,
      ledger: {
        taskForSession: () => makeTask(),
        steps: () => [makeStep(1)],
        evidence: () => evList,
      },
    })

    const d1 = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u1' }] })
    assert.equal(d1.kind, 'enter')
    const txt1 = ((d1 as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.match(txt1, /工作区已有产物: out\/summary\.json/)
    assert.match(txt1, /收尾提醒:/)

    evList = [makeEvidence(join(ws, 'out/summary.json'))]
    const d2 = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u2' }] })
    assert.equal(d2.kind, 'enter')
    const txt2 = ((d2 as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.match(txt2, /工作区已有产物: out\/summary\.json/)
    assert.doesNotMatch(txt2, /收尾提醒:/)
    wb.dispose()
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('TW6: 存在 lastRejection 时注入返工指令与 prts_artifact_check 自检提示', async () => {
  const hook = makeHookCtx()
  const wb = attachTaskWorkbenchInjection(hook.ctx, {
    workspace: 'C:\\ws-tw6',
    ledger: {
      taskForSession: () => makeTask({ lastRejection: '缺少 95% 置信区间' }),
      steps: () => [makeStep(1)],
      evidence: () => [],
    },
  })
  const d = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u1' }] })
  wb.dispose()
  assert.equal(d.kind, 'enter')
  const txt = ((d as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
  assert.match(txt, /上次驳回: 缺少 95% 置信区间/)
  assert.match(txt, /返工指令:/)
  assert.match(txt, /prts_artifact_check/)
})

test('TW7: out/ 无产物且已执行 >=4 步时注入进度提醒，<4 步或已有产物时不触发进度提醒', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-tw7-'))
  try {
    let stepList: StepRecord[] = [makeStep(1), makeStep(2), makeStep(3)]
    const hook = makeHookCtx()
    const wb = attachTaskWorkbenchInjection(hook.ctx, {
      workspace: ws,
      ledger: {
        taskForSession: () => makeTask(),
        steps: () => stepList,
        evidence: () => [],
      },
    })

    const d3 = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u1' }] })
    const txt3 = ((d3 as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.doesNotMatch(txt3, /进度提醒:/)

    stepList = [makeStep(1), makeStep(2), makeStep(3), makeStep(4)]
    const d4 = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u2' }] })
    const txt4 = ((d4 as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.match(txt4, /进度提醒: 已执行 4 步但 out\/ 尚无产物/)

    mkdirSync(join(ws, 'out'), { recursive: true })
    writeFileSync(join(ws, 'out/res.json'), '{}', 'utf8')
    const dHasOut = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u3' }] })
    const txtOut = ((dHasOut as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.doesNotMatch(txtOut, /进度提醒:/)
    assert.match(txtOut, /收尾提醒:/)
    wb.dispose()
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('TW8: 列出工作区输入文件、禁手调 step_begin/end，evidence>0 与 verifying 给出对应收尾引导', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-tw8-'))
  try {
    mkdirSync(join(ws, 'data'), { recursive: true })
    mkdirSync(join(ws, '.git'), { recursive: true })
    mkdirSync(join(ws, '.prts-subtask', 'sub1'), { recursive: true })
    mkdirSync(join(ws, 'out'), { recursive: true })
    writeFileSync(join(ws, 'README.md'), 'hi', 'utf8')
    writeFileSync(join(ws, 'data', 'input.csv'), 'a,b\n1,2\n', 'utf8')
    writeFileSync(join(ws, '.git', 'HEAD'), 'ref', 'utf8')
    writeFileSync(join(ws, '.prts-subtask', 'sub1', 'tmp.py'), 'print(1)', 'utf8')
    writeFileSync(join(ws, 'out', 'res.json'), '{}', 'utf8')

    let phase: TaskSnapshot['phase'] = 'active'
    let evList: EvidenceRecord[] = [makeEvidence(join(ws, 'out/res.json'))]
    const hook = makeHookCtx()
    const wb = attachTaskWorkbenchInjection(hook.ctx, {
      workspace: ws,
      ledger: {
        taskForSession: () => makeTask({ phase }),
        steps: () => [makeStep(1)],
        evidence: () => evList,
      },
    })

    const dActive = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u1' }] })
    const txtActive = ((dActive as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.match(txtActive, /工作区输入文件: data\/input\.csv, README\.md/)
    assert.doesNotMatch(txtActive, /\.git\/HEAD|\.prts-subtask/)
    assert.match(txtActive, /切勿手动调用 prts_task_step_begin\/prts_task_step_end/)
    assert.match(txtActive, /待声明完成: 已登记 1 件证据/)
    assert.doesNotMatch(txtActive, /收尾提醒:/)

    phase = 'verifying'
    const dVerifying = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u2' }] })
    const txtVerifying = ((dVerifying as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.match(txtVerifying, /收尾纪律: 任务已提交待验收（verifying），禁止继续调用工具或重跑脚本/)
    assert.doesNotMatch(txtVerifying, /执行纪律:/)
    wb.dispose()
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('TW9: out/ 有候选产物且 evidence=0 时给出首候选的精确收尾动作', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-tw9-'))
  try {
    mkdirSync(join(ws, 'out'), { recursive: true })
    writeFileSync(join(ws, 'out/res.json'), '{"ok":true}', 'utf8')
    const hook = makeHookCtx()
    const wb = attachTaskWorkbenchInjection(hook.ctx, {
      workspace: ws,
      ledger: {
        taskForSession: () => makeTask(),
        steps: () => [makeStep(1)],
        evidence: () => [],
      },
    })

    const d = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u1' }] })
    wb.dispose()
    assert.equal(d.kind, 'enter')
    const txt = ((d as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.match(txt, /下一收尾动作:/)
    assert.match(txt, /prts_task_add_evidence（artifactPath="out\/res\.json"）/)
    assert.match(txt, /prts_task_claim_done/)
    assert.match(txt, /不要继续重读分支源码或长篇推演/)
    assert.match(txt, /Start-Sleep|循环轮询|空等/)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})


test('TW10: 收尾候选优先选择最终交付物而非辅助脚本', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-tw10-'))
  try {
    mkdirSync(join(ws, 'out'), { recursive: true })
    writeFileSync(join(ws, 'out/calc.py'), 'print(1)\n', 'utf8')
    writeFileSync(join(ws, 'out/selection.json'), '{"ok":true}', 'utf8')
    const hook = makeHookCtx()
    const wb = attachTaskWorkbenchInjection(hook.ctx, {
      workspace: ws,
      ledger: {
        taskForSession: () => makeTask(),
        steps: () => [makeStep(1)],
        evidence: () => [],
      },
    })

    const d = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u1' }] })
    wb.dispose()
    assert.equal(d.kind, 'enter')
    const txt = ((d as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.match(txt, /prts_task_add_evidence（artifactPath="out\/selection\.json"）/)
    assert.ok(txt.indexOf('out/selection.json') < txt.indexOf('out/calc.py') || !txt.includes('out/calc.py'), '最终交付物应排在辅助脚本前')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('TW11: 按需纪律瘦身——纯代码任务不注入 Pillow/产物编码墙，含图表/数据文件时才追加产物提示', async () => {
  const hook = makeHookCtx()
  let task = makeTask({
    title: '排查构建报错',
    objective: '定位 TypeScript 类型检查失败原因并修复源码',
  })
  const wb = attachTaskWorkbenchInjection(hook.ctx, {
    workspace: 'C:\\ws-tw11-nonexistent',
    ledger: {
      taskForSession: () => task,
      steps: () => [makeStep(1)],
      evidence: () => [],
    },
  })
  try {
    const dCode = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u1' }] })
    const txtCode = ((dCode as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.doesNotMatch(txtCode, /Pillow|产物提示:/, '纯代码任务不应塞入绘图/编码产物墙')

    task = makeTask({
      title: '绘制频谱图表',
      objective: '读取 data.csv 并绘制 out/spectrum.png 图表',
    })
    const dChart = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u2' }] })
    const txtChart = ((dChart as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.match(txtChart, /产物提示:.*Pillow/)
  } finally {
    wb.dispose()
  }
})

test('TW12: Wave 3B active/verifying/blocked 均正确注入诚实停工与 30 秒审查面契约', async () => {
  const hook = makeHookCtx()
  let task = makeTask({ phase: 'active' })
  const wb = attachTaskWorkbenchInjection(hook.ctx, {
    workspace: 'C:\\ws-tw12-nonexistent',
    ledger: {
      taskForSession: () => task,
      steps: () => [makeStep(1)],
      evidence: () => [],
    },
  })
  try {
    const dActive = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u1' }] })
    const txtActive = ((dActive as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.match(txtActive, /诚实停工与审查面:.*prts_task_block.*30 秒审查面/)

    task = makeTask({
      phase: 'verifying',
      review: {
        assumptions: ['按无 BOM UTF-8 口径解析'],
        blindSpots: ['未覆盖空文件边界'],
        riskBoundary: '输入超过 100MB 可能超时',
      },
    })
    const dVerifying = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u2' }] })
    const txtVerifying = ((dVerifying as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.match(txtVerifying, /已登记 30 秒审查面: 核心假设 1 条 \| 未验证盲区 1 条/)
    assert.match(txtVerifying, /30 秒审查面/)

    task = makeTask({
      phase: 'blocked',
      blockedReason: {
        code: 'SOURCE_UNREACHABLE',
        message: '缺少论文补充材料原文',
        by: 'model',
      },
    })
    const dBlocked = await hook.dispatch({ agent: { session: { id: 's1' } }, messages: [{ id: 'u3' }] })
    const txtBlocked = ((dBlocked as { messages: Array<{ content: Array<{ text: string }> }> }).messages[1]!).content[0]!.text
    assert.match(txtBlocked, /诚实停工收口:.*已核实事实.*缺失一手证据/)
  } finally {
    wb.dispose()
  }
})
