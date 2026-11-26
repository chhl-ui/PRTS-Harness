/**
 * 模型侧账本工具的**返回值信息量**（TD1—TD8）。
 *
 * ## 为什么需要这组测试
 *
 * 2026-11-14 V1-10 resume 实测暴露：任务被中断在「已批准、未执行」、账本里 0 步时，
 * 模型调 `prts_task_get` 只拿到 `{taskId, phase, revision}`，无法确认「这任务还没开始」，
 * 于是自己写 sqlite 脚本翻库，**34 次工具调用**后用尽回合时限。
 *
 * 根因不是模型笨，是工具把信息吃了：`TaskSnapshot` 本来就带 resume / blockedReason /
 * lastRejection / usage，`ledger.steps()` / `evidence()` 也是现成只读方法，但工具的
 * `summarize()` 只回传 3 个字段。这组测试钉住「现场必须可见」。
 *
 * ## 边界（不能被这组测试推宽的）
 *
 * 只放宽**返回内容的丰富度**，不放宽**谁能读**：`taskIdOf` 的归属校验不动，
 * TD6 是这条的反证。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createStepAllocator, createTaskTools } from '../../src/runtime/task-tools.ts'
import { openTmp, owner } from '../ledger/helpers.ts'
import type { Ledger } from '../../src/ledger/index.ts'

interface ToolDef {
  name: string
  description: string
  execute: (args: unknown, exec: unknown) => Promise<unknown>
}

interface FakeTools {
  defs: Map<string, ToolDef>
  register(definition: unknown): () => void
}

function fakeTools(): FakeTools {
  const defs = new Map<string, ToolDef>()
  return {
    defs,
    register(definition: unknown): () => void {
      const d = definition as ToolDef
      defs.set(d.name, d)
      return () => { defs.delete(d.name) }
    },
  }
}

function harness(ledger: Ledger, workspace: string) {
  const tools = fakeTools()
  createTaskTools(tools, {
    ledger,
    allocator: createStepAllocator(ledger),
    workspace,
    authority: { protectedRootPaths: () => [] },
  })
  const call = async (name: string, args: unknown, sessionId: string): Promise<Record<string, unknown>> => {
    const def = tools.defs.get(name)
    assert.ok(def !== undefined, `工具 ${name} 未注册`)
    return await def.execute(args, { callId: 'c1', agent: { session: { id: sessionId } } }) as Record<string, unknown>
  }
  return { tools, call }
}

/** 建一个 active 任务并绑定到 sessionId，返回任务 id。 */
function boundTask(ledger: Ledger, sessionId: string, title = '被测任务'): string {
  const created = ledger.create(owner, {
    title,
    objective: '把 X 做完',
    acceptance: { kind: 'owner-confirm' },
  })
  const active = ledger.activate(owner, { id: created.id, revision: created.revision })
  ledger.bindSession(owner, { id: active.id, revision: active.revision }, sessionId)
  return active.id
}

test('TD1: 零步骤任务返回 stepCount=0，并明说「尚未开始」', async () => {
  const c = openTmp()
  try {
    const id = boundTask(c.ledger, 'sess-td')
    const { call } = harness(c.ledger, c.dir)
    const out = await call('prts_task_get', {}, 'sess-td')

    const task = out.task as Record<string, unknown>
    assert.equal(task.taskId, id)
    assert.equal(task.phase, 'active')
    assert.equal(task.stepCount, 0, 'stepCount 必须为 0 —— 这是模型判断「还没开始」的唯一信号')
    assert.deepEqual(task.steps, [], '零步骤必须是空数组，不能省略该字段')
    assert.match(String(out.message), /尚未开始/, '人读摘要必须直接说出「尚未开始」')
  } finally { c.cleanup() }
})

test('TD2: 已执行步骤逐条返回，并带最后一步状态', async () => {
  const c = openTmp()
  try {
    const id = boundTask(c.ledger, 'sess-td')
    const { call } = harness(c.ledger, c.dir)

    const b1 = await call('prts_task_step_begin', { name: '盘点磁盘' }, 'sess-td') as { stepNo: number }
    await call('prts_task_step_end', { stepNo: b1.stepNo, status: 'succeeded' }, 'sess-td')
    const b2 = await call('prts_task_step_begin', { name: '生成报告' }, 'sess-td') as { stepNo: number }

    const out = await call('prts_task_get', {}, 'sess-td')
    const task = out.task as Record<string, unknown>
    assert.equal(task.stepCount, 2)

    const steps = task.steps as Array<Record<string, unknown>>
    assert.equal(steps.length, 2)
    assert.deepEqual(
      steps.map((s) => [s.stepNo, s.name, s.status]),
      [[1, '盘点磁盘', 'succeeded'], [2, '生成报告', 'started']],
      `步骤现场不对：${JSON.stringify(steps)}`,
    )
    assert.equal(task.lastStepNo, 2)
    assert.equal(task.lastStepStatus, 'started', '有未结束的步骤时必须能一眼看出')
    assert.doesNotMatch(String(out.message), /尚未开始/, '有步骤时不能再说「尚未开始」')
  } finally { c.cleanup() }
})

