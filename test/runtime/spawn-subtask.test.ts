/**
 * `spawnSubtask` 编排层 + `prts_subtask` 派生闸。
 *
 * 设计见 `docs/design-session-identity.md` §3.2。重点钉住三件事：
 * 1. **先注册后创建**——create 被调用时 `isSubagentSession(sessionId)` 必须已为 true；
 * 2. **失败即释放**——create 抛错或超时不收敛，会话身份不残留；
 * 3. **派生闸**——子会话调用 `prts_subtask` 一律拒（深度上限 1）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Authority } from '../../src/authority/authority.ts'
import {
  applySubtaskToolPolicy,
  createSubtaskTool,
  DEFAULT_SUBTASK_ALLOWED_TOOLS,
  planSubtask,
  resolveSubtaskReasoningEffort,
  resolveSubtaskTimeoutMs,
  spawnSubtask,
} from '../../src/runtime/subtask.ts'
import { makeTmp } from '../support/tmp.ts'

interface Seen {
  created: unknown[]
  disposed: number
}

function fakeCtx(seen: Seen, opts: { failCreate?: boolean; stayRunning?: boolean } = {}) {
  return {
    get(name: string): unknown {
      if (name !== 'agents') return undefined
      return {
        async create(o: unknown): Promise<{ agent: { status: string; followup(m: unknown): void }; dispose(): Promise<void> }> {
          seen.created.push(o)
          if (opts.failCreate === true) throw new Error('create boom')
          return {
            agent: {
              status: opts.stayRunning === true ? 'running' : 'idle',
              followup(): void { /* 假 agent：不驱动真实回合 */ },
            },
            dispose: async (): Promise<void> => { seen.disposed += 1 },
          }
        },
      }
    },
  }
}

function env(opts: { failCreate?: boolean; stayRunning?: boolean } = {}) {
  const t = makeTmp('prts-spawn-sub-')
  const ws = join(t.dir, 'ws')
  const data = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(data, { recursive: true })
  const auth = Authority.open(t.db('core.sqlite'), { workspaceRoots: [ws], protectedRoots: [] })
  const seen: Seen = { created: [], disposed: 0 }
  return {
    t, ws, data, auth, seen,
    deps: {
      ctx: fakeCtx(seen, opts), authority: auth, workspace: ws, dataRoot: data,
      parentSessionId: 'main-1', provider: 'p', model: 'm', timeoutMs: 600,
      // 假 agent 不写日志：缩短摘要轮询，避免每个用例白等默认的 30s。
      summaryWaitMs: 300,
    },
    cleanup() { auth.close(); t.cleanup() },
  }
}

test('SP1 成功：create 时会话已注册为子会话；返回后 dispose 且身份释放', async () => {
  const e = env()
  try {
    let registeredAtCreate = false
    const ctx = {
      get(name: string): unknown {
        if (name !== 'agents') return undefined
        return {
          async create(o: unknown) {
            // 关键断言：注册发生在 create 之前。
            const sid = (o as { sessionId?: string }).sessionId as string
            registeredAtCreate = e.auth.isSubagentSession(sid)
            e.seen.created.push(o)
            return {
              agent: { status: 'idle', followup(): void { /* noop */ } },
              dispose: async (): Promise<void> => { e.seen.disposed += 1 },
            }
          },
        }
      },
    }
    const r = await spawnSubtask({ ...e.deps, ctx }, '读十个文件并汇总', 't1')
    assert.equal(r.sessionId, 'subtask-t1')
    assert.equal(registeredAtCreate, true, '必须先注册后创建')
    assert.equal(e.seen.disposed, 1, 'dispose 必须被调用')
    assert.equal(e.auth.hasSessionScope('subtask-t1'), false, '结束必须释放身份')
  } finally { e.cleanup() }
})

test('SP2 create 失败：已注册的会话被释放，不残留幽灵子会话', async () => {
  const e = env({ failCreate: true })
  try {
    await assert.rejects(spawnSubtask(e.deps, '任务', 't2'), /create boom/)
    assert.equal(e.auth.hasSessionScope('subtask-t2'), false, '失败必须释放')
  } finally { e.cleanup() }
})

test('SP3 超时不收敛：抛错且释放身份、仍 dispose', async () => {
  const e = env({ stayRunning: true })
  try {
    await assert.rejects(spawnSubtask(e.deps, '任务', 't3'), /未在时限内收敛/)
    assert.equal(e.auth.hasSessionScope('subtask-t3'), false)
    assert.equal(e.seen.disposed, 1)
  } finally { e.cleanup() }
})

