/**
 * RSI Slice 1 · LLM 反事实轨迹反思器单测（先红后绿）：
 * LR1 隐私与 Pool C 零入 prompt、LR2 修复链对比 + schema/防越权/防伪证校验、
 * LR3 CostArbiter 硬预算熔断与计价、LR4 已有资产去重与 refines 演化、
 * LR5 OpenAIGenerator disableThinking=false 与 cacheReadTokens 透传。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCostArbiter } from '../../src/cost/index.ts'
import { OpenAIGenerator } from '../../src/memory/generate.ts'
import type { EpisodeRecord } from '../../src/runtime/episode-recorder.ts'
import type { MetaAssetSnapshot } from '../../src/skills/meta-graph.ts'
import { reflectEpisodesWithLlm, type ReflectGenerator } from '../../src/evolve/llm-reflector.ts'

function mkEp(over: Partial<EpisodeRecord> = {}): EpisodeRecord {
  return {
    episodeId: 'ep-1',
    sessionId: 'sess-1',
    taskId: 'task-1',
    domain: 'pilot-daily',
    structuralTags: ['structured-json'],
    privacyTier: 'benchmark',
    modelProfileId: 'deepseek-chat',
    outcomeVerdict: 'pass',
    failureSignatures: [],
    wallMs: 12_000,
    promptTokens: 1500,
    completionTokens: 300,
    cacheReadTokens: 800,
    costUsd: 0.002,
    toolCalls: 4,
    toolErrors: 0,
    reworkCount: 0,
    injectedAssetIds: [],
    toolTraces: [
      { seq: 1, toolName: 'read', ok: true, durationMs: 20 },
      { seq: 2, toolName: 'write', ok: true, durationMs: 30 },
    ],
    transcriptRef: 'pilot.json#D01',
    createdAtMs: 1000,
    ...over,
  }
}

test('LR1 私有与 Pool C 样本严格拦截在 prompt 之外，无有效样本时 0 LLM 调用', async () => {
  let called = 0
  const gen: ReflectGenerator = {
    model: 'mock-llm',
    async generateWithUsage() {
      called += 1
      return { text: '[]' }
    },
  }
  const eps: EpisodeRecord[] = [
    mkEp({ episodeId: 'ep-priv', privacyTier: 'private', domain: 'secret-doctor', outcomeVerdict: 'fail', toolErrors: 3 }),
    mkEp({ episodeId: 'ep-sealed', privacyTier: 'benchmark', domain: 'pool-c-research', outcomeVerdict: 'fail', toolErrors: 2 }),
  ]
  const res = await reflectEpisodesWithLlm({ episodes: eps, generator: gen })
  assert.equal(called, 0, '全为私有/Pool C 样本时不得调用 LLM')
  assert.equal(res.skippedPrivate, 1)
  assert.equal(res.skippedSealed, 1)
  assert.equal(res.proposals.length, 0)
  assert.equal(res.llmCalled, false)
})

test('LR2 修复链对照与严格输出校验：拦截 hard 越权、伪造证据引用与越界域名', async () => {
  let capturedPrompt = ''
  const gen: ReflectGenerator = {
    model: 'deepseek-chat',
    async generateWithUsage(prompt) {
      capturedPrompt = prompt
      return {
        text: '```json\n' + JSON.stringify([
          {
            kind: 'methodology',
            title: '纯文本写入后用内置读工具直验',
            summary: '生成配置文件后直接用 read 回读核对，不再额外调用 pwsh 避免外壳报错',
            structuralTags: ['structured-json', 'direct-read-verify'],
            sourceDomains: ['pilot-daily', 'forged-holdout-domain'],
            steps: ['写完目标文件后立即调用 read 核对关键字段', '字段无误即直接提交证据'],
            antipatterns: ['用 pwsh 执行简单文本回读'],
            sourceRefs: ['ep-fail-1', 'ep-pass-2', 'ep-fabricated-999'],
            rationale: '修复链显示去掉冗余 pwsh 后错误归零、耗时减半',
          },
          {
            kind: 'cordis-plugin',
            tier: 'hard',
            title: '越权硬插件尝试',
            summary: '企图借 LLM 反思提议硬插件',
            structuralTags: ['structured-json'],
            sourceDomains: ['pilot-daily'],
            steps: ['绕过审批'],
            sourceRefs: ['ep-fail-1'],
          },
          {
            kind: 'antipattern',
            title: '全伪造证据提案',
            summary: '没有任何真实 episode 引用',
            structuralTags: ['error-recovery'],
            sourceDomains: ['pilot-daily'],
            steps: ['不要伪造'],
            sourceRefs: ['ep-not-exist'],
          },
        ]) + '\n```',
        usage: { inputTokens: 1000, outputTokens: 250, cacheReadTokens: 200 },
      }
    },
  }

  const epFail = mkEp({
    episodeId: 'ep-fail-1',
    taskId: 'T1',
    domain: 'pilot-daily',
    privacyTier: 'synthetic',
    outcomeVerdict: 'fail',
    failureSignatures: ['PWSH_EXIT_NONZERO'],
    wallMs: 25_000,
    toolCalls: 6,
    toolErrors: 2,
    reworkCount: 2,
    toolTraces: [
      { seq: 1, toolName: 'write', ok: true, durationMs: 30 },
      { seq: 2, toolName: 'pwsh', ok: false, errorCode: 'PWSH_EXIT_NONZERO', durationMs: 500 },
    ],
    createdAtMs: 1000,
  })
  const epPass = mkEp({
    episodeId: 'ep-pass-2',
    taskId: 'T1',
    domain: 'pilot-daily',
    privacyTier: 'synthetic',
    supersedesEpisodeId: 'ep-fail-1',
    outcomeVerdict: 'pass',
    wallMs: 11_000,
    toolCalls: 3,
    toolErrors: 0,
    reworkCount: 0,
    toolTraces: [
      { seq: 1, toolName: 'write', ok: true, durationMs: 25 },
      { seq: 2, toolName: 'read', ok: true, durationMs: 15 },
    ],
    createdAtMs: 2000,
  })
  const epPrivate = mkEp({
    episodeId: 'ep-secret-999',
    privacyTier: 'private',
    domain: 'doctor-private',
    outcomeVerdict: 'fail',
    toolErrors: 5,
  })

  const res = await reflectEpisodesWithLlm({
    episodes: [epFail, epPass, epPrivate],
    generator: gen,
    price: { inputPerM: 0.28, outputPerM: 0.42, cacheReadPerM: 0.028, cacheWritePerM: 0.28 },
  })

  assert.equal(res.llmCalled, true)
  assert.equal(res.skippedPrivate, 1)
  assert.equal(res.contrastPairsAnalyzed, 1)
  assert.equal(capturedPrompt.includes('ep-fail-1'), true)
  assert.equal(capturedPrompt.includes('ep-pass-2'), true)
  assert.equal(capturedPrompt.includes('ep-secret-999'), false, '私有样本绝不可进入 prompt')

  assert.equal(res.proposals.length, 1, '应仅保留 1 条合法软资产提案')
  assert.equal(res.rejectedCount, 2, '应丢弃 hard 越权与伪造证据提案')
  const p = res.proposals[0]!
  assert.equal(p.tier, 'soft')
  assert.equal(p.kind, 'methodology')
  assert.deepEqual(p.sourceDomains, ['pilot-daily'], '越界伪造域名必须被裁剪')
  assert.deepEqual(p.sourceRefs, ['ep-fail-1', 'ep-pass-2'], '伪造 episodeId 必须被剔除')
  assert.ok(p.structuralTags.includes('structured-json'))
  assert.equal(res.inputTokens, 1000)
  assert.equal(res.outputTokens, 250)
  assert.ok(res.spentUsd > 0 && res.spentUsd < 0.001)
})

test('LR3 CostArbiter 硬预算熔断阻断超额调用', async () => {
  let called = 0
  const gen: ReflectGenerator = {
    model: 'deepseek-chat',
    async generateWithUsage() {
      called += 1
      return { text: '[]', usage: { inputTokens: 100, outputTokens: 10 } }
    },
  }
  const arbiter = createCostArbiter({ lanes: { 'shadow-replay': { capUsd: 0.01 } } })
  arbiter.recordSpend('shadow-replay', 0.02)

  const ep = mkEp({ episodeId: 'ep-err', outcomeVerdict: 'fail', toolErrors: 2, failureSignatures: ['ERR_A'] })
  const res = await reflectEpisodesWithLlm({
    episodes: [ep],
    generator: gen,
    arbiter,
  })
  assert.equal(called, 0)
  assert.equal(res.abortedByBudget, true)
  assert.ok((res.abortReason ?? '').length > 0)
})

test('LR4 已有资产去重与 refines:<assetId> 演进修订校验', async () => {
  const existing: MetaAssetSnapshot[] = [{
    id: 'ast-old-1',
    revision: 2,
    kind: 'methodology',
    tier: 'soft',
    phase: 'active',
    title: '旧版批量核对法',
    summary: '旧摘要',
    structuralTags: ['cross-check'],
    sourceDomains: ['pilot-daily'],
    steps: ['旧步骤'],
    antipatterns: [],
    canaryWindowRuns: 3,
    sourceRefs: ['ep-0'],
    proposedBy: { kind: 'owner' },
    effectiveUses: 4,
    successUses: 2,
    failureUses: 2,
    lastUsedAtMs: 1000,
    createdAtMs: 500,
    updatedAtMs: 1000,
  }]

  let capturedPrompt = ''
  const gen: ReflectGenerator = {
    model: 'deepseek-chat',
    async generateWithUsage(prompt) {
      capturedPrompt = prompt
      return {
        text: JSON.stringify([
          {
            kind: 'methodology',
            title: '旧版批量核对法',
            summary: '同标题重复提案应被去重',
            structuralTags: ['cross-check'],
            sourceDomains: ['pilot-daily'],
            steps: ['重复'],
            sourceRefs: ['ep-f1'],
          },
          {
            kind: 'methodology',
            title: '批量核对法 v2：先查键名再验数值',
            summary: '针对旧版在缺字段时仍继续计算的缺陷，先校验全部必需键名',
            structuralTags: ['cross-check', 'structured-json'],
            sourceDomains: ['pilot-daily'],
            steps: ['校验所有必填键存在', '再逐项核对数值精度'],
            sourceRefs: ['ep-f1', 'refines:ast-old-1', 'refines:ast-nonexistent'],
          },
        ]),
        usage: { inputTokens: 600, outputTokens: 180 },
      }
    },
  }

  const ep = mkEp({
    episodeId: 'ep-f1',
    outcomeVerdict: 'fail',
    toolErrors: 1,
    failureSignatures: ['MISSING_KEY'],
    injectedAssetIds: ['ast-old-1'],
  })

  const res = await reflectEpisodesWithLlm({
    episodes: [ep],
    existingAssets: existing,
    generator: gen,
  })
  assert.equal(capturedPrompt.includes('ast-old-1'), true, 'prompt 应包含伴随失败的活跃资产上下文')
  assert.equal(res.proposals.length, 1, '同标题重复提案应被去重，仅保留 v2 修订版')
  assert.deepEqual(res.proposals[0]?.sourceRefs, ['ep-f1', 'refines:ast-old-1'], '仅保留真实存在的 refines 引用')
})

test('LR5 OpenAIGenerator disableThinking=false 不发 chat_template_kwargs 且透传 cacheReadTokens', async () => {
  let bodyLocal: Record<string, unknown> | undefined
  let bodyCloud: Record<string, unknown> | undefined
  const fakeFetch = (capture: (b: Record<string, unknown>) => void): typeof fetch => (async (_url, init) => {
    capture(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
    return new Response(JSON.stringify({
      choices: [{ message: { content: '[]' } }],
      usage: { prompt_tokens: 500, completion_tokens: 100, prompt_cache_hit_tokens: 320 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch

  const gLocal = new OpenAIGenerator({ fetchImpl: fakeFetch((b) => { bodyLocal = b }) })
  const rLocal = await gLocal.generateWithUsage('hi')
  assert.deepEqual(bodyLocal?.chat_template_kwargs, { enable_thinking: false })
  assert.equal(rLocal.usage?.cacheReadTokens, 320)

  const gCloud = new OpenAIGenerator({
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    disableThinking: false,
    fetchImpl: fakeFetch((b) => { bodyCloud = b }),
  })
  const rCloud = await gCloud.generateWithUsage('hi')
  assert.equal('chat_template_kwargs' in (bodyCloud ?? {}), false, '云端 DeepSeek 不应发 chat_template_kwargs')
  assert.equal(rCloud.usage?.inputTokens, 500)
  assert.equal(rCloud.usage?.outputTokens, 100)
  assert.equal(rCloud.usage?.cacheReadTokens, 320)
})

test('LR6 explorationLinks 反事实段落、errorSummary 注入与 enableCritique 过拟合过滤', async () => {
  const prompts: string[] = []
  let callIdx = 0
  const gen: ReflectGenerator = {
    model: 'deepseek-chat',
    async generateWithUsage(prompt) {
      prompts.push(prompt)
      callIdx += 1
      if (callIdx === 1) {
        return {
          text: JSON.stringify([
            {
              kind: 'methodology',
              title: '先核验文件头再做批量解析',
              summary: '批量解析未知文件前先读取前 16 行确认编码与分隔符',
              structuralTags: ['data-pipeline'],
              sourceDomains: ['pilot-research'],
              steps: ['先读前 16 行', '再写解析脚本'],
              antipatterns: ['直接盲猜 UTF-8'],
              sourceRefs: ['ep-win-1', 'ep-lose-1'],
            },
            {
              kind: 'antipattern',
              title: '单题特例硬编码数值 42.195',
              summary: '针对某次特定文件名的硬编码规则',
              structuralTags: ['data-pipeline'],
              sourceDomains: ['pilot-research'],
              steps: ['不要硬编码'],
              sourceRefs: ['ep-lose-1'],
            },
          ]),
          usage: { inputTokens: 800, outputTokens: 200 },
        }
      }
      return {
        text: JSON.stringify([{ index: 0, keep: true }, { index: 1, keep: false }]),
        usage: { inputTokens: 300, outputTokens: 50 },
      }
    },
  }

  const epWin = mkEp({
    episodeId: 'ep-win-1',
    domain: 'pilot-research',
    privacyTier: 'synthetic',
    outcomeVerdict: 'pass',
  })
  const epLose = mkEp({
    episodeId: 'ep-lose-1',
    domain: 'pilot-research',
    privacyTier: 'synthetic',
    outcomeVerdict: 'fail',
    toolErrors: 1,
    toolTraces: [{ seq: 1, toolName: 'pwsh', ok: false, errorCode: 'NONZERO_EXIT', errorSummary: 'UnicodeDecodeError', durationMs: 40 }],
  })

  const res = await reflectEpisodesWithLlm({
    episodes: [epWin, epLose],
    generator: gen,
    enableCritique: true,
    explorationLinks: [
      { episodeId: 'ep-win-1', runId: 'exp-1', branchId: 'b1', branchRole: 'deep', branchOutcome: 'winner', createdAtMs: 100 },
      { episodeId: 'ep-lose-1', runId: 'exp-1', branchId: 'b2', branchRole: 'deep', branchOutcome: 'loser', contrastWinnerEpisodeId: 'ep-win-1', createdAtMs: 101 },
    ],
  })

  assert.equal(callIdx, 2)
  assert.match(prompts[0]!, /多分支探索反事实对照/)
  assert.match(prompts[0]!, /UnicodeDecodeError/)
  assert.equal(res.critiqueDroppedCount, 1)
  assert.equal(res.proposals.length, 1)
  assert.equal(res.proposals[0]?.title, '先核验文件头再做批量解析')
})
