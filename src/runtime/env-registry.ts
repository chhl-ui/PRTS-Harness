/**
 * `PRTS_*` 数值环境变量的登记表 + 静态守卫（纯函数，无副作用）。
 *
 * ## 为什么是代码而不是文档
 *
 * `docs/TODO.md` §G2 ①（:199-200）记着 `PRTS_CLOCK_STALE_HOURS=0` 被 `envNum`
 * 静默吃掉（要求 `>0`，传 0 回落默认 2h，已实测）；:237 又记 `PRTS_CLOCK_SILENT_LIMIT`
 * 是「第二个同类坑」。**判据写在文档里两次在场，一次也没拦住**——文档不是守卫，
 * 能红才算守卫。所以这里把「扫描」与「判定」拆成纯函数，让测试能喂合成输入，
 * 证明它真的会红（`test/runtime/env-zero-registry.test.ts` 的 G1/G2/G3）。
 *
 * ## 可静态识别的三种形态
 *
 * - **P1 `envNum(...)` 调用点**：正则可扫（`scanEnvNumCalls`）。`start.ts:944` 的
 *   `envNum` 语义务必记住——`Number.isFinite(raw) && raw > 0`，**0 与非法值一样
 *   回落默认**，所以走 `envNum` 的 env 天生表达不出「关闭」。
 * - **P2 `MANUAL_NUMERIC_ENV`**：手写解析点，正则无法安全识别（同一个 env 名可能在
 *   别处只做字符串比较，盲目扫 `Number(process.env.X)` 会误伤），由人登记。
 * - **P3 专用解析函数**：P2 的子类——把单个 env 从 `envNum` 里搬进一个具名解析函数
 *   （`parseSilentLimit` / `resolveTurnTimeoutMs` / `resolveProgressHintMs`）。
 *   条目用 `resolver` 字段给出符号位置，使 `zero === 'means-off'` 的条目能被
 *   d 项断言逐一钉住（断言解析函数真的返回 0），而不是靠注释自称。
 *
 * ## 盲区（不假装全覆盖）
 *
 * 不经 `envNum`、又不在 `MANUAL_NUMERIC_ENV` 里的数值读取点**扫不到**。
 * 首版靠一次性人工清点 `src/` 下 80 处 `process.env.PRTS_*`（11 个文件）挑出
 * 手写数值解析点登记，之后靠 code review。已知的典型漏法：
 *
 * - `const raw = process.env.PRTS_X` 之后隔了若干行才 `Number(raw)`；
 * - 经通用 helper 中转（`readEnvNumber('PRTS_X')`），名字是参数不是字面量；
 * - 名字动态拼出（模板串 / 数组遍历）。
 *
 * 扫描器本身是词法级的，注释或字符串里出现同样形状（`envNum(<PRTS 名字>, 1)`）也会被算作调用点
 * ——**假红而不是假绿**，方向是安全的那一侧。
 */

/** `0` 在解析点上的语义。分类必给理由（`reason` 不许为空）。 */
export type ZeroSemantics =
  /** 0 是合法值：显式关闭这路数据源 / 这个提示。 */
  | 'means-off'
  /** 0 非法：解析函数回落默认值（当前 `envNum` 的行为，也是本仓两次踩坑的根）。 */
  | 'invalid'
  /** 0 的语义已定但当前表达不出来（已知缺陷，等专用解析函数落地）。 */
  | 'undetermined'

/** 解析点的形态。`manual` 覆盖 P2 与 P3（P3 再带 `resolver`）。 */
export type RegistrationSource = 'envNum' | 'manual'

export interface EnvNumericRegistration {
  /** 完整环境变量名，如 `PRTS_CLOCK_STALE_HOURS`。 */
  name: string
  source: RegistrationSource
  zero: ZeroSemantics
  /** 为什么是这一分类。不许为空——空理由等于没登记。 */
  reason: string
  /** P3：专用解析函数的 `文件:符号` 位置（人工核对与 d 项断言用）。 */
  resolver?: string
}

