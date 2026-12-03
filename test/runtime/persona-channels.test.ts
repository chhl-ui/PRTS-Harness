/**
 * PRTS / 普瑞赛斯双频道独立会话回归测试（PC1–PC6）：
 * - 按会话绑定人格提示词（防串台 + 保各自 Prompt Cache）
 * - 双频道惰性创建、往返切换复用原会话
 * - 运行中拒绝切频道（fail-closed）
 * - 单频道 /new 仅重置当前频道，另一频道与绑定任务不受影响
 * - owner-mutate / owner-query 联动契约与 V1-04 权限不变量
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PersonaStore } from '../../src/persona/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { Authority } from '../../src/authority/index.ts'
import { attachPersonaSection } from '../../src/runtime/persona-section.ts'
import { createPersonaChannelManager, type ChannelAgentLike } from '../../src/runtime/persona-channels.ts'
import { createOwnerMutate } from '../../src/runtime/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner-query.ts'
import { isSyntheticSessionId } from '../../src/runtime/session-table.ts'

const OWNER = { kind: 'owner' } as const

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function seedTwoPersonas(dir: string): PersonaStore {
  const store = PersonaStore.open(join(dir, 'persona.sqlite'))
  store.define(OWNER, { preset: 'prts', core: 'PRTS核心底线', style: '冷静战术风格' })
  store.define(OWNER, { preset: 'priestess', core: '普瑞赛斯核心底线', style: '温柔沉浸风格' })
  store.switchTo(OWNER, 'prts')
  return store
}

interface FakeAgent extends ChannelAgentLike {
  session: { id: string }
  status: string
}

function makeFakeAgentRegistry(initialSessionId: string) {
  const map = new Map<string, FakeAgent>()
  const createdIds: string[] = []
  const initial: FakeAgent = { session: { id: initialSessionId }, status: 'idle' }
  map.set(initialSessionId, initial)
  return {
    map,
    createdIds,
    registry: {
      get(id: string): FakeAgent | undefined {
        return map.get(id)
      },
      list(): FakeAgent[] {
        return [...map.values()]
      },
      async create(opts: { sessionId: string }): Promise<{ agent: FakeAgent }> {
        createdIds.push(opts.sessionId)
        const a: FakeAgent = { session: { id: opts.sessionId }, status: 'idle' }
        map.set(opts.sessionId, a)
        return { agent: a }
      },
    },
  }
}

test('PC1 PersonaStore.renderPrefix(preset?) 支持按指定预设渲染且默认行为不变', () => {
  const dir = makeTempDir('prts-pc1-')
  const store = seedTwoPersonas(dir)
  try {
    assert.equal(store.renderPrefix(), 'PRTS核心底线\n冷静战术风格')
    assert.equal(store.renderPrefix('prts'), 'PRTS核心底线\n冷静战术风格')
    assert.equal(store.renderPrefix('priestess'), '普瑞赛斯核心底线\n温柔沉浸风格')
    assert.throws(() => store.renderPrefix('nonexistent'), /NOT_FOUND|no row|unknown/i)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC2 attachPersonaSection 按 sessionId 绑定人格，两会话并存互不串台', () => {
  const dir = makeTempDir('prts-pc2-')
  const store = seedTwoPersonas(dir)
  try {
    let registered: { name: string; order: number; text: string | ((context: unknown) => string) } | undefined
    const fakeCtx = {
      get(name: string) {
        if (name !== 'systemPrompt') return undefined
        return {
          section(s: { name: string; order: number; text: string | ((context: unknown) => string) }) {
            registered = s
          },
        }
      },
    }
    const bindings = new Map<string, string>([
      ['sess-prts', 'prts'],
      ['sess-priestess', 'priestess'],
    ])
    const ok = attachPersonaSection(
      fakeCtx as never,
      (preset) => store.renderPrefix(preset),
      '\n运行时事实：test',
      { resolvePresetForSession: (sid) => bindings.get(sid) },
    )
    assert.equal(ok, true)
    assert.equal(typeof registered?.text, 'function')
    const render = registered!.text as (ctx?: unknown) => string

    // 当前全局是 prts，但 sess-priestess 仍稳定渲染普瑞赛斯
    assert.match(render({ agent: { session: { id: 'sess-prts' } } }), /^PRTS核心底线/)
    assert.match(render({ agent: { session: { id: 'sess-priestess' } } }), /^普瑞赛斯核心底线/)

    // 切全局到 priestess 后，sess-prts 仍稳定保持 PRTS 前缀（保 Prompt Cache），未绑定会话回落全局
    store.switchTo(OWNER, 'priestess')
    assert.match(render({ agent: { session: { id: 'sess-prts' } } }), /^PRTS核心底线/)
    assert.match(render({ agent: { session: { id: 'sess-priestess' } } }), /^普瑞赛斯核心底线/)
    assert.match(render({ agent: { session: { id: 'sess-unbound' } } }), /^普瑞赛斯核心底线/)
    assert.match(render(undefined), /^普瑞赛斯核心底线/)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC3 PersonaChannelManager 惰性建频道、往返切换复用原会话且不误判为合成会话', async () => {
  const dir = makeTempDir('prts-pc3-')
  const workspace = join(dir, 'ws')
  const store = seedTwoPersonas(dir)
  const coreDb = join(dir, 'core.sqlite')
  const ledger = Ledger.open(coreDb)
  const authority = Authority.open(coreDb, { workspaceRoots: [workspace], protectedRoots: [dir] })
  const fakeAgents = makeFakeAgentRegistry('prts-serve-init')
  authority.registerPrimarySession('prts-serve-init')
  const boundPersonas = new Map<string, string>()
  let activeSessionId = 'prts-serve-init'
  const switches: string[] = []

  try {
    const mgr = createPersonaChannelManager({
      persona: store,
      agents: fakeAgents.registry,
      authority,
      ledger,
      workspace,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      initialSessionId: 'prts-serve-init',
      currentSessionId: () => activeSessionId,
      bindSessionPersona: (sid, preset) => { boundPersonas.set(sid, preset) },
      applyExternalSwitch: (_agent, sid) => {
        activeSessionId = sid
        switches.push(sid)
      },
    })

    assert.equal(boundPersonas.get('prts-serve-init'), 'prts')
    assert.deepEqual(mgr.channelsSnapshot(), { prts: 'prts-serve-init' })

    // 首次切到普瑞赛斯：惰性新建独立会话
    const r1 = await mgr.switchChannel('priestess')
    assert.equal(r1.active, 'priestess')
    assert.equal(r1.created, true)
    assert.equal(r1.previousSessionId, 'prts-serve-init')
    assert.notEqual(r1.sessionId, 'prts-serve-init')
    assert.equal(isSyntheticSessionId(r1.sessionId), false)
    assert.equal(activeSessionId, r1.sessionId)
    assert.equal(authority.hasSessionScope(r1.sessionId), true)
    assert.equal(boundPersonas.get(r1.sessionId), 'priestess')
    const priestessSid = r1.sessionId

    // 切回 PRTS：复用原会话，不新建
    const r2 = await mgr.switchChannel('prts')
    assert.equal(r2.active, 'prts')
    assert.equal(r2.created, false)
    assert.equal(r2.sessionId, 'prts-serve-init')
    assert.equal(r2.previousSessionId, priestessSid)
    assert.equal(activeSessionId, 'prts-serve-init')

    // 再切回普瑞赛斯：复用刚才的普瑞赛斯会话，不新建
    const r3 = await mgr.switchChannel('priestess')
    assert.equal(r3.active, 'priestess')
    assert.equal(r3.created, false)
    assert.equal(r3.sessionId, priestessSid)
    assert.equal(fakeAgents.createdIds.length, 1)
    assert.deepEqual(switches, [priestessSid, 'prts-serve-init', priestessSid])
    assert.deepEqual(mgr.activeSessionIds().sort(), ['prts-serve-init', priestessSid].sort())
  } finally {
    authority.close()
    ledger.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC4 运行中拒绝切频道（fail-closed），人格库与会话状态均不变', async () => {
  const dir = makeTempDir('prts-pc4-')
  const workspace = join(dir, 'ws')
  const store = seedTwoPersonas(dir)
  const coreDb = join(dir, 'core.sqlite')
  const ledger = Ledger.open(coreDb)
  const authority = Authority.open(coreDb, { workspaceRoots: [workspace], protectedRoots: [dir] })
  const fakeAgents = makeFakeAgentRegistry('prts-serve-busy')
  authority.registerPrimarySession('prts-serve-busy')
  let activeSessionId = 'prts-serve-busy'

  try {
    const mgr = createPersonaChannelManager({
      persona: store,
      agents: fakeAgents.registry,
      authority,
      ledger,
      workspace,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      initialSessionId: 'prts-serve-busy',
      currentSessionId: () => activeSessionId,
      applyExternalSwitch: (_a, sid) => { activeSessionId = sid },
    })

    // 模拟当前回合正在生成
    fakeAgents.map.get('prts-serve-busy')!.status = 'running'
    await assert.rejects(
      () => mgr.switchChannel('priestess'),
      (err: unknown) => (err as { code?: string })?.code === 'conflict',
    )
    assert.equal(store.activePreset(), 'prts')
    assert.equal(activeSessionId, 'prts-serve-busy')
    assert.equal(fakeAgents.createdIds.length, 0)
  } finally {
    authority.close()
    ledger.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC5 单频道 /new 仅重置当前频道槽位，另一频道会话与绑定任务保持不动', async () => {
  const dir = makeTempDir('prts-pc5-')
  const workspace = join(dir, 'ws')
  const store = seedTwoPersonas(dir)
  const coreDb = join(dir, 'core.sqlite')
  const ledger = Ledger.open(coreDb)
  const authority = Authority.open(coreDb, { workspaceRoots: [workspace], protectedRoots: [dir] })
  const fakeAgents = makeFakeAgentRegistry('prts-serve-1')
  authority.registerPrimarySession('prts-serve-1')
  const boundPersonas = new Map<string, string>()
  let activeSessionId = 'prts-serve-1'

  try {
    // 给 PRTS 频道绑定一个任务
    const draft = ledger.create(OWNER, { title: '光学仿真', objective: '跑通 ZOS-API', acceptance: { kind: 'owner-confirm' } })
    const act = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    ledger.bindSession(OWNER, { id: act.id, revision: act.revision }, 'prts-serve-1')

    const mgr = createPersonaChannelManager({
      persona: store,
      agents: fakeAgents.registry,
      authority,
      ledger,
      workspace,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      initialSessionId: 'prts-serve-1',
      currentSessionId: () => activeSessionId,
      bindSessionPersona: (sid, preset) => { boundPersonas.set(sid, preset) },
      applyExternalSwitch: (_a, sid) => { activeSessionId = sid },
    })

    // 切到普瑞赛斯：不绑定 PRTS 任务
    const r1 = await mgr.switchChannel('priestess')
    assert.equal(r1.boundTask, null)
    assert.equal(ledger.taskForSession(r1.sessionId), undefined)

    // 在普瑞赛斯频道执行 /new（替换 priestess 槽位）
    const newPriestessSid = 'prts-priestess-new-2'
    fakeAgents.map.set(newPriestessSid, { session: { id: newPriestessSid }, status: 'idle' })
    authority.registerPrimarySession(newPriestessSid)
    activeSessionId = newPriestessSid
    mgr.recordSessionChange(newPriestessSid)

    assert.equal(boundPersonas.get(newPriestessSid), 'priestess')
    assert.equal(mgr.channelsSnapshot().prts, 'prts-serve-1')
    assert.equal(mgr.channelsSnapshot().priestess, newPriestessSid)

    // 切回 PRTS：仍然回到 prts-serve-1，绑定任务完好无损
    const r2 = await mgr.switchChannel('prts')
    assert.equal(r2.sessionId, 'prts-serve-1')
    assert.equal(r2.boundTask?.id, draft.id)
  } finally {
    authority.close()
    ledger.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC6 owner-mutate persona.switch 与 owner-query persona 返回频道映射，且严守 V1-04 权限不变量', async () => {
  const dir = makeTempDir('prts-pc6-')
  const workspace = join(dir, 'ws')
  const store = seedTwoPersonas(dir)
  const coreDb = join(dir, 'core.sqlite')
  const ledger = Ledger.open(coreDb)
  const authority = Authority.open(coreDb, { workspaceRoots: [workspace], protectedRoots: [dir] })
  const fakeAgents = makeFakeAgentRegistry('prts-serve-om')
  authority.registerPrimarySession('prts-serve-om')
  let activeSessionId = 'prts-serve-om'
  const patches: Array<{ domain: string; op: string; patch: unknown }> = []

  try {
    const mgr = createPersonaChannelManager({
      persona: store,
      agents: fakeAgents.registry,
      authority,
      ledger,
      workspace,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      initialSessionId: 'prts-serve-om',
      currentSessionId: () => activeSessionId,
      applyExternalSwitch: (_a, sid) => { activeSessionId = sid },
    })

    const mutate = createOwnerMutate({
      ledger,
      persona: store,
      authority,
      currentSessionId: () => activeSessionId,
      switchPersonaChannel: (preset) => mgr.switchChannel(preset),
      onPatch: (p) => patches.push({ domain: p.domain, op: p.op, patch: p.patch }),
    })
    const query = createOwnerQuery({
      ledger,
      persona: store,
      sessionsRoot: join(dir, 'sessions'),
      currentSessionId: () => activeSessionId,
      personaChannels: () => mgr.channelsSnapshot(),
    })

    const grantsBefore = authority.activeGrants().length
    const res = await mutate({ type: 'owner/mutate', id: 'm1', op: 'persona.switch', args: { preset: 'priestess' } })
    assert.equal(res.ok, true)
    const data = res.data as { active: string; sessionId: string; previousSessionId: string; created: boolean; channels: Record<string, string> }
    assert.equal(data.active, 'priestess')
    assert.equal(data.previousSessionId, 'prts-serve-om')
    assert.equal(data.created, true)
    assert.equal(data.sessionId, activeSessionId)
    assert.equal(data.channels.prts, 'prts-serve-om')
    assert.equal(data.channels.priestess, data.sessionId)
    assert.equal(patches.length, 1)
    assert.equal(patches[0]!.domain, 'persona')

    // V1-04：切频道不能新增/放宽任何权限 grant
    assert.equal(authority.activeGrants().length, grantsBefore)

    const q = await query({ type: 'query', id: 'q1', what: 'persona' })
    assert.equal(q.ok, true)
    const qData = q.data as { active: string; presets: string[]; channels: Record<string, string>; currentSessionId: string }
    assert.equal(qData.active, 'priestess')
    assert.equal(qData.currentSessionId, data.sessionId)
    assert.equal(qData.channels.prts, 'prts-serve-om')
    assert.equal(qData.channels.priestess, data.sessionId)
  } finally {
    authority.close()
    ledger.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC7 并发切频道单飞锁防重复建会话，且 preset=clock 不误判为合成会话', async () => {
  const dir = makeTempDir('prts-pc7-')
  const workspace = join(dir, 'ws')
  const store = seedTwoPersonas(dir)
  store.define(OWNER, { preset: 'clock', core: '自定义时钟风格', style: '' })
  const coreDb = join(dir, 'core.sqlite')
  const ledger = Ledger.open(coreDb)
  const authority = Authority.open(coreDb, { workspaceRoots: [workspace], protectedRoots: [dir] })
  authority.registerPrimarySession('prts-serve-c7')
  let activeSessionId = 'prts-serve-c7'
  let releaseCreate: (() => void) | undefined
  const map = new Map<string, FakeAgent>([['prts-serve-c7', { session: { id: 'prts-serve-c7' }, status: 'idle' }]])
  const createdIds: string[] = []

  try {
    const mgr = createPersonaChannelManager({
      persona: store,
      agents: {
        get: (id) => map.get(id),
        create: async ({ sessionId }) => {
          createdIds.push(sessionId)
          await new Promise<void>((resolve) => { releaseCreate = resolve })
          const a: FakeAgent = { session: { id: sessionId }, status: 'idle' }
          map.set(sessionId, a)
          return { agent: a }
        },
      },
      authority,
      ledger,
      workspace,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      initialSessionId: 'prts-serve-c7',
      currentSessionId: () => activeSessionId,
      applyExternalSwitch: (_a, sid) => { activeSessionId = sid },
    })

    const first = mgr.switchChannel('clock')
    await assert.rejects(
      () => mgr.switchChannel('priestess'),
      (err: unknown) => (err as { code?: string })?.code === 'conflict',
    )
    releaseCreate?.()
    const res = await first
    assert.equal(createdIds.length, 1)
    assert.equal(isSyntheticSessionId(res.sessionId), false)
    assert.match(res.sessionId, /^prts-ch-clock-/)
  } finally {
    authority.close()
    ledger.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
