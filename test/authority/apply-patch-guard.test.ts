/**
 * Stage 2 · K2a 全路径护航下的 `apply_patch`（PG1–PG5）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Authority, cap, classify, normalizePath, parseApplyPatchOps } from '../../src/authority/index.ts'
import { initCoreDb } from '../../src/core/init.ts'
import { attachAuthorityGuard } from '../../src/runtime/authority-wiring.ts'
import { makeTmp } from '../support/tmp.ts'

test('PG1 parseApplyPatchOps 与 classify 对 Add/Update/Delete/Move 及畸形补丁 fail-closed', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: src/new.ts',
    '+export const x = 1',
    '*** Update File: src/old.ts',
    '*** Move to: src/moved.ts',
    '@@',
    '-a',
    '+b',
    '*** Delete File: src/dead.ts',
    '*** End Patch',
  ].join('\n')

  const ops = parseApplyPatchOps(patch)
  assert.equal(ops.length, 3)
  assert.deepEqual(ops[1], { kind: 'update', path: 'src/old.ts', moveTo: 'src/moved.ts' })

  const cwd = 'C:\\ws-test'
  const caps = classify('apply_patch', { input: patch }, { cwd })
  assert.deepEqual(caps, [
    cap.fsWrite(normalizePath(join(cwd, 'src/new.ts'))),
    cap.fsDelete(normalizePath(join(cwd, 'src/old.ts'))),
    cap.fsWrite(normalizePath(join(cwd, 'src/moved.ts'))),
    cap.fsDelete(normalizePath(join(cwd, 'src/dead.ts'))),
  ])

  // 无 cwd 时相对路径 fail-closed
  assert.throws(() => classify('apply_patch', { input: patch }), /INVALID_INPUT|absolute/i)
  // 缺少定界符 / 空路径 / 空补丁均 fail-closed
  assert.throws(() => parseApplyPatchOps('*** Add File: a.txt\n+1'), /Begin Patch/)
  assert.throws(() => parseApplyPatchOps('*** Begin Patch\n*** End Patch'), /no file operations/)
  assert.throws(() => parseApplyPatchOps('*** Begin Patch\n*** Delete File:   \n*** End Patch'), /empty Delete File/)
})

test('PG2 K2a 守卫单调性：工作区内 Add/Update 放行，protectedRoots/.git 拒，Delete/越界进 ask 且 read-only 档全拒', async () => {
  const t = makeTmp('prts-pg-2-')
  const ws = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  const outside = join(t.dir, 'outside')
  mkdirSync(join(ws, '.git'), { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(outside, { recursive: true })
  const dbPath = join(dataRoot, 'core.sqlite')
  initCoreDb(dbPath)
  const auth = Authority.open(dbPath, { workspaceRoots: [ws], protectedRoots: [dataRoot] })
  auth.auditLog.registerSession({ kind: 'system', component: 'authority' }, { sessionId: 's-main', kind: 'primary', roots: [ws] })

  let sandboxMode = 'workspace-write'
  let guardFn: ((exec: unknown) => string | undefined) | undefined
  let preExecFn: ((exec: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const ctx = {
    sandboxPolicy: { resolve: () => ({ mode: sandboxMode }) },
    workingDirectory: { get: () => ws },
    on: (_name: string, fn: typeof preExecFn) => { preExecFn = fn; return () => {} },
  }
  const wiring = attachAuthorityGuard(
    ctx,
    { guard: (fn) => { guardFn = fn; return () => {} } },
    auth,
    { defaultCwd: ws },
  )
  try {
    const mk = (input: string, sid = 's-main') => ({
      callId: `c-${Math.random()}`, name: 'apply_patch', arguments: { input }, agent: { session: { id: sid } },
    })

    // 1. 工作区内 Add/Update 放行
    assert.equal(guardFn!(mk('*** Begin Patch\n*** Add File: out/a.txt\n+ok\n*** End Patch')), undefined)

    // 2. 命中 protectedRoots / .git 一律拒
    const protPatch = `*** Begin Patch\n*** Add File: ${join(dataRoot, 'secrets/x.key')}\n+1\n*** End Patch`
    assert.match(guardFn!(mk(protPatch)) ?? '', /protected root/)
    assert.match(guardFn!(mk('*** Begin Patch\n*** Update File: .git/config\n@@\n+x\n*** End Patch')) ?? '', /read-only subpath/)

    // 3. Delete File 必须进 ask（无一次性批准时 guard 仍拒），子会话则直接 deny
    const delExec = mk('*** Begin Patch\n*** Delete File: out/a.txt\n*** End Patch')
    const preDel = await preExecFn!(delExec, async () => ({ kind: 'allow' })) as { kind: string }
    assert.equal(preDel.kind, 'ask')
    assert.match(guardFn!(delExec) ?? '', /requires per-call approval/)

    // 4. 越界路径进 ask（即使同时包含工作区内合法操作，整体仍不放行）
    const mixExec = mk(`*** Begin Patch\n*** Add File: out/ok.txt\n+1\n*** Add File: ${join(outside, 'x.txt')}\n+2\n*** End Patch`)
    const preMix = await preExecFn!(mixExec, async () => ({ kind: 'allow' })) as { kind: string }
    assert.equal(preMix.kind, 'ask')

    // 5. /sandbox view (read-only) 档位：guard 同步拒绝，pre-execute 跳过无意义审批
    sandboxMode = 'read-only'
    const roExec = mk('*** Begin Patch\n*** Add File: out/a.txt\n+ok\n*** End Patch')
    assert.match(guardFn!(roExec) ?? '', /read-only/)
    const roPre = await preExecFn!(roExec, async () => ({ kind: 'next-called' })) as { kind: string }
    assert.equal(roPre.kind, 'next-called')
  } finally {
    wiring.dispose()
    t.cleanup(auth)
  }
})
