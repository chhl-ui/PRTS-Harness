/**
 * RSI 升级三件套 CLI 端到端集成单测（零外网）：
 * CLI1 capture-private (dry-run / 写隔离目录 / 受保护路径拦截)
 * CLI2 diagnose --llm --backend deepseek 缺 --allow-paid 硬拒（exit 2）
 * CLI3 capture-private → diagnose --llm --propose → MetaAssetGraph 哈希链 + 混合召回闭环
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { evolveCommand } from '../../src/cli/evolve.ts'
import { EpisodeStore } from '../../src/runtime/episode-recorder.ts'
import { MetaAssetGraph } from '../../src/skills/meta-graph.ts'
import { makeTmp } from '../support/tmp.ts'

async function runCliJson(args: string[]): Promise<{ code: number; stdout: string; json?: any }> {
  const lines: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')) }
  console.error = () => {}
  try {
    const code = await evolveCommand(args)
    const stdout = lines.join('\n').trim()
    let json: any
    if (stdout.startsWith('{')) {
      try { json = JSON.parse(stdout) } catch { /* non-json */ }
    }
    return { code, stdout, json }
  } finally {
    console.log = origLog
    console.error = origErr
  }
}

test('CLI1 capture-private 支持 dry-run、写隔离目录并拦截受保护输出路径', async () => {
  const t = makeTmp('prts-cli-cap-')
  const srcRoot = join(t.dir, 'src')
  const dstRoot = join(t.dir, 'dst')
  mkdirSync(srcRoot, { recursive: true })
  mkdirSync(dstRoot, { recursive: true })
  const src = EpisodeStore.open(join(srcRoot, 'episodes.sqlite'))
  try {
    const e1 = src.record({
      episodeId: 'ep-priv-fail',
      sessionId: 'sess-secret-1',
      taskId: 'task-secret-1',
      domain: 'task',
      structuralTags: ['structured-json'],
      privacyTier: 'private',
      modelProfileId: 'deepseek-chat',
      outcomeVerdict: 'fail',
      failureSignatures: ['PWSH_EXIT_NONZERO'],
      wallMs: 22_000,
      promptTokens: 1200,
      completionTokens: 200,
      cacheReadTokens: 600,
      costUsd: 0.001,
      toolCalls: 5,
      toolErrors: 2,
      reworkCount: 2,
      injectedAssetIds: [],
      toolTraces: [
        { seq: 1, toolName: 'write', ok: true, durationMs: 20 },
        { seq: 2, toolName: 'pwsh', ok: false, errorCode: 'PWSH_EXIT_NONZERO', durationMs: 300 },
      ],
      transcriptRef: 'C:/prts-data/sessions/secret.jsonl',
      createdAtMs: 1000,
    })
    src.record({
      episodeId: 'ep-priv-pass',
      sessionId: 'sess-secret-1',
      taskId: 'task-secret-1',
      domain: 'task',
      structuralTags: ['structured-json', 'cross-check'],
      privacyTier: 'private',
      supersedesEpisodeId: e1.episodeId,
      modelProfileId: 'deepseek-chat',
      outcomeVerdict: 'pass',
      failureSignatures: [],
      wallMs: 9_000,
      promptTokens: 900,
      completionTokens: 150,
      cacheReadTokens: 700,
      costUsd: 0.0005,
      toolCalls: 2,
      toolErrors: 0,
      reworkCount: 0,
      injectedAssetIds: [],
      toolTraces: [
        { seq: 1, toolName: 'write', ok: true, durationMs: 18 },
        { seq: 2, toolName: 'read', ok: true, durationMs: 12 },
      ],
      transcriptRef: 'C:/prts-data/sessions/secret.jsonl',
      createdAtMs: 2000,
    })
  } finally {
    src.close()
  }

  // dry-run
  const dry = await runCliJson(['capture-private', '--data-root', srcRoot, '--out-data-root', dstRoot, '--dry-run', '--json'])
  assert.equal(dry.code, 0)
  assert.equal(dry.json?.selectedCount, 2)
  assert.equal(dry.json?.writtenCount, 0)

  // 正式写入隔离目录
  const real = await runCliJson(['capture-private', '--data-root', srcRoot, '--out-data-root', dstRoot, '--domain', 'owner-captured', '--json'])
  assert.equal(real.code, 0)
  assert.equal(real.json?.writtenCount, 2)
  assert.equal(real.json?.repairChainCount, 1)

  // 拒绝把 --out-data-root 指向受保护生产目录
  await assert.rejects(
    () => evolveCommand(['capture-private', '--data-root', srcRoot, '--out-data-root', 'C:\\prts-data\\leak']),
    /protected path/,
  )

  t.cleanup()
})

test('CLI2 diagnose --llm --backend deepseek 缺少 --allow-paid 时以 exit 2 拒绝', async () => {
  const t = makeTmp('prts-cli-paid-')
  const root = join(t.dir, 'root')
  mkdirSync(root, { recursive: true })
  const res = await runCliJson(['diagnose', '--data-root', root, '--llm', '--backend', 'deepseek', '--json'])
  assert.equal(res.code, 2)
  t.cleanup()
})

