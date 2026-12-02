/**
 * Phase 1B：pwsh 吞错修复（Base64 + 点源 ScriptBlock + catch 透错）与非零退出错误识别测试。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCostArbiter } from '../../src/cost/index.ts'
import { createHybridRouter } from '../../src/runtime/hybrid-router.ts'
import {
  attachPwshErrorGuard,
  isPwshNonZeroExitResult,
  isToolCallError,
  sanitizeConptyOutput,
  wrapPwshCommand,
} from '../../src/runtime/pwsh-error-guard.ts'
import { attachRouteController } from '../../src/runtime/route-controller.ts'

/** 模拟 dsh-tool-pwsh-persistent/lib/index.js:96-102 的原始吞错壳子。 */
function simulateDshPersistentWrap(command: string): string {
  const body = command
    .replaceAll('`', '``')
    .replaceAll('"', '`"')
    .replaceAll('$', '`$')
    .replaceAll('\r', '')
    .replaceAll('\n', '`n')
    .replaceAll('\x1B', '`e')
  return `$LASTEXITCODE = $null; $__s = 1; try { Invoke-Expression "${body}"; $__ok = $? } catch { $__ok = $false }; if ($null -ne $LASTEXITCODE) { $__s = [int]$LASTEXITCODE } else { $__s = if ($__ok) { 0 } else { 1 } }; Write-Output "__EXIT__:$__s"`
}