test('TD3: 接手信息（next / open / lastCompletedStep）透传给模型', async () => {
  const c = openTmp()
  try {
    const id = boundTask(c.ledger, 'sess-td')
    const { call } = harness(c.ledger, c.dir)
    const b1 = await call('prts_task_step_begin', { name: '第一步' }, 'sess-td') as { stepNo: number }
    await call('prts_task_step_end', { stepNo: b1.stepNo, status: 'succeeded' }, 'sess-td')
    await call('prts_task_set_resume', { next: '继续跑收敛验证', open: ['补 E0 误差'] }, 'sess-td')

    const out = await call('prts_task_get', {}, 'sess-td')
    const resume = (out.task as Record<string, unknown>).resume as Record<string, unknown>
    assert.equal(resume.next, '继续跑收敛验证')
    assert.deepEqual(resume.open, ['补 E0 误差'])
    assert.equal(resume.lastCompletedStep, 1, 'lastCompletedStep 是「做到哪」的直接答案')
    assert.match(String(out.message), /继续跑收敛验证/)
  } finally { c.cleanup() }
})

test('TD4: 阻塞原因透传', async () => {
  const c = openTmp()
  try {
    boundTask(c.ledger, 'sess-td')
    const { call } = harness(c.ledger, c.dir)
    await call('prts_task_block', { code: 'need-owner', message: '等博士决定验收标准' }, 'sess-td')

    const out = await call('prts_task_get', {}, 'sess-td')
    const task = out.task as Record<string, unknown>
    assert.equal(task.phase, 'blocked')
    // by 是 fold 从事件 actor 写入的归因（fold.ts:98）——model 只能解除自己造成的阻塞，
    // 看不到它就会直接去试 unblock 然后被拒，所以它必须出现在现场里。
    assert.deepEqual(task.blockedReason, {
      code: 'need-owner',
      message: '等博士决定验收标准',
      by: 'model',
    })
    assert.match(String(out.message), /等博士决定验收标准/)
    assert.match(String(out.message), /由 model 造成/)
  } finally { c.cleanup() }
})

test('TD5: 已登记证据出现在现场', async () => {
  const c = openTmp()
  try {
    boundTask(c.ledger, 'sess-td')
    const { call } = harness(c.ledger, c.dir)
    const file = `${c.dir}/report.txt`
    const { writeFileSync } = await import('node:fs')
    writeFileSync(file, 'hello')

    await call('prts_task_add_evidence', { artifactPath: file }, 'sess-td')
    const out = await call('prts_task_get', {}, 'sess-td')
    const evidence = (out.task as Record<string, unknown>).evidence as Array<Record<string, unknown>>
    assert.equal(evidence.length, 1)
    assert.match(String(evidence[0].artifactPath), /report\.txt$/)
    assert.equal(typeof evidence[0].sha256, 'string')
  } finally { c.cleanup() }
})

test('TD6: 丰富返回值不放宽归属校验——非本会话任务仍然拒绝', async () => {
  const c = openTmp()
  try {
    const mine = boundTask(c.ledger, 'sess-td')
    const other = boundTask(c.ledger, 'sess-other')
    const { call } = harness(c.ledger, c.dir)
    await assert.rejects(
      () => call('prts_task_get', { taskId: other }, 'sess-td'),
      /不属于本会话/,
    )
    // 自己能读的仍然能读
    const ok = await call('prts_task_get', { taskId: mine }, 'sess-td')
    assert.equal((ok.task as Record<string, unknown>).taskId, mine)
  } finally { c.cleanup() }
})

test('TD7: 列表每条带步骤进度摘要，不必逐条 get', async () => {
  const c = openTmp()
  try {
    boundTask(c.ledger, 'sess-td')
    const { call } = harness(c.ledger, c.dir)
    const b = await call('prts_task_step_begin', { name: '第一步' }, 'sess-td') as { stepNo: number }
    await call('prts_task_step_end', { stepNo: b.stepNo, status: 'succeeded' }, 'sess-td')

    const out = await call('prts_task_list', {}, 'sess-td')
    const tasks = out.tasks as Array<Record<string, unknown>>
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].stepCount, 1, '列表必须带步骤数，否则模型得对每个任务再 get 一次')
    assert.equal(tasks[0].lastStepStatus, 'succeeded')
  } finally { c.cleanup() }
})

