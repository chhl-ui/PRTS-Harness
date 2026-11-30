/**
 * RSI Stage 1 · EpisodeRecorder 与经验冷启动：
 * ER1 存储（落盘/幂等/隐私过滤）、ER2 运行时采集、ER3 零技能 + verifier 回执。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  attachEpisodeRecorder,
  computeReworkCount,
  EpisodeStore,
  resolveEpisodePrivacyTier,
  type EpisodeRecordInput,
  type EpisodeToolTrace,
} from '../../src/runtime/episode-recorder.ts'
import { buildExperienceFact } from '../../src/runtime/memory-experience.ts'
import { makeTmp } from '../support/tmp.ts'

function input(over: Partial<EpisodeRecordInput> = {}): EpisodeRecordInput {
  return {
    sessionId: 's1', taskId: 't1', domain: 'pilot-research', structuralTags: ['a'],
    privacyTier: 'benchmark', modelProfileId: 'm', outcomeVerdict: 'pass', failureSignatures: [],
    wallMs: 10, promptTokens: 1, completionTokens: 2, cacheReadTokens: 0, costUsd: 0,
    toolCalls: 0, toolErrors: 0, reworkCount: 0, injectedAssetIds: [], toolTraces: [], transcriptRef: 'x',
    ...over,
  }
}

test('ER1 EpisodeStore 落盘/读取/幂等导入/excludePrivate 硬隐私过滤', () => {
  const t = makeTmp('prts-ep-1-')
  const store = EpisodeStore.open(t.db('episodes.sqlite'))
  try {
    const a = store.record(input({ episodeId: 'ep-fixed', failureSignatures: ['X_Y'] }))
    assert.equal(a.episodeId, 'ep-fixed')
    assert.deepEqual(store.get('ep-fixed')?.failureSignatures, ['X_Y'])
    // 同 id 重复写入是 no-op，计数不变
    store.record(input({ episodeId: 'ep-fixed', wallMs: 999 }))
    assert.equal(store.count(), 1)
    assert.equal(store.get('ep-fixed')?.wallMs, 10, '幂等：保留首次写入')

    store.record(input({ privacyTier: 'private', domain: 'unbound', sessionId: 'priv' }))
    store.record(input({ privacyTier: 'synthetic', domain: 'syn', sessionId: 'syn' }))
    assert.equal(store.count(), 3)
    assert.equal(store.count({ excludePrivate: true }), 2)
    assert.ok(store.list({ excludePrivate: true }).every((e) => e.privacyTier !== 'private'))
    // excludePrivate 与 privacyTiers 叠加而非替代：显式要 private 也拿不到
    assert.equal(store.list({ excludePrivate: true, privacyTiers: ['private'] }).length, 0)
    assert.equal(store.list({ domain: 'syn' }).length, 1)

    assert.throws(() => store.record(input({ sessionId: '' })), /sessionId/)
    assert.throws(() => store.record(input({ privacyTier: 'public' as never })), /privacyTier/)

    assert.equal(resolveEpisodePrivacyTier(undefined), 'private')
    assert.equal(resolveEpisodePrivacyTier('Benchmark'), 'benchmark')
    assert.equal(resolveEpisodePrivacyTier('synthetic'), 'synthetic')
    assert.equal(resolveEpisodePrivacyTier('public'), 'private', '拼写错误/未知一律回落 private')
  } finally { t.cleanup(store) }
})

test('ER1b computeReworkCount：失败后重试同工具 + 连续同类编辑超 2 次', () => {
  const tr = (toolName: string, ok = true): EpisodeToolTrace => ({ seq: 0, toolName, ok, durationMs: 1 })
  assert.equal(computeReworkCount([tr('read'), tr('pwsh'), tr('read')]), 0)
  assert.equal(computeReworkCount([tr('pwsh', false), tr('pwsh')]), 1)
  // edit×4：第 3、4 次各算返工 = 2
  assert.equal(computeReworkCount([tr('edit'), tr('edit'), tr('edit'), tr('edit')]), 2)
  // 失败重试与连续规则按位置去重：[edit✗, edit, edit] → idx1(失败后重试) + idx2(连续第3) = 2
  assert.equal(computeReworkCount([tr('edit', false), tr('edit'), tr('edit')]), 2)
})

interface Handlers { exec?: (e: unknown, n: () => unknown) => unknown; ev: Map<string, (...a: unknown[]) => void> }

test('ER2 attachEpisodeRecorder 采集工具轨迹/返工/token/cost/injectedAssetIds，默认 private', () => {
  const t = makeTmp('prts-ep-2-')
  const store = EpisodeStore.open(t.db('episodes.sqlite'))
  const h: Handlers = { ev: new Map() }
  const rec = attachEpisodeRecorder({
    ctx: { on: (name, fn) => { if (name === 'tools/execute') h.exec = fn; return () => {} } },
    events: { on: (name, fn) => { h.ev.set(name, fn); return () => {} } },
    store,
    modelProfileId: 'sage',
    taskForSession: () => ({ id: 'task-1', phase: 'verifying' }),
    priceUsd: (u) => (u.inputTokens + u.outputTokens) / 1000,
    getInjectedAssetIds: () => ['ast-1'],
    now: (() => { let n = 1000; return () => (n += 10) })(),
  })
  try {
    const agent = { agent: { session: { id: 'sess-A' } } }
    h.ev.get('agent/inbox/claimed')!(agent)
    const call = (id: string, name: string, isError: boolean, text = ''): void => {
      h.exec!({ callId: id, name, ...agent }, () => undefined)
      h.ev.get('tools/result')!({ callId: id, name, ...agent }, { isError, content: [{ text }] })
    }
    call('c1', 'write', false)
    call('c2', 'pwsh', true, 'Error: FS_STALE_VERSION on file')
    call('c3', 'pwsh', false)
    h.ev.get('agent/assistant-stream')!({
      ...agent, frame: { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 600, outputTokens: 400, cacheReadTokens: 100 } } },
    })
    assert.deepEqual(rec.snapshot('sess-A'), { toolCalls: 3, toolErrors: 1, reworkCount: 1 })
    h.ev.get('agent/turn-stopping')!(agent)

    const eps = store.list()
    assert.equal(eps.length, 1)
    const e = eps[0]!
    assert.equal(e.privacyTier, 'private', '真实对话默认 private')
    assert.equal(e.taskId, 'task-1')
    assert.equal(e.modelProfileId, 'sage')
    assert.equal(e.outcomeVerdict, 'partial', 'verifying 未验收 → partial')
    assert.deepEqual(e.failureSignatures, ['FS_STALE_VERSION'])
    assert.equal(e.toolCalls, 3)
    assert.equal(e.toolErrors, 1)
    assert.equal(e.reworkCount, 1)
    assert.equal(e.promptTokens, 600)
    assert.equal(e.completionTokens, 400)
    assert.equal(e.cacheReadTokens, 100)
    assert.equal(e.costUsd, 1)
    assert.deepEqual(e.injectedAssetIds, ['ast-1'])
    assert.equal(e.toolTraces[1]?.errorCode, 'FS_STALE_VERSION')
    assert.equal(rec.lastEpisodeId('sess-A'), e.episodeId)

    // 无绑定任务且未开 recordUnboundTurns：不落盘
    rec.dispose()
    const rec2 = attachEpisodeRecorder({
      ctx: { on: (name, fn) => { if (name === 'tools/execute') h.exec = fn; return () => {} } },
      events: { on: (name, fn) => { h.ev.set(name, fn); return () => {} } },
      store, modelProfileId: 'sage',
    })
    h.ev.get('agent/inbox/claimed')!(agent)
    call('c9', 'read', false)
    h.ev.get('agent/turn-stopping')!(agent)
    assert.equal(store.count(), 1)
    rec2.dispose()
  } finally { t.cleanup(store) }
})

test('ER3 零技能 + verifier PASS 回执 → 经验事实；失败/无回执/空 sourceRef 仍为 null；有技能输出不变', () => {
  const f = buildExperienceFact({
    taskId: 'T1', outcome: 'success', taskTitle: '汇总报销', skills: [],
    outcomeSeq: 4,
    verifierReceipt: { sourceRef: 'bench:pilot.json#D01', domain: 'pilot-daily', summary: '耗时60s' },
  })
  assert.ok(f !== null)
  assert.equal(f.actor, 'system')
  assert.equal(f.subject, '我')
  assert.equal(f.predicate, '做过')
  assert.equal(f.object, '任务《汇总报销》校验通过；领域：pilot-daily；耗时60s（回执：bench:pilot.json#D01）')
  assert.equal(f.slot, '汇总报销')
  assert.equal(f.provenance, 'inferred')
  assert.equal(f.confirmationBasis, 'verifier')
  assert.equal(f.retentionClass, 'retirable')
  assert.equal(f.derivedFromTaskId, 'T1')
  assert.equal(f.outcomeSeq, 4)

  const receipt = { sourceRef: 'r', domain: 'd' }
  assert.equal(buildExperienceFact({ taskId: 'T', outcome: 'failure', skills: [], verifierReceipt: receipt }), null)
  assert.equal(buildExperienceFact({ taskId: 'T', outcome: 'success', skills: [] }), null)
  assert.equal(buildExperienceFact({ taskId: 'T', outcome: 'success', skills: [], verifierReceipt: { sourceRef: '  ' } }), null)

  // 有技能时忽略 verifierReceipt，输出与既有一致
  const withSkill = buildExperienceFact({
    taskId: 'T', outcome: 'success', taskTitle: '核对归档', skills: [{ id: 'sk-1', title: '某技能' }],
    verifierReceipt: receipt,
  })
  assert.equal(withSkill?.object, '任务《核对归档》验收通过；在场技能：某技能')
})

test('ER4 单调终态收敛：verifying(partial) 经 reject/accept 形成 fail → pass 对照链且终态不可逆', () => {
  const t = makeTmp('prts-ep-4-')
  const store = EpisodeStore.open(t.db('episodes.sqlite'))
  const h: Handlers = { ev: new Map() }
  const rec = attachEpisodeRecorder({
    ctx: { on: (name, fn) => { if (name === 'tools/execute') h.exec = fn; return () => {} } },
    events: { on: (name, fn) => { h.ev.set(name, fn); return () => {} } },
    store,
    modelProfileId: 'deepseek-chat',
    taskForSession: () => ({ id: 'task-42', phase: 'verifying' }),
    now: (() => { let n = 5000; return () => (n += 100) })(),
  })
  try {
    const agent = { agent: { session: { id: 'sess-42' } } }
    // Turn 1：verifying → partial
    h.ev.get('agent/inbox/claimed')!(agent)
    h.exec!({ callId: 'c1', name: 'write', ...agent }, () => undefined)
    h.ev.get('tools/result')!({ callId: 'c1', name: 'write', ...agent }, { isError: false, content: [{ text: 'ok' }] })
    h.ev.get('agent/turn-stopping')!(agent)
    const ep1Id = rec.lastEpisodeId('sess-42')!
    assert.equal(store.get(ep1Id)?.outcomeVerdict, 'partial')

    // /reject：partial → fail（不新增行，不改写其他字段）
    const rejected = rec.finalizeTaskOutcome('task-42', 'fail')
    assert.equal(rejected?.episodeId, ep1Id)
    assert.equal(rejected?.outcomeVerdict, 'fail')
    assert.equal(store.count(), 1)
    // 终态不可逆：再次 finalize 返回 undefined，ep1 保持 fail
    assert.equal(rec.finalizeTaskOutcome('task-42', 'pass'), undefined)
    assert.equal(store.get(ep1Id)?.outcomeVerdict, 'fail')

    // Turn 2：返工后再次 verifying → partial，且 supersedesEpisodeId 指向 ep1
    h.ev.get('agent/inbox/claimed')!(agent)
    h.exec!({ callId: 'c2', name: 'edit', ...agent }, () => undefined)
    h.ev.get('tools/result')!({ callId: 'c2', name: 'edit', ...agent }, { isError: false, content: [{ text: 'ok' }] })
    h.ev.get('agent/turn-stopping')!(agent)
    const ep2Id = rec.lastEpisodeId('sess-42')!
    assert.notEqual(ep2Id, ep1Id)
    assert.equal(store.get(ep2Id)?.supersedesEpisodeId, ep1Id)
    assert.equal(store.get(ep2Id)?.outcomeVerdict, 'partial')

    // /accept：仅最新 partial 收敛为 pass，ep1 仍为 fail
    const accepted = rec.finalizeTaskOutcome('task-42', 'pass')
    assert.equal(accepted?.episodeId, ep2Id)
    assert.equal(accepted?.outcomeVerdict, 'pass')
    assert.equal(store.get(ep1Id)?.outcomeVerdict, 'fail')
    assert.equal(store.count(), 2)

    // 未知任务 / 非法终态校验
    assert.equal(store.finalizeLatestForTask('missing-task', 'cancelled'), undefined)
    assert.throws(() => store.finalizeLatestForTask('task-42', 'partial' as never), /terminal verdict/)
  } finally {
    rec.dispose()
    t.cleanup(store)
  }
})

test('ER5 入口清理退出守卫：chat-main.ts 与 chat-serve.ts 在 app.dispose() 后显式 process.exit', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  for (const rel of ['../../src/cli/chat-main.ts', '../../src/cli/chat-serve.ts']) {
    const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
    const idxDispose = src.lastIndexOf('await app.dispose()')
    const idxExit = src.lastIndexOf('process.exit(')
    assert.ok(idxDispose > 0, `${rel} 应调用 await app.dispose()`)
    assert.ok(idxExit > idxDispose, `${rel} 应在 await app.dispose() 之后显式调用 process.exit(...) 防止 Windows node-pty 句柄滞留`)
  }
})

test('ER6 owner-mutate 与 owner-chat-deps 接线：task.accept / task.reject / task.cancel 同步收敛 episode 终态', async () => {
  const { createOwnerMutate } = await import('../../src/runtime/owner-mutate.ts')
  const { buildOwnerChatDeps } = await import('../../src/cli/owner-chat-deps.ts')
  const { Ledger } = await import('../../src/ledger/index.ts')
  const { initCoreDb } = await import('../../src/core/init.ts')

  const t = makeTmp('prts-ep-6-')
  const core = t.db('core.sqlite')
  initCoreDb(core)
  const ledger = Ledger.open(core)
  const store = EpisodeStore.open(t.db('episodes.sqlite'))
  const rec = attachEpisodeRecorder({
    ctx: { on: () => () => {} },
    store,
    modelProfileId: 'deepseek-chat',
  })
  try {
    const owner = { kind: 'owner' } as const
    const model = { kind: 'model', sessionId: 'sess-m' } as const

    // 1) owner-mutate: task.reject → fail，task.accept → pass，task.cancel → cancelled
    let t1 = ledger.create(owner, { title: 't1', objective: 'o1', acceptance: { kind: 'owner-confirm' } })
    t1 = ledger.activate(owner, { id: t1.id, revision: t1.revision })
    t1 = ledger.bindSession(owner, { id: t1.id, revision: t1.revision }, 'sess-m')
    t1 = ledger.claimDone(model, { id: t1.id, revision: t1.revision })
    const ep1a = store.record(input({ taskId: t1.id, outcomeVerdict: 'partial' }))

    const mutate = createOwnerMutate({
      ledger,
      episodeRecorder: rec,
      currentSessionId: () => 'sess-m',
    })
    const rejRes = await mutate({ type: 'owner/mutate', id: 'm1', op: 'task.reject', args: { taskId: t1.id, reason: '缺字段' } })
    assert.equal(rejRes.ok, true)
    assert.equal(store.get(ep1a.episodeId)?.outcomeVerdict, 'fail')

    const cur1 = ledger.get(t1.id)
    ledger.claimDone(model, { id: cur1.id, revision: cur1.revision })
    const ep1b = store.record(input({ taskId: t1.id, outcomeVerdict: 'partial', supersedesEpisodeId: ep1a.episodeId }))
    const accRes = await mutate({ type: 'owner/mutate', id: 'm2', op: 'task.accept', args: { taskId: t1.id } })
    assert.equal(accRes.ok, true)
    assert.equal(store.get(ep1b.episodeId)?.outcomeVerdict, 'pass')
    assert.equal(store.get(ep1a.episodeId)?.outcomeVerdict, 'fail')

    let t2 = ledger.create(owner, { title: 't2', objective: 'o2', acceptance: { kind: 'owner-confirm' } })
    t2 = ledger.activate(owner, { id: t2.id, revision: t2.revision })
    const ep2 = store.record(input({ taskId: t2.id, outcomeVerdict: 'partial' }))
    const canRes = await mutate({ type: 'owner/mutate', id: 'm3', op: 'task.cancel', args: { taskId: t2.id } })
    assert.equal(canRes.ok, true)
    assert.equal(store.get(ep2.episodeId)?.outcomeVerdict, 'cancelled')

    // 2) owner-chat-deps: onTaskOutcome 同时回调 metaAssetInjection 与 episodeRecorder
    const metaCalls: Array<[string, boolean]> = []
    const ep3 = store.record(input({ taskId: 'task-cli', outcomeVerdict: 'partial' }))
    const chatDeps = buildOwnerChatDeps({
      app: {
        ctx: {} as never,
        ledger,
        dbPath: core,
        metaAssetInjection: { recordTaskOutcome: (tid, ok) => { metaCalls.push([tid, ok]) } },
        episodeRecorder: rec,
      },
      out: () => {},
      lines: (async function* () {})(),
      workspace: t.dir,
      dataRoot: t.dir,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })
    chatDeps.onTaskOutcome?.('task-cli', true, 'sess-m')
    assert.deepEqual(metaCalls, [['task-cli', true]])
    assert.equal(store.get(ep3.episodeId)?.outcomeVerdict, 'pass')
  } finally {
    rec.dispose()
    ledger.close()
    t.cleanup(store)
  }
})
