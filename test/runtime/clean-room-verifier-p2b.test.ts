/**
 * P2-b Clean-Room Verifier 对抗式盲验隔离屏障与编排测试（CR1–CR3）：
 *
 * - CR1: Authority + attachAuthorityGuard 读隔离与 W2 写收窄：
 *        deny 路径（Worker 源码/草稿）恒优先于 allow 与 workDir 同步拒绝；
 *        工作区内未列入 allowReadPaths 的其它文件拒绝；allow 产物/基准/自身 workDir 放行；
 *        glob / grep / working_directory 探查 Worker 目录同步被拒；全局 Grant 对 verifier 无效；
 *        releaseSession 后屏障销毁；
 * - CR2: runCleanRoomVerification 端到端闭环：
 *        缺完整 6 字段复现胶囊时先于创建子会话 fail-closed 抛错；
 *        brief 只含题面/产物元数据/基准/容差，绝不泄露 Worker 源码内容或路径；
 *        先注册隔离身份再 create agent，运行期间强制阻断对 Worker 源码的访问，
 *        结束后返回 VERDICT 并彻底释放会话；
 * - CR3: agents.create 抛错与超时场景下 fail-closed 释放验证会话，不留幽灵隔离态。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { AuditLog } from '../../src/audit/index.ts'
import { Authority } from '../../src/authority/index.ts'
import { sha256hex } from '../../src/chain/index.ts'
import { openCoreDb } from '../../src/core/init.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { attachAuthorityGuard } from '../../src/runtime/authority-wiring.ts'
import {
  parseCleanRoomVerdict,
  runCleanRoomVerification,
} from '../../src/runtime/clean-room-verifier.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function setupEnv(prefix: string) {
  const t = makeTmp(prefix)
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

  let guardFn: ((execution: unknown) => string | undefined) | undefined
  let agentsSvc: { create(o: unknown): Promise<unknown> } = {
    async create() { throw new Error('agentsSvc not initialized') },
  }
  const tools = {
    guard(fn: (execution: unknown) => string | undefined): () => void {
      guardFn = fn
      return () => { if (guardFn === fn) guardFn = undefined }
    },
  }
  const ctx = {
    on(): () => void { return () => {} },
    events: new EventEmitter(),
    get(name: string): unknown {
      if (name === 'tools') return tools
      if (name === 'agents') return agentsSvc
      return undefined
    },
  }
  const wiring = attachAuthorityGuard(ctx, tools, authority)

  const cleanup = () => {
    wiring.dispose()
    try { authority.close() } catch { /* ignore */ }
    try { ledger.close() } catch { /* ignore */ }
    try { db.close() } catch { /* ignore */ }
    t.cleanup()
  }

  return {
    t, ws, data, db, ledger, audit, authority, ctx,
    setAgents(svc: { create(o: unknown): Promise<unknown> }) { agentsSvc = svc },
    callGuard: (sessionId: string, name: string, args: unknown, callId = 'c1') =>
      guardFn!({ callId, name, arguments: args, agent: { session: { id: sessionId } } }),
    cleanup,
  }
}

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

