/**
 * env 数值解析守卫的自证与不变式（G1/G2/G3 + a—d）。
 *
 * ## 为什么需要「守卫的自证」
 *
 * `scanned ⊆ registry` 在零匹配时**恒真**（空集是任何集合的子集）。扫描器正则一旦
 * 腐化（写法变了、函数改了名），这条断言会永远绿——而本仓已有两次「清单在场仍没
 * 拦住」的前科（`docs/TODO.md` §G2 ① 的 `PRTS_CLOCK_STALE_HOURS`、`:237` 的
 * `PRTS_CLOCK_SILENT_LIMIT`）。所以先证明守卫能红，再看它是不是绿：
 *
 * - **G1** 合成 fixture：`envNum('PRTS_SYNTHETIC_UNREGISTERED', 1)` 必须被扫出并判违规。
 * - **G2** 真实基线：对 `src/` 整体扫描，调用点数 ≥ 9（实测值）+ 三个锚点名字仍在。
 *   复现命令：`grep -c "envNum(" src/runtime/start.ts` → 9。
 *   （原始基数是 14。`PRTS_CLOCK_STALE_HOURS` 迁进 `resolveClockStaleMs` 后 13；
 *   2026-11 的四条「0 有意义」（`PRTS_CLOCK_MIN_GAP_MS` / `PRTS_CLOCK_DAILY_CAP` /
 *   `PRTS_CONSOLIDATE_RULES_MAX` / `PRTS_CONSOLIDATE_FACTS_MAX`）迁进各自的专用解析
 *   函数后降到 9。每一次下降都是迁移的结果而非腐化，门槛随实测下移；防「只扫到
 *   一两个就绿」靠三个固定锚点，而不是靠一个越迁越假的数字。）
 * - **G3** 去项副本：从登记表副本里删掉一个**真的被扫到**的名字（不写死），判定必须报红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ENV_NUMERIC_REGISTRY,
  MANUAL_NUMERIC_ENV,
  findGhostEntries,
  findManualListViolations,
  findViolations,
  scanEnvNumCalls,
  type EnvNumericRegistration,
} from '../../src/runtime/env-registry.ts'
import { parseDailyCap, parseMinGapMs, parseSilentLimit, resolveClockStaleMs } from '../../src/runtime/wake-clock.ts'
import { parseFactsLimit, parseRulesMaxTurns } from '../../src/runtime/memory-scheduler.ts'
import { resolveProgressHintMs, resolveTurnTimeoutMs } from '../../src/cli/chat.ts'
import { resolveEmbedGpuLayers } from '../../src/memory/embedding.ts'
import { resolveBackendHeartbeatIntervalMs } from '../../src/runtime/model-probe.ts'

const SRC = join(import.meta.dirname, '..', '..', 'src')

/** 把 `src/` 下所有 .ts 拼成一段文本——扫描函数吃文本，不碰文件系统。 */
function loadSrcText(): string {
  const files = (readdirSync(SRC, { recursive: true }) as string[])
    .filter((f) => typeof f === 'string' && f.endsWith('.ts'))
  return files.map((f) => readFileSync(join(SRC, f), 'utf8')).join('\n')
}

const SRC_TEXT = loadSrcText()

/** 调用点总数（含重复名字）——「扫描器还活着」的指标。 */
const CALL_SITES = scanEnvNumCalls(SRC_TEXT)
/** 去重后的名字集合——「P1 ⊆ 登记表」的对象。 */
const P1_NAMES = [...new Set(CALL_SITES.map((c) => c.name))]

test('G1: 合成 fixture 能红——扫描器识别陌生名字，判定函数对它报违规', () => {
  const synthetic = "const t = envNum( 'PRTS_SYNTHETIC_UNREGISTERED', 1 )"
  const hits = scanEnvNumCalls(synthetic)
  assert.deepEqual(hits.map((h) => h.name), ['PRTS_SYNTHETIC_UNREGISTERED'],
    '扫描器没认出双引号/空格变体写法——正则已腐化')

  const violations = findViolations(hits.map((h) => h.name), ENV_NUMERIC_REGISTRY)
  assert.equal(violations.length, 1, '未登记的合成名字必须判红（否则守卫恒真）')
  assert.match(violations[0]!, /PRTS_SYNTHETIC_UNREGISTERED/)
})

