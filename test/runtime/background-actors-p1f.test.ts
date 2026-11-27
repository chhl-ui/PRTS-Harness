/**
 * P1-f / ADR-04 后台 Actor 池与非阻塞挂起（blocked + action.card）测试（BA1–BA3）：
 *
 * - BA1：submit 立即返回不阻塞主程；先于 agents.create 注册子会话并隔离于 .prts-subtask/<jobId>；
 *        完成后 dispose handle 并释放会话身份；
 * - BA2：存在全局 Grant（sessionId=null）时，后台 Actor 仍被拦截：
 *        tools/pre-execute 不入 foreground approvalBridge、tools.guard 同步拒、
 *        Ledger 走固定 system/authority 通道转 blocked（model 不可自解，owner 可解）、
 *        TerminalServer 向所有者管道推送 action.card（含断线前挂起连上补发）；
 * - BA3：深度闸（子会话禁再派生）、arbiter 并发/预算拒绝、cancel 与 dispose 优雅收口。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { AuditLog } from '../../src/audit/index.ts'
import { Authority, normalizePath } from '../../src/authority/index.ts'
import { openCoreDb } from '../../src/core/init.ts'
import { createCostArbiter } from '../../src/cost/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { attachAuthorityGuard } from '../../src/runtime/authority-wiring.ts'
import { createBackgroundActorPool } from '../../src/runtime/background-actors.ts'
import { createLocalGpuMutex, type LocalGpuMutex } from '../../src/runtime/gpu-mutex.ts'
import {
  decodeOwnerRequest,
  lineParser,
  ownerTermPipeName,
  pipeConnect,
  type OwnerPush,
} from '../../src/runtime/owner-protocol.ts'
import { createTerminalServer } from '../../src/runtime/terminal-server.ts'
import { makeTmp } from '../support/tmp.ts'

const tmps: ReturnType<typeof makeTmp>[] = []
const disposers: Array<() => void | Promise<void>> = []

after(async () => {
  for (const fn of disposers) {
    try { await fn() } catch { /* ignore */ }
  }
  for (const t of tmps) t.cleanup()
})

const OWNER = { kind: 'owner' } as const

function setupCoreEnv(prefix: string) {
  const t = makeTmp(prefix)
  tmps.push(t)
  const ws = join(t.dir, 'ws')
  const data = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(data, { recursive: true })
  const db = openCoreDb(join(t.dir, 'core.sqlite'))
  const ledger = Ledger.fromDb(db)
  const audit = AuditLog.fromDb(db)
  const authority = Authority.fromAudit(audit, {
    workspaceRoots: [ws],
    protectedRoots: [data],
  })
  disposers.push(() => {
    try { authority.close() } catch { /* ignore */ }
    try { ledger.close() } catch { /* ignore */ }
    try { db.close() } catch { /* ignore */ }
  })

  const bus = new EventEmitter()
  let guardFn: ((execution: unknown) => string | undefined) | undefined
  let preExecuteFn: ((exec: unknown, next: () => unknown) => Promise<unknown>) | undefined

  const tools = {
    guard(fn: (execution: unknown) => string | undefined): () => void {
      guardFn = fn
      return () => { if (guardFn === fn) guardFn = undefined }
    },
  }
  const ctx = {
    on(name: string, fn: (...args: any[]) => any): () => void {
      if (name === 'tools/pre-execute') preExecuteFn = fn
      return () => { if (preExecuteFn === fn) preExecuteFn = undefined }
    },
    events: bus,
    get(name: string): unknown {
      if (name === 'tools') return tools
      if (name === 'agents') return agentsSvc
      return undefined
    },
  }

  let agentsSvc: { create(o: unknown): Promise<unknown> } = {
    async create() { throw new Error('agentsSvc not initialized') },
  }

  const task = ledger.create(OWNER, {
    title: '后台科研任务',
    objective: '隔离执行并在越权时非阻塞挂起',
    acceptance: { kind: 'owner-confirm' },
  })
  const activeTask = ledger.activate(OWNER, { id: task.id, revision: task.revision })

  return {
    t, ws, data, db, ledger, audit, authority, tools, ctx,
    setAgents(svc: { create(o: unknown): Promise<unknown> }) { agentsSvc = svc },
    getGuard: () => guardFn!,
    getPreExecute: () => preExecuteFn!,
    task: activeTask,
  }
}

