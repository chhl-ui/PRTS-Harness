/**
 * 所有者通道后台异步分派（`/dispatch --bg` · `/bg`）与科研对抗式盲验（`/verify-clean`）端到端测试：
 *
 * - BG-CMD1: `/dispatch --bg <指令>` 自动建 active 任务并入队 BackgroundActorPool，后台触发越界访问时
 *            账本转 `blocked`（by=system）并推 `action.card`，`/bg` 可查看作业状态；
 * - BG-CMD2: `/dispatch --bg --task <id> <指令>` 复用指定任务入队，`/bg cancel <jobId>` 取消排队作业；
 * - CR-CMD1: `/verify-clean <id> --deny <源码> --apply` 启动 Clean-Room 盲验子会话（阻断读源码、放行读产物），
 *            将盲验回执锚入账本 `task.noted` 并在 `PASS` 时完成 `ownerAccept`（转 `done`）；
 * - CR-CMD2: 缺 6 字段复现胶囊时 `/verify-clean` fail-closed 拒跑；`VERDICT: FAIL` + `--apply` 自动驳回退回 `active`。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { AuditLog } from '../../src/audit/index.ts'
import { Authority } from '../../src/authority/index.ts'
import { sha256hex } from '../../src/chain/index.ts'
import { runChat } from '../../src/cli/chat.ts'
import { buildOwnerChatDeps } from '../../src/cli/owner-chat-deps.ts'
import { openCoreDb } from '../../src/core/init.ts'
import { Ledger, type TaskId } from '../../src/ledger/index.ts'
import { attachAuthorityGuard } from '../../src/runtime/authority-wiring.ts'
import { createBackgroundActorPool, type BackgroundActionCard } from '../../src/runtime/background-actors.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function writeSessionMessage(dataRoot: string, sessionId: string, text: string, seq = 1): void {
  const dir = join(dataRoot, 'dsh-home', 'sessions', sessionId)
  mkdirSync(dir, { recursive: true })
  const line = JSON.stringify({
    type: 'assistant/message',
    seq,
    data: { message: { content: [{ type: 'text', text }] } },
  })
  writeFileSync(join(dir, 'session.v4.jsonl'), `${line}\n`, 'utf8')
}

async function* feedLines(items: readonly string[]): AsyncGenerator<string> {
  for (const item of items) yield item
}

function setupRig(prefix: string, maxConcurrent = 1) {
  const t = makeTmp(prefix)
  const ws = join(t.dir, 'ws')
  const data = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(data, { recursive: true })

  const dbPath = join(t.dir, 'core.sqlite')
  const db = openCoreDb(dbPath)
  const ledger = Ledger.fromDb(db)
  const audit = AuditLog.fromDb(db)
  const authority = Authority.fromAudit(audit, {
    workspaceRoots: [ws],
    protectedRoots: [data],
  })

  let preExecFn: ((exec: unknown, next: () => unknown) => Promise<unknown>) | undefined
  let guardFn: ((exec: unknown) => string | undefined) | undefined
  const liveAgents = new Map<string, { status: string; followup(m: unknown): void | Promise<void>; cancel?(c?: unknown): void }>()
  let onSubagentFollowup: ((sessionId: string, text: string, agent: { status: string }) => void | Promise<void>) | undefined

  const tools = {
    guard(fn: (exec: unknown) => string | undefined): () => void {
      guardFn = fn
      return () => { if (guardFn === fn) guardFn = undefined }
    },
  }
  const agentsSvc = {
    get(id: string) { return liveAgents.get(id) },
    list() { return [...liveAgents.keys()].map((id) => ({ session: { id } })) },
    async create(opts: { sessionId: string; meta?: { origin?: string } }) {
      const sid = opts.sessionId
      const agent = {
        status: 'idle',
        session: { id: sid },
        cancel() { agent.status = 'idle' },
        async followup(msg: { content?: Array<{ text?: string }> }) {
          if (opts.meta?.origin === 'subagent' && onSubagentFollowup !== undefined) {
            agent.status = 'running'
            const promptText = msg.content?.map((c) => c.text ?? '').join('') ?? ''
            await onSubagentFollowup(sid, promptText, agent)
          }
        },
      }
      liveAgents.set(sid, agent)
      return {
        agent,
        async dispose() { liveAgents.delete(sid) },
      }
    },
  }
  const ee = new EventEmitter()
  const events = {
    emit: (name: string, payload: unknown) => ee.emit(name, payload),
    on: (name: string, fn: (e: unknown) => void) => {
      ee.on(name, fn)
      return () => { ee.off(name, fn) }
    },
  }
  const ctx = {
    events,
    on(name: string, fn: (...args: any[]) => any): () => void {
      if (name === 'tools/pre-execute') preExecFn = fn
      return () => {}
    },
    get(name: string): unknown {
      if (name === 'tools') return tools
      if (name === 'agents') return agentsSvc
      return undefined
    },
  }

  const cards: BackgroundActionCard[] = []
  let bgPool!: ReturnType<typeof createBackgroundActorPool>
  const wiring = attachAuthorityGuard(
    ctx,
    tools,
    authority,
    {
      onBackgroundUnauthorized: (req) => bgPool.handleUnauthorized(req),
    },
  )
  bgPool = createBackgroundActorPool({
    ctx,
    authority,
    ledger,
    workspace: ws,
    dataRoot: data,
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    maxConcurrent,
    timeoutMs: 5_000,
    summaryWaitMs: 50,
    onActionCard: (c) => cards.push(c),
  })

  const cleanup = async () => {
    await bgPool.dispose()
    wiring.dispose()
    try { authority.close() } catch { /* ignore */ }
    try { ledger.close() } catch { /* ignore */ }
    try { db.close() } catch { /* ignore */ }
    t.cleanup()
  }

  return {
    ws,
    data,
    dbPath,
    ledger,
    audit,
    authority,
    ctx,
    wiring,
    bgPool,
    cards,
    setSubagentBehavior(fn: typeof onSubagentFollowup) { onSubagentFollowup = fn },
    triggerPreExec: (sessionId: string, name: string, args: unknown, callId = 'bg-c1') =>
      preExecFn!({ callId, name, arguments: args, agent: { session: { id: sessionId } } }, () => 'next'),
    callGuard: (sessionId: string, name: string, args: unknown, callId = 'cr-c1') =>
      guardFn!({ callId, name, arguments: args, agent: { session: { id: sessionId } } }),
    cleanup,
  }
}