test('SP4 派生闸：子会话调用 prts_subtask 被拒（深度上限 1）', async () => {
  const e = env()
  try {
    e.auth.registerSessionRoots('sub-1', [])
    const defs: Array<{ name?: string; execute?: (a: unknown, x: unknown) => Promise<unknown> }> = []
    const { parentSessionId: _parent, ...toolDeps } = e.deps
    createSubtaskTool({ register: (d) => { defs.push(d as never); return () => {} } }, toolDeps)
    assert.equal(defs.length, 1)
    assert.equal(defs[0]?.name, 'prts_subtask')
    await assert.rejects(
      defs[0]!.execute!({ task: '再开一个' }, { agent: { session: { id: 'sub-1' } } }),
      /子会话不能再开子会话/,
    )
  } finally { e.cleanup() }
})

test('SP5 planSubtask 与 spawnSubtask 的注册键同一：dir 在 plan 的派生目录下', async () => {
  const e = env()
  try {
    const plan = planSubtask(e.ws, 't5')
    const r = await spawnSubtask(e.deps, '任务', 't5')
    assert.equal(r.sessionId, plan.sessionId)
    const created = e.seen.created[0] as { meta?: { cwd?: string } }
    assert.equal(created.meta?.cwd, plan.dir, '子会话工作目录必须是派生目录')
  } finally { e.cleanup() }
})

test('SP7 render 收到的是 execute 的返回值，不是入参（回归：回执缺正文）', () => {
  const e = env()
  try {
    const defs: Array<{
      name?: string
      output?: { render?: (args: unknown, value: unknown) => Array<{ text?: string }> }
    }> = []
    const { parentSessionId: _parent, ...toolDeps } = e.deps
    createSubtaskTool({ register: (d) => { defs.push(d as never); return () => {} } }, toolDeps)
    const render = defs[0]?.output?.render
    assert.equal(typeof render, 'function', 'prts_subtask 必须有 output.render')
    // DSH 的 render 契约是 (args, value)。只声明一个参数时收到的是 args，
    // summary 永远 undefined，回执会退化成入参 JSON——模型看到的只有 task/taskId。
    const out = render!({ task: '任务', taskId: 't7' }, { sessionId: 'subtask-t7', summary: '子会话回报的正文' })
    assert.equal(out[0]?.text, '子会话回报的正文', '必须渲染 summary，不能回退成入参 JSON')
  } finally { e.cleanup() }
})

/** 按 DSH 的落盘形状往子会话日志里追加一条 assistant 消息。 */
function appendAssistant(dataRoot: string, sessionId: string, text: string, seq: number): void {
  const dir = join(dataRoot, 'dsh-home', 'sessions', '--ws--', sessionId)
  mkdirSync(dir, { recursive: true })
  const rec = {
    type: 'assistant/message',
    seq,
    data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
  }
  appendFileSync(join(dir, 'session.v4.jsonl'), `${JSON.stringify(rec)}\n`, 'utf8')
}

test('SP6 正文晚于固定窗口落盘：回执仍要拿到正文（回归：3s 轮询窗口读空）', { timeout: 30_000 }, async () => {
  const e = env()
  try {
    const sid = 'subtask-t6'
    const ctx = {
      get(name: string): unknown {
        if (name !== 'agents') return undefined
        return {
          async create(): Promise<unknown> {
            // 先落一条无文本的工具步（真实子会话就是这个形状：step1 只有 tool-call），
            // 正文在 3.6 秒后才到——比旧实现的 30×100ms 固定窗口晚。
            appendAssistant(e.data, sid, '', 13)
            setTimeout(() => appendAssistant(e.data, sid, '迟到的正文', 31), 3600)
            return {
              agent: { status: 'idle', followup(): void { /* noop */ } },
              dispose: async (): Promise<void> => { e.seen.disposed += 1 },
            }
          },
        }
      },
    }
    const r = await spawnSubtask({ ...e.deps, ctx, summaryWaitMs: 10_000 }, '任务', 't6')
    assert.equal(r.summary, '迟到的正文', '正文晚到也必须等到，不能返回空串')
  } finally { e.cleanup() }
})