/**
 * 环境变量数值解析登记表。
 *
 * 不变式（由 `test/runtime/env-zero-registry.test.ts` 强制）：
 * 1. `src/` 里每个 `envNum(<PRTS 名字>, ...)` 的 PRTS 名字都在这张表里；
 * 2. 表里每个名字在 `src/` 里真实存在（无幽灵条目）；
 * 3. `MANUAL_NUMERIC_ENV` 的每一项都在这张表里且 `source === 'manual'`；
 * 4. 每个 `zero === 'means-off'` 的条目都有 `resolver`，且有一条断言证明它接受 0。
 */
export const ENV_NUMERIC_REGISTRY: readonly EnvNumericRegistration[] = [
  // ——— P1：envNum 调用点（start.ts） ———
  {
    name: 'PRTS_RERANK_TIMEOUT_MS',
    source: 'envNum',
    zero: 'invalid',
    reason: '单次 rerank 的超时预算；0 会让每次重排都立即超时。要关掉重排应不配 embedder，而不是把预算调成 0。',
  },
  {
    name: 'PRTS_EMOTION_PEAK_WINDOW_MS',
    source: 'envNum',
    zero: 'invalid',
    reason: '情绪峰值采样的回看窗口（E，2026-11-14）。0 会让窗口塌成空 → 峰值恒为 undefined → 静默退回「已衰减的瞬时余温」，而那正是实测中 importance 只到 0.542、够不到 0.6 门槛的那条死路；要关掉峰值语义就改代码，不要把窗口调成 0 让机制假装还在。',
  },
  {
    name: 'PRTS_CONSOLIDATE_TIMEOUT_MS',
    source: 'envNum',
    zero: 'invalid',
    reason: '一次巩固回合的墙钟预算；0 会让巩固永远超时失败，比不配更坏的静默失败。',
  },
  {
    name: 'PRTS_EMBED_MAX',
    source: 'envNum',
    zero: 'invalid',
    reason: '每轮补向量的条数上限；0 会让向量路空转（看着开着、实际一条不补），要么不配 PRTS_EMBED 要么给正数。',
  },
  {
    name: 'PRTS_EMBED_GPU_LAYERS',
    source: 'manual',
    zero: 'means-off',
    reason: '嵌入模型放到显卡上的层数。0 是合法默认值（只用 CPU，bge-m3 约 20ms/条）：'
      + 'Windows/WDDM 下 Strata 已占约 15 GiB 时，Ollama 仍报「14.4 GiB free」，再把 bge-m3 整个放上卡就是显存超额分配。'
      + '另接受 `auto`（不带 options，交给 Ollama 自行决定，只能在确认卡上没有别的模型时用）；非法值按 0，解析在 `resolveEmbedGpuLayers`。',
    resolver: 'src/memory/embedding.ts:resolveEmbedGpuLayers',
  },
  {
    name: 'PRTS_CONSOLIDATE_IDLE_MS',
    source: 'envNum',
    zero: 'invalid',
    reason: '调度器空闲多久后跑一轮巩固；0 没有「立即且永远」这种语义，回落默认。',
  },
  {
    name: 'PRTS_CLOCK_STALE_HOURS',
    source: 'manual',
    zero: 'means-off',
    reason: '0 的语义是「关闭停滞任务这路数据源」。专用解析函数已落地（resolveClockStaleMs），0 原样返回、由消费端显式跳过——不交给 `nowMs - updatedAt < 0` 那个恒为 false 的比较去「算」，否则每个 blocked/verifying 任务都会被判成停滞。',
    resolver: 'src/runtime/wake-clock.ts:resolveClockStaleMs',
  },
  {
    name: 'PRTS_CLOCK_FACT_IDLE_DAYS',
    source: 'envNum',
    zero: 'invalid',
    reason: '「惦记着的事」的闲置天数门槛；0 会让所有事实都算闲置，那不是关闭而是放大这条数据源。',
  },
  {
    name: 'PRTS_CLOCK_FACT_MIN_IMPORTANCE',
    source: 'manual',
    zero: 'invalid',
    reason: '进入候选的最低重要度；0 等于「什么都算重要」，与「关闭」相反，故不接受 0。2026-11-14 迁进专用解析函数 `resolveFactMinImportance`——原因是 `/clock` 要显示与时钟判定**同一个阈值**，两处各读一遍 env 会出现「显示 0.60、实际按 0.50 判」的分叉。',
    resolver: 'src/memory/store.ts:resolveFactMinImportance',
  },
  {
    name: 'PRTS_MISS_AFTER_HOURS',
    source: 'envNum',
    zero: 'invalid',
    reason: '「长时间未见」情感事件的时间门槛；0 会让每次 tick 都判成长时间未见。',
  },
  {
    name: 'PRTS_CLOCK_INTERVAL_MS',
    source: 'envNum',
    zero: 'invalid',
    reason: '时钟 tick 周期；0 会让 setInterval 变成忙循环。要停时钟用 PRTS_CLOCK=off。',
  },

  // ——— P2/P3：手写解析点（正则扫不到，人工登记） ———
  {
    name: 'PRTS_TURN_TIMEOUT_MS',
    source: 'manual',
    zero: 'invalid',
    reason: '回合墙钟预算。0 会让每个回合都判「没收敛」——比不配更危险的静默失败，故回落默认 120s。',
    resolver: 'src/cli/chat.ts:resolveTurnTimeoutMs',
  },
  {
    name: 'PRTS_TURN_PROGRESS_MS',
    source: 'manual',
    zero: 'means-off',
    reason: '回合内「还在等」提示的阈值。0 表示显式关掉这行提示——只少一行字，与超时配 0 的后果不同级，所以 0 是合法值。',
    resolver: 'src/cli/chat.ts:resolveProgressHintMs',
  },
  {
    name: 'PRTS_TURN_CONVERGE_BEFORE_MS',
    source: 'manual',
    zero: 'means-off',
    reason: '回合临近硬超时前的强制收口引导窗口（毫秒）。0 表示显式关掉超时前 steer 提醒，默认按总超时 25% 钳在 15–45s（<30s 回合自动关闭）。',
    resolver: 'src/runtime/agent-turn.ts:resolveTurnConvergeBeforeMs',
  },
  {
    name: 'PRTS_CLOCK_SILENT_LIMIT',
    source: 'manual',
    zero: 'means-off',
    reason: '应答闸门阈值。0 表示显式关掉闸门；走 envNum 会让「关掉」被回落成「按默认开」——博士以为关了其实没关，这就是第二个同类坑。',
    resolver: 'src/runtime/wake-clock.ts:parseSilentLimit',
  },

  // ——— 2026-11 迁移：四条「0 有意义」从 envNum 搬进专用解析函数（docs/TODO.md §L L1—L4） ———
  {
    name: 'PRTS_CLOCK_MIN_GAP_MS',
    source: 'manual',
    zero: 'means-off',
    reason: '0 的语义是「不节流」：`parseMinGapMs` 原样返回 0，消费端 `at - lastFiredAtMs < 0` 恒 false，天然不挡。此前走 envNum 时 0 被静默回落成 30 分钟——`wake-clock-live.test.ts:48` 正是传 \'0\' 想表达「不节流」，实际拿到默认，只手动 tick 一次所以绿。start.ts 已改走解析函数，故从 P1 迁到此处。',
    resolver: 'src/runtime/wake-clock.ts:parseMinGapMs',
  },
  {
    name: 'PRTS_CLOCK_DAILY_CAP',
    source: 'manual',
    zero: 'means-off',
    reason: '0 的语义是「今天不开口」：`parseDailyCap` 原样返回 0，消费端 `dayCount >= dailyCap` 对 0 恒 true，每次 tick 被挡下并计入 skipped。此前走 envNum 时 0 被静默回落成 8——配了「今天闭嘴」实际按默认开口。',
    resolver: 'src/runtime/wake-clock.ts:parseDailyCap',
  },
  {
    name: 'PRTS_CONSOLIDATE_RULES_MAX',
    source: 'manual',
    zero: 'means-off',
    reason: '0 的语义是「关掉规则巩固这一路」：`parseRulesMaxTurns` 原样返回 0，`runOnce` 在 0 时整段跳过 consolidateRules——不传 0（0 预算会返回 stopped=\'budget\'，末尾排 500ms 下一轮，关掉一路变成每 500ms 空转）。此前走 envNum 时 0 被回落成 500。',
    resolver: 'src/runtime/memory-scheduler.ts:parseRulesMaxTurns',
  },
  {
    name: 'PRTS_CONSOLIDATE_FACTS_MAX',
    source: 'manual',
    zero: 'means-off',
    reason: '0 的语义是「关掉事实抽取这一路」：`parseFactsLimit` 原样返回 0，`runOnce` 在 0 时连 generator 都不调用（探活也是一次 HTTP），也不记 modelSkips——「关闭」不是「模型缺席」。此前走 envNum 时 0 被回落成 20。',
    resolver: 'src/runtime/memory-scheduler.ts:parseFactsLimit',
  },

  // ——— 2026-11-14：压缩预算与 dsh-compaction-basic 同源（compaction-budget.ts） ———
  {
    name: 'PRTS_COMPACT_MAX_TOKENS',
    source: 'manual',
    zero: 'invalid',
    reason: '压缩预算里的单次输出预留（对应 DSH 的 reservedCompletionTokens）。0 会让窗口全部让给消息、生成阶段贴着窗口边缘溢出，与压缩的目的相反，故不接受 0。必须与 config/prts.yml 的 llm-deepseek.maxTokens 同值，由 test/runtime/compaction-budget.test.ts 的源文件守卫钉住。',
    resolver: 'src/runtime/compaction-budget.ts:resolveCompactionBudget',
  },
  {
    name: 'PRTS_COMPACT_HEADROOM_TOKENS',
    source: 'manual',
    zero: 'invalid',
    reason: '压缩余量的**显式固定值**（覆盖按比例算的结果）。0 等于「不留缓冲」，token 估算偏差会让请求贴到窗口边缘，故不接受 0。默认不用它——默认是 `窗口 × 1/16`（1M 窗口下正好 65,536，与上游默认一致；131072 档 8,192，把压力预算从 37.5% 拉回 81%）。',
    resolver: 'src/runtime/compaction-budget.ts:resolveCompactionBudget',
  },
  {
    name: 'PRTS_COMPACT_HEADROOM_RATIO',
    source: 'manual',
    zero: 'invalid',
    reason: '压缩余量占窗口的比例（默认 1/16 = 6.25%）。0 会让余量归零、生成阶段贴着窗口边缘，故不接受；≥1 会把窗口全吃掉，也不接受。与 config/prts.yml 的 `headroomTokens: DSH_CONTEXT_WINDOW / 16` 同源，改这里必须同步改配置。',
    resolver: 'src/runtime/compaction-budget.ts:resolveCompactionBudget',
  },
  {
    name: 'PRTS_GPU_BACKGROUND_SLOTS',
    source: 'manual',
    zero: 'invalid',
    reason: '本机后台 GPU 并发槽位数。0 不是「关闭后台」的合法语义——会让后台资源准入永久排队或静默失败；关闭互斥应用 PRTS_GPU_MUTEX=off。默认 1 保持旧硬互斥，正整数最大钳到本机已实测上限 2。',
    resolver: 'src/runtime/gpu-mutex.ts:resolveLocalGpuBackgroundSlots',
  },
  // 2026-12-06：运行期模型后端独立心跳（`resolveBackendHeartbeatIntervalMs` / `resolveBackendHeartbeatFailureThreshold`）。
  {
    name: 'PRTS_BACKEND_HEARTBEAT_MS',
    source: 'manual',
    zero: 'means-off',
    reason: '本地模型后端运行期独立心跳周期（ms）；0 或 off 表示显式关闭周期心跳，不创建后台定时器。',
    resolver: 'src/runtime/model-probe.ts:resolveBackendHeartbeatIntervalMs',
  },
  {
    name: 'PRTS_BACKEND_HEARTBEAT_FAILURES',
    source: 'manual',
    zero: 'invalid',
    reason: '运行期心跳连续失败多少次才判 up→down（防长预填抖动误报，默认 2）；0 无意义，回落默认 2。',
    resolver: 'src/runtime/model-probe.ts:resolveBackendHeartbeatFailureThreshold',
  },
]

