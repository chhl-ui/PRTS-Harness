/**
 * `authority-wiring` 相对路径归一回归测试（ARP1–ARP3）。
 *
 * 确认：
 * - 工作区内相对路径（如 `data/raw.csv`）经会话 `cwd` 归一后正常放行；
 * - 越界相对路径（`../outside.txt`）仍被守卫拦下（不削弱安全边界）；
 * - 无 `cwd` 可用时仍 fail-closed 报 `path must be absolute`。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Authority } from '../../src/authority/index.ts'
import { attachAuthorityGuard } from '../../src/runtime/authority-wiring.ts'

function createHarness(workspace: string, protectedRoot: string, sessionCwd?: string) {
  mkdirSync(workspace, { recursive: true })
  const dbPath = join(workspace, 'core.sqlite')
  const authority = Authority.open(dbPath, {
    workspaceRoots: [workspace],
    protectedRoots: [protectedRoot],
  })

  let guardFn: ((exec: unknown) => string | undefined) | undefined
  let preExecFn: ((exec: unknown, next: () => unknown) => unknown) | undefined

  const tools = {
    guard(fn: (exec: unknown) => string | undefined) {
      guardFn = fn
      return () => { guardFn = undefined }
    },
  }
  const ctx = {
    workingDirectory: sessionCwd === undefined ? undefined : { get: () => sessionCwd },
    on(name: string, fn: (exec: unknown, next: () => unknown) => unknown) {
      if (name === 'tools/pre-execute') preExecFn = fn
      return () => {}
    },
  }
  const wiring = attachAuthorityGuard(ctx, tools, authority, {})
  return {
    authority,
    guard: (exec: unknown) => guardFn!(exec),
    preExec: (exec: unknown) => preExecFn!(exec, () => ({ kind: 'next' })),
    close() {
      wiring.dispose()
      authority.close()
    },
  }
}

test('ARP1: 会话 cwd 下的相对路径在 tools.guard 与 pre-execute 均放行', async () => {
  const root = mkdtempSync(join(tmpdir(), 'prts-arp1-'))
  const ws = join(root, 'ws')
  const prot = join(root, 'prot')
  const h = createHarness(ws, prot, ws)
  try {
    const exec = {
      callId: 'c1',
      name: 'read',
      arguments: { file_path: 'data/raw.csv' },
      agent: { session: { id: 's-arp1' } },
    }
    assert.equal(h.guard(exec), undefined)
    const pre = await h.preExec(exec) as { kind?: string }
    assert.equal(pre.kind, 'next')
  } finally {
    h.close()
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('ARP2: 相对路径向上穿越工作区或命中 protectedRoots 仍被阻断', async () => {
  const root = mkdtempSync(join(tmpdir(), 'prts-arp2-'))
  const ws = join(root, 'ws')
  const prot = join(root, 'prot')
  const h = createHarness(ws, prot, ws)
  try {
    const escapeExec = {
      callId: 'c2',
      name: 'write',
      arguments: { file_path: '../outside.txt' },
      agent: { session: { id: 's-arp2' } },
    }
    const guardOut = h.guard(escapeExec)
    assert.ok(typeof guardOut === 'string' && guardOut.includes('outside workspace'))
    const pre = await h.preExec(escapeExec) as { kind?: string }
    assert.equal(pre.kind, 'ask')

    const protExec = {
      callId: 'c3',
      name: 'read',
      arguments: { file_path: '../prot/secret.key' },
      agent: { session: { id: 's-arp2' } },
    }
    const protGuard = h.guard(protExec)
    assert.ok(typeof protGuard === 'string' && protGuard.includes('protected'))
  } finally {
    h.close()
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('ARP3: 无可用 cwd 时相对路径仍 fail-closed 报 path must be absolute', () => {
  const root = mkdtempSync(join(tmpdir(), 'prts-arp3-'))
  const ws = join(root, 'ws')
  const prot = join(root, 'prot')
  const h = createHarness(ws, prot, undefined)
  try {
    const exec = {
      callId: 'c4',
      name: 'read',
      arguments: { file_path: 'data/raw.csv' },
      agent: { session: { id: 's-arp3' } },
    }
    const guardOut = h.guard(exec)
    assert.ok(typeof guardOut === 'string' && guardOut.includes('path must be absolute'))
  } finally {
    h.close()
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