test('CLI3 三件套端到端闭环：capture-private → diagnose --llm --propose → 哈希链与混合召回', async () => {
  const t = makeTmp('prts-cli-e2e-')
  const srcRoot = join(t.dir, 'src')
  const rsiRoot = join(t.dir, 'rsi')
  mkdirSync(srcRoot, { recursive: true })
  mkdirSync(rsiRoot, { recursive: true })

  const src = EpisodeStore.open(join(srcRoot, 'episodes.sqlite'))
  try {
    const f = src.record({
      episodeId: 'ep-real-1',
      sessionId: 'sess-real',
      taskId: 'task-real',
      domain: 'task',
      structuralTags: ['structured-json'],
      privacyTier: 'private',
      modelProfileId: 'deepseek-chat',
      outcomeVerdict: 'fail',
      failureSignatures: ['YAML_SYNTAX_ERROR'],
      wallMs: 18_000,
      promptTokens: 1000,
      completionTokens: 200,
      cacheReadTokens: 400,
      costUsd: 0.001,
      toolCalls: 4,
      toolErrors: 1,
      reworkCount: 1,
      injectedAssetIds: [],
      toolTraces: [
        { seq: 1, toolName: 'write', ok: true, durationMs: 20 },
        { seq: 2, toolName: 'pwsh', ok: false, errorCode: 'YAML_SYNTAX_ERROR', durationMs: 300 },
      ],
      transcriptRef: 'session:sess-real',
      createdAtMs: 1000,
    })
    src.record({
      episodeId: 'ep-real-2',
      sessionId: 'sess-real',
      taskId: 'task-real',
      domain: 'task',
      structuralTags: ['structured-json'],
      privacyTier: 'private',
      supersedesEpisodeId: f.episodeId,
      modelProfileId: 'deepseek-chat',
      outcomeVerdict: 'pass',
      failureSignatures: [],
      wallMs: 8_000,
      promptTokens: 800,
      completionTokens: 150,
      cacheReadTokens: 500,
      costUsd: 0.0006,
      toolCalls: 2,
      toolErrors: 0,
      reworkCount: 0,
      injectedAssetIds: [],
      toolTraces: [
        { seq: 1, toolName: 'write', ok: true, durationMs: 20 },
        { seq: 2, toolName: 'read', ok: true, durationMs: 10 },
      ],
      transcriptRef: 'session:sess-real',
      createdAtMs: 2000,
    })
  } finally {
    src.close()
  }

  // Step 1: 脱敏采收到 rsiRoot
  const cap = await runCliJson(['capture-private', '--data-root', srcRoot, '--out-data-root', rsiRoot, '--domain', 'owner-captured', '--json'])
  assert.equal(cap.code, 0)
  const capFailId: string = cap.json.captured[0].episodeId
  const capPassId: string = cap.json.captured[1].episodeId

  // 起本地 mock OpenAI 端点
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      const body = JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify([{
              kind: 'methodology',
              title: 'YAML配置写入前先校验缩进与语法',
              summary: '写入或修改 YAML 配置文件后立即回读并核对缩进与键值格式，避免触发语法解析失败',
              structuralTags: ['yaml-config', 'config-validation'],
              sourceDomains: ['owner-captured'],
              steps: ['按标准两空格缩进生成 YAML 配置', '写入后立即回读检查缩进与引号闭合'],
              antipatterns: ['未检查缩进直接提交 YAML 交付物'],
              sourceRefs: [capFailId, capPassId],
              rationale: '修复链显示去除 YAML 语法错误后工具错误归零',
            }]),
          },
        }],
        usage: { prompt_tokens: 720, completion_tokens: 165, prompt_cache_hit_tokens: 100 },
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  try {
    // Step 2: diagnose --llm --propose
    const diag = await runCliJson([
      'diagnose',
      '--data-root', rsiRoot,
      '--llm',
      '--backend', 'local',
      '--base-url', `http://127.0.0.1:${port}/v1`,
      '--model', 'mock-reflector',
      '--propose',
      '--json',
    ])
    assert.equal(diag.code, 0)
    assert.equal(diag.json?.llm?.llmCalled, true)
    assert.equal(diag.json?.llm?.contrastPairsAnalyzed, 1)
    assert.equal(diag.json?.llm?.proposals?.length, 1)
    assert.equal(diag.json?.proposedAssetIds?.length, 1)

    // Step 3: 验证 MetaAssetGraph 哈希链完好 + 混合词法召回能跨标签命中
    const graph = MetaAssetGraph.open(join(rsiRoot, 'meta-assets.sqlite'))
    try {
      assert.equal(graph.verifyChain().ok, true)
      const asset = graph.get(diag.json.proposedAssetIds[0])
      assert.ok(asset !== undefined)
      assert.equal(asset.phase, 'candidate')
      assert.equal(asset.tier, 'soft')
      const hits = graph.searchByStructure([], {
        queryText: '请帮我核对这个 YAML 配置文件的缩进与语法格式',
        phases: ['candidate'],
      })
      assert.equal(hits.length, 1)
      assert.equal(hits[0]?.asset.id, asset.id)
    } finally {
      graph.close()
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    t.cleanup()
  }
})
