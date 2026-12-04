/**
 * Phase 2 · 轻量并发扇出 `prts_fanout` 回归（FT1–FT5）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Authority } from '../../src/authority/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { createFanoutTools } from '../../src/runtime/fanout-tools.ts'
import {
  isToolVisibleInProfile,
  type SessionToolProfileState,
} from '../../src/runtime/tool-profile.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function fakeToolRegistry() {
  const map = new Map<string, any>()
  return {
    register(def: any) {
      map.set(def.name, def)
      return () => { map.delete(def.name) }
    },
    get(name: string) { return map.get(name) },
  }
}

test('FT1 tool-profile 对主会话 Chat/Task/Exploration 全可见 prts_fanout，对子会话隐藏且 execute 强拒（深度=1）', async () => {
  const baseState: SessionToolProfileState = {
    hasBoundTask: false,
    hasExplorationRun: false,
    isExplorationSession: false,
    isSubagent: false,
  }
  assert.equal(isToolVisibleInProfile('prts_fanout', baseState), true)
  assert.equal(isToolVisibleInProfile('prts_fanout', { ...baseState, hasBoundTask: true }), true)
  assert.equal(isToolVisibleInProfile('prts_fanout', { ...baseState, isSubagent: true }), false)

  const t = makeTmp('prts-ft-1-')
  const authority = Authority.open(t.db('audit.sqlite'), { workspaceRoots: [t.dir], protectedRoots: [] })
  const ledger = Ledger.open(t.db('core.sqlite'))
  try {
    authority.registerSessionRoots('subtask-child-1', [t.dir], 'primary-1')
    const reg = fakeToolRegistry()
    const ft = createFanoutTools(reg, {
      ctx: { get: () => undefined },
      authority,
      ledger,
      workspace: t.dir,
      dataRoot: t.dir,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })
    assert.deepEqual(ft.names, ['prts_fanout'])
    const tool = reg.get('prts_fanout')
    await assert.rejects(
      () => tool.execute({ tasks: [{ profile: 'researcher', objective: 'test' }] }, { agent: { session: { id: 'subtask-child-1' } } }),
      /FORBIDDEN/,
    )
    ft.dispose()
  } finally {
    t.cleanup(ledger, authority.auditLog)
  }
})

test('FT2 prts_fanout 去重、researcher 只读隔离、污点单调传染父会话与 verificationGap 提示', async () => {
  const t = makeTmp('prts-ft-2-')
  const ws = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  writeFileSync(join(ws, 'input.txt'), 'hello', 'utf8')

  const authority = Authority.open(t.db('audit.sqlite'), { workspaceRoots: [ws], protectedRoots: [dataRoot] })
  const ledger = Ledger.open(t.db('core.sqlite'))
  const task = ledger.create(OWNER, { title: 't', objective: 'o', acceptance: { kind: 'owner-confirm' }, budget: { maxCostUsd: 5 } })
  ledger.activate(OWNER, { id: task.id, revision: task.revision })
  ledger.bindSession(OWNER, { id: task.id, revision: task.revision + 1 }, 'primary-1')

  const createdAgents: Array<{ sessionId: string; cwd: string; allowedTools?: string[] }> = []
  const agents = {
    async create(opts: any) {
      let restricted: string[] | undefined
      if (typeof opts.setup === 'function') {
        opts.setup({
          get(name: string) {
            if (name === 'tools') {
              return {
                definitions: () => ['read', 'write', 'edit', 'glob', 'grep', 'pwsh', 'prts_kb_search'].map((n) => ({ name: n })),
                restrict: ({ allow }: { allow: string[] }) => { restricted = allow },
              }
            }
            return undefined
          },
        })
      }
      createdAgents.push({ sessionId: opts.sessionId, cwd: opts.meta.cwd, allowedTools: restricted })
      if (createdAgents.length === 1) {
        authority.markSessionTainted(opts.sessionId, { source: 'external-kb' })
      }
      return {
        agent: {
          status: 'idle',
          followup() {},
          cancel() {},
        },
        async dispose() {},
      }
    },
  }

  try {
    const reg = fakeToolRegistry()
    const ft = createFanoutTools(reg, {
      ctx: { get: (n: string) => (n === 'agents' ? agents : undefined) },
      authority,
      ledger,
      workspace: ws,
      dataRoot,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      summaryWaitMs: 50,
    })
    const tool = reg.get('prts_fanout')
    const res = await tool.execute({
      mode: 'parallel',
      tasks: [
        { profile: 'researcher', objective: 'check input.txt', contextFiles: ['input.txt'] },
        { profile: 'researcher', objective: 'check input.txt', contextFiles: ['input.txt'] },
        { profile: 'coder', objective: 'implement helper' },
      ],
    }, { agent: { session: { id: 'primary-1' } } })

    assert.equal(res.dedupedCount, 1)
    assert.equal(res.total, 2)
    assert.equal(res.tainted, true)
    assert.equal(authority.isSessionTainted('primary-1'), true, '子会话污点必须单调传染回父会话')
    assert.ok(res.verificationGap && res.verificationGap.includes('verifier'), '含写专才但无 verifier 时应提示 verificationGap')

    const researcherAgent = createdAgents[0]!
    assert.equal(researcherAgent.cwd, ws)
    assert.ok(!researcherAgent.allowedTools?.includes('write'))
    assert.ok(!researcherAgent.allowedTools?.includes('pwsh'))

    const coderAgent = createdAgents[1]!
    assert.ok(coderAgent.cwd.includes('.prts-subtask'), 'coder 必须写隔离目录而非主工作区')
    assert.ok(coderAgent.allowedTools?.includes('write'))

    ft.dispose()
  } finally {
    t.cleanup(ledger, authority.auditLog)
  }
})

test('FT3 race 模式首个子项完成后自动取消仍在运行的兄弟子项', async () => {
  const t = makeTmp('prts-ft-3-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const authority = Authority.open(t.db('audit.sqlite'), { workspaceRoots: [ws], protectedRoots: [] })
  const ledger = Ledger.open(t.db('core.sqlite'))

  let cancelledCount = 0
  let idx = 0
  const agents = {
    async create() {
      const myIdx = idx++
      let st: 'idle' | 'running' = 'running'
      if (myIdx === 0) {
        setTimeout(() => { st = 'idle' }, 20)
      }
      return {
        agent: {
          get status() { return st },
          followup() {},
          cancel() {
            if (st === 'running') {
              cancelledCount += 1
              st = 'idle'
            }
          },
        },
        async dispose() {},
      }
    },
  }

  try {
    const reg = fakeToolRegistry()
    const ft = createFanoutTools(reg, {
      ctx: { get: (n: string) => (n === 'agents' ? agents : undefined) },
      authority,
      ledger,
      workspace: ws,
      dataRoot: t.dir,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      summaryWaitMs: 50,
    })
    const res = await reg.get('prts_fanout').execute({
      mode: 'race',
      timeoutMs: 5_000,
      tasks: [
        { profile: 'analyst', objective: 'approach A' },
        { profile: 'analyst', objective: 'approach B' },
      ],
    }, { agent: { session: { id: 'primary-1' } } })

    assert.equal(res.mode, 'race')
    assert.equal(res.completed, 1)
    assert.equal(cancelledCount, 1)
    ft.dispose()
  } finally {
    t.cleanup(ledger, authority.auditLog)
  }
})
