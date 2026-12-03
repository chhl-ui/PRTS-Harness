import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ledger } from '../../src/ledger/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import {
  extractPwshExitCode,
  unwrapPwshCommand,
  wrapPwshCommand,
} from '../../src/runtime/pwsh-error-guard.ts'
import { attachToolFeed, type TerminalServer } from '../../src/runtime/terminal-server.ts'
import { createOwnerQuery } from '../../src/runtime/owner-query.ts'
import type { ToolPushExtra } from '../../src/runtime/owner-protocol.ts'

function makeTmp(prefix: string): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  return {
    dir,
    cleanup() {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    },
  }
}

test('unwrapPwshCommand 完整还原 UTF-16LE Base64 包装命令，非包装命令原样返回', () => {
  const original = 'python -c "print(\'光学仿真测试\')"\nGet-ChildItem C:\\prts-workspace'
  const wrapped = wrapPwshCommand(original)
  assert.notEqual(wrapped, original)
  assert.equal(unwrapPwshCommand(wrapped), original)
  assert.equal(unwrapPwshCommand('Get-Date'), 'Get-Date')
})

test('extractPwshExitCode 识别 0 / 非零退出码与非 shell 工具', () => {
  assert.equal(extractPwshExitCode('pwsh', { isError: false, content: [{ type: 'text', text: 'ok\n[exit code: 0]' }] }), 0)
  assert.equal(extractPwshExitCode('pwsh', { isError: false, content: [{ type: 'text', text: 'err\n[exit code: 1]' }] }), 1)
  assert.equal(
    extractPwshExitCode('pwsh', { isError: false, content: [{ type: 'text', text: 'boom\n[shell exited: code 2]\nThe persistent pwsh shell was reset' }] }),
    2,
  )
  assert.equal(extractPwshExitCode('read', { isError: false, content: [{ type: 'text', text: '[exit code: 1]' }] }), undefined)
})

test('attachToolFeed 解码 pwsh 真实命令、识别非零退出码、按主会话过滤并透传 meta 富预览', () => {
  type ExecHandler = (exec: unknown, next: () => unknown) => unknown
  type ResHandler = (exec: unknown, result: unknown) => void
  let execFn: ExecHandler | undefined
  let resFn: ResHandler | undefined
  const ctx = {
    on(name: string, fn: ExecHandler) {
      if (name === 'tools/execute') execFn = fn
      return () => { execFn = undefined }
    },
    events: {
      on(name: string, fn: ResHandler) {
        if (name === 'tools/result') resFn = fn
        return () => { resFn = undefined }
      },
    },
  }
  const pushed: Array<{
    phase: 'call' | 'result'
    callId: string
    name: string
    detail: string
    isError?: boolean
    extra?: ToolPushExtra
  }> = []
  const fakeTerm = {
    pushTool(
      phase: 'call' | 'result',
      callId: string,
      name: string,
      detail: string,
      isError?: boolean,
      extra?: ToolPushExtra,
    ) {
      pushed.push({ phase, callId, name, detail, isError, extra })
    },
  } as unknown as TerminalServer

  let activeSid = 'main-session-1'
  const detach = attachToolFeed(ctx, fakeTerm, { sessionIdFilter: () => activeSid })
  try {
    // 1) pwsh 已被 pwsh-error-guard 包装成 Base64，attachToolFeed 必须还原真实命令，且非零退出码标为 isError=true
    const realCmd = 'python build_ppt.py --out demo.pptx'
    const execPwsh = {
      callId: 'c-pwsh',
      name: 'pwsh',
      arguments: { command: wrapPwshCommand(realCmd) },
      agent: { session: { id: 'main-session-1' } },
    }
    let nextCalled = false
    execFn!(execPwsh, () => { nextCalled = true })
    assert.equal(nextCalled, true, 'tools/execute 必须调用 next()')
    resFn!(execPwsh, {
      isError: false,
      content: [{ type: 'text', text: 'ModuleNotFoundError: pptx\n[exit code: 1]' }],
    })

    // 2) 后台/离屏子会话工具调用应被过滤，不推送到前台
    const execBg = {
      callId: 'c-bg',
      name: 'pwsh',
      arguments: { command: 'echo bg' },
      agent: { session: { id: 'subtask-bg-99' } },
    }
    execFn!(execBg, () => {})
    resFn!(execBg, { isError: false, content: [{ type: 'text', text: 'bg' }] })

    // 3) edit 工具带 result.meta.diffs
    const execEdit = {
      callId: 'c-edit',
      name: 'edit',
      arguments: { path: 'C:\\prts-workspace\\demo.ts' },
      agent: { session: { id: 'main-session-1' } },
    }
    execFn!(execEdit, () => {})
    resFn!(execEdit, {
      isError: false,
      content: [{ type: 'text', text: 'edited' }],
      meta: {
        path: 'C:\\prts-workspace\\demo.ts',
        diffs: [{ path: 'C:\\prts-workspace\\demo.ts', oldText: 'const a = 1\nconst b = 2', newText: 'const a = 1\nconst b = 3\nconst c = 4' }],
      },
    })

    // 4) read 工具带 result.meta.lines
    const execRead = {
      callId: 'c-read',
      name: 'read',
      arguments: { path: 'C:\\prts-workspace\\README.md', offset: 1, limit: 20 },
      agent: { session: { id: 'main-session-1' } },
    }
    execFn!(execRead, () => {})
    resFn!(execRead, {
      isError: false,
      content: [{ type: 'text', text: '1: # PRTS' }],
      meta: {
        path: 'C:\\prts-workspace\\README.md',
        lang: 'markdown',
        offset: 1,
        totalLines: 50,
        lines: [{ number: 1, text: '# PRTS' }, { number: 2, text: 'hello' }],
      },
    })

    assert.equal(pushed.length, 6, '应仅包含 3 组前台工具调用（后台子会话已过滤）')

    const pwshCall = pushed[0]
    assert.equal(pwshCall.phase, 'call')
    assert.ok(pwshCall.detail.includes('python build_ppt.py'), `pwsh call detail 应含真实命令，实际：${pwshCall.detail}`)
    assert.ok(!pwshCall.detail.includes('FromBase64String'), '不应泄漏 Base64 包装壳')
    assert.equal(pwshCall.extra?.kind, 'shell')
    assert.equal(pwshCall.extra?.preview?.command, realCmd)

    const pwshRes = pushed[1]
    assert.equal(pwshRes.phase, 'result')
    assert.equal(pwshRes.isError, true, 'pwsh 非零退出码必须判为失败')
    assert.equal(pwshRes.extra?.exitCode, 1)
    assert.ok(typeof pwshRes.extra?.durationMs === 'number')
    assert.ok(pwshRes.extra?.preview?.output?.includes('ModuleNotFoundError'))

    const editRes = pushed[3]
    assert.equal(editRes.isError, false)
    assert.equal(editRes.extra?.kind, 'edit')
    assert.equal(editRes.extra?.summary, '修改 +2 -1 行')
    assert.equal(editRes.extra?.preview?.diffs?.length, 1)

    const readRes = pushed[5]
    assert.equal(readRes.extra?.kind, 'read')
    assert.equal(readRes.extra?.summary, '读取 2 / 50 行')
    assert.equal(readRes.extra?.preview?.lang, 'markdown')
    assert.equal(readRes.extra?.preview?.totalLines, 50)
  } finally {
    detach()
  }
})

