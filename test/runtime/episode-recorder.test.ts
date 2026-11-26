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