test('TD8: 工具描述明确告知「stepCount=0 即未开始」，且不再暗示需要外部翻库', async () => {
  const c = openTmp()
  try {
    c.ledger
    const { tools } = harness(c.ledger, c.dir)
    const desc = tools.defs.get('prts_task_get')?.description ?? ''
    assert.match(desc, /步骤/, '描述不提步骤，模型就不会想到去读它')
    assert.match(desc, /尚未开始|还没开始/, '描述必须给出「怎么判断任务没开始」的正面指引')
  } finally { c.cleanup() }
})

test('TD9: 工具描述明确引导「已绑定本会话时直接无参调 prts_task_get，无需先调 prts_task_list」', async () => {
  const c = openTmp()
  try {
    const { tools } = harness(c.ledger, c.dir)
    const getDesc = tools.defs.get('prts_task_get')?.description ?? ''
    const listDesc = tools.defs.get('prts_task_list')?.description ?? ''
    assert.match(getDesc, /无需先调.*prts_task_list/, 'prts_task_get 应引导已绑定会话直接无参调用')
    assert.match(listDesc, /直接调.*prts_task_get/, 'prts_task_list 应说明已绑定任务时可直接 get')
  } finally { c.cleanup() }
})

test('TD10: prts_task_add_evidence 自动清洗空 repro 占位字段，非法非空值仍拒', async () => {
  const c = openTmp()
  try {
    const id = boundTask(c.ledger, 'sess-td')
    const { call } = harness(c.ledger, c.dir)
    const outFile = join(c.dir, 'out.txt')
    writeFileSync(outFile, 'hello', 'utf8')

    await call('prts_task_add_evidence', {
      artifactPath: 'out.txt',
      repro: {
        command: 'python run.py',
        codeSha256: '',
        seed: '   ',
        tolerance: null,
        inputSha256s: { 'data/raw.csv': '' },
      },
    }, 'sess-td')
    const ev = c.ledger.evidence(id as never)
    assert.equal(ev.length, 1)
    assert.deepEqual(ev[0]?.repro, { command: 'python run.py' })

    await assert.rejects(
      () => call('prts_task_add_evidence', {
        artifactPath: 'out.txt',
        repro: { tolerance: Number.NaN },
      }, 'sess-td'),
      /tolerance/,
    )
    await assert.rejects(
      () => call('prts_task_add_evidence', {
        artifactPath: 'out.txt',
        repro: { extraBad: 'x' },
      }, 'sess-td'),
      /unknown repro field/,
    )
  } finally { c.cleanup() }
})

test('TD11: prts_task_add_evidence 对带 UTF-8 BOM 或损坏的 .json 返回产物自检告警', async () => {
  const c = openTmp()
  try {
    boundTask(c.ledger, 'sess-td')
    const { call } = harness(c.ledger, c.dir)
    mkdirSync(join(c.dir, 'archive'), { recursive: true })

    writeFileSync(join(c.dir, 'archive/bom.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"ok":true}', 'utf8')]))
    const resBom = await call('prts_task_add_evidence', { artifactPath: 'archive/bom.json' }, 'sess-td')
    assert.match(String(resBom.message), /\[产物自检告警\]/)
    assert.match(String(resBom.message), /UTF-8 BOM/)

    writeFileSync(join(c.dir, 'archive/bad.json'), '{bad json', 'utf8')
    const resBad = await call('prts_task_add_evidence', { artifactPath: 'archive/bad.json' }, 'sess-td')
    assert.match(String(resBad.message), /\[产物自检告警\]/)
    assert.match(String(resBad.message), /不是合法 JSON/)

    writeFileSync(join(c.dir, 'archive/good.json'), '{"ok":true}', 'utf8')
    const resGood = await call('prts_task_add_evidence', { artifactPath: 'archive/good.json' }, 'sess-td')
    assert.doesNotMatch(String(resGood.message), /产物自检告警/)
  } finally { c.cleanup() }
})

test('TD12: 空串或纯空白 taskId 视为省略并回退到本会话绑定任务，非空错误 taskId 仍被拒绝', async () => {
  const c = openTmp()
  try {
    const id = boundTask(c.ledger, 'sess-td')
    const { call } = harness(c.ledger, c.dir)
    const outEmpty = await call('prts_task_get', { taskId: '' }, 'sess-td')
    assert.equal((outEmpty.task as { taskId: string }).taskId, id)
    const outSpaces = await call('prts_task_get', { taskId: '   ' }, 'sess-td')
    assert.equal((outSpaces.task as { taskId: string }).taskId, id)
    await assert.rejects(
      call('prts_task_get', { taskId: 'task-other-999' }, 'sess-td'),
      /不属于本会话/,
    )
  } finally { c.cleanup() }
})