test('G2: 真实基线非空——src/ 下 envNum 调用点数 ≥ 8，且关键名字仍在', () => {
  // 门槛从 13 降到 9 的原因：四条「0 有意义」的 env 已迁进专用解析函数
  // （`parseMinGapMs` / `parseDailyCap` / `parseRulesMaxTurns` / `parseFactsLimit`，
  // start.ts 里不再是 envNum 调用点），P1 少四个调用点是迁移的结果，不是扫描器腐化。
  // 9 → 8（2026-11-14）：`PRTS_CLOCK_FACT_MIN_IMPORTANCE` 迁进 `resolveFactMinImportance`，
  // 让 `/clock` 显示与时钟判定共用同一个阈值解析。
  // 所以门槛按实测基线定，另加固定锚点防「只扫到一两个就绿」。
  assert.ok(CALL_SITES.length >= 8,
    `envNum 调用点只扫到 ${CALL_SITES.length} 个（实测基线 8）。`
    + '扫描器可能腐化或写法已变，需人工复核：grep -c "envNum(" src/runtime/start.ts')
  const scanned = new Set(P1_NAMES)
  for (const anchor of ['PRTS_CLOCK_INTERVAL_MS', 'PRTS_CONSOLIDATE_TIMEOUT_MS', 'PRTS_RERANK_TIMEOUT_MS']) {
    assert.ok(scanned.has(anchor), `扫描器漏掉了锚点 ${anchor}——正则已腐化`)
  }
})

test('G3: 去项副本能红——删掉一个已扫到的名字后判定报红', () => {
  // 不写死名字：被删的必须是**真的被扫到**的那个，否则删掉一个不在 P1 里的条目
  // 本来就是绿，证明不了比较逻辑在工作（那正是零匹配恒真的变体）。
  const target = P1_NAMES[0]
  assert.ok(target !== undefined, 'P1 集合为空——G2 早就该红了')
  const pruned: EnvNumericRegistration[] =
    ENV_NUMERIC_REGISTRY.filter((e) => e.name !== target)
  assert.equal(pruned.length, ENV_NUMERIC_REGISTRY.length - 1, '副本没删掉目标条目')

  const violations = findViolations(P1_NAMES, pruned)
  assert.equal(violations.length, 1, '比较逻辑没工作——去项副本仍然全绿')
  assert.ok(violations[0]!.includes(target), `违规消息没点名 ${target}：${violations[0]}`)
})

test('a) P1 集合 ⊆ 登记表：每个 envNum 调用点都已登记，缺则点名', () => {
  const violations = findViolations(P1_NAMES, ENV_NUMERIC_REGISTRY)
  assert.deepEqual(violations, [], violations.join('\n'))
  // 另一个方向：登记表里标成 envNum 的条目，必须真的被扫到（防止手写一条骗过 ⊆）。
  const scanned = new Set(P1_NAMES)
  for (const entry of ENV_NUMERIC_REGISTRY) {
    if (entry.source !== 'envNum') continue
    assert.ok(scanned.has(entry.name), `${entry.name} 登记为 envNum，但扫描不到——分类写错了`)
  }
})

test('b) 无幽灵条目：登记表里每个名字在 src/ 中真实存在', () => {
  const ghosts = findGhostEntries(ENV_NUMERIC_REGISTRY, SRC_TEXT)
  assert.deepEqual(ghosts, [], ghosts.join('\n'))
})

test('c) MANUAL_NUMERIC_ENV 每项在表且非幽灵，理由字段非空', () => {
  const violations = findManualListViolations(MANUAL_NUMERIC_ENV, ENV_NUMERIC_REGISTRY)
  assert.deepEqual(violations, [], violations.join('\n'))

  for (const name of MANUAL_NUMERIC_ENV) {
    assert.ok(SRC_TEXT.includes(name), `${name} 在 src/ 里搜不到——幽灵名单项`)
  }
  for (const entry of ENV_NUMERIC_REGISTRY) {
    assert.ok(entry.reason.trim().length > 0, `${entry.name} 的 zero 分类没给理由`)
    assert.ok(['means-off', 'invalid', 'undetermined'].includes(entry.zero),
      `${entry.name} 的 zero 分类不在允许集合内：${entry.zero}`)
  }
})