function runInPwsh(script: string): { stdout: string; stderr: string; status: number | null } {
  const utf8Script = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${script}`
  const r = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', utf8Script], {
    encoding: 'utf8',
    timeout: 15_000,
  })
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status }
}

test('1B-1 真实 pwsh：ParseException 经 wrapPwshCommand 包装后透出具体报错而非沉默 [exit code: 1]', () => {
  // 今晚真实踩坑命令形态（PowerShell 解析期抛 ParseException）
  const brokenCmd = `cd C:\\Windows && $env:PYTHONPATH=C:\\Windows; Write-Output 'hi'`

  // 基线对比：模拟 DSH 原始吞错壳子
  const raw = runInPwsh(simulateDshPersistentWrap(brokenCmd))
  assert.match(raw.stdout, /__EXIT__:1/)

  // 经 wrapPwshCommand 包装后再进同样的 DSH 吞错壳子
  const guarded = runInPwsh(simulateDshPersistentWrap(wrapPwshCommand(brokenCmd)))
  const combined = `${guarded.stdout}\n${guarded.stderr}`
  assert.match(combined, /__EXIT__:1/, '退出码必须仍为非零 1')
  assert.ok(
    combined.replace(/__EXIT__:1/g, '').trim().length > 10,
    `期望透出具体 PowerShell 错误信息，实际: ${JSON.stringify(combined)}`,
  )
})

test('1B-2 真实 pwsh：运行时终止错误（throw / 不存在命令）经包装后透出错误且返回非零码', () => {
  const cmd = `throw 'PRTS_BOOM_42'`
  const guarded = runInPwsh(simulateDshPersistentWrap(wrapPwshCommand(cmd)))
  const combined = `${guarded.stdout}\n${guarded.stderr}`
  assert.match(combined, /PRTS_BOOM_42/)
  assert.match(combined, /__EXIT__:1/)
})

test('1B-3 真实 pwsh：点源执行保持持久 shell 的 cwd 与 $env: 状态不丢失', () => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'prts-pwsh-state-')))
  try {
    const cmd1 = `Set-Location '${tmp.replaceAll("'", "''")}'; $env:PRTS_GUARD_KEEP = 'alive-99'`
    const cmd2 = `Write-Output ("STATE=" + (Get-Location).Path + "|" + $env:PRTS_GUARD_KEEP)`
    const combinedScript = [
      simulateDshPersistentWrap(wrapPwshCommand(cmd1)),
      simulateDshPersistentWrap(wrapPwshCommand(cmd2)),
    ].join('\n')
    const r = runInPwsh(combinedScript)
    assert.match(r.stdout, new RegExp(`STATE=${tmp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\|alive-99`, 'i'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('1B-4 真实 pwsh：含中文、单双引号、反斜杠、多行与 $ 符号命令原样执行无转义损坏', () => {
  const cmd = [
    `$msg = "博士's path: C:\\prts-workspace\\测试"`,
    `Write-Output $msg`,
  ].join('\n')
  const r = runInPwsh(simulateDshPersistentWrap(wrapPwshCommand(cmd)))
  assert.match(r.stdout, /博士's path: C:\\prts-workspace\\测试/)
  assert.match(r.stdout, /__EXIT__:0/)
})

test('1B-5 attachPwshErrorGuard 仅包装 pwsh 且在 finally 还原冻结的原始 arguments', async () => {
  const handlers: Array<(exec: unknown, next: () => unknown) => unknown> = []
  const guard = attachPwshErrorGuard({
    on(name, fn) {
      if (name === 'tools/execute') handlers.push(fn)
      return () => {}
    },
  })
  try {
    const origArgs = Object.freeze({ command: 'Write-Output 123', timeoutMs: 5000 })
    const exec: { name: string; arguments: unknown } = { name: 'pwsh', arguments: origArgs }
    let seenCommand = ''
    await handlers[0]!(exec, async () => {
      seenCommand = (exec.arguments as { command: string }).command
      return { isError: false, content: [{ type: 'text', text: '123' }] }
    })
    assert.notEqual(seenCommand, 'Write-Output 123', '下游工具应收到包装后的 command')
    assert.match(seenCommand, /FromBase64String/)
    assert.equal(exec.arguments, origArgs, 'finally 必须还原为原始 frozen arguments')

    // 非 pwsh 工具不受影响
    const readArgs = Object.freeze({ path: 'a.txt' })
    const readExec: { name: string; arguments: unknown } = { name: 'read', arguments: readArgs }
    let readSeen: unknown
    await handlers[0]!(readExec, async () => {
      readSeen = readExec.arguments
      return { isError: false, content: [] }
    })
    assert.equal(readSeen, readArgs)
  } finally {
    guard.dispose()
  }
})

test('1B-6 isPwshNonZeroExitResult 与 RouteController 识别 pwsh 非零退出并在 auto 模式升云', () => {
  assert.equal(isPwshNonZeroExitResult('pwsh', { isError: false, content: [{ type: 'text', text: '[exit code: 1]' }] }), true)
  assert.equal(isPwshNonZeroExitResult('pwsh', { isError: false, content: [{ type: 'text', text: 'err\n[exit code: 2]' }] }), true)
  assert.equal(isPwshNonZeroExitResult('pwsh', { isError: false, content: [{ type: 'text', text: 'ok' }] }), false)
  assert.equal(isPwshNonZeroExitResult('pwsh', { isError: false, content: [{ type: 'text', text: '[exit code: 0]' }] }), false)
  assert.equal(isPwshNonZeroExitResult('read', { isError: false, content: [{ type: 'text', text: 'log line\n[exit code: 1]' }] }), false)
  assert.equal(isToolCallError('read', { isError: true, content: [] }), true)
  assert.equal(isToolCallError('pwsh', { isError: false, content: [{ type: 'text', text: '[exit code: 1]' }] }), true)

  const listeners: Array<(...args: unknown[]) => void> = []
  const arbiter = createCostArbiter({ globalCap: {} })
  const hybridRouter = createHybridRouter({
    config: { enabled: true, escalateAfterErrors: 3, monthlyCapUsd: 5, localModel: 'local-q8', cloudModel: 'deepseek-reasoner' },
    arbiter,
    hasCloudKey: () => true,
  })
  const selected: Array<{ provider: string; model: string }> = []
  const rc = attachRouteController({
    endpoints: {
      primaryIsLocal: true,
      localProvider: 'deepseek-official',
      localModel: 'local-q8',
      localBaseUrl: 'http://127.0.0.1:18080/v1',
      localContextWindow: 131_072,
      cloudProvider: 'deepseek-cloud',
      cloudModel: 'deepseek-reasoner',
      cloudBaseUrl: 'https://api.deepseek.com',
      cloudContextWindow: 1_000_000,
    },
    hybridRouter,
    hasCloudKey: () => true,
    events: {
      on(name, fn) {
        if (name === 'tools/result') listeners.push(fn)
        return () => {}
      },
    },
  })
  try {
    const agent = {
      session: { id: 's-route' },
      model: {
        current: () => ({ provider: 'deepseek-official', model: 'local-q8' }),
        select: (s: { provider: string; model: string }) => { selected.push(s) },
      },
    }
    for (let i = 0; i < 3; i += 1) {
      listeners[0]!({ name: 'pwsh', agent }, { isError: false, content: [{ type: 'text', text: '[exit code: 1]' }] })
    }
    assert.equal(rc.snapshot('s-route').activeTarget, 'cloud', '连续 3 次 pwsh [exit code: 1] 应触发自动升云')
    assert.equal(selected.length, 1)
    assert.equal(selected[0]?.provider, 'deepseek-cloud')
  } finally {
    rc.dispose()
  }
})

test('1B-7 负退出码与 shell reset 尾行识别、ConPTY 清屏空格裁剪及 unknown PTY session 透明重试', async () => {
  // 1) 负退出码 + dsh-tool-pwsh-persistent 固定附加的 SHELL_RESET_MESSAGE
  assert.equal(
    isPwshNonZeroExitResult('pwsh', {
      isError: false,
      content: [{
        type: 'text',
        text: '<response clipped>\n[shell exited: code -1]\nThe persistent pwsh shell was reset; the next pwsh call starts from the workspace.',
      }],
    }),
    true,
  )
  assert.equal(
    isPwshNonZeroExitResult('pwsh', {
      isError: false,
      content: [{
        type: 'text',
        text: '[shell exited: code 0]\nThe persistent pwsh shell was reset; the next pwsh call starts from the workspace.',
      }],
    }),
    false,
  )
  assert.equal(
    isPwshNonZeroExitResult('pwsh', {
      isError: false,
      content: [{ type: 'text', text: 'err\n[exit code: -1073741510]' }],
    }),
    true,
  )

  // 2) ConPTY 切 chcp 65001 刷出的 12800 空格清屏符应被剥离，正常缩进不受影响
  const conptyDirty = `${' '.repeat(12_800)}已连接 Zemax\n    面 1: R=54.15`
  assert.equal(sanitizeConptyOutput(conptyDirty), '已连接 Zemax\n    面 1: R=54.15')
  assert.equal(sanitizeConptyOutput('    keep indent\n  normal'), '    keep indent\n  normal')

  // 3) `/sandbox` 切换杀旧 PTY 后首次报 unknown PTY session 时，不重复调 next() 而通过 tools registry 透明重跑一次
  const handlers: Array<(exec: unknown, next: () => unknown) => unknown> = []
  let retryCalls = 0
  const guard = attachPwshErrorGuard({
    on(name, fn) {
      if (name === 'tools/execute') handlers.push(fn)
      return () => {}
    },
    get(name) {
      if (name !== 'tools') return undefined
      return {
        definitions() {
          return [{
            name: 'pwsh',
            async execute(args: unknown) {
              retryCalls += 1
              assert.match((args as { command: string }).command, /FromBase64String/)
              return `${' '.repeat(12_800)}recovered ok`
            },
          }]
        },
      }
    },
  })
  try {
    const origArgs = Object.freeze({ command: 'Write-Output ok' })
    const exec: { name: string; arguments: unknown; agent: object; signal: AbortSignal } = {
      name: 'pwsh',
      arguments: origArgs,
      agent: {},
      signal: new AbortController().signal,
    }
    let nextCalls = 0
    const res = await handlers[0]!(exec, async () => {
      nextCalls += 1
      return { isError: true, content: [{ type: 'text', text: 'Error: unknown PTY session pty-2' }] }
    }) as { isError: boolean; value: string; content: Array<{ text: string }> }
    assert.equal(nextCalls, 1, '绝对不可重复调用 next()')
    assert.equal(retryCalls, 1, '应通过 pwsh definition 透明重试一次')
    assert.equal(res.isError, false)
    assert.equal(res.value, 'recovered ok')
    assert.equal(res.content[0]?.text, 'recovered ok')
    assert.equal(exec.arguments, origArgs)

    // 普通成功结果里的 ConPTY 清屏空白也应被裁剪
    const res2 = await handlers[0]!(exec, async () => ({
      isError: false,
      value: `${' '.repeat(12_800)}hello`,
      content: [{ type: 'text', text: `${' '.repeat(12_800)}hello` }],
    })) as { isError: boolean; value: string; content: Array<{ text: string }> }
    assert.equal(res2.value, 'hello')
    assert.equal(res2.content[0]?.text, 'hello')
  } finally {
    guard.dispose()
  }
})
