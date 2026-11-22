/**
 * 压缩预算不变量：`reservedCompletionTokens` 必须先给消息与 headroom 让出位置。
 *
 * 背景（2026-11-13 实测，`scripts/verify-v1-08.mjs` 注释记了同一条）：
 * `dsh-llm-deepseek` 的 `maxTokens` 默认 **256000**
 * （`node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js:40`，`:450` 取
 * `config.maxTokens ?? 256e3`），它会进每个请求 envelope 成为
 * `reservedCompletionTokens`；`dsh-compaction-basic/lib/index.js:128-131` 要求
 *
 *   messageBudget  = contextWindow − reservedCompletionTokens  > 0
 *   pressureBudget = messageBudget − headroomTokens(65536)     > 0
 *
 * 任一 ≤0 抛 `TargetPressureConfigError`，而错误被 `:843` 的 catch 吞掉、只 warn
 * 一次（logger 不进 stdout），最终表现就是「压缩永远不发生」。
 *
 * 本地 Strata 预设窗口 `262144`：`262144 − 256000 = 6144`，减掉 headroom 后是
 * **−59392**。也就是说 `config/prts.yml` 不显式配 `maxTokens` 时，一旦切到本地
 * 后端，上下文压缩就是死的——这不是验收脚手架的问题，是产品路径的问题。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { headroomForWindow, resolveCompactionBudget } from '../../src/runtime/compaction-budget.ts'
import { MODEL_PROFILES } from '../../src/runtime/model-profile.ts'

const PRTS_YML = fileURLToPath(new URL('../../config/prts.yml', import.meta.url))

/** 适配器默认（`dsh-llm-deepseek/lib/index.js:40`）；未声明时就是它生效。 */
const ADAPTER_DEFAULT_MAX_TOKENS = 256000

/** 取 `- id: llm-deepseek` 到下一个顶层 `- id:` 之间的配置文本。 */
function llmSection(): string {
  const lines = readFileSync(PRTS_YML, 'utf8').split('\n')
  const start = lines.findIndex((l) => l.trim() === '- id: llm-deepseek')
  assert.notEqual(start, -1, 'config/prts.yml 应有 llm-deepseek 插件段')
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((l) => /^- id: /.test(l))
  return (end === -1 ? rest : rest.slice(0, end)).join('\n')
}

/** 生效的 `maxTokens`：配置里写死了就取它，没写就是适配器默认 256000。 */
function effectiveMaxTokens(): number {
  const m = /^\s*maxTokens:\s*(\d+)\s*$/m.exec(llmSection())
  return m === null ? ADAPTER_DEFAULT_MAX_TOKENS : Number(m[1])
}

test('C1 产品配置必须显式声明 maxTokens——缺省 256000 会吃光小窗口的消息预算', () => {
  assert.ok(
    /^\s*maxTokens:\s*\d+\s*$/m.test(llmSection()),
    'config/prts.yml 的 llm-deepseek 未声明 maxTokens：适配器默认 256000 让本地 256K 窗口的 messageBudget 只剩 6144',
  )
})

test('C2 每个模型预设的压缩预算都必须为正且占窗口至少一半——否则压缩静默不触发或频繁触发', () => {
  const maxTokens = effectiveMaxTokens()
  assert.ok(Number.isSafeInteger(maxTokens) && maxTokens > 0, `maxTokens 必须是正整数，实测 ${maxTokens}`)
  const budget = resolveCompactionBudget({})
  for (const p of MODEL_PROFILES) {
    const headroom = headroomForWindow(p.contextWindow, budget)
    const messageBudget = p.contextWindow - maxTokens
    const pressureBudget = messageBudget - headroom
    assert.ok(
      pressureBudget > 0,
      `${p.id}（窗口 ${p.contextWindow}）：${p.contextWindow} − ${maxTokens} − ${headroom} = ${pressureBudget} ≤ 0，压缩不会触发`,
    )
    assert.ok(
      pressureBudget / p.contextWindow >= 0.5,
      `${p.id}（窗口 ${p.contextWindow}）：压力预算占比 ${(pressureBudget / p.contextWindow * 100).toFixed(1)}% < 50%`,
    )
  }
})

test('C3 maxTokens 不能把单次输出挤没——至少留 4096 token 的回复空间', () => {
  const maxTokens = effectiveMaxTokens()
  assert.ok(maxTokens >= 4096, `maxTokens = ${maxTokens} 过小，长报告会被截断`)
})