test('d) 每个 zero=means-off 的条目都有解析函数，且真接受 0', () => {
  const offEntries = ENV_NUMERIC_REGISTRY.filter((e) => e.zero === 'means-off')
  assert.ok(offEntries.length >= 2, 'means-off 条目一个都没有——分类可能被改坏了')

  for (const entry of offEntries) {
    assert.ok(entry.resolver !== undefined,
      `${entry.name} 声明 0 有意义，却没有 resolver 指路——d 项断不了它`)
  }

  // 逐条钉住「真接受 0」，而不是靠注释自称。
  const saved = {
    progress: process.env.PRTS_TURN_PROGRESS_MS,
  }
  try {
    process.env.PRTS_TURN_PROGRESS_MS = '0'
    assert.equal(resolveProgressHintMs(), 0, 'PRTS_TURN_PROGRESS_MS=0 必须是「关掉提示」而不是回落 20s')
  } finally {
    if (saved.progress === undefined) delete process.env.PRTS_TURN_PROGRESS_MS
    else process.env.PRTS_TURN_PROGRESS_MS = saved.progress
  }

  assert.equal(parseSilentLimit('0'), 0, 'PRTS_CLOCK_SILENT_LIMIT=0 必须是「关掉闸门」而不是回落 2')
  assert.equal(resolveClockStaleMs('0'), 0,
    'PRTS_CLOCK_STALE_HOURS=0 必须原样返回 0（由消费端显式跳过），不能回落默认 2h')
  // §L L1—L4：四条 2026-11 迁入专用解析函数，同样必须原样接受 0。
  assert.equal(parseMinGapMs('0'), 0,
    'PRTS_CLOCK_MIN_GAP_MS=0 必须是「不节流」而不是回落 30 分钟')
  assert.equal(parseDailyCap('0'), 0,
    'PRTS_CLOCK_DAILY_CAP=0 必须是「今天不开口」而不是回落 8')
  assert.equal(parseRulesMaxTurns('0'), 0,
    'PRTS_CONSOLIDATE_RULES_MAX=0 必须是「关掉规则巩固这一路」而不是回落 500')
  assert.equal(parseFactsLimit('0'), 0,
    'PRTS_CONSOLIDATE_FACTS_MAX=0 必须是「关掉事实抽取这一路」而不是回落 20')
  // 2026-11-14：`PRTS_EMBED_GPU_LAYERS=0` = 嵌入只用 CPU，是默认值而不是非法值。
  assert.equal(resolveEmbedGpuLayers('0'), 0,
    'PRTS_EMBED_GPU_LAYERS=0 必须原样接受（只用 CPU），不能回落成占显卡')
  // 2026-12-06：`PRTS_BACKEND_HEARTBEAT_MS=0` = 关闭运行期独立心跳。
  assert.equal(resolveBackendHeartbeatIntervalMs('0'), 0,
    'PRTS_BACKEND_HEARTBEAT_MS=0 必须是「关闭心跳」而不是回落默认 15s')
  // 反例对照：zero=invalid 的解析函数必须拒绝 0（回落默认），否则分类撒谎。
  const savedTimeout = process.env.PRTS_TURN_TIMEOUT_MS
  try {
    process.env.PRTS_TURN_TIMEOUT_MS = '0'
    assert.equal(resolveTurnTimeoutMs(), 120_000, 'PRTS_TURN_TIMEOUT_MS=0 必须回落默认 120s')
  } finally {
    if (savedTimeout === undefined) delete process.env.PRTS_TURN_TIMEOUT_MS
    else process.env.PRTS_TURN_TIMEOUT_MS = savedTimeout
  }
})

test('登记表名字唯一，且 undetermined 必须写明为何还判不了', () => {
  const names = ENV_NUMERIC_REGISTRY.map((e) => e.name)
  assert.equal(new Set(names).size, names.length, '登记表有重复条目')

  for (const entry of ENV_NUMERIC_REGISTRY) {
    if (entry.zero !== 'undetermined') continue
    assert.match(entry.reason, /docs\/TODO\.md|待/,
      `${entry.name} 判 undetermined 却没写依据——「判不了」也要留痕`)
  }
})