test('BG-CMD1 /dispatch --bg 自动建任务入队，后台越界转 blocked 并推卡，/bg 可查状态', async () => {
  const rig = setupRig('prts-bg-cmd1-')
  try {
    const outsidePath = join(rig.ws, '..', 'outside-secret.txt')
    rig.setSubagentBehavior(async (sid, _prompt, agent) => {
      await rig.triggerPreExec(sid, 'write', { file_path: outsidePath, content: 'x' }, 'call-unauth-1')
      agent.status = 'idle'
    })

    const outLines: string[] = []
    const deps = buildOwnerChatDeps({
      app: {
        ctx: rig.ctx as never,
        ledger: rig.ledger,
        dbPath: rig.dbPath,
        authority: rig.authority,
        approvalBridge: rig.wiring.approvalBridge,
        backgroundActors: rig.bgPool,
      },
      out: (s) => outLines.push(s),
      lines: feedLines([
        '/dispatch --bg 后台计算并写外部目录',
      ]),
      sessionId: 'primary-bg-1',
      workspace: rig.ws,
      dataRoot: rig.data,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })

    await runChat(deps)
    const jobs = rig.bgPool.list()
    assert.equal(jobs.length, 1, '/dispatch --bg 应入队 1 个后台作业')
    const finished = await rig.bgPool.waitFor(jobs[0]!.jobId)
    assert.equal(finished.status, 'blocked')
    assert.equal(rig.ledger.get(finished.taskId).phase, 'blocked')
    assert.equal(rig.cards.length, 1, '应推送 1 张非阻塞动作卡')
    assert.equal(rig.cards[0]!.taskId, finished.taskId)

    // 再跑一次 /bg 查看状态列表
    const bgOut: string[] = []
    await runChat(buildOwnerChatDeps({
      app: {
        ctx: rig.ctx as never,
        ledger: rig.ledger,
        dbPath: rig.dbPath,
        authority: rig.authority,
        approvalBridge: rig.wiring.approvalBridge,
        backgroundActors: rig.bgPool,
      },
      out: (s) => bgOut.push(s),
      lines: feedLines(['/bg']),
      sessionId: 'primary-bg-1',
      workspace: rig.ws,
      dataRoot: rig.data,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }))
    const joined = bgOut.join('')
    assert.ok(joined.includes(finished.jobId), '/bg 输出应包含 jobId')
    assert.ok(joined.includes('blocked'), '/bg 输出应显示 blocked 状态')
  } finally {
    await rig.cleanup()
  }
})