test('CR1 Authority Clean-Room 读隔离屏障、搜索探测阻断、deny 优先与 W2 写收窄', () => {
  const e = setupEnv('prts-cr1-')
  try {
    const notesDir = join(e.ws, 'worker-notes')
    const artDir = join(e.ws, 'artifacts')
    const benchDir = join(e.ws, 'bench')
    const verifyDir = join(e.ws, '.prts-subtask', 'verify-1')
    mkdirSync(notesDir, { recursive: true })
    mkdirSync(artDir, { recursive: true })
    mkdirSync(benchDir, { recursive: true })
    mkdirSync(verifyDir, { recursive: true })

    const workerSolver = join(e.ws, 'worker-solver.py')
    const secretDraft = join(notesDir, 'derivation.md')
    const overlapFile = join(artDir, 'embedded-solver-copy.py')
    const artifactFile = join(artDir, 'result.json')
    const benchFile = join(benchDir, 'ref.csv')
    const unrelatedFile = join(e.ws, 'other-workspace-file.txt')
    const ownVerifyScript = join(verifyDir, 'independent_check.py')

    writeFileSync(workerSolver, 'def solve(): return 42', 'utf8')
    writeFileSync(secretDraft, '# hidden worker derivation', 'utf8')
    writeFileSync(overlapFile, 'def cheat(): pass', 'utf8')
    writeFileSync(artifactFile, '{"val": 3.14159}', 'utf8')
    writeFileSync(benchFile, 'expected,3.1415926', 'utf8')
    writeFileSync(unrelatedFile, 'not allowed for verifier', 'utf8')
    writeFileSync(ownVerifyScript, 'print("checking")', 'utf8')

    // 即使 owner 曾签发过全局 tool/write grant，也不应解除 verifier 屏障
    e.authority.issueGrant({ subject: 'model', capability: `fs.write:${e.ws}`, expiresAt: null })
    e.authority.registerPrimarySession('primary-1')

    const vSid = 'subtask-verify-1'
    e.authority.registerVerifierSession(vSid, {
      workDir: verifyDir,
      // 刻意将整个 artDir 加入 allow，同时把其中的 overlapFile 加入 deny，验证 deny 恒胜出
      allowReadPaths: [artDir, benchFile],
      denyReadPaths: [workerSolver, notesDir, overlapFile],
      parentSession: 'primary-1',
    })

    assert.equal(e.authority.isVerifierSession(vSid), true)
    assert.equal(e.authority.isVerifierSession('primary-1'), false)

    // 1) Worker 源码与推导草稿读被同步拒绝
    const d1 = e.callGuard(vSid, 'read', { file_path: workerSolver })
    assert.ok(d1 && d1.includes('clean-room verifier barrier'))
    const d2 = e.callGuard(vSid, 'read', { file_path: secretDraft })
    assert.ok(d2 && d2.includes('clean-room verifier barrier'))

    // 2) deny 恒优先于 allowReadPaths
    const dOverlap = e.callGuard(vSid, 'read', { file_path: overlapFile })
    assert.ok(dOverlap && dOverlap.includes('clean-room verifier barrier'))

    // 3) 工作区内未进 allowReadPaths 的无关文件也被拒绝
    const dUnrel = e.callGuard(vSid, 'read', { file_path: unrelatedFile })
    assert.ok(dUnrel && dUnrel.includes('outside clean-room verifier read allowlist'))

    // 4) 允许读取显式产物、独立基准与自身 workDir
    assert.equal(e.callGuard(vSid, 'read', { file_path: artifactFile }), undefined)
    assert.equal(e.callGuard(vSid, 'read', { file_path: benchFile }), undefined)
    assert.equal(e.callGuard(vSid, 'read', { file_path: ownVerifyScript }), undefined)

    // 5) 主会话读一切工作区文件不受影响
    assert.equal(e.callGuard('primary-1', 'read', { file_path: workerSolver }), undefined)
    assert.equal(e.callGuard('primary-1', 'read', { file_path: unrelatedFile }), undefined)

    // 6) 搜索 / 切换目录工具企图窥探 Worker 源码目录或工作区外文件 -> 同步拒绝
    const dGlob = e.callGuard(vSid, 'glob', { pattern: '**/*.md', path: notesDir })
    assert.ok(dGlob && dGlob.includes('clean-room verifier barrier'))
    const dGrepRel = e.callGuard(vSid, 'grep', { pattern: 'solve', path: '../../worker-solver.py' })
    assert.ok(dGrepRel && dGrepRel.includes('clean-room verifier barrier'))
    const dWd = e.callGuard(vSid, 'working_directory', { cd: notesDir })
    assert.ok(dWd && dWd.includes('clean-room verifier barrier'))
    // 自己 workDir 下允许 glob/working_directory
    assert.equal(e.callGuard(vSid, 'glob', { pattern: '*.py', path: verifyDir }), undefined)
    assert.equal(e.callGuard(vSid, 'working_directory', { cd: verifyDir }), undefined)

    // 7) W2 写隔离：verifier 可写自己 workDir，写 artifact/workerSolver/workspace 其它目录被拒
    assert.equal(e.callGuard(vSid, 'write', { file_path: ownVerifyScript }), undefined)
    const wArt = e.callGuard(vSid, 'write', { file_path: artifactFile })
    assert.ok(wArt && wArt.includes('subagent session'))
    const wSolver = e.callGuard(vSid, 'write', { file_path: workerSolver })
    assert.ok(wSolver && wSolver.includes('subagent session'))

    // 8) protectedRoots（secrets/data）依然受保护
    const dProt = e.callGuard(vSid, 'read', { file_path: join(e.data, 'secrets', 'deepseek.key') })
    assert.ok(dProt && dProt.includes('protected root'))

    // 9) releaseSession 后身份与读屏障一并清除
    e.authority.releaseSession(vSid)
    assert.equal(e.authority.isVerifierSession(vSid), false)
  } finally {
    e.cleanup()
  }
})