test('owner-query: continuity 汇聚未结/近期已完成/session 摘要并隔离 compaction 噪声；transcript 严格过滤 14 类注入', async () => {
  const tmp = makeTmp('prts-continuity-')
  const sessionsRoot = join(tmp.dir, 'sessions')
  const ledger = Ledger.open(join(tmp.dir, 'core.sqlite'))
  const memory = MemoryStore.open(join(tmp.dir, 'memory.sqlite'))
  try {
    const owner = { kind: 'owner' as const }
    const tPaused = ledger.create(owner, {
      title: '暂停中的光学仿真',
      objective: '继续跑第 3 组 MTF',
      acceptance: { kind: 'owner-confirm' },
    })
    const tPausedAct = ledger.activate(owner, { id: tPaused.id, revision: tPaused.revision })
    ledger.pause(owner, { id: tPaused.id, revision: tPausedAct.revision })

    const tDone = ledger.create(owner, {
      title: '打包 Office 工具箱',
      objective: 'Word/Excel/PPT 生成器',
      acceptance: { kind: 'owner-confirm' },
    })
    const tDoneAct = ledger.activate(owner, { id: tDone.id, revision: tDone.revision })
    const tDoneVer = ledger.claimDone({ kind: 'model', sessionId: 's-office' }, { id: tDone.id, revision: tDoneAct.revision })
    ledger.ownerAccept({ id: tDone.id, revision: tDoneVer.revision })

    const now = Date.now()
    memory.recordTurn({ actor: 'owner', sessionId: 's-optics', turnIndex: 0, speaker: 'user', text: '分批次学习应用光学', occurredAtMs: now - 3600_000 })
    memory.recordTurn({ actor: 'model', sessionId: 's-optics', turnIndex: 1, speaker: 'assistant', text: '已完成第1-4章，下次从第5章光阑继续。', occurredAtMs: now - 3500_000 })
    memory.recordTurn({ actor: 'owner', sessionId: 'subtask-bg-1', turnIndex: 0, speaker: 'user', text: '合成子任务不该露出', occurredAtMs: now - 1000_000 })

    memory.putSummary({
      subjectKind: 'session',
      subjectId: 's-optics',
      text: '当前状态：已完成第1-4章，下一步：学习第五章',
      origin: 'live',
    })
    memory.putSummary({
      subjectKind: 'compaction',
      subjectId: 'compact-dirty',
      text: '<tool_call><function=pwsh></function></tool_call>',
      origin: 'live',
    })

    // 写入 s-optics 的 session/title，以及仅存盘会话 s-disk-only（含 14 类系统注入消息）
    const opticsDir = join(sessionsRoot, '--ws--', 's-optics')
    mkdirSync(opticsDir, { recursive: true })
    writeFileSync(join(opticsDir, 'session.v4.jsonl'), JSON.stringify({ type: 'session/title', data: { title: '分批学习《应用光学》' } }) + '\n', 'utf8')

    const diskOnlyDir = join(sessionsRoot, '--ws--', 's-disk-only')
    mkdirSync(diskOnlyDir, { recursive: true })
    const lines = [
      JSON.stringify({ type: 'session/title', data: { title: '旧磁盘回退会话' } }),
      JSON.stringify({ type: 'user/message', ts: now - 5000, data: { message: { id: 'tier1-abc', source: { kind: 'user' }, content: [{ type: 'text', text: '[TIER1 SECRET]' }] } } }),
      JSON.stringify({ type: 'user/message', ts: now - 4900, data: { message: { id: 'mood-xyz', source: { kind: 'user' }, content: [{ type: 'text', text: '[MOOD SECRET]' }] } } }),
      JSON.stringify({ type: 'user/message', ts: now - 4800, data: { message: { id: 'rt-1', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '[RUNTIME SECRET]' }] } } }),
      JSON.stringify({ type: 'user/message', ts: now - 4700, data: { message: { id: 'u-real-1', source: { kind: 'user' }, content: [{ type: 'text', text: '请帮我核对镜头公差' }] } } }),
      JSON.stringify({ type: 'assistant/message', ts: now - 4600, data: { message: { content: [{ type: 'text', text: '好的，已完成公差核对。' }] } } }),
    ]
    writeFileSync(join(diskOnlyDir, 'session.v4.jsonl'), lines.join('\n') + '\n', 'utf8')

    const handle = createOwnerQuery({
      ledger,
      memory,
      sessionsRoot,
      currentSessionId: () => 's-current-empty',
    })

    const cont = await handle({ type: 'query', id: 'q1', what: 'continuity' })
    assert.equal(cont.ok, true)
    if (!cont.ok) return
    const data = cont.data as {
      openTasks: Array<{ id: string; phase: string }>
      recentDoneTasks: Array<{ id: string; phase: string }>
      summaries: Array<{ subjectId: string; text: string }>
      recentSessions: Array<{ sessionId: string; title: string | null; turnCount: number; lastAssistantText: string | null }>
    }
    assert.equal(data.openTasks.length, 1)
    assert.equal(data.openTasks[0].phase, 'paused', 'paused 任务应计入未结任务')
    assert.equal(data.recentDoneTasks.length, 1)
    assert.equal(data.recentDoneTasks[0].id, tDone.id)
    assert.equal(data.summaries.length, 1, 'compaction 脏摘要必须被硬过滤')
    assert.equal(data.summaries[0].subjectId, 's-optics')
    assert.ok(!data.recentSessions.some((s) => s.sessionId.startsWith('subtask-')), '合成子会话不该进入近期主力会话')
    const optSess = data.recentSessions.find((s) => s.sessionId === 's-optics')
    assert.ok(optSess)
    assert.equal(optSess.title, '分批学习《应用光学》')
    assert.equal(optSess.turnCount, 2)
    assert.ok(optSess.lastAssistantText?.includes('第5章光阑'))

    // transcript: memory 命中路径
    const trMem = await handle({ type: 'query', id: 'q2', what: 'transcript', args: { sessionId: 's-optics' } })
    assert.equal(trMem.ok, true)
    if (trMem.ok) {
      const d = trMem.data as { source: string; title: string | null; turns: Array<{ role: string; text: string }> }
      assert.equal(d.source, 'memory')
      assert.equal(d.title, '分批学习《应用光学》')
      assert.equal(d.turns.length, 2)
      assert.equal(d.turns[0].role, 'user')
      assert.equal(d.turns[1].role, 'assistant')
    }

    // transcript: session.v4.jsonl 回退路径，验证 14 类注入与 runtime-context 严格剔除
    const trDisk = await handle({ type: 'query', id: 'q3', what: 'transcript', args: { sessionId: 's-disk-only' } })
    assert.equal(trDisk.ok, true)
    if (trDisk.ok) {
      const d = trDisk.data as { source: string; title: string | null; turns: Array<{ role: string; text: string }> }
      assert.equal(d.source, 'session-log')
      assert.equal(d.title, '旧磁盘回退会话')
      assert.equal(d.turns.length, 2, '只应保留 2 条真实问答，所有注入消息必须剔除')
      assert.equal(d.turns[0].text, '请帮我核对镜头公差')
      assert.equal(d.turns[1].text, '好的，已完成公差核对。')
    }

    // transcript: 缺 sessionId 回 bad-request
    const trBad = await handle({ type: 'query', id: 'q4', what: 'transcript' })
    assert.equal(trBad.ok, false)
    if (!trBad.ok) assert.equal(trBad.error.code, 'bad-request')
  } finally {
    memory.close()
    ledger.close()
    tmp.cleanup()
  }
})
