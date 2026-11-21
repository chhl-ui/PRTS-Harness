/**
 * P2b 所有者通道「中止当前回合」测试（AB1—AB4）。
 *
 * 与 `/cancel`（账本任务相位变更）严格区分：
 * - `type: 'abort'`（或 `/abort`）中止当前正在执行/等待审批的模型回合，不排入下一轮输入队列；
 * - 审批等待期间收到 `abort` 先按 `false`（fail-closed）结算审批，再触发回合中止；
 * - 空闲时输入 `/abort` 输出 `[prts] 当前没有正在执行的回合` 并保持在当前会话。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  decodeOwnerRequest,
  encode,
  lineParser,
  ownerTermPipeName,
  pipeConnect,
  type OwnerPush,
} from '../../src/runtime/owner-protocol.ts'
import { createTerminalServer } from '../../src/runtime/terminal-server.ts'
import { buildOwnerChatDeps } from '../../src/cli/owner-chat-deps.ts'
import { runChat } from '../../src/cli/chat.ts'

describe('P2b 所有者通道中止当前回合 (abort / /abort)', () => {
  it('AB1: decodeOwnerRequest 识别 type=abort 请求', () => {
    const req = decodeOwnerRequest({ type: 'abort' })
    assert.deepEqual(req, { type: 'abort' })
  })

  it('AB2: terminal-server 收到 abort（或审批期内 /abort）走旁路触发 abortHandler 并按 false 结算待决审批，不入队 prompt', async () => {
    const pipeName = ownerTermPipeName()
    const term = createTerminalServer(pipeName)
    let abortCalls = 0
    term.setAbortHandler(() => {
      abortCalls++
      return true
    })

    const socket = await pipeConnect(pipeName)
    const pushes: OwnerPush[] = []
    socket.on('data', lineParser((msg) => pushes.push(msg as OwnerPush), () => {}))

    const lines = await term.accept()
    assert.ok(lines !== undefined)

    try {
      // 1) 发起一个待决审批
      const approvalPromise = term.requestApproval({
        callId: 'call-abort-1',
        tool: 'pwsh',
        capabilities: ['shell.exec'],
        reason: '测试审批期中止',
      })

      await new Promise((r) => setTimeout(r, 30))
      // 2) 发送 { type: 'abort' }
      socket.write(encode({ type: 'abort' }))
      const approved = await approvalPromise
      assert.equal(approved, false, 'abort 到达时待决审批必须按 false (fail-closed) 结算')
      assert.equal(abortCalls, 1, 'abortHandler 应被调用一次')

      // 3) 发送 prompt: '/abort' 同样走旁路不入队
      socket.write(encode({ type: 'prompt', text: '/abort' }))
      socket.write(encode({ type: 'prompt', text: '真正入队的下一句话' }))
      await new Promise((r) => setTimeout(r, 30))

      assert.equal(abortCalls, 2, '/abort 应同样触发 abortHandler')
      const iter = lines[Symbol.asyncIterator]()
      const firstLine = await iter.next()
      assert.equal(firstLine.value, '真正入队的下一句话', '/abort 不得进入 prompt 队列')
    } finally {
      socket.destroy()
      term.close()
    }
  })

  it('AB3: buildOwnerChatDeps 将 term.setAbortHandler 接入 ChatDeps.onAbortRegister，runChat 调 agent.cancel({ kind: "user" })', async () => {
    const cancellations: unknown[] = []
    let registeredAbort: (() => boolean) | undefined

    const fakeAgent = {
      status: 'idle',
      followup() {
        this.status = 'running'
      },
      cancel(cause: unknown) {
        cancellations.push(cause)
        this.status = 'idle'
      },
    }

    const fakeCtx = {
      get(name: string) {
        if (name === 'agents') {
          return {
            async create() {
              return { agent: fakeAgent }
            },
            get() {
              return undefined
            },
          }
        }
        return undefined
      },
      events: {
        on() {
          return () => {}
        },
      },
    }

    const hostOut: string[] = []
    const term = {
      pushHostOutput: (t: string) => hostOut.push(t),
      pushModelDelta: () => {},
      pushTurnEnd: () => {},
      requestApproval: async () => false,
      setAbortHandler: (fn: (() => boolean) | undefined) => {
        registeredAbort = fn
      },
    }

    let releaseExit!: () => void
    const exitGate = new Promise<void>((r) => {
      releaseExit = r
    })

    async function* inputLines(): AsyncGenerator<string> {
      yield '开始一个长回合'
      await exitGate
      yield '/exit'
    }

    const deps = buildOwnerChatDeps({
      app: {
        ctx: fakeCtx as never,
        ledger: {} as never,
        dbPath: ':memory:',
      },
      term,
      out: (t) => term.pushHostOutput(t),
      lines: inputLines(),
      sessionId: 'abort-test-sess',
      workspace: 'C:/ws',
      dataRoot: 'C:/data',
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })

    const chatPromise = runChat(deps)
    // 等 followup 把 fakeAgent 置为 running
    for (let i = 0; i < 30 && fakeAgent.status !== 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(fakeAgent.status, 'running')
    assert.ok(registeredAbort !== undefined, 'runChat 应通过 onAbortRegister 注册中止函数')

    const aborted = registeredAbort()
    assert.equal(aborted, true)
    assert.deepEqual(cancellations, [{ kind: 'user' }])
    assert.ok(hostOut.some((s) => s.includes('已中止当前回合')))

    // 空闲时再次调用返回 false 并提示没有正在执行的回合
    const abortedWhenIdle = registeredAbort()
    assert.equal(abortedWhenIdle, false)
    assert.ok(hostOut.some((s) => s.includes('当前没有正在执行的回合')))

    releaseExit()
    await chatPromise
  })
})
