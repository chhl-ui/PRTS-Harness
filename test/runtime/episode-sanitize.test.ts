/**
 * RSI Slice 2 · 私有修复链脱敏采收单测（先红后绿）：
 * ES1 白名单投影与匿名化、ES2 修复链筛选与 supersedesEpisodeId 映射、
 * ES3 dry-run 与幂等写入、ES4 运行时 structuralTags 自动提取。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  attachEpisodeRecorder,
  EpisodeStore,
  type EpisodeRecordInput,
} from '../../src/runtime/episode-recorder.ts'
import {
  captureSanitizedPrivateEpisodes,
  sanitizePrivateEpisode,
} from '../../src/runtime/episode-sanitize.ts'
import { makeTmp } from '../support/tmp.ts'

function mkPrivate(over: Partial<EpisodeRecordInput> = {}): EpisodeRecordInput {
  return {
    sessionId: 'sess-secret-doctor-001',
    taskId: 'task-secret-optical-design-99',
    domain: 'task',
    structuralTags: ['structured-json', 'bad tag with C:\\secret\\path', 'UPPER_BAD', 'cross-check'],
    privacyTier: 'private',
    modelProfileId: 'deepseek-chat',
    outcomeVerdict: 'fail',
    failureSignatures: ['FS_STALE_VERSION', 'free text secret password=123', 'TIMEOUT_OR_UNSETTLED'],
    wallMs: 12340,
    promptTokens: 2000,
    completionTokens: 400,
    cacheReadTokens: 1500,
    costUsd: 0.0021,
    toolCalls: 4,
    toolErrors: 1,
    reworkCount: 1,
    injectedAssetIds: ['ast-1'],
    toolTraces: [
      { seq: 1, toolName: 'read', ok: true, durationMs: 30 },
      { seq: 2, toolName: 'pwsh', ok: false, errorCode: 'FS_STALE_VERSION', durationMs: 400 },
      { seq: 3, toolName: 'write', ok: true, durationMs: 25 },
      { seq: 4, toolName: 'pwsh', ok: false, errorCode: 'not an error code secret', durationMs: 120 },
    ],
    transcriptRef: 'C:/prts-data/sessions/secret-doctor/session.v4.jsonl',
    ...over,
  }
}

test('ES1 sanitizePrivateEpisode 严格白名单投影、确定性匿名化且零私有正文泄漏', () => {
  const t = makeTmp('prts-ep-san-1-')
  const store = EpisodeStore.open(t.db('src.sqlite'))
  try {
    const raw = store.record(mkPrivate({ episodeId: 'ep-priv-1' }))
    const san = sanitizePrivateEpisode(raw, { domain: 'owner-captured' })
    assert.equal(san.privacyTier, 'synthetic')
    assert.equal(san.domain, 'owner-captured')
    assert.equal(san.transcriptRef, 'sanitized:structural-only')
    assert.match(san.episodeId!, /^ep-san-[0-9a-f]{16}$/)
    assert.match(san.sessionId, /^san-sess-[0-9a-f]{12}$/)
    assert.match(san.taskId!, /^san-task-[0-9a-f]{12}$/)

    // 确定性：同一输入重复脱敏得同一匿名 ID
    const san2 = sanitizePrivateEpisode(raw, { domain: 'owner-captured' })
    assert.equal(san2.episodeId, san.episodeId)
    assert.equal(san2.sessionId, san.sessionId)
    assert.equal(san2.taskId, san.taskId)

    // 白名单过滤非规范标签与自由文本失败签名
    assert.deepEqual(san.structuralTags, ['structured-json', 'cross-check'])
    assert.deepEqual(san.failureSignatures, ['FS_STALE_VERSION', 'TIMEOUT_OR_UNSETTLED'])
    assert.equal(san.toolTraces.length, 4)
    assert.equal(san.toolTraces[1]?.errorCode, 'FS_STALE_VERSION')
    assert.equal(san.toolTraces[3]?.errorCode, undefined, '非大写错误码不得保留')

    // 序列化后不得包含任何原始敏感串
    const serialized = JSON.stringify(san)
    for (const leaked of ['secret', 'doctor', 'optical', 'password', 'session.v4.jsonl', 'ep-priv-1', 'task-secret']) {
      assert.equal(serialized.includes(leaked), false, `脱敏记录不应包含 ${leaked}`)
    }

    // 拒绝封印 Pool C 域名与非法域名
    assert.throws(() => sanitizePrivateEpisode(raw, { domain: 'pool-c-research' }), /Pool C|sealed/i)
    assert.throws(() => sanitizePrivateEpisode(raw, { domain: 'Bad Domain!' }), /domain/i)
  } finally {
    t.cleanup(store)
  }
})

test('ES2 captureSanitizedPrivateEpisodes 默认仅采收终态修复链并保持 supersedesEpisodeId 映射', () => {
  const t = makeTmp('prts-ep-san-2-')
  const src = EpisodeStore.open(t.db('src.sqlite'))
  const dst = EpisodeStore.open(t.db('dst.sqlite'))
  try {
    // 链 A：reject(fail) → fix → accept(pass)（应被采收）
    const a1 = src.record(mkPrivate({ episodeId: 'ep-a1', taskId: 'task-A', outcomeVerdict: 'fail', createdAtMs: 1000 }))
    const a2 = src.record(mkPrivate({
      episodeId: 'ep-a2',
      taskId: 'task-A',
      outcomeVerdict: 'pass',
      supersedesEpisodeId: a1.episodeId,
      toolErrors: 0,
      failureSignatures: [],
      createdAtMs: 2000,
    }))
    // 孤立单次 pass（无修复链，默认不采收）
    src.record(mkPrivate({ episodeId: 'ep-solo', taskId: 'task-solo', outcomeVerdict: 'pass', createdAtMs: 3000 }))
    // 未收敛 partial 链（头结点仍是 partial，不采收）
    const p1 = src.record(mkPrivate({ episodeId: 'ep-p1', taskId: 'task-P', outcomeVerdict: 'fail', createdAtMs: 4000 }))
    src.record(mkPrivate({ episodeId: 'ep-p2', taskId: 'task-P', outcomeVerdict: 'partial', supersedesEpisodeId: p1.episodeId, createdAtMs: 5000 }))
    // 已有 benchmark（非 private，跳过）
    src.record(mkPrivate({ episodeId: 'ep-bench', taskId: 'task-B', privacyTier: 'benchmark', outcomeVerdict: 'pass', createdAtMs: 6000 }))

    // dry-run 不写入 dst
    const preview = captureSanitizedPrivateEpisodes({
      source: src,
      target: dst,
      dryRun: true,
    })
    assert.equal(preview.selectedCount, 2)
    assert.equal(preview.repairChainCount, 1)
    assert.equal(preview.writtenCount, 0)
    assert.equal(dst.count(), 0)

    // 正式采收
    const res = captureSanitizedPrivateEpisodes({
      source: src,
      target: dst,
      domain: 'owner-captured',
      dryRun: false,
    })
    assert.equal(res.selectedCount, 2)
    assert.equal(res.writtenCount, 2)
    assert.equal(res.skippedExisting, 0)
    assert.equal(dst.count(), 2)

    const saved = dst.list({ limit: 10 })
    const savedPass = saved.find((e) => e.outcomeVerdict === 'pass')
    const savedFail = saved.find((e) => e.outcomeVerdict === 'fail')
    assert.ok(savedPass !== undefined && savedFail !== undefined)
    assert.equal(savedPass.supersedesEpisodeId, savedFail.episodeId, '脱敏后必须保持 fail → pass 因果链')
    assert.equal(savedPass.taskId, savedFail.taskId, '同任务匿名 taskId 必须一致')
    assert.equal(savedPass.privacyTier, 'synthetic')

    // 幂等重跑：0 新增
    const res2 = captureSanitizedPrivateEpisodes({ source: src, target: dst, domain: 'owner-captured' })
    assert.equal(res2.writtenCount, 0)
    assert.equal(res2.skippedExisting, 2)
    assert.equal(dst.count(), 2)

    // 源库保持完全未改
    assert.equal(src.get(a1.episodeId)?.privacyTier, 'private')
    assert.equal(src.get(a2.episodeId)?.privacyTier, 'private')

    // allTerminal=true 时额外采收所有终态（ep-solo 与 fail 终态 ep-p1，但仍跳过 partial ep-p2）
    const resAll = captureSanitizedPrivateEpisodes({
      source: src,
      target: dst,
      onlyRepairChains: false,
      allTerminal: true,
      domain: 'owner-captured',
    })
    assert.equal(resAll.selectedCount, 4)
    assert.equal(resAll.writtenCount, 2)
    assert.equal(dst.count(), 4)
    assert.equal(resAll.captured.some((e) => e.outcomeVerdict === 'partial'), false)
  } finally {
    t.cleanup(src, dst)
  }
})

test('ES4 attachEpisodeRecorder 自动提取去领域化 structuralTags 且不写入任务原文', () => {
  const t = makeTmp('prts-ep-san-4-')
  const store = EpisodeStore.open(t.db('episodes.sqlite'))
  const ev = new Map<string, (...a: unknown[]) => void>()
  const rec = attachEpisodeRecorder({
    ctx: { on: () => () => {} },
    events: { on: (name, fn) => { ev.set(name, fn); return () => {} } },
    store,
    modelProfileId: 'deepseek-chat',
    taskForSession: () => ({ id: 'task-99', title: '核对 JSON 账单并输出报告（机密客户张三）', phase: 'done' }),
  })
  try {
    const agent = { agent: { session: { id: 'sess-tags' } } }
    ev.get('agent/inbox/claimed')!(agent)
    ev.get('agent/turn-stopping')!(agent)
    const ep = store.list()[0]
    assert.ok(ep !== undefined)
    assert.ok(ep.structuralTags.includes('structured-json'))
    assert.ok(ep.structuralTags.includes('cross-check'))
    assert.ok(ep.structuralTags.includes('report-generation'))
    assert.equal(JSON.stringify(ep.structuralTags).includes('张三'), false, '绝不混入中文任务原文')
  } finally {
    rec.dispose()
    t.cleanup(store)
  }
})