test('SP8 contextFiles 相对路径收口到提示词，越界路径被拒', async () => {
  const e = env()
  try {
    mkdirSync(join(e.ws, 'data'), { recursive: true })
    writeFileSync(join(e.ws, 'data/input.csv'), 'a,b\n1,2\n', 'utf8')
    let capturedPrompt = ''
    const ctx = {
      get(name: string): unknown {
        if (name !== 'agents') return undefined
        return {
          async create() {
            return {
              agent: {
                status: 'idle',
                followup(m: unknown): void {
                  const msg = m as { content?: Array<{ text?: string }> }
                  capturedPrompt = msg.content?.[0]?.text ?? ''
                },
              },
              dispose: async (): Promise<void> => {},
            }
          },
        }
      },
    }
    const r = await spawnSubtask({ ...e.deps, ctx }, '核对数据', 't8', {
      contextFiles: ['data/input.csv'],
    })
    assert.ok(r.workDir.includes('.prts-subtask'))
    assert.match(capturedPrompt, /参考文件\(只读\):/)
    assert.match(capturedPrompt, /data[\\/]input\.csv/)

    await assert.rejects(
      spawnSubtask(e.deps, '越界测试', 't8b', { contextFiles: ['../secret.txt'] }),
      /必须位于工作区内/,
    )
  } finally { e.cleanup() }
})

test('SP9 mode="verify" 注册 Clean-Room 读屏障并在结束后释放', async () => {
  const e = env()
  try {
    mkdirSync(join(e.ws, 'src'), { recursive: true })
    mkdirSync(join(e.ws, 'out'), { recursive: true })
    const solver = join(e.ws, 'src/solver.py')
    const artifact = join(e.ws, 'out/result.json')
    writeFileSync(solver, 'print(42)', 'utf8')
    writeFileSync(artifact, '{"val":42}', 'utf8')

    let denyBlocked = ''
    let artifactAllowed: string | undefined = 'unset'
    const ctx = {
      get(name: string): unknown {
        if (name !== 'agents') return undefined
        return {
          async create(o: unknown) {
            const sid = (o as { sessionId?: string }).sessionId as string
            assert.equal(e.auth.isVerifierSession(sid), true, 'verify 模式必须注册 verifier 读屏障')
            denyBlocked = e.auth.checkVerifierRead(sid, solver) ?? ''
            artifactAllowed = e.auth.checkVerifierRead(sid, artifact)
            return {
              agent: { status: 'idle', followup(): void {} },
              dispose: async (): Promise<void> => {},
            }
          },
        }
      },
    }
    await spawnSubtask({ ...e.deps, ctx }, '独立验证结果', 't9', {
      contextFiles: ['out/result.json'],
      mode: 'verify',
      denyReadPaths: ['src/solver.py'],
    })
    assert.match(denyBlocked, /clean-room verifier barrier/)
    assert.equal(artifactAllowed, undefined)
    assert.equal(e.auth.isVerifierSession('subtask-t9'), false, '结束后必须释放读屏障')
  } finally { e.cleanup() }
})

test('SP10 general 模式传 denyReadPaths 被拒；createSubtaskTool 透传 contextFiles/mode/denyReadPaths', async () => {
  const e = env()
  try {
    await assert.rejects(
      spawnSubtask(e.deps, '非法组合', 't10a', { denyReadPaths: ['a.py'] }),
      /denyReadPaths 仅在 mode='verify' 时可用/,
    )
    const defs: Array<{ execute?: (a: unknown, x: unknown) => Promise<unknown> }> = []
    const { parentSessionId: _p, ...toolDeps } = e.deps
    createSubtaskTool({ register: (d) => { defs.push(d as never); return () => {} } }, toolDeps)
    await assert.rejects(
      defs[0]!.execute!(
        { task: '校验', contextFiles: [123] },
        { agent: { session: { id: 'main-1' } } },
      ),
      /contextFiles 必须是非空字符串数组/,
    )
  } finally { e.cleanup() }
})