/**
 * 手写数值解析点名单（P2/P3）。
 *
 * 注意它与 P1 是**互斥**的：一个名字若已经被 `envNum` 扫描到，就不该再出现在这里
 * ——「为何不走 envNum」的理由会自相矛盾。`PRTS_CLOCK_STALE_HOURS` 已从 P1 迁到
 * P3（`resolveClockStaleMs` 落地后不再是 start.ts 的 envNum 调用点），故在此列。
 */
export const MANUAL_NUMERIC_ENV: readonly string[] = [
  'PRTS_TURN_TIMEOUT_MS',
  'PRTS_TURN_PROGRESS_MS',
  'PRTS_TURN_CONVERGE_BEFORE_MS',
  'PRTS_CLOCK_SILENT_LIMIT',
  'PRTS_CLOCK_STALE_HOURS',
  // 0 被 envNum 静默吃掉的四条（docs/TODO.md §L L1—L4）：解析函数已落地，
  // 名字不再出现在 envNum 调用点，故与 P1 不再冲突。
  'PRTS_CLOCK_MIN_GAP_MS',
  'PRTS_CLOCK_DAILY_CAP',
  'PRTS_CONSOLIDATE_RULES_MAX',
  'PRTS_CONSOLIDATE_FACTS_MAX',
  // 2026-11-14：/clock 与时钟判定共用同一个阈值解析（`resolveFactMinImportance`）。
  'PRTS_CLOCK_FACT_MIN_IMPORTANCE',
  // 2026-11-14：嵌入默认只用 CPU（`resolveEmbedGpuLayers`），0 = 不上显卡，是合法值。
  'PRTS_EMBED_GPU_LAYERS',
  // 2026-11-14：压缩预算与 dsh-compaction-basic 同源（`resolveCompactionBudget`）。
  'PRTS_COMPACT_MAX_TOKENS',
  'PRTS_COMPACT_HEADROOM_TOKENS',
  'PRTS_COMPACT_HEADROOM_RATIO',
  // 2026-11-28：本机后台 GPU 槽位显式化（`resolveLocalGpuBackgroundSlots`）。
  'PRTS_GPU_BACKGROUND_SLOTS',
  // 2026-12-06：运行期模型后端独立心跳。
  'PRTS_BACKEND_HEARTBEAT_MS',
  'PRTS_BACKEND_HEARTBEAT_FAILURES',
]

