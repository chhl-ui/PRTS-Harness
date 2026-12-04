/**
 * Tier 0 动态工具面裁剪（`src/runtime/tool-profile.ts`）测试（TP1–TP4）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { startRuntime } from '../../src/runtime/start.ts'
import {
  createProfiledToolRegistry,
  EXPLORATION_ACTIVE_TOOLS,
  EXPLORATION_START_TOOLS,
  isToolVisibleInProfile,
  resolveToolProfileMode,
  TASK_EXECUTION_TOOLS,
} from '../../src/runtime/tool-profile.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'
const prtsYml = fileURLToPath(new URL('../../config/prts.yml', import.meta.url))

test('TP1 纯策略矩阵：Chat / Task / Exploration 三档工具可见性精确', () => {
  assert.equal(resolveToolProfileMode(undefined), 'adaptive')
  assert.equal(resolveToolProfileMode('adaptive'), 'adaptive')
  assert.equal(resolveToolProfileMode('full'), 'full')
  assert.equal(resolveToolProfileMode('FULL'), 'full')

  // Chat 档：隐藏 11 个任务执行工具 + 9 个探索/黑板工具；保留 create/list/get/memory/kb/skill 等
  const chatState = { hasBoundTask: false, hasExplorationRun: false, isExplorationSession: false, isSubagent: false }
  for (const name of TASK_EXECUTION_TOOLS) {
    assert.equal(isToolVisibleInProfile(name, chatState), false, `Chat 档应隐藏 ${name}`)
  }
  for (const name of [...EXPLORATION_START_TOOLS, ...EXPLORATION_ACTIVE_TOOLS]) {
    assert.equal(isToolVisibleInProfile(name, chatState), false, `Chat 档应隐藏 ${name}`)
  }
  for (const keep of ['prts_task_create', 'prts_task_list', 'prts_task_get', 'prts_memory_recall', 'prts_kb_search', 'prts_doc_inspect']) {
    assert.equal(isToolVisibleInProfile(keep, chatState), true, `Chat 档必须保留 ${keep}`)
  }

  // Task 档（无探索单）：激活 11 个任务执行工具 + prts_explore_start，继续隐藏 8 个探索中后段工具
  const taskState = { hasBoundTask: true, hasExplorationRun: false, isExplorationSession: false, isSubagent: false }
  for (const name of TASK_EXECUTION_TOOLS) {
    assert.equal(isToolVisibleInProfile(name, taskState), true, `Task 档应激活 ${name}`)
  }
  assert.equal(isToolVisibleInProfile('prts_explore_start', taskState), true, 'Task 档应保留 prts_explore_start')
  for (const name of EXPLORATION_ACTIVE_TOOLS) {
    assert.equal(isToolVisibleInProfile(name, taskState), false, `无探索单时应隐藏 ${name}`)
  }

  // Exploration 档（已有探索单，或探索分支自身）：放开剩余 8 个探索/黑板工具
  const expState = { hasBoundTask: true, hasExplorationRun: true, isExplorationSession: false, isSubagent: false }
  for (const name of EXPLORATION_ACTIVE_TOOLS) {
    assert.equal(isToolVisibleInProfile(name, expState), true, `Exploration 档应激活 ${name}`)
  }
  const branchState = { hasBoundTask: false, hasExplorationRun: false, isExplorationSession: true, isSubagent: true }
  assert.equal(isToolVisibleInProfile('prts_board_post', branchState), true, '探索分支应可见 prts_board_post')
  assert.equal(isToolVisibleInProfile('prts_board_read', branchState), true, '探索分支应可见 prts_board_read')
  assert.equal(isToolVisibleInProfile('prts_explore_start', branchState), false, '子会话不得可见 prts_explore_start')
})

test('TP2 createProfiledToolRegistry 包装行为与 full 逃生开关', () => {
  const registered: Array<{ name: string; hasWhen: boolean; when?: (ctx: unknown) => unknown }> = []
  const base = {
    register(def: unknown, opts?: { when?: (ctx: unknown) => unknown }) {
      const name = String((def as { name?: unknown }).name ?? '')
      registered.push({ name, hasWhen: typeof opts?.when === 'function', ...(opts?.when ? { when: opts.when } : {}) })
      return () => {}
    },
  }

  // full 模式不挂 when
  const fullReg = createProfiledToolRegistry(base, {
    mode: 'full',
    stateForSession: () => ({ hasBoundTask: false, hasExplorationRun: false, isExplorationSession: false, isSubagent: false }),
  })
  fullReg.register({ name: 'prts_task_add_evidence' })
  assert.equal(registered[0]!.hasWhen, false, 'full 模式不得挂 when')

  // adaptive 模式对受控工具挂 when，对常驻工具不挂 when
  registered.length = 0
  let bound = false
  const adaptiveReg = createProfiledToolRegistry(base, {
    mode: 'adaptive',
    stateForSession: () => ({ hasBoundTask: bound, hasExplorationRun: false, isExplorationSession: false, isSubagent: false }),
  })
  adaptiveReg.register({ name: 'prts_memory_recall' })
  adaptiveReg.register({ name: 'prts_task_add_evidence' })
  assert.equal(registered[0]!.hasWhen, false, '常驻工具无需挂 when')
  assert.equal(registered[1]!.hasWhen, true, '任务执行工具应挂 when')
  const fakeCtx = { agent: { session: { id: 'sess-tp2' } } }
  assert.equal(registered[1]!.when!(fakeCtx), false)
  bound = true
  assert.equal(registered[1]!.when!(fakeCtx), true)
  // 缺 sessionId 时 fail-open
  assert.equal(registered[1]!.when!({}), true)
})

test('TP3 真实 startRuntime + DSH tools.resolve()：Chat→Task→Exploration 动态切换且 toolNames 维持 45', { skip: !WIN, timeout: 180000 }, async () => {
  const t = makeTmp('prts-tp3-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(dataRoot, 'secrets', 'firecrawl.key'), 'test-key', 'utf8')

  const prior = process.env.PRTS_TOOL_PROFILE
  delete process.env.PRTS_TOOL_PROFILE
  let app: Awaited<ReturnType<typeof startRuntime>> | undefined
  try {
    app = await startRuntime({
      configPath: prtsYml,
      dataRoot,
      workspace: ws,
      mode: 'normal',
      patches: [{ id: 'llm-deepseek', disabled: true }],
    })
    assert.equal(app.toolNames.filter((n) => n.startsWith('prts_')).length, 45, '全局已注册 toolNames 仍须为 45')

    const toolsSvc = app.ctx.get('tools') as {
      resolve(ctx: { agent: unknown; modelSelection: unknown; signal: AbortSignal }): Promise<{ dispose(): void }>
      schemas(scope?: unknown, toolSet?: unknown): Array<{ name: string; description?: string; parameters?: unknown }>
    }
    const sid = 'sess-tp3-main'
    const fakeAgent = { session: { id: sid } }
    const resolvePrts = async () => {
      const ac = new AbortController()
      const ts = await toolsSvc.resolve({
        agent: fakeAgent,
        modelSelection: { provider: 'deepseek-official', model: 'deepseek-chat' },
        signal: ac.signal,
      })
      try {
        const list = toolsSvc.schemas(fakeAgent, ts).filter((s) => s.name.startsWith('prts_'))
        const chars = list.reduce((n, s) => n + JSON.stringify(s).length, 0)
        return { names: list.map((s) => s.name), chars }
      } finally {
        ts.dispose()
      }
    }

    // 1) Chat 档
    const chat = await resolvePrts()
    assert.equal(chat.names.length, 25, `Chat 档应可见 25 个 prts_* 工具，实得 ${chat.names.length}: ${chat.names.join(', ')}`)
    assert.ok(chat.names.includes('prts_academic_search'), 'Chat 档应可直接调用免 Key 学术检索')
    assert.ok(chat.names.includes('prts_fanout'), 'Chat 档应可直接调用轻量并行扇出 prts_fanout')
    assert.ok(!chat.names.includes('prts_task_claim_done'))
    assert.ok(!chat.names.includes('prts_explore_start'))
    assert.ok(chat.names.includes('prts_task_create'))

    // 2) 绑定任务 → Task 档
    const owner = { kind: 'owner' as const }
    const created = app.ledger.create(owner, {
      title: 'TP3 验证任务',
      objective: '验证工具面动态切换',
      acceptance: { kind: 'owner-confirm' },
    })
    const bound = app.ledger.bindSession(owner, { id: created.id, revision: created.revision }, sid)
    app.ledger.activate(owner, { id: bound.id, revision: bound.revision })

    const task = await resolvePrts()
    assert.equal(task.names.length, 37, `Task 档应可见 37 个 prts_* 工具，实得 ${task.names.length}`)
    assert.ok(task.names.includes('prts_task_claim_done'))
    assert.ok(task.names.includes('prts_explore_start'))
    assert.ok(!task.names.includes('prts_explore_adjudicate'))

    // 3) 建探索单 → Exploration 档
    assert.ok(app.explorationStore !== undefined)
    const now = Date.now()
    app.explorationStore.upsertRun({
      runId: 'run-tp3-1',
      taskId: created.id,
      parentSessionId: sid,
      goal: '测试探索单解锁工具',
      phase: 'scout',
      budget: { maxBranches: 2, maxConcurrent: 1, maxRoundsPerBranch: 3, maxTotalCostUsd: 0.1, maxWallMs: 30_000 },
      spentUsd: 0,
      createdAtMs: now,
      updatedAtMs: now,
    })
    const exp = await resolvePrts()
    assert.equal(exp.names.length, 45, `Exploration 档应可见全部 45 个 prts_* 工具，实得 ${exp.names.length}`)
    assert.ok(exp.names.includes('prts_explore_adjudicate'))

    // 确认真实 schema 字符减重显著（Chat 档至少比 Exploration 档少 40%）
    assert.ok(
      chat.chars < exp.chars * 0.6,
      `Chat 档 schema 字符 (${chat.chars}) 应比全量 (${exp.chars}) 减少 >40%`,
    )
  } finally {
    await app?.dispose()
    if (prior === undefined) delete process.env.PRTS_TOOL_PROFILE
    else process.env.PRTS_TOOL_PROFILE = prior
    t.cleanup()
  }
})