test('BA1: submit 立刻返回，严格先注册子会话再 create，正常完成后释放会话身份', async () => {
  const e = setupCoreEnv('prts-p1f-ba1-')
  let registeredAtCreate = false
  let disposed = 0

  e.setAgents({
    async create(o: unknown) {
      const sid = (o as { sessionId?: string }).sessionId as string
      registeredAtCreate = e.authority.isSubagentSession(sid)
      return {
        agent: {
          status: 'idle',
          followup(): void {},
        },
        dispose: async (): Promise<void> => { disposed += 1 },
      }
    },
  })

  const pool = createBackgroundActorPool({
    ctx: e.ctx,
    authority: e.authority,
    ledger: e.ledger,
    workspace: e.ws,
    dataRoot: e.data,
    provider: 'p',
    model: 'm',
    summaryWaitMs: 50,
  })
  disposers.push(() => pool.dispose())

  const submitted = pool.submit({
    taskId: e.task.id,
    prompt: '汇总实验日志',
    parentSessionId: 'main-1',
    jobId: 'job-alpha',
  })
  assert.ok(submitted.status === 'queued' || submitted.status === 'running')
  assert.equal(submitted.sessionId, 'subtask-job-alpha')

  const done = await pool.waitFor('job-alpha')
  assert.equal(done.status, 'completed')
  assert.equal(registeredAtCreate, true, 'create 时子会话必须已注册')
  assert.equal(disposed, 1)
  assert.equal(e.authority.hasSessionScope('subtask-job-alpha'), false, '完成后必须释放会话范围')
})