/** 一次 `envNum('PRTS_...', ...)` 调用点的字面量命中。 */
export interface EnvNumCall {
  name: string
  /** 命中位置在传入文本中的下标（便于定位与去重统计）。 */
  index: number
}

/**
 * 扫描源码文本里的 `envNum('PRTS_...', ...)` 调用点。
 *
 * 纯函数：同一段文本永远得到同一组命中，不碰进程状态、不读文件。
 * 返回**逐个调用点**（同一 env 调两次就是两条）——因为「集合 ⊆ 登记表」看的是
 * 去重后的名字，而「扫描器还活着」看的是调用点总数。两种计数语义混用会让门槛值
 * 失去意义，所以这里保留每次命中，由调用方自行 `new Set`。
 *
 * 调用点总数的实测基线（`grep -c "envNum(" src/runtime/start.ts`）：
 * 13 → **9**（2026-11 四条「0 有意义」的 env 迁进专用解析函数后少了 4 处）→ **8**
 * （2026-11-14 `PRTS_CLOCK_FACT_MIN_IMPORTANCE` 迁进 `resolveFactMinImportance`）。
 * 门槛是实测基线而不是目标：它随迁移下移，防腐化靠固定的锚点名字
 * （`PRTS_CLOCK_INTERVAL_MS` / `PRTS_CONSOLIDATE_TIMEOUT_MS` / `PRTS_RERANK_TIMEOUT_MS`
 * 仍在扫描结果里），而不是靠一个越迁越假的数字。
 *
 * 词法级扫描：注释 / 字符串里写着同样形状也会命中。假红而非假绿，方向安全。
 */