test('SP11 resolveSubtaskReasoningEffort 本地回环默认 low，支持 PRTS_SUBTASK_EFFORT 覆盖，远端不注入', () => {
  assert.equal(resolveSubtaskReasoningEffort({ DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080' }), 'low')
  assert.equal(resolveSubtaskReasoningEffort({ DEEPSEEK_BASE_URL: 'http://localhost:8080/v1' }), 'low')
  assert.equal(
    resolveSubtaskReasoningEffort({ DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080', PRTS_SUBTASK_EFFORT: 'high' }),
    'high',
  )
  assert.equal(
    resolveSubtaskReasoningEffort({ DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080', PRTS_SUBTASK_EFFORT: 'inherit' }),
    undefined,
  )
  assert.equal(resolveSubtaskReasoningEffort({ DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic' }), undefined)
  assert.equal(resolveSubtaskReasoningEffort({}), undefined)
})

test('SP12 applySubtaskToolPolicy 按已注册工具取交集并剔除主会话账本/技能/派生工具', () => {
  let restrictedAllow: readonly string[] | undefined
  applySubtaskToolPolicy({
    definitions: () => [
      { name: 'read' },
      { name: 'write' },
      { name: 'pwsh' },
      { name: 'prts_task_create' },
      { name: 'prts_subtask' },
      { name: 'prts_skill_adopt' },
    ],
    restrict: ({ allow }: { allow: readonly string[] }) => {
      restrictedAllow = allow
    },
  })
  assert.deepEqual(restrictedAllow, ['read', 'write', 'pwsh'])
  assert.ok(!DEFAULT_SUBTASK_ALLOWED_TOOLS.includes('prts_subtask' as never))
  assert.ok(!DEFAULT_SUBTASK_ALLOWED_TOOLS.includes('prts_task_create' as never))
  // 无 restrict 方法的精简桩不抛错
  applySubtaskToolPolicy({})
})

test('SP13 resolveSubtaskTimeoutMs 按显式值、本地 75s 封顶、父剩余预算与 15s 下限求解', () => {
  assert.equal(resolveSubtaskTimeoutMs({ explicitTimeoutMs: 42_000, parentTurnStartedAtMs: 0, nowMs: 999_999 }), 42_000)
  assert.equal(
    resolveSubtaskTimeoutMs({
      parentTurnTimeoutMs: 180_000,
      env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080' },
    }),
    75_000,
  )
  // 父回合 150s 已跑 95s，预留 min(25s, 30s)=25s，剩余 30s
  assert.equal(
    resolveSubtaskTimeoutMs({
      parentTurnStartedAtMs: 1_000,
      nowMs: 96_000,
      parentTurnTimeoutMs: 150_000,
      env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080' },
    }),
    30_000,
  )
  // 父回合剩余极少时仍保留 15s 下限
  assert.equal(
    resolveSubtaskTimeoutMs({
      parentTurnStartedAtMs: 1_000,
      nowMs: 140_000,
      parentTurnTimeoutMs: 150_000,
      env: { DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080' },
    }),
    15_000,
  )
})

test('SP14 spawnSubtask 透传 setup 裁剪工具且 verify 模式包含 VERDICT 结构要求', async () => {
  const e = env()
  try {
    let sawSetup = false
    let restrictedTo: readonly string[] | undefined
    let prompt = ''
    const ctx = {
      get(name: string): unknown {
        if (name !== 'agents') return undefined
        return {
          async create(o: unknown) {
            const cfg = o as { setup?: (agentCtx: { get(k: string): unknown }) => void }
            if (typeof cfg.setup === 'function') {
              sawSetup = true
              cfg.setup({
                get: (k: string) => (k === 'tools'
                  ? {
                      definitions: () => [{ name: 'read' }, { name: 'prts_task_create' }],
                      restrict: ({ allow }: { allow: readonly string[] }) => { restrictedTo = allow },
                    }
                  : undefined),
              })
            }
            return {
              agent: {
                status: 'idle',
                followup(m: unknown): void {
                  const msg = m as { content?: Array<{ text?: string }> }
                  prompt = msg.content?.[0]?.text ?? ''
                },
              },
              dispose: async (): Promise<void> => {},
            }
          },
        }
      },
    }
    await spawnSubtask({ ...e.deps, ctx }, '核验结果', 't14', { mode: 'verify' })
    assert.equal(sawSetup, true)
    assert.deepEqual(restrictedTo, ['read'])
    assert.match(prompt, /VERDICT: PASS 或 VERDICT: FAIL/)
  } finally { e.cleanup() }
})

test('SP15 相同显式 taskId 连续两次调用 spawnSubtask 时自动去重 sessionId，不触发主键冲突', async () => {
  const e = env()
  try {
    const r1 = await spawnSubtask(e.deps, '第一次', 'dup-task')
    const r2 = await spawnSubtask(e.deps, '第二次', 'dup-task')
    assert.equal(r1.sessionId, 'subtask-dup-task')
    assert.notEqual(r2.sessionId, r1.sessionId)
    assert.match(r2.sessionId, /^subtask-dup-task-[0-9a-f]{6}$/)
  } finally { e.cleanup() }
})