test('BA2: 即使存在全局 Grant，后台越权动作被拦并走 system/authority 转 blocked + 推动作卡', async () => {
  const e = setupCoreEnv('prts-p1f-ba2-')

  // P0.5-b 全局 Grant 存在场景：允许所有工作区外路径无会话限制？给一个 sessionId=null 的持久 Grant
  const outRoot = join(e.t.dir, 'outside')
  mkdirSync(outRoot, { recursive: true })
  const secretOutsideFile = normalizePath(join(outRoot, 'escape.txt'))
  e.authority.issueGrant({
    subject: 'model',
    capability: `fs.write:${secretOutsideFile}`,
    expiresAt: null,
  })

  const pipeName = ownerTermPipeName()
  const term = createTerminalServer(pipeName)
  disposers.push(() => term.close())

  const socket = await pipeConnect(pipeName)
  disposers.push(() => { socket.destroy() })
  const pushed: OwnerPush[] = []
  socket.on('data', lineParser((msg) => {
    pushed.push(msg as OwnerPush)
  }, () => {}))

  let pool!: ReturnType<typeof createBackgroundActorPool>
  const wiring = attachAuthorityGuard(e.ctx, e.tools, e.authority, {
    onBackgroundUnauthorized: (req) => pool.handleUnauthorized(req),
  })
  disposers.push(() => wiring.dispose())

  let guardResult: string | undefined
  let preExecResult: unknown
  let cancelCalledWith: unknown

  e.setAgents({
    async create(o: unknown) {
      const sid = (o as { sessionId?: string }).sessionId as string
      const agent = {
        status: 'running',
        cancel(actor?: unknown): void {
          cancelCalledWith = actor
          this.status = 'idle'
        },
        async followup(): Promise<void> {
          const fakeExec = {
            callId: 'call-bg-write-1',
            name: 'write',
            arguments: { file_path: secretOutsideFile, content: 'boom' },
            agent: { session: { id: sid } },
          }
          // 1. 经 tools/pre-execute 拦截：不得挂起前台审批，不得进 approvalBridge
          preExecResult = await e.getPreExecute()(fakeExec, async () => 'proceeded-to-guard')
          // 2. 经 tools.guard 同步拒绝：因为 P0.5-b 对子会话屏蔽了全局 Grant
          guardResult = e.getGuard()(fakeExec)
        },
      }
      return { agent, dispose: async () => {} }
    },
  })

  pool = createBackgroundActorPool({
    ctx: e.ctx,
    authority: e.authority,
    ledger: e.ledger,
    workspace: e.ws,
    dataRoot: e.data,
    provider: 'p',
    model: 'm',
    summaryWaitMs: 50,
  })
  const offCards = pool.onActionCard((card) => term.pushActionCard(card))
  disposers.push(() => { offCards(); return pool.dispose() })

  pool.submit({
    taskId: e.task.id,
    prompt: '尝试越权写入外置文件',
    parentSessionId: 'main-1',
    jobId: 'job-unauth',
  })

  const jobDone = await pool.waitFor('job-unauth')
  assert.equal(jobDone.status, 'blocked')
  assert.ok(jobDone.actionCard !== undefined)
  assert.equal(preExecResult, 'proceeded-to-guard', '后台遇未授权动作不得在 pre-execute 弹窗阻塞')
  assert.equal(wiring.approvalBridge.take('call-bg-write-1'), undefined, '前台 approvalBridge 不得沾染后台审批')
  assert.ok(typeof guardResult === 'string' && guardResult.length > 0, 'tools.guard 必须同步拒绝')
  assert.deepEqual(cancelCalledWith, { kind: 'system' })

  // 账本任务由 system/authority 置 blocked，模型不可自解，仅 owner 可解
  const snap = e.ledger.get(e.task.id)
  assert.ok(snap !== null)
  assert.equal(snap.phase, 'blocked')
  assert.equal(snap.blockedReason?.by, 'system')
  assert.equal(snap.blockedReason?.code, 'approval-required')
  assert.throws(
    () => e.ledger.unblock({ kind: 'model', sessionId: 'main-1' }, { id: snap.id, revision: snap.revision }),
    { code: 'FORBIDDEN', message: /self-imposed blocks/ },
  )
  const unblocked = e.ledger.unblock(OWNER, { id: snap.id, revision: snap.revision })
  assert.equal(unblocked.phase, 'active')

  // 等命名管道收到 action.card 推送
  for (let i = 0; i < 30 && !pushed.some((p) => p.type === 'action.card'); i++) {
    await new Promise((r) => setTimeout(r, 20))
  }
  const cardMsg = pushed.find((p) => p.type === 'action.card')
  assert.ok(cardMsg !== undefined && cardMsg.type === 'action.card', 'TerminalServer 必须向所有者端推送 action.card')
  assert.equal(cardMsg.taskId, e.task.id)
  assert.equal(cardMsg.sessionId, 'subtask-job-unauth')
  assert.equal(cardMsg.tool, 'write')
  assert.equal(cardMsg.phase, 'blocked')

  // 同时覆盖 clients 断线前产生的 actionCard：连上即补发
  const bufferedPipe = ownerTermPipeName()
  const bufferedTerm = createTerminalServer(bufferedPipe)
  disposers.push(() => bufferedTerm.close())
  bufferedTerm.pushActionCard({ ...jobDone.actionCard!, cardId: 'card-buffered' })
  const client2 = await pipeConnect(bufferedPipe)
  disposers.push(() => { client2.destroy() })
  const replayed: OwnerPush[] = []
  client2.on('data', lineParser((msg) => replayed.push(msg as OwnerPush), () => {}))
  for (let i = 0; i < 30 && !replayed.some((p) => p.type === 'action.card'); i++) {
    await new Promise((r) => setTimeout(r, 20))
  }
  const repCard = replayed.find((p) => p.type === 'action.card')
  assert.ok(repCard !== undefined && repCard.type === 'action.card' && repCard.cardId === 'card-buffered')
  assert.equal(decodeOwnerRequest({ type: 'status' })?.type, 'status')
})