export function scanEnvNumCalls(sourceText: string): EnvNumCall[] {
  const out: EnvNumCall[] = []
  const re = /\benvNum\(\s*(['"])(PRTS_[A-Z0-9_]+)\1/g
  for (let m = re.exec(sourceText); m !== null; m = re.exec(sourceText)) {
    out.push({ name: m[2] as string, index: m.index })
  }
  return out
}

/**
 * 判定：扫描到的名字里，哪些没有登记。
 *
 * 返回值是**违规消息列表**（空数组 = 通过）。名字去重，保持首次出现顺序，
 * 消息里点名，便于红的时候直接看到该补哪一行。
 */
export function findViolations(
  names: readonly string[],
  registry: readonly EnvNumericRegistration[],
): string[] {
  const known = new Set(registry.map((e) => e.name))
  const seen = new Set<string>()
  const violations: string[] = []
  for (const name of names) {
    if (seen.has(name)) continue
    seen.add(name)
    if (!known.has(name)) {
      violations.push(
        `未登记：${name}（每个数值解析点都必须在本表登记 zero 语义与理由；envNum 要求 >0，0 会被静默吃掉）`,
      )
    }
  }
  return violations
}

/**
 * 判定：登记表里哪些名字在源码中**找不到**（幽灵条目）。
 *
 * 反向守卫——表里留着一个已删掉的名字，会让「已登记」变成一句空话。
 */
export function findGhostEntries(
  registry: readonly EnvNumericRegistration[],
  sourceText: string,
): string[] {
  return registry
    .filter((e) => !sourceText.includes(e.name))
    .map((e) => `幽灵条目：${e.name}（登记表里有，源码里搜不到——改名或已删，需要同步）`)
}

/**
 * 判定：`MANUAL_NUMERIC_ENV` 与登记表是否一致。
 *
 * 三条：名单里每项必须在表里且 `source === 'manual'`；不得重复；不得把已被
 * P1 扫到的名字塞进手写名单（P2 的理由字段会自相矛盾）。
 *
 * 第三条需要扫描结果才能判：传 `scannedNames`（`scanEnvNumCalls(...).map(c => c.name)`）
 * 时，名单项若仍出现在 `envNum(...)` 调用点就报红——「把某个 env 搬进专用解析函数」
 * 只改了解析函数、忘了改 `start.ts` 的接线时，它会在测试里当场红，而不是等到
 * 某次部署发现「配了 0 还是按默认开」。不传则退化为前两条（兼容既有调用）。
 */
export function findManualListViolations(
  manual: readonly string[],
  registry: readonly EnvNumericRegistration[],
  scannedNames?: readonly string[],
): string[] {
  const byName = new Map(registry.map((e) => [e.name, e]))
  const scanned = scannedNames === undefined ? undefined : new Set(scannedNames)
  const violations: string[] = []
  const seen = new Set<string>()
  for (const name of manual) {
    if (seen.has(name)) {
      violations.push(`名单重复：${name}`)
      continue
    }
    seen.add(name)
    const entry = byName.get(name)
    if (entry === undefined) {
      violations.push(`名单项未登记：${name}（MANUAL_NUMERIC_ENV 的每项都必须进登记表）`)
      continue
    }
    if (entry.source !== 'manual') {
      violations.push(
        `名单项分类冲突：${name} 在表里登记为 source='${entry.source}'，不该出现在 MANUAL_NUMERIC_ENV（P1 已扫到的名字再进手写名单会让「为何不走 envNum」的理由自相矛盾）`,
      )
      continue
    }
    if (scanned?.has(name) === true) {
      violations.push(
        `名单项仍在 envNum 调用点：${name} 已登记为手写解析点，但 src/ 里还有 envNum('${name}', ...)——接线没迁完，专用解析函数收不到 0`,
      )
    }
  }
  return violations
}
