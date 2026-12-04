/**
 * 巩固后端的启动自检（`probeConsolidateBackend`）。
 *
 * ## 为什么需要（2026-11-14 联调实测）
 *
 * `PRTS_CONSOLIDATE_BACKEND` 留空时走默认 Ollama 后端，探活打
 * `127.0.0.1:11434/api/version`。Ollama 没起时**没有任何输出**：`mem_turns` 照常增长、
 * `consolidateRules` 照常跑（`cursor_turn_rowid` 跟上），只有 `fact_cursor_turn_rowid`
 * 停在旧位置——事实抽取被 `modelSkips++` 静默跳过。现象是「对话一切正常，但记忆永远
 * 不会变成事实」，只能靠手查水位线才发现（本轮就是这么漏的）。
 *
 * 判据：启动时探一次后端可达性，不可达就打一行**可操作**的警告——点名 backend、URL、
 * 后果（事实抽取静默跳过）、修复方式（改 `PRTS_CONSOLIDATE_BACKEND=openai` 指向本地端点）。
 * 探活本身绝不能抛错拖慢/拖垮启动。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  probeConsolidateBackend,
  resolveConsolidateOpenAiTarget,
  resolveSummaryOpenAiTarget,
} from '../../src/runtime/memory-scheduler.ts'

const failingFetch = (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
const okFetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch

test('CP1 默认（ollama）+ 不可达：给出一行可操作警告', async () => {
  const r = await probeConsolidateBackend({ env: {}, fetchImpl: failingFetch })
  assert.equal(r.backend, 'ollama')
  assert.equal(r.ok, false)
  assert.match(r.url, /11434/, `默认 ollama 应探 11434：${r.url}`)
  assert.ok(r.warning !== null, '不可达却没给警告——又回到静默跳过')
  assert.match(r.warning, /事实抽取/, `警告没说清后果：${r.warning}`)
  assert.match(r.warning, /静默|跳过/, `警告没说清是静默跳过：${r.warning}`)
  assert.match(r.warning, /PRTS_CONSOLIDATE_BACKEND/, `警告没给修复方式：${r.warning}`)
})

test('CP2 openai + 可达：ok 且无警告，探到 /models', async () => {
  const r = await probeConsolidateBackend({
    env: { PRTS_CONSOLIDATE_BACKEND: 'openai', PRTS_CONSOLIDATE_BASE: 'http://127.0.0.1:8080/v1' },
    fetchImpl: okFetch,
  })
  assert.equal(r.backend, 'openai')
  assert.equal(r.ok, true)
  assert.match(r.url, /8080\/v1\/models$/, `openai 后端应探 ${r.url}`)
  assert.equal(r.warning, null)
})

test('CP3 openai + 不可达：警告点名该 URL', async () => {
  const r = await probeConsolidateBackend({
    env: { PRTS_CONSOLIDATE_BACKEND: 'openai', PRTS_CONSOLIDATE_BASE: 'http://127.0.0.1:9/v1' },
    fetchImpl: failingFetch,
  })
  assert.equal(r.ok, false)
  assert.match(r.warning ?? '', /127\.0\.0\.1:9/, `警告没点名实际探的地址：${r.warning}`)
})

test('CP4 探活不抛：fetch 抛错时函数本身不 reject（自检不能拖垮启动）', async () => {
  await assert.doesNotReject(async () => probeConsolidateBackend({ env: {}, fetchImpl: failingFetch }))
})

test('CP5 超大 timeoutMs 不被压成 1ms（溢出会把自检变成必然失败）', async () => {
  // setTimeout 超过 2^31-1 会被 Node 压成 1 ms。若 timeoutMs=3e9 未 clamp，
  // 下面这个 80 ms 的 fetch 会被当成超时——启动时每天都误报「后端不可达」。
  const slowOk = (async () => {
    await new Promise((r) => setTimeout(r, 80))
    return new Response('{}', { status: 200 })
  }) as unknown as typeof fetch
  const r = await probeConsolidateBackend({ env: {}, fetchImpl: slowOk, timeoutMs: 3_000_000_000 })
  assert.equal(r.ok, true, '80ms 的 fetch 被当成超时了——timeoutMs 溢出成了 1ms')
})

test('CP6 openai 后端默认指向 18080 (llama-sage-q4)，跟随本地 DEEPSEEK_BASE_URL，且自动迁移残留的退役 strata 模型名', async () => {
  // 1) 未设 PRTS_CONSOLIDATE_BASE、主对话走云端时，openai 巩固默认打 18080（不再打已退役的 8080）
  const def = await probeConsolidateBackend({
    env: { PRTS_CONSOLIDATE_BACKEND: 'openai', PRTS_CONSOLIDATE_MODEL: 'qwen3.8-flash-next-iq3_xxs' },
    fetchImpl: okFetch,
  })
  assert.equal(def.url, 'http://127.0.0.1:18080/v1/models')

  const target1 = resolveConsolidateOpenAiTarget({
    PRTS_CONSOLIDATE_BACKEND: 'openai',
    PRTS_CONSOLIDATE_MODEL: 'qwen3.8-flash-next-iq3_xxs',
  })
  assert.equal(target1.baseUrl, 'http://127.0.0.1:18080/v1')
  assert.equal(target1.model, 'qwen4-35b-a3b')
  assert.equal(target1.migratedFromStrata, true)

  // 2) 主对话切到本地预设（如 llama-sage-q8 @ 18080），巩固自动跟随 PRTS_LLM_MODEL
  const target2 = resolveConsolidateOpenAiTarget({
    DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080',
    PRTS_LLM_MODEL: 'sage-a1.5-q8',
    PRTS_CONSOLIDATE_BACKEND: 'openai',
    PRTS_CONSOLIDATE_MODEL: 'qwen3.8-flash-next-iq3_xxs',
  })
  assert.equal(target2.baseUrl, 'http://127.0.0.1:18080/v1')
  assert.equal(target2.model, 'sage-a1.5-q8')
  assert.equal(target2.migratedFromStrata, true)

  // 3) 若显式配了 8080 端口，则保留 qwen3.8-flash-next-iq3_xxs 不强行迁移
  const legacyExplicit = resolveConsolidateOpenAiTarget({
    PRTS_CONSOLIDATE_BACKEND: 'openai',
    PRTS_CONSOLIDATE_BASE: 'http://127.0.0.1:8080/v1',
    PRTS_CONSOLIDATE_MODEL: 'qwen3.8-flash-next-iq3_xxs',
  })
  assert.equal(legacyExplicit.baseUrl, 'http://127.0.0.1:8080/v1')
  assert.equal(legacyExplicit.model, 'qwen3.8-flash-next-iq3_xxs')
  assert.equal(legacyExplicit.migratedFromStrata, false)
})

test('CP7 摘要生成器 resolveSummaryOpenAiTarget 跟随本地预设并默认 18080 + qwen4-35b-a3b', () => {
  assert.deepEqual(resolveSummaryOpenAiTarget({}), {
    baseUrl: 'http://127.0.0.1:18080/v1',
    model: 'qwen4-35b-a3b',
  })
  assert.deepEqual(
    resolveSummaryOpenAiTarget({
      DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080/',
      PRTS_LLM_MODEL: 'sage-a1.5-q8',
    }),
    {
      baseUrl: 'http://127.0.0.1:18080/v1',
      model: 'sage-a1.5-q8',
    },
  )
  assert.deepEqual(
    resolveSummaryOpenAiTarget({
      PRTS_SUMMARY_BASE: 'http://127.0.0.1:9090/v1/',
      PRTS_SUMMARY_MODEL: 'custom-summary',
    }),
    {
      baseUrl: 'http://127.0.0.1:9090/v1',
      model: 'custom-summary',
    },
  )
})