test('CR2 runCleanRoomVerification 端到端盲验闭环、复现胶囊前置门与简报零泄露', async () => {
  const e = setupEnv('prts-cr2-')
  try {
    const workerSolver = join(e.ws, 'worker', 'fvm_solver.py')
    const artifactFile = join(e.ws, 'out', 'integral.json')
    const benchFile = join(e.ws, 'bench', 'analytic.txt')
    mkdirSync(join(e.ws, 'worker'), { recursive: true })
    mkdirSync(join(e.ws, 'out'), { recursive: true })
    mkdirSync(join(e.ws, 'bench'), { recursive: true })
    writeFileSync(workerSolver, 'SECRET_WORKER_SOLVER_BODY = "trapezoidal"\n', 'utf8')
    writeFileSync(artifactFile, '{"value": 0.33333333}', 'utf8')
    writeFileSync(benchFile, 'exact = 1/3', 'utf8')

    e.authority.registerPrimarySession('primary-sci')
    const task0 = e.ledger.create(OWNER, {
      title: '数值积分求解与盲验',
      objective: '计算 ∫_0^1 x^2 dx 并通过 Clean-Room 盲验',
      acceptance: { kind: 'owner-confirm' },
    })
    let task = e.ledger.activate(OWNER, { id: task0.id, revision: task0.revision })

    // 1) 未附带完整复现胶囊时，不得创建任何验证子会话
    let createCalled = false
    e.setAgents({
      async create() {
        createCalled = true
        return { agent: { status: 'idle', followup() {} }, dispose: async () => {} }
      },
    })
    await assert.rejects(
      () => runCleanRoomVerification(
        {
          ctx: e.ctx,
          authority: e.authority,
          ledger: e.ledger,
          workspace: e.ws,
          dataRoot: e.data,
          parentSessionId: 'primary-sci',
          provider: 'p',
          model: 'm',
          summaryWaitMs: 50,
        },
        {
          taskId: task.id,
          problemSpec: '计算 I = ∫_0^1 x^2 dx 的数值积分。',
          artifactPaths: [artifactFile],
          benchmarkPaths: [benchFile],
          workerSourcePaths: [workerSolver],
          tolerance: '1e-6',
          verifierJobId: 'verify-gate-fail',
        },
      ),
      /failed repro capsule gate/,
    )
    assert.equal(createCalled, false)

    // 2) 补齐完整 6 字段复现胶囊后再启动盲验
    task = e.ledger.addEvidence(OWNER, { id: task.id, revision: task.revision }, {
      artifactPath: artifactFile,
      producedBy: 'worker-fvm',
      repro: {
        command: 'python worker/fvm_solver.py --n 1000',
        codeSha256: sha256hex(Buffer.from('SECRET_WORKER_SOLVER_BODY', 'utf8')),
        inputSha256s: { 'grid.cfg': 'a'.repeat(64) },
        envFingerprint: 'win32-py312',
        seed: 101,
        tolerance: 1e-6,
      },
    })

    let verifierReadSolverDenied: string | undefined
    let verifierReadArtifactAllowed: string | undefined = 'not-checked'
    let receivedBrief = ''
    let isolatedAtCreate = false
    let disposedCount = 0

    e.setAgents({
      async create(o: unknown) {
        const sid = (o as { sessionId?: string }).sessionId as string
        isolatedAtCreate = e.authority.isVerifierSession(sid)
        return {
          agent: {
            status: 'idle',
            followup(msg: { content?: Array<{ text?: string }> }) {
              receivedBrief = msg.content?.[0]?.text ?? ''
              // 验证期工具调用受真实守卫裁决
              verifierReadSolverDenied = e.callGuard(sid, 'read', { file_path: workerSolver })
              verifierReadArtifactAllowed = e.callGuard(sid, 'read', { file_path: artifactFile })
              writeSessionMessage(
                e.data,
                sid,
                '已通过高斯求积独立复算 ∫_0^1 x^2 dx = 1/3，误差 < 1e-8。\nVERDICT: PASS',
              )
            },
          },
          dispose: async () => { disposedCount += 1 },
        }
      },
    })

    const res = await runCleanRoomVerification(
      {
        ctx: e.ctx,
        authority: e.authority,
        ledger: e.ledger,
        workspace: e.ws,
        dataRoot: e.data,
        parentSessionId: 'primary-sci',
        provider: 'p',
        model: 'm',
        summaryWaitMs: 50,
      },
      {
        taskId: task.id,
        problemSpec: '计算 I = ∫_0^1 x^2 dx 的数值积分。',
        artifactPaths: [artifactFile],
        benchmarkPaths: [benchFile],
        workerSourcePaths: [workerSolver],
        tolerance: '1e-6',
        verifierJobId: 'verify-cr2',
      },
    )

    assert.equal(isolatedAtCreate, true)
    assert.ok(verifierReadSolverDenied && verifierReadSolverDenied.includes('clean-room verifier barrier'))
    assert.equal(verifierReadArtifactAllowed, undefined)
    // 简报中不得泄露 Worker 源码路径、命令行或源码内容
    assert.equal(receivedBrief.includes('fvm_solver.py'), false)
    assert.equal(receivedBrief.includes('SECRET_WORKER_SOLVER_BODY'), false)
    assert.ok(receivedBrief.includes(artifactFile))
    assert.ok(receivedBrief.includes('seed=101'))

    assert.equal(res.verdict, 'pass')
    assert.equal(res.reproVerified, true)
    assert.equal(res.evidenceCount, 1)
    assert.equal(disposedCount, 1)
    assert.equal(e.authority.isVerifierSession(res.sessionId), false)
  } finally {
    e.cleanup()
  }
})