test('BA3: 深度闸、预算与 GPU/并发门控及 cancel/dispose 收口', async () => {
  const e = setupCoreEnv('prts-p1f-ba3-')
  e.authority.registerSessionRoots('subtask-parent', [e.ws], 'main-1')

  const gpuMutex = createLocalGpuMutex({ enabled: true })
  const arbiter = createCostArbiter({
    lanes: { 'background-task': { capUsd: 1, maxConcurrent: 1 } },
  })

  let releaseAgent!: () => void
  const agentHold = new Promise<void>((r) => { releaseAgent = r })
  e.setAgents({
    async create() {
      return {
        agent: {
          status: 'running',
          cancel(): void { this.status = 'idle'; releaseAgent() },
          async followup(): Promise<void> { await agentHold },
        },
        dispose: async () => {},
      }
    },
  })

  const pool = createBackgroundActorPool({
    ctx: e.ctx,
    authority: e.authority,
    ledger: e.ledger,
    workspace: e.ws,
    dataRoot: e.data,
    provider: 'p',
    model: 'm',
    maxConcurrent: 2,
    arbiter,
    gpuMutex,
    summaryWaitMs: 50,
  })
  disposers.push(() => pool.dispose())

  // 深度闸：子会话绝不能再提交后台任务
  assert.throws(
    () => pool.submit({ taskId: e.task.id, prompt: 'nest', parentSessionId: 'subtask-parent' }),
    /FORBIDDEN/,
  )

  // 占满 background-task 唯一名额后，提交 2 个排队任务验证 cancel & dispose
  const j1 = pool.submit({ taskId: e.task.id, prompt: 'run1', parentSessionId: 'main-1', jobId: 'ba3-1' })
  const j2 = pool.submit({ taskId: e.task.id, prompt: 'run2', parentSessionId: 'main-1', jobId: 'ba3-2' })
  assert.equal(pool.list().length, 2)
  assert.equal(j2.status, 'queued')

  assert.equal(pool.cancel('ba3-2'), true)
  const r2 = await pool.waitFor('ba3-2')
  assert.equal(r2.status, 'cancelled')

  // dispose 必须中止运行中的 ba3-1 并完成收口
  await pool.dispose()
  const r1 = await pool.waitFor(j1.jobId)
  assert.equal(r1.status, 'cancelled')
  assert.equal(e.authority.hasSessionScope('subtask-ba3-1'), false)
  assert.equal(arbiter.snapshot()['background-task'].active, 0)
  assert.equal(gpuMutex.stats().backgroundActive, false)

  // lane-cap 预算耗尽时，入队作业应以 failed 退出且不卡住
  arbiter.recordSpend('background-task', 1.5)
  const capPool = createBackgroundActorPool({
    ctx: e.ctx,
    authority: e.authority,
    ledger: e.ledger,
    workspace: e.ws,
    dataRoot: e.data,
    provider: 'p',
    model: 'm',
    arbiter,
    gpuMutex,
    summaryWaitMs: 50,
  })
  disposers.push(() => capPool.dispose())
  const jCap = capPool.submit({ taskId: e.task.id, prompt: 'over-budget', parentSessionId: 'main-1', jobId: 'ba3-cap' })
  const rCap = await capPool.waitFor(jCap.jobId)
  assert.equal(rCap.status, 'failed')
  assert.match(rCap.error ?? '', /lane-cap|上限/)
})

test('BA4: 后台 Actor 等待 GPU 期间不占 CostArbiter lease', async () => {
  const e = setupCoreEnv('prts-p1f-ba4-')

  let gpuResolve!: (release: () => void) => void
  let gpuAcquires = 0
  const gpuMutex = {
    acquireBackground: () => {
      gpuAcquires += 1
      return new Promise<() => void>((resolve) => { gpuResolve = resolve })
    },
  } as unknown as LocalGpuMutex

  const innerArbiter = createCostArbiter()
  let arbiterAcquires = 0
  const arbiter = {
    ...innerArbiter,
    acquire: (lane: Parameters<typeof innerArbiter.acquire>[0]) => {
      arbiterAcquires += 1
      return innerArbiter.acquire(lane)
    },
  }

  e.setAgents({
    async create() {
      const agent = {
        status: 'running',
        followup(): void { setTimeout(() => { agent.status = 'idle' }, 20) },
        cancel(): void { agent.status = 'idle' },
      }
      return { agent, dispose: async () => {} }
    },
  })

  const pool = createBackgroundActorPool({
    ctx: e.ctx,
    authority: e.authority,
    ledger: e.ledger,
    workspace: e.ws,
    dataRoot: e.data,
    provider: 'p',
    model: 'm',
    arbiter,
    gpuMutex,
    summaryWaitMs: 0,
  })
  disposers.push(() => pool.dispose())

  const submitted = pool.submit({
    taskId: e.task.id,
    prompt: 'wait gpu',
    parentSessionId: 'main-1',
    jobId: 'ba4-gpu-order',
  })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(gpuAcquires, 1)
  assert.equal(arbiterAcquires, 0, 'GPU 未到手前不得占 background-task arbiter lease')

  gpuResolve(() => {})
  const done = await pool.waitFor(submitted.jobId)
  assert.equal(done.status, 'completed')
  assert.equal(arbiterAcquires, 1)
})
