/**
 * Windows 嵌套 ConPTY 下 `pwsh` 沙箱受限非 PTY 管道回退测试（PF1–PF6）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  attachPwshErrorGuard,
  extractPwshExitCode,
  isPwshNonZeroExitResult,
} from '../../src/runtime/pwsh-error-guard.ts'
import {
  isPtyStartupFailureResult,
  resolvePwshMode,
  runConfinedPwshPipe,
} from '../../src/runtime/pwsh-pipe-fallback.ts'

test('PF1 resolvePwshMode 解析 auto/pipe/pty 与默认回落', () => {
  assert.equal(resolvePwshMode(undefined), 'auto')
  assert.equal(resolvePwshMode(''), 'auto')
  assert.equal(resolvePwshMode('unknown'), 'auto')
  assert.equal(resolvePwshMode('AUTO'), 'auto')
  assert.equal(resolvePwshMode(' pipe '), 'pipe')
  assert.equal(resolvePwshMode('PTY'), 'pty')
  assert.equal(
    isPtyStartupFailureResult({ isError: true, content: [{ type: 'text', text: 'Error: PTY shell exited during startup' }] }),
    true,
  )
  assert.equal(
    isPtyStartupFailureResult({ isError: false, content: [{ type: 'text', text: 'Error: PTY shell exited during startup' }] }),
    false,
  )
})

test('PF2 auto 模式命中 PTY shell exited during startup 自动经 ctx.sandbox.confine 回退管道', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-pf2-'))
  try {
    const handlers: Array<(exec: unknown, next: () => unknown) => unknown> = []
    let confineCalled = 0
    let disposed = 0
    let capturedPolicy: unknown = null

    const ctx = {
      on(name: string, fn: (exec: unknown, next: () => unknown) => unknown) {
        if (name === 'tools/execute') handlers.push(fn)
        return () => {}
      },
      get(name: string) {
        if (name === 'sandbox') {
          return {
            async confine(argv: readonly string[], policy: unknown) {
              confineCalled += 1
              capturedPolicy = policy
              return {
                argv,
                dispose() {
                  disposed += 1
                },
              }
            },
          }
        }
        return undefined
      },
    }

    const guard = attachPwshErrorGuard(ctx, { workspace: ws, mode: 'auto' })
    try {
      let nextCalls = 0
      const origArgs = Object.freeze({ command: "Write-Output 'PF2_FALLBACK_OK'" })
      const exec = { name: 'pwsh', arguments: origArgs }
      const res = await handlers[0](exec, async () => {
        nextCalls += 1
        return {
          isError: true,
          content: [{ type: 'text', text: 'Error: PTY shell exited during startup' }],
        }
      }) as { isError?: boolean; value?: string; content?: Array<{ text?: string }> }

      assert.equal(nextCalls, 1, 'auto 模式应先尝试一次原 ConPTY next()')
      assert.equal(confineCalled, 1, '回退必须经过 ctx.sandbox.confine')
      assert.equal(disposed, 1, '回退完成后必须调用 confined.dispose()')
      assert.deepEqual(capturedPolicy, { mode: 'workspace-write', workspaceRoot: ws })
      assert.equal(res.isError, false)
      assert.match(String(res.value ?? ''), /PF2_FALLBACK_OK/)
      assert.equal(exec.arguments, origArgs, 'finally 必须还原原始冻结 arguments')
    } finally {
      guard.dispose()
    }
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('PF3 pipe 模式直接走 ctx.sandbox.confine 管道且跳过 ConPTY next()', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-pf3-'))
  try {
    const handlers: Array<(exec: unknown, next: () => unknown) => unknown> = []
    let confineCalled = 0

    const ctx = {
      on(name: string, fn: (exec: unknown, next: () => unknown) => unknown) {
        if (name === 'tools/execute') handlers.push(fn)
        return () => {}
      },
      get(name: string) {
        if (name === 'sandbox') {
          return {
            async confine(argv: readonly string[]) {
              confineCalled += 1
              return { argv }
            },
          }
        }
        return undefined
      },
    }

    const guard = attachPwshErrorGuard(ctx, { workspace: ws, mode: 'pipe' })
    try {
      let nextCalls = 0
      const origArgs = Object.freeze({ command: "Write-Output 'PF3_DIRECT_PIPE'" })
      const exec = { name: 'pwsh', arguments: origArgs }
      const res = await handlers[0](exec, async () => {
        nextCalls += 1
        return { isError: false, content: [{ type: 'text', text: 'should-not-run' }] }
      }) as { isError?: boolean; value?: string }

      assert.equal(nextCalls, 0, 'pipe 模式不应调用原 ConPTY next()')
      assert.equal(confineCalled, 1)
      assert.equal(res.isError, false)
      assert.match(String(res.value ?? ''), /PF3_DIRECT_PIPE/)
      assert.equal(exec.arguments, origArgs)
    } finally {
      guard.dispose()
    }
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('PF4 pty 模式遇到 PTY shell exited during startup 严格不回退', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-pf4-'))
  try {
    const handlers: Array<(exec: unknown, next: () => unknown) => unknown> = []
    let confineCalled = 0
    const ctx = {
      on(name: string, fn: (exec: unknown, next: () => unknown) => unknown) {
        if (name === 'tools/execute') handlers.push(fn)
        return () => {}
      },
      get(name: string) {
        if (name === 'sandbox') {
          return {
            async confine(argv: readonly string[]) {
              confineCalled += 1
              return { argv }
            },
          }
        }
        return undefined
      },
    }

    const guard = attachPwshErrorGuard(ctx, { workspace: ws, mode: 'pty' })
    try {
      const ptyErr = {
        isError: true,
        content: [{ type: 'text', text: 'Error: PTY shell exited during startup' }],
      }
      const res = await handlers[0](
        { name: 'pwsh', arguments: Object.freeze({ command: 'Write-Output 1' }) },
        async () => ptyErr,
      )
      assert.equal(confineCalled, 0)
      assert.equal(res, ptyErr)
    } finally {
      guard.dispose()
    }
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('PF5 fail-closed 守卫：沙箱缺失或 confine 抛错绝不降级直跑；read-only 档位正确透传', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-pf5-'))
  try {
    // 5a: sandbox 服务缺失 -> fail-closed
    const noSandboxRes = await runConfinedPwshPipe({
      command: "Write-Output 'SHOULD_NEVER_RUN'",
      workspace: ws,
      sandboxMode: 'workspace-write',
      sandbox: undefined,
    })
    assert.equal(noSandboxRes.isError, true)
    assert.doesNotMatch(noSandboxRes.value, /SHOULD_NEVER_RUN/)

    // 5b: confine 抛错 -> fail-closed
    const throwingRes = await runConfinedPwshPipe({
      command: "Write-Output 'SHOULD_NEVER_RUN'",
      workspace: ws,
      sandboxMode: 'read-only',
      sandbox: {
        async confine() {
          throw new Error('SANDBOX_BROKEN_MOCK')
        },
      },
    })
    assert.equal(throwingRes.isError, true)
    assert.match(throwingRes.value, /SANDBOX_BROKEN_MOCK/)
    assert.doesNotMatch(throwingRes.value, /SHOULD_NEVER_RUN/)

    // 5c: read-only 档位透传给 confine
    let seenMode = ''
    const roRes = await runConfinedPwshPipe({
      command: "Write-Output 'RO_OK'",
      workspace: ws,
      sandboxMode: 'read-only',
      sandbox: {
        async confine(argv, policy) {
          seenMode = policy.mode
          return { argv }
        },
      },
    })
    assert.equal(seenMode, 'read-only')
    assert.equal(roRes.isError, false)
    assert.match(roRes.value, /RO_OK/)

    // 5d: danger-full-access 明确绕过 confine
    let dangerConfineCalls = 0
    const dangerRes = await runConfinedPwshPipe({
      command: "Write-Output 'FULL_ACCESS_OK'",
      workspace: ws,
      sandboxMode: 'danger-full-access',
      sandbox: {
        async confine(argv) {
          dangerConfineCalls += 1
          return { argv }
        },
      },
    })
    assert.equal(dangerConfineCalls, 0)
    assert.equal(dangerRes.isError, false)
    assert.match(dangerRes.value, /FULL_ACCESS_OK/)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('PF6 Windows 实机管道：中文 UTF-8、非零退出码格式与超时中止', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'prts-pf6-'))
  try {
    const identitySandbox = {
      async confine(argv: readonly string[]) {
        return { argv }
      },
    }

    // 6a: 中文 UTF-8
    const zh = await runConfinedPwshPipe({
      command: "Write-Output '博士测试-UTF8-通过'",
      workspace: ws,
      sandboxMode: 'workspace-write',
      sandbox: identitySandbox,
    })
    assert.equal(zh.isError, false)
    assert.match(zh.value, /博士测试-UTF8-通过/)

    // 6b: 非零退出码 -> [exit code: 3]
    const nz = await runConfinedPwshPipe({
      command: "Write-Output 'before-fail'; exit 3",
      workspace: ws,
      sandboxMode: 'workspace-write',
      sandbox: identitySandbox,
    })
    assert.equal(nz.isError, false)
    assert.match(nz.value, /before-fail/)
    assert.equal(isPwshNonZeroExitResult('pwsh', nz), true)
    assert.equal(extractPwshExitCode('pwsh', nz), 3)

    // 6c: 超时中止
    const timedOut = await runConfinedPwshPipe({
      command: 'Start-Sleep -Seconds 10',
      workspace: ws,
      sandboxMode: 'workspace-write',
      sandbox: identitySandbox,
      timeoutMs: 800,
    })
    assert.equal(timedOut.isError, true)
    assert.match(timedOut.value, /timed out|超时/i)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})