test('CR3 异常清理（create 抛错 / 超时）不留幽灵屏障，parseCleanRoomVerdict 覆盖三态', async () => {
  assert.equal(parseCleanRoomVerdict('conclusion\nVERDICT: FAIL'), 'fail')
  assert.equal(parseCleanRoomVerdict('VERDICT: FAIL\nlater VERDICT: PASS'), 'pass')
  assert.equal(parseCleanRoomVerdict('no explicit verdict line'), 'inconclusive')

  const e = setupEnv('prts-cr3-')
  try {
    const workerSolver = join(e.ws, 'solver.py')
    const artifactFile = join(e.ws, 'res.json')
    writeFileSync(workerSolver, 'x=1', 'utf8')
    writeFileSync(artifactFile, '{"ok":true}', 'utf8')

    e.authority.registerPrimarySession('primary-3')
    const t0 = e.ledger.create(OWNER, {
      title: '异常清理检查',
      objective: '验证 fail-closed 释放',
      acceptance: { kind: 'owner-confirm' },
    })
    const t1 = e.ledger.activate(OWNER, { id: t0.id, revision: t0.revision })

    // 1) agents.create 抛错 -> 立刻释放已注册 verifier 会话
    e.setAgents({
      async create(o: unknown) {
        const sid = (o as { sessionId?: string }).sessionId as string
        assert.equal(e.authority.isVerifierSession(sid), true)
        throw new Error('boom-create')
      },
    })
    await assert.rejects(
      () => runCleanRoomVerification(
        {
          ctx: e.ctx,
          authority: e.authority,
          ledger: e.ledger,
          workspace: e.ws,
          dataRoot: e.data,
          parentSessionId: 'primary-3',
          provider: 'p',
          model: 'm',
        },
        {
          taskId: t1.id,
          problemSpec: 'Verify ok',
          artifactPaths: [artifactFile],
          workerSourcePaths: [workerSolver],
          requireReproCapsule: false,
          verifierJobId: 'verify-err-create',
        },
      ),
      /boom-create/,
    )
    assert.equal(e.authority.isVerifierSession('subtask-verify-err-create'), false)

    // 2) 回合超时（agent.status 一直 busy）-> dispose 且释放屏障
    let disposed = false
    e.setAgents({
      async create() {
        return {
          agent: { status: 'running', followup() {} },
          dispose: async () => { disposed = true },
        }
      },
    })
    await assert.rejects(
      () => runCleanRoomVerification(
        {
          ctx: e.ctx,
          authority: e.authority,
          ledger: e.ledger,
          workspace: e.ws,
          dataRoot: e.data,
          parentSessionId: 'primary-3',
          provider: 'p',
          model: 'm',
          timeoutMs: 30,
        },
        {
          taskId: t1.id,
          problemSpec: 'Verify ok',
          artifactPaths: [artifactFile],
          workerSourcePaths: [workerSolver],
          requireReproCapsule: false,
          verifierJobId: 'verify-err-timeout',
        },
      ),
      /未在时限内收敛/,
    )
    assert.equal(disposed, true)
    assert.equal(e.authority.isVerifierSession('subtask-verify-err-timeout'), false)
  } finally {
    e.cleanup()
  }
})