test('BG-CMD2 /dispatch --bg --task <id> 复用指定任务入队，/bg cancel 取消排队作业', async () => {
  const rig = setupRig('prts-bg-cmd2-', 1)
  try {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => { releaseFirst = r })
    rig.setSubagentBehavior(async (sid, _prompt, agent) => {
      await firstGate
      writeSessionMessage(rig.data, sid, '后台任务完成摘要')
      agent.status = 'idle'
    })

    const created1 = rig.ledger.create(OWNER, {
      title: '占位任务 1', objective: '占住唯一并发槽', acceptance: { kind: 'owner-confirm' },
    })
    const t1 = rig.ledger.activate(OWNER, { id: created1.id, revision: created1.revision })

    const created2 = rig.ledger.create(OWNER, {
      title: '排队任务 2', objective: '测试指定 taskId 与取消', acceptance: { kind: 'owner-confirm' },
    })
    const t2 = rig.ledger.activate(OWNER, { id: created2.id, revision: created2.revision })

    const out: string[] = []
    await runChat(buildOwnerChatDeps({
      app: {
        ctx: rig.ctx as never,
        ledger: rig.ledger,
        dbPath: rig.dbPath,
        authority: rig.authority,
        backgroundActors: rig.bgPool,
      },
      out: (s) => out.push(s),
      lines: feedLines([
        `/dispatch --bg --task ${t1.id} 第一个后台任务`,
        `/dispatch --bg --task ${t2.id} 第二个排队后台任务`,
      ]),
      sessionId: 'primary-bg-2',
      workspace: rig.ws,
      dataRoot: rig.data,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }))

    const jobs = rig.bgPool.list()
    assert.equal(jobs.length, 2)
    const job2 = jobs.find((j) => j.taskId === t2.id)!
    assert.equal(job2.status, 'queued')

    const cancelOut: string[] = []
    await runChat(buildOwnerChatDeps({
      app: {
        ctx: rig.ctx as never,
        ledger: rig.ledger,
        dbPath: rig.dbPath,
        authority: rig.authority,
        backgroundActors: rig.bgPool,
      },
      out: (s) => cancelOut.push(s),
      lines: feedLines([`/bg cancel ${job2.jobId}`]),
      sessionId: 'primary-bg-2',
      workspace: rig.ws,
      dataRoot: rig.data,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }))
    assert.equal(rig.bgPool.get(job2.jobId)?.status, 'cancelled')
    assert.ok(cancelOut.join('').includes('已取消'))

    releaseFirst()
    const done1 = await rig.bgPool.waitFor(jobs.find((j) => j.taskId === t1.id)!.jobId)
    assert.equal(done1.status, 'completed')
  } finally {
    await rig.cleanup()
  }
})

function attachVerifiedTaskWithRepro(rig: ReturnType<typeof setupRig>, withCompleteRepro: boolean): {
  taskId: TaskId
  solverPath: string
  artifactPath: string
} {
  const solverPath = join(rig.ws, 'worker-solver.py')
  const artifactPath = join(rig.ws, 'harmonic-e0.json')
  writeFileSync(solverPath, 'E0 = 0.50000000019\n', 'utf8')
  const artContent = JSON.stringify({ E0: 0.50000000019 })
  writeFileSync(artifactPath, artContent, 'utf8')

  const created = rig.ledger.create(OWNER, {
    title: '一维谐振子基态能量求解',
    objective: '求解一维量子谐振子基态能量 E0，理论真值 0.5，误差不超过 1e-8',
    acceptance: { kind: 'owner-confirm' },
  })
  const active = rig.ledger.activate(OWNER, { id: created.id, revision: created.revision })
  const modelActor = { kind: 'model', sessionId: 'worker-s1' } as const
  rig.ledger.beginStep(modelActor, active.id, { stepNo: 1, name: '数值求解', idempotent: true })
  rig.ledger.endStep(modelActor, active.id, 1, { status: 'succeeded' })
  const afterSteps = rig.ledger.get(active.id)
  const afterEvidence = rig.ledger.addEvidence(modelActor, { id: afterSteps.id, revision: afterSteps.revision }, {
    artifactPath,
    producedBy: 'pwsh',
    ...(withCompleteRepro
      ? {
        repro: {
          command: 'python worker-solver.py',
          codeSha256: sha256hex('E0 = 0.50000000019\n'),
          inputSha256s: { grid: sha256hex('grid=2000') },
          envFingerprint: 'py3.12-win32',
          seed: 42,
          tolerance: '1e-8',
        },
      }
      : {}),
  })
  rig.ledger.claimDone(modelActor, { id: afterEvidence.id, revision: afterEvidence.revision })
  return { taskId: active.id, solverPath, artifactPath }
}

