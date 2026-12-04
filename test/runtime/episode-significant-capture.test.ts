/**
 * Phase 3 · EpisodeRecorder 显著多步自动采集、isToolCallError 对齐、脱敏预览列表（ESC1–ESC3）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  attachEpisodeRecorder,
  EpisodeStore,
  sanitizeErrorSummary,
} from '../../src/runtime/episode-recorder.ts'
import { listPrivateCaptureCandidates } from '../../src/runtime/episode-sanitize.ts'
import { makeTmp } from '../support/tmp.ts'

test('ESC1 sanitizeErrorSummary 剥离路径/UUID/长密钥并限长 <= 120', () => {
  const raw = 'Error at C:\\Users\\Administrator\\secret\\file.py:42 token=sk-1234567890abcdef12345678 uuid=123e4567-e89b-12d3-a456-426614174000\nline2'
  const out = sanitizeErrorSummary(raw)
  assert.ok(out.length <= 120)
  assert.ok(!out.includes('Administrator'))
  assert.ok(!out.includes('sk-1234567890'))
  assert.ok(!out.includes('123e4567-e89b'))
  assert.ok(!out.includes('\n'))
})

test('ESC2 attachEpisodeRecorder 对齐 isToolCallError 并支持 recordUnboundSignificantTurns', () => {
  const t = makeTmp('prts-esc-2-')
  const store = EpisodeStore.open(t.db('episodes.sqlite'))
  let execFn: ((e: unknown, n: () => unknown) => unknown) | undefined
  const ev = new Map<string, (...a: unknown[]) => void>()

  const rec = attachEpisodeRecorder({
    ctx: { on: (name, fn) => { if (name === 'tools/execute') execFn = fn; return () => {} } },
    events: { on: (name, fn) => { ev.set(name, fn); return () => {} } },
    store,
    modelProfileId: 'sage-a1.5-q4',
    recordUnboundSignificantTurns: true,
    significantMinToolCalls: 3,
    priceForSession: () => 0,
  })

  try {
    // 1. 纯闲聊（0 工具调用）不落盘
    const chatAgent = { agent: { session: { id: 'chat-only' } } }
    ev.get('agent/inbox/claimed')!(chatAgent)
    ev.get('agent/turn-stopping')!(chatAgent)
    assert.equal(store.count(), 0)

    // 2. 无绑定任务的 3 步工具执行（含 pwsh [exit code: 1] 但 isError=false）应落盘为 private / unbound-work
    const workAgent = { agent: { session: { id: 'unbound-work-1' } } }
    ev.get('agent/inbox/claimed')!(workAgent)
    const call = (id: string, name: string, result: unknown): void => {
      execFn!({ callId: id, name, ...workAgent }, () => undefined)
      ev.get('tools/result')!({ callId: id, name, ...workAgent }, result)
    }
    call('c1', 'read', { isError: false, content: [{ text: 'ok' }] })
    call('c2', 'pwsh', { isError: false, content: [{ text: 'Traceback\n[exit code: 1]' }] })
    call('c3', 'edit', { isError: false, content: [{ text: 'edited' }] })
    ev.get('agent/turn-stopping')!(workAgent)

    const all = store.list()
    assert.equal(all.length, 1)
    const ep = all[0]!
    assert.equal(ep.privacyTier, 'private')
    assert.equal(ep.domain, 'unbound-work')
    assert.equal(ep.toolCalls, 3)
    assert.equal(ep.toolErrors, 1, 'pwsh 非零退出码必须识别为失败')
    assert.equal(ep.toolTraces[1]?.ok, false)
    assert.ok(typeof ep.toolTraces[1]?.errorSummary === 'string' && ep.toolTraces[1]!.errorSummary.length > 0)
  } finally {
    rec.dispose()
    t.cleanup(store)
  }
})

test('ESC3 listPrivateCaptureCandidates 输出严格脱敏预览且零私有泄漏', () => {
  const t = makeTmp('prts-esc-3-')
  const store = EpisodeStore.open(t.db('episodes.sqlite'))
  try {
    store.record({
      episodeId: 'ep-priv-raw-1',
      sessionId: 'sess-secret-user',
      taskId: 'task-secret-1',
      domain: 'unbound-work',
      structuralTags: ['multi-step-script', 'BadTag!'],
      privacyTier: 'private',
      modelProfileId: 'sage-a1.5-q4',
      outcomeVerdict: 'partial',
      failureSignatures: ['NONZERO_EXIT'],
      wallMs: 4200,
      promptTokens: 100,
      completionTokens: 50,
      cacheReadTokens: 0,
      costUsd: 0,
      toolCalls: 4,
      toolErrors: 1,
      reworkCount: 1,
      injectedAssetIds: [],
      toolTraces: [
        { seq: 1, toolName: 'pwsh', ok: false, errorCode: 'NONZERO_EXIT', errorSummary: 'exit code 1', durationMs: 200 },
        { seq: 2, toolName: 'edit', ok: true, durationMs: 50 },
      ],
      transcriptRef: 'C:\\Users\\Doctor\\secret.md',
    })
    const candidates = listPrivateCaptureCandidates({ source: store, target: store })
    assert.equal(candidates.length, 1)
    const c = candidates[0]!
    assert.equal(c.rawEpisodeId, 'ep-priv-raw-1')
    assert.equal(c.alreadyCaptured, false)
    assert.deepEqual(c.structuralTags, ['multi-step-script'])
    assert.ok(!JSON.stringify(c).includes('Doctor'))
    assert.ok(!JSON.stringify(c).includes('secret.md'))
  } finally {
    t.cleanup(store)
  }
})