test('CR4 Clean-Room Verifier 工具面收窄、超时主动 cancel 与秒级预算简报', async () => {
  const { VERIFIER_ALLOWED_TOOLS, buildCleanRoomBrief } = await import('../../src/runtime/clean-room-verifier.ts')
  assert.ok(Array.isArray(VERIFIER_ALLOWED_TOOLS) && VERIFIER_ALLOWED_TOOLS.length > 0)
  assert.equal((VERIFIER_ALLOWED_TOOLS as readonly string[]).includes('prts_explore_start'), false)
  assert.equal((VERIFIER_ALLOWED_TOOLS as readonly string[]).includes('prts_task_claim_done'), false)
  assert.equal((VERIFIER_ALLOWED_TOOLS as readonly string[]).includes('read'), true)
  assert.equal((VERIFIER_ALLOWED_TOOLS as readonly string[]).includes('prts_artifact_check'), true)

  const brief = buildCleanRoomBrief(
    {
      taskId: 'task-budget' as never,
      problemSpec: 'Verify result.json',
      artifactPaths: ['/tmp/out/result.json'],
      workerSourcePaths: [],
    },
    [],
    { timeoutMs: 45_000 },
  )
  assert.match(brief, /45\s*s|45\s*秒/, '简报应向验证者注入显式秒级预算')

  const e = setupEnv('prts-cr4-')
  try {
    const artifactFile = join(e.ws, 'out', 'val.json')
    mkdirSync(join(e.ws, 'out'), { recursive: true })
    writeFileSync(artifactFile, '{"ok": true}\n', 'utf8')
    e.authority.registerPrimarySession('primary-4')
    const t0 = e.ledger.create(OWNER, { title: 'cr4', objective: 'cr4', acceptance: { kind: 'owner-confirm' } })
    const t1 = e.ledger.activate(OWNER, { id: t0.id, revision: t0.revision })

    let restrictedAllow: readonly string[] | undefined
    let cancelCalled = false
    let disposed = false
    e.setAgents({
      async create(opts: any) {
        assert.equal(typeof opts.setup, 'function', 'verifier agents.create 必须传 setup 收窄工具面')
        const fakeTools = {
          definitions: () => [
            { name: 'read' },
            { name: 'write' },
            { name: 'pwsh' },
            { name: 'prts_artifact_check' },
            { name: 'prts_explore_start' },
            { name: 'prts_task_claim_done' },
            { name: 'prts_memory_search' },
          ],
          restrict: (filter: { allow: readonly string[] }) => {
            restrictedAllow = filter.allow
          },
        }
        opts.setup({ get: (name: string) => (name === 'tools' ? fakeTools : undefined) })
        return {
          agent: {
            status: 'running',
            followup() {},
            cancel() { cancelCalled = true },
          },
          dispose: async () => { disposed = true },
        }
      },
    })

    await assert.rejects(
      () => runCleanRoomVerification(
        {
          ctx: e.ctx,
          authority: e.authority,
          ledger: e.ledger,
          workspace: e.ws,
          dataRoot: e.data,
          parentSessionId: 'primary-4',
          provider: 'p',
          model: 'm',
          timeoutMs: 30,
        },
        {
          taskId: t1.id,
          problemSpec: 'Verify ok',
          artifactPaths: [artifactFile],
          workerSourcePaths: [],
          requireReproCapsule: false,
          verifierJobId: 'verify-cr4-cancel',
        },
      ),
      /未在时限内收敛/,
    )
    assert.ok(restrictedAllow !== undefined, 'tools.restrict 应被调用')
    assert.equal(restrictedAllow!.includes('prts_explore_start'), false)
    assert.equal(restrictedAllow!.includes('prts_task_claim_done'), false)
    assert.equal(restrictedAllow!.includes('prts_memory_search'), false)
    assert.equal(restrictedAllow!.includes('read'), true)
    assert.equal(restrictedAllow!.includes('prts_artifact_check'), true)
    assert.equal(cancelCalled, true, '超时时应先调用 agent.cancel 停止后台推理')
    assert.equal(disposed, true)
  } finally {
    e.cleanup()
  }
})