test('CR-CMD1 /verify-clean 读屏障隔离源码、放行产物，盲验回执入链且 --apply 自动通过转 done', async () => {
  const rig = setupRig('prts-cr-cmd1-')
  try {
    const { taskId, solverPath, artifactPath } = attachVerifiedTaskWithRepro(rig, true)
    let solverBlockedReason: string | undefined
    let artifactAllowedReason: string | undefined
    let receivedBrief = ''

    rig.setSubagentBehavior(async (sid, prompt, agent) => {
      receivedBrief = prompt
      solverBlockedReason = rig.callGuard(sid, 'read', { file_path: solverPath }, 'cr-read-deny')
      artifactAllowedReason = rig.callGuard(sid, 'read', { file_path: artifactPath }, 'cr-read-allow')
      writeSessionMessage(rig.data, sid, '独立解析解 E0 = 0.5，实测误差 1.9e-10 < 1e-8。\nVERDICT: PASS')
      agent.status = 'idle'
    })

    const out: string[] = []
    await runChat(buildOwnerChatDeps({
      app: {
        ctx: rig.ctx as never,
        ledger: rig.ledger,
        dbPath: rig.dbPath,
        authority: rig.authority,
      },
      out: (s) => out.push(s),
      lines: feedLines([`/verify-clean ${taskId} --deny worker-solver.py --apply`]),
      sessionId: 'primary-cr-1',
      workspace: rig.ws,
      dataRoot: rig.data,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }))

    assert.ok(solverBlockedReason !== undefined, '盲验子会话读取 Worker 源码必须被同步拒绝')
    assert.equal(artifactAllowedReason, undefined, '盲验子会话读取待验产物必须放行')
    assert.equal(receivedBrief.includes('worker-solver.py'), false, '简报不得泄露 Worker 源码文件名')

    const finalSnap = rig.ledger.get(taskId)
    assert.equal(finalSnap.phase, 'done', '--apply + PASS 应将任务从 verifying 转为 done')
    assert.ok(out.join('').includes('PASS'), '输出应包含 PASS 结论')
  } finally {
    await rig.cleanup()
  }
})

test('CR-CMD2 缺复现胶囊时 /verify-clean fail-closed 拒跑；VERDICT: FAIL + --apply 自动驳回退回 active', async () => {
  const rig = setupRig('prts-cr-cmd2-')
  try {
    const noRepro = attachVerifiedTaskWithRepro(rig, false)
    let subagentCalled = false
    rig.setSubagentBehavior(async (_sid, _prompt, agent) => {
      subagentCalled = true
      agent.status = 'idle'
    })

    const out1: string[] = []
    await runChat(buildOwnerChatDeps({
      app: {
        ctx: rig.ctx as never,
        ledger: rig.ledger,
        dbPath: rig.dbPath,
        authority: rig.authority,
      },
      out: (s) => out1.push(s),
      lines: feedLines([`/verify-clean ${noRepro.taskId} --deny worker-solver.py --apply`]),
      sessionId: 'primary-cr-2',
      workspace: rig.ws,
      dataRoot: rig.data,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }))
    assert.equal(subagentCalled, false, '缺复现胶囊时不得派生子会话')
    assert.equal(rig.ledger.get(noRepro.taskId).phase, 'verifying', '失败后任务保持 verifying')
    assert.ok(out1.join('').includes('repro capsule'), '应回显复现胶囊缺失原因')

    // 完整复现胶囊但盲验判 FAIL -> --apply 自动驳回退回 active
    const failCase = attachVerifiedTaskWithRepro(rig, true)
    rig.setSubagentBehavior(async (sid, _prompt, agent) => {
      writeSessionMessage(rig.data, sid, '误差超出容差上限。\nVERDICT: FAIL')
      agent.status = 'idle'
    })

    const out2: string[] = []
    await runChat(buildOwnerChatDeps({
      app: {
        ctx: rig.ctx as never,
        ledger: rig.ledger,
        dbPath: rig.dbPath,
        authority: rig.authority,
      },
      out: (s) => out2.push(s),
      lines: feedLines([`/verify-clean ${failCase.taskId} --deny worker-solver.py --apply`]),
      sessionId: 'primary-cr-2',
      workspace: rig.ws,
      dataRoot: rig.data,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }))
    assert.equal(rig.ledger.get(failCase.taskId).phase, 'active', 'FAIL + --apply 应驳回退回 active')
    assert.ok(out2.join('').includes('已驳回'), '应回显已驳回提示')
  } finally {
    await rig.cleanup()
  }
})
