# 无限上下文：纸带、窗口与读写头（设计稿）

> 状态：**草稿，未实现**。本稿把 2026-11-14 四轮讨论（无限上下文定位、记忆评测盘点、流式窗口/图灵机、人脑对照）收成一份可实现的锚。
> 口径：**已核实**附文件/命令；**设计**是尚未实现的提案；**未知**单列。
> 边界：不改产品目标；不碰 GPU；不恢复本机 262144 长跑。

## 一、定义与判据

**无限上下文 = 无界记忆 + 有界窗口。** 窗口是缓存，纸带是事实来源；判据不是 token 容量，而是：

1. 30 天前说过的事实，需要时能在 2 轮内准确取回，并能引用来源。
2. 跨会话能说出未完成任务与下一步（V1-08② 已是这个判据）。
3. 查不到时能说「没有这条记忆」，不编造。
4. 每轮注入有上限，检索 p95 不破 1s（V1-16）。

## 二、现状（已核实）

| 层 | 实现 | 位置 |
|---|---|---|
| 原文 | 会话日志 `session.v4.jsonl`（append-only） | `<dataRoot>/dsh-home/sessions/...` |
| 情景记忆 | `mem_turns`（turn_id / session_id / turn_index / speaker / occurred_at_ms / origin / is_evidence / deleted_at_ms） | `src/memory/schema.ts` |
| 语义记忆 | `mem_facts`（subject/predicate/identity_key/valid_from/valid_to/provenance/confirmation_basis/confidence/revision） | 同上 |
| 实体与共现 | `mem_entities`（mention_count / first_seen_ms / last_seen_ms）+ 无向边 | 同上 |
| 情景摘要 | `mem_summaries` + `mem_fts_summaries`；`putSummary` / `summarizeSession` 生产者；检索有摘要路但 `summaryQuota` 默认 0（关闭） | `src/memory/schema.ts:91`、`store.ts:1241`、`summarize.ts:56` |
| 检索 | FTS5 trigram + 向量 + RRF，`MemoryStore.search` | `src/memory/store.ts` |
| 注入 | `memory-inject` 每轮注入检索结果 | `src/runtime/memory-inject.ts` |
| 模型面工具 | `prts_memory_recall` / `prts_memory_summarize` | `src/runtime/memory-tools.ts` |
| 巩固 | consolidation scheduler（空闲触发）+ 事实抽取 | `src/runtime/start.ts`、`src/memory/` |
| 窗口与压缩 | DSH compaction，余量 = 窗口/16，压力预算 = 窗口 − maxTokens − headroom | `config/prts.yml`、`src/runtime/compaction-budget.ts` |
| 账本 | `tasks` / `task_steps` / `evidence`，事件只追加 | `src/ledger/` |
| 检索基线 | any@8 45.1% / 27.1% / 57.8% / MRR 0.2806（479 题） | `bench/memory-baseline.json`、`docs/memory-eval-inventory-2026-11-14.md` |

漏检分布（已核实）：temporal-reasoning 39.4%、multi-session 29.6%、single-session-preference 3.3%；前两类占全部漏检的 **63.9%**。

## 三、目标模型（图灵机映射）

| 图灵机 | PRTS | 说明 |
|---|---|---|
| 有限状态控制 | 模型 + 守卫 + 账本相位 + 压缩策略 | 规则驱动，非学习 |
| 纸带 | 只追加事件 + 可重建投影（turns/facts/entities/账本） | 事实来源 |
| 读写头 | `MemoryStore.search` 读、`assertFact`/摘要写、`prts_memory_recall` | 显式、可审计 |
| 停机 | 回合边界 / 任务相位 | 已有 |

**设计原则**：窗口里只放缓存与当前任务；任何被移出窗口的内容，必须先落到纸带（事实或原文指针），否则不许移出。

## 四、纸带 schema（设计，未实现）

### 4.1 不新建第二套记忆

沿用 `mem_turns` / `mem_facts` / `mem_entities` / `mem_mentions` / `mem_vectors`；**不引入 MemGPT 式的分页状态机**——PRTS 已有账本与审计，第二套状态机会与它们打架。

### 4.2 缺口与新增（全部是加列，不重建）

**复核纠正**：`mem_summaries` 不是新表——schema、`mem_fts_summaries`、`putSummary`、`summarizeSession` 生产者都已存在（`src/memory/schema.ts:91`、`store.ts:1241`、`summarize.ts:56`），检索里也有摘要路，但 `summaryQuota` 默认 0 = 关闭。P2 的缺口是「默认不开 + 压缩时不写」，不是建表。

| 变更 | 定义 | 用途 |
|---|---|---|
| `mem_facts.pinned` | `INTEGER NOT NULL DEFAULT 0` | pinned 事实不参与衰减/压缩/淘汰 |
| `mem_facts.last_used_at_ms` | `INTEGER` | 检索命中时更新，喂 recency（`reinforceFacts` 已有强化信号，但不落时间） |
| `mem_facts.use_count` | `INTEGER NOT NULL DEFAULT 0` | 使用信号，喂 importance 与「惦记」 |

迁移：SQLite `ALTER TABLE ... ADD COLUMN` 带默认值，不需要重建。

### 4.3 写入规则

1. 只追加：事实纠正写新事件（`superseded_by`），摘要更新写新 `summary_id` 并把旧行 `superseded_by` 指向新行。
2. 投影可重建：任何新列都必须能从事件重放得到，或给默认值（否则备份/迁移会缺列）。
3. turn 只有 owner 能删（`planForget/forget`，进 K4）；模型只能写事实、提议摘要。
4. 摘要不得成为唯一副本：`source_turn_ids` 必须完整，原文删除时摘要进「事实不足」状态而不是静默保留。

## 五、窗口滚动（流式窗口，设计）

### 5.1 预算（沿用现有，不新造）

```
pressureBudget = window − maxTokens − headroom
headroom       = floor(window / 16)        // 262144 → 16384；131072 → 8192
阈值           = 0.8 × pressureBudget      // DSH 默认
```

### 5.2 滚动规则

1. **回合结束**：本回合事实抽取（巩固调度器已有；是否改为每回合触发待评估，成本见 §九）。
2. **压缩后**：对将被遮蔽的 turn 范围做一次事实抽取；抽取失败只记事件，不阻塞压缩（DSH 的压缩是上游行为，PRTS 不能 gate 它）。原文在纸带上，丢失的只是窗口内的措辞。
3. **摘要入纸带**：DSH 压缩生成的摘要不自动进 `mem_summaries`；P2 加一条宿主侧桥：压缩事件/会话日志 → `putSummary(subjectKind='compaction', sourceTurnIds=…)`。检索命中摘要时回表取原文，摘要本身不作为答案来源。
4. **pinned 永不滚出**：pinned 事实与 pinned 摘要每轮注入；其余事实按检索注入。
5. **窗口内不重复抽取**：同一 turn 范围只抽一次，按 `(session_id, turn_index)` 去重。

### 5.3 与 DSH compaction 的关系

不替换 DSH compaction，只在它前后加「抽取 + 摘要索引」。**未知**：DSH 是否把 compaction 暴露为可订阅事件（`compaction/*`）未核实；若不可订阅，退回读会话日志里的 `compaction/summary` 记录做后处理（`scripts/verify-v1-08.mjs` 已有解析先例）。

## 六、读写头接口（设计）

### 6.1 读

`MemoryStore.search` 增加可选参数（默认不改变现有行为）：

| 参数 | 语义 | 对应漏检 |
|---|---|---|
| `temporal?: { fromMs?, toMs?, order? }` | 时间窗/先后 | temporal-reasoning |
| `groupBy?: 'session' \| 'entity'` | **排序后的多样性约束**（每会话/每实体最多 N 条），不是已有的 `sessionLimit` 两阶段粗筛——那个打开后 any@8 从 38.8% 掉到 34.0%，已默认关闭 | multi-session |
| `summaryQuota?: number`（已有，默认 0） | 摘要名额；P2 调默认或按需打开 | 长跨度问题 |

模型面保持 `prts_memory_recall`，不新增工具；默认注入 = pinned + 最近 N 条事实，其余按需。

### 6.2 写

| 操作 | 谁可调用 | 说明 |
|---|---|---|
| `assertFact` | 巩固调度器 / 模型工具（已有） | 现状不变 |
| `pinFact` / `unpinFact` | **owner-only**（设计建议） | 模型可提议（写 `fact.asserted` + `proposed_pin`），不能自钉 |
| `recordFactUse` | 检索层内部 | 命中即更新 `last_used_at_ms` / `use_count` |
| `summarizeSession`（已有） | 模型工具 `prts_memory_summarize` / CLI / P2 宿主桥 | 现有行为允许模型写情景摘要；压缩摘要由宿主桥写，二者用 `subjectKind` 区分 |

**pinned 的权限（设计建议：owner-only）**：pinned 事实每轮注入、绕过检索，是最高信任输入。模型自钉的三个风险：把错误推断钉成永久事实、把工具输出里的注入内容钉进系统提示、无限增长挤占窗口。因此：模型只能提议（事件里带 `proposed_pin`），owner 用 `/memory pin <id>` 批准；设上限（建议 32 条）与 `/memory pinned` 列表；pin/unpin 进哈希链审计。

## 七、门禁（每一步都必须过）

| 门 | 判据 | 命令/来源 |
|---|---|---|
| G1 检索 | 零容差：`verify-memory-regression` 对基线 JSON 按字段比较，`delta < 0` 即失败；样本数变化必须显式 `--update` | `node --disable-warning=ExperimentalWarning scripts/verify-memory-regression.mjs` |
| G2 QA | 50 题分层（6 型），首次建基线，之后不得下降 | 脚本待建（DeepSeek 判分） |
| G3 延迟 | 装配含检索 p95 ≤ 1s | `docs/design-memory-v1.md` V1-16 |
| G4 跨会话 | 新会话说出未完成任务 | V1-08② |
| G5 成本 | 检索零 API；抽取/摘要进 consolidation 账户 | `src/cost/` |

**纪律**：G1 是硬门，任何检索/记忆改动先跑它；下降即回滚，不靠体感。

## 八、落地阶段（依赖链，显式冻结）

| 阶段 | 内容 | 依赖 | 状态 |
|---|---|---|---|
| P0 | 本设计稿 | — | 定稿（2026-11-14 复核） |
| P1 | temporal + multi-session 检索（时间线索解析、session/entity 聚合、时间窗） | P0 | **负结果收口（2026-11-14，§11.5/§11.6）**：四条路线全无效，检索层不是这 64% 漏检的解法 |
| P2 | 纸带扩展：`pinned` / `last_used` + `summaryQuota` 接入 + 压缩摘要宿主桥 | P0、P1 | 冻结 |
| P3 | 50 题 QA 基线 | P2 | 冻结 |
| P4 | 情绪 → 记忆调制（importance/检索权重） | P2、P3 | 冻结 |
| P5 | 遗忘/重组（衰减接进日常，owner 删除权） | P2、P3 | 冻结 |

**显式冻结、不是废弃**：

- 本机 262144 长跑（六次 0x116、GPU 复位失败；长档走官方 API）。
- StreamingLLM / attention sink / KV 持久化（只保生成，不保记忆；`docs/memory-landscape.md` 已冻结）。
- 权重可塑性（微调/LoRA）——不在第一版；技能库是程序性记忆的现有承载。

## 九、未决（未知）

1. DSH compaction 是否暴露可订阅事件；不可订阅时摘要索引只能后处理日志。
2. 事实抽取与摘要的准召未评测；P3 之前只能用检索指标间接判断。
3. pinned 的权限边界（建议 owner-only，模型只提议）需博士确认。
4. 摘要命中后「回表取原文」的预算：原文可能很长，是否截断、截断多少未定。
5. 每回合抽取的成本（本地模型可跑，API 要计费）；是否改为事件驱动（压缩时才抽）待评估。
6. QA 判分的成本与偏差（DeepSeek 判分、同供应商偏差已记录）。

## 十、可执行验证（现在就能跑）

```sh
npm run typecheck
node --disable-warning=ExperimentalWarning scripts/eval-longmemeval-retrieval.mjs   # ~221s，零 API
node --disable-warning=ExperimentalWarning scripts/verify-memory-regression.mjs     # 硬门，下降即 exit 1
node --test --test-concurrency=4 "test/**/*.test.ts"                                # 全量
```

P0 完成后的第一步（P1）只动 `MemoryStore.search` 的检索路径与测试，不动 schema；基线重跑必须逐位不低于 45.1 / 27.1 / 0.2806。

## 十一、P1 实测记录（2026-11-14）

### 11.1 P1a 时间线索：机制成立，但基准上几乎不触发

- 实现：`src/memory/temporal-hints.ts` 解析 today / yesterday / N days(weeks/months/years) ago / last week|month|year / ISO 与英文日期 / in YYYY / in Month YYYY；`search` 对落在窗口内的 turn 乘 1.5；锚点默认 `nowMs`，基准可传 `hintAnchorMs`（问题自己的 `question_date`）。7 项解析测试 + 2 项检索排序测试（先红后绿）。
- **G1（默认口径，墙钟锚点）逐位不变**：45.09 / 27.14 / 0.2806，零容差通过。
- **锚点诊断**（`HINT_ANCHOR=question_date`）：any@8 / all@8 / any@32 / all@32 全部不变，MRR 0.2806 → 0.2781（−0.0025，single-session-user 0.2623 → 0.2441）。
- **根因（已核实）**：500 题里只有 **9 题（1.8%）** 的问题文本带可解析的时间线索（temporal 型 5/133 = 3.8%）。LongMemEval 的 temporal 题绝大多数问的是「两件事隔了多久 / 谁先谁后」，问题里没有显式日期，查询侧时间窗根本无从下手。
- **判定**：查询侧时间过滤不是这条漏检的解法。保留实现（真实对话里「昨天/上周」确实会出现，且有单测与排序测试），但**不宣称**它是基准改进；temporal 的真正难点是事件级时间抽取与排序，不是检索排序权重。

### 11.2 P1b 多会话多样性：首轮诊断，净负

- 实现：`diversityCap`（排序后每会话最多 N 条 turn，默认 0 关闭）；2 项测试（DV1 红→绿，DV2 对照）。
- **诊断跑（DIVERSITY_CAP=2）**：multi-session any@8 29.6% → 30.4%（+1 题）、all@8 +1 题；代价是 knowledge-update 70.8% → 68.1%、single-session-assistant 82.1% → 78.6%、加权 any@8 45.1% → 44.3%、MRR 0.2806 → 0.2783。
- **判读**：多会话的瓶颈不在「入选被单会话挤占」，而在候选生成——别的会话的证据根本没进 top-32。压名额只能在同一池子里重新分配，净负。默认保持 0，不再作为候选。
- 记录：`C:\prts-ops\memory-eval-div2-2026-11-14.json`。

### 11.3 实体扩散：指标零变化，延迟破线

- `SPREAD_HOPS=1`（种子 = top-5 直接命中 turn 的实体，1 跳 cooccur 邻居，RRF 权重 0.25）。
- 结果：any@8 / all@8 / any@32 / all@32 / MRR **全部逐位不变**（45.1 / 27.1 / 57.8 / 36.5 / 0.2806）；耗时 424 → 553ms，p95 870 → **1031ms**（破 V1-16 的 1s 线）。
- 判读：扩散候选要么已被直接命中覆盖，要么不是 gold；这条不产生新证据，只加延迟，拒绝。
- 记录：`C:\prts-ops\memory-eval-spread-2026-11-14.json`。

### 11.4 P1 小结：三个排序侧杠杆全部无效，瓶颈在候选生成

| 杠杆 | 结果 | 结论 |
|---|---|---|
| 查询侧时间线索（P1a） | 基准覆盖率 1.8%，G1 不变、锚点诊断 MRR −0.0025 | 对真实对话有用，对基准无效 |
| 多会话多样性（P1b） | 加权 any@8 −0.8pp，multi-session +1 题但净负 | 候选池里没有别的会话，压名额无用 |
| 实体扩散 | 指标零变化，p95 破 1s | 拒绝 |

**共同根因**：三个杠杆都在**同一个 top-32 候选池**里重新分配或加权，而 temporal / multi-session 的 gold 根本不在池里（基准库 `mem_facts=0`、`mem_summaries=0`、turn 无向量，证据只能靠字面 FTS 碰运气）。所以 P1 的正确下一步不是继续调排序，而是换候选生成：会话级长度归一化粗筛（代码注释里的离线 any@3 85.6% 路线）或 P2 的事实/摘要/向量表示。**继续在排序上试第四种权重，预期收益为零。**

### 11.5 会话级长度归一化粗筛：负结果，且暴露出 85.6% 的口径错误

§11.4 把「会话级长度归一化粗筛」列为 P1 的最后一条候选，依据是 `store.ts:1134` 与
`docs/design-memory-v1.md` §五 记的一个数字：离线「token 重叠 / sqrt(词数)」在 session 级
any@3 能到 **85.6%**，而实现里的 FTS5 bm25 只有 14.7%，差 5.8 倍，因此「修法是阶段一
改成显式长度归一化」。本轮先不写实现，用三个探针直接量这条路线的天花板
（探针已固化为 `scripts/probe-session-stage1.mjs`，只读打开 `C:/prts-benchmark/memory-s.sqlite`，
分词直接 import `src/memory/tokenize.ts`；未改动 `src/` 的行为代码）。三档都用**同一批 100 题**。

**基准库规模（实测）**：23,854 个 session（全部 `origin=benchmark`）、246,607 个 turn、
session body 合计 244.7 MB、平均 10.3 turn/session；`mem_facts=0`、`mem_summaries=0`。

**探针 1 — bm25 召回本身没问题（100 题）**：

| 阶段一 bm25 | any@3 | any@10 | any@50 | any@200 | any@1000 |
|---|---|---|---|---|---|
| gold session 覆盖率 | 16.0% | 35.0% | 61.0% | **84.0%** | 95.0% |

bm25 排 top-200 就能覆盖 84% 的 gold session——**召回不是短板，排序是**。

**探针 2 — 把 bm25 只当召回、JS 长度归一化重排（100 题，候选上限 600）**：

| any@3 | any@5 | any@10 | all@10 |
|---|---|---|---|
| **2.0%** | 4.0% | 6.0% | 6.0% |

重排比 bm25 直接排序（16.0%）**掉了 8 倍**，方向完全相反。

**探针 3 — 排除「候选被 bm25 限制」这一解释（100 题，候选上限 6000 ≈ 全部命中，题均命中 5,730）**：

| any@1 | any@3 | any@10 | all@10 | gold 首个位次（中位 / p90 / 最差） |
|---|---|---|---|---|
| 0.0% | **1.0%** | 3.0% | 3.0% | **256 / 2,070 / 6,000** |

候选放开到近似全量后仍然只有 1.0%。**问题不在召回截断，在打分本身。**

**根因：85.6% 不是在全库竞争下测出来的。**

设计稿 §五 原文的口径是「按 session 检索（**每题中位 48 个候选**里选 3-10 个）」——
那是**在题目自带 haystack 内部**检索；生产门禁是 23,854 个 session 全库竞争，候选空间
差 500 倍。长度归一化在 48 选 3 里能把 gold 顶到前排，在全库 23,854 选 3 里，
`重叠词数 / sqrt(长度)` 的分子最多等于查询 token 数（约 8-10），分母惩罚长文档，
结果是「含 1-2 个高频查询词的短文档」系统性压过真正的长证据——gold 首个位次中位掉到 256 位。

**这是同一族错误的第三次**：v2.10 是「把答案当输入」，v2.12 是「把离线方法的分数当成
实现算法的分数」，这次是**「把离线搜索空间的分数当成全库搜索空间的分数」**。三次都是
验证条件与生产条件不一致，而三次都是靠门禁/探针才暴露。

### 11.6 P1 收口：四个杠杆全负，检索层不是这 64% 漏检的解法

| 杠杆 | 结果 | 结论 |
|---|---|---|
| 查询侧时间线索（11.1） | 基准覆盖率 1.8%，G1 不变 | 对真实对话有用，对基准无效 |
| 多会话多样性（11.2） | 加权 any@8 −0.8pp | 池里没有别的会话，压名额无用 |
| 实体扩散（11.3） | 指标零变化，p95 破 1s | 拒绝 |
| 会话级长度归一化粗筛（11.5） | 全库 any@3 1.0%（离线口径 85.6%） | 拒绝；前提数字本身是口径假象 |

**P1 记为负结果收口。** 四条路线依次排除后可以确定：基准库里 `mem_facts=0`、
`mem_summaries=0`、turn 无向量，证据只存在于字面 FTS 能碰到的 turn 文本里，而
temporal / multi-session 的 gold 与问题的字面重叠本来就低。**在这一层继续调候选或排序，
预期收益为零**——不是权重没调对，是证据没有被表示出来。

下一步交给 P2（事实 / 摘要 / 向量表示），判据沿用 G1：479 题 any@8 / all@8 / MRR 逐位
不低于 45.1 / 27.1 / 0.2806，p95 ≤ 1s。P1 的机制产物（`temporal-hints.ts`、
`diversityCap`、`spreadHops` 诊断开关）保留但默认关闭，不宣称基准改进。

### 11.7 摘要回表 + 真摘要：只在「已经命中」时加权，救不了没有字面重叠的证据

§11.6 把候选生成的活交给 P2（事实/摘要/向量）。这一节是 P2 里**最便宜的一条腿**的实测：
先补上「摘要命中 → 回表展开为 turn」的断桥（此前摘要路产出 `kind:'summary'`，
而门禁只统计 `kind:'turn'`，贡献恒为 0），再真生成摘要看它能不能抬分。

**实验设置**（脚本 `scripts/build-summaries-probe.mjs` + `scripts/eval-longmemeval-retrieval.mjs`
的 `SUMMARY_QUOTA` / `TYPE` env）：

- 库：基准库**副本** `C:/tmp/c2/bench.sqlite`（复制 2.5s，K2 定案）——绝不碰 45.09% 基线的锚库
- 题：multi-session 前 8 题（该题型 any@8 29.6%、all@8 6.4%，漏检最重）
- 生成：379 个 haystack session 各一条摘要，`deepseek-chat`，`origin='benchmark'`，
  850,133 输入 token / 38,375 输出 token、70.3s、0 失败
- 对照：同一副本、同一批题，仅切 `SUMMARY_QUOTA` 0 ↔ 4

| 指标 | 关闭摘要 | 开启（Q=4） |
|---|---|---|
| any@8 | 25.0% | **25.0%** |
| all@8 | 0.0% | 0.0% |
| any@32 | 37.5% | **37.5%** |
| all@32 | 0.0% | **12.5%** |
| MRR | 0.0634 | **0.0989** |
| ms/题 | 410 | 468 |

表面上是「MRR +56%、all@32 从 0 到 12.5%」的正结果。逐题拆开就不是了：

| 题 | 关 | 开 | 命中路径 |
|---|---|---|---|
| 1 | 4 | **5（变差）** | `fts-trigram` |
| 3 | 11 | 11 | `fts-trigram` |
| 5 | 6 | **2（改善）** | `fts-trigram+summary-expand` |
| 2 / 4 / 6 / 7 / 8 | −1 | **−1** | 无 |

改善 1/8、变差 1/8、**新进入 top-8 的 0 题**；5/8 题的 gold 在 top-32 内**完全没有**，
摘要展开也没把它们捞进来。

**判读（这是本节的核心）**：摘要路能起作用的前提是**摘要文本与问题有字面重叠**——它命中的
是「换个说法的同一批字」，不是「语义相同但用词不同」。那 5 题连摘要都没命中，说明
「换一种文本表示」**不能创造字面重叠**。这正是 §11.4 那条根因的另一面：缺的不是候选，
是**表示**。而摘要/事实都是字面表示，只有**向量**是语义表示。

结论：**P2 的摘要腿记为负结果，不要再调 `SUMMARY_EXPAND_WEIGHT`**（变异的那 1 题证明
权重方向本身是双向的：题 1 就掉了一位，与 spread 同族——降低权重的候选仍会挤掉真命中）。
下一刀应直接切向量（设计稿 P2 的第三项），而不是继续在文本表示上加码。

**未验证**：8 题样本很小（1 题 = 12.5pp），全量 133 题需约 6,400 个 session 生成
（约 20 分钟、¥17 量级）；本节的结论是**方向性**的，不是全量实测。回表代码本身
（`summary-expand` 路径）已验证可用（`test/memory/summary-expand.test.ts` SS1—SS3）。

### 11.8 向量腿：唯一产生 any@8 正变化的路线，但它只重排不召回

§11.7 把摘要腿判负后，剩下的只有语义表示。这一节是它的实测——**目前唯一把 any@8 抬起来的改动**。

**实验设置**（`scripts/build-turn-vectors-probe.mjs`）：

- 库：基准库副本 `C:/tmp/c3/bench.sqlite`（复制 2.5s）
- 题：multi-session 前 8 题（与 §11.7 同一批，可直接对照）
- 向量：3,926 条 turn（8 题的 haystack 全覆盖，`missingText=0`），bge-m3 1024 维，
  `owner_kind='turn'`，CPU 嵌入 139ms/条、536s
- 查询侧：`EMBED=1 EMBED_URL=http://127.0.0.1:11434`（Ollama 的 `/v1/embeddings` 是 OpenAI 兼容的），
  `semanticTopK=32`、`semanticMinSim=0.25`

| 指标 | 关闭向量 | 开启向量 |
|---|---|---|
| any@8 | 25.0% | **37.5%** |
| all@8 | 0.0% | **12.5%** |
| any@32 | 37.5% | **37.5%（不动）** |
| all@32 | 0.0% | **12.5%** |
| MRR | 0.0634 | **0.3125** |
| ms/题 | 422 | 569 |

同批题对照 §11.7：摘要腿 any@8 **25.0%→25.0%**（不动）、MRR→0.0989；
向量腿 any@8 **+12.5pp**、MRR **0.0634→0.3125（×4.9）**。差距是数量级的。

**但它只重排、不召回**——逐题看得很清楚：

| 题 | 关 | 开 | 命中路径 |
|---|---|---|---|
| 1 | 4 | **1** | `fts-trigram+semantic` |
| 3 | 11 | **1** | `fts-trigram+semantic` |
| 5 | 6 | **2** | `fts-trigram+semantic` |
| 2 / 4 / 6 / 7 / 8 | −1 | **−1** | 无 |

改善 3/8，全部是「把字面已经命中的 gold 往前拉」；**没有一条命中路径是纯 `semantic`**，
any@32 也一动不动 —— 向量没有带来任何新候选。

**不是阈值卡的**：把 `semanticMinSim` 从 0.25 降到 **0**，逐题结果**一字不差**。
说明这 5 题的 gold 在 3,926 条向量的 top-32 语义近邻里本来就不在——bge-m3 认为
它们与问题不相似。这是语义表示的局限，不是配置问题。

**结论**：
1. 排序侧唯一有效的杠杆是向量（P1 的四种权重、摘要都因此可以彻底放下）
2. 但**召回瓶颈仍未解**：8 题里 5 题的字面与语义都不命中，它们要么需要跨 turn 推理，
   要么需要另一种表示（事实级抽取 + 图谱）
3. 全量口径**未验证**：本节只覆盖 8 题的 haystack（3,926 条），全库是 246,607 条——
   竞争者多 60 倍，top-32 语义近邻里的干扰会显著上升。这一条必须在全量向量后才谈得上定论
4. 全量建向量的成本：CPU 139ms/条 → **约 9.5 小时**；GPU（`PRTS_EMBED_GPU_LAYERS`）未测，
   且本机有 0x116 史，需单独评估

### 11.9 向量腿扩样到 20 题：§11.8 的「只重排不召回」是小样本错觉

§11.8 用 8 题得出「向量只重排不召回、any@32 不动」。样本翻到 2.5 倍后这个结论**被推翻**。

**设置**：同批 multi-session 前 20 题、9,696 条 turn 向量（bge-m3 100% GPU，22.7 分钟，
`missingText=1`）、其余口径与 §11.8 完全一致。

| 指标 | 关闭向量 | 开启向量 |
|---|---|---|
| any@8 | 10.0%（2/20） | **30.0%（6/20）** |
| all@8 | 0.0% | **5.0%** |
| any@32 | 25.0%（5/20） | **35.0%（7/20）** |
| all@32 | 0.0% | **5.0%** |
| MRR | 0.0322 | **0.2443（×7.6）** |
| ms/题 | 384 | 595 |

**逐题（7 题排名变化，全部向好）**：

| 题 | 关 | 开 | 备注 |
|---|---|---|---|
| 1 | 4 | **1** | |
| 3 | 11 | **3** | |
| 5 | 6 | **2** | |
| 16 | 17 | **1** | |
| 17 | −1 | **19** | **新进 top-32** |
| 18 | 13 | **1** | |
| 19 | −1 | **1** | **新进 top-32 且直接第 1** |

改善 7/20、**变差 0/20**、新进 top-32 **2/20**。

**判读修正**：
1. any@32 在 20 题上**上升了**（25.0%→35.0%），与 8 题时「不动」相反——向量**确实带来了
   字面完全捞不到的新候选**（题 17/19）。§11.8 那句「只重排不召回」是小样本的错觉，
   在 8 题里恰好那 5 道题的 gold 语义也不近。
2. **零退化**：20 题里没有任何一题因为融合而被挤出 top-32；8 题时题 1 的 4→5 也是小样本波动。
3. 但这**仍然不是全库口径**：10 项改动之外，向量只覆盖 20 题的 haystack（9,696 条），
   全库是 246,607 条——竞争者多 25 倍，top-32 语义近邻的干扰会显著上升。
   **全量口径下的 any@8 仍未测**，这是这条线唯一还没验的关键点。
4. 延迟 +55%（384→595ms）仍在线内；全量后若预热内存索引（`warmVectorIndex`，
   1.0 GB / 约 5 秒），查询走内存点积，延迟可能反而低于现在的 SQL 扫描路径——**未实测**。

**当前定位**：向量是这条线上**第一个被实测证明有效的候选生成改动**
（P1 四种权重、摘要、扩散全部无效或负），也是唯一同时改善 any@8、any@32、MRR 且零退化的。
全量建向量（246,607 条、CPU 约 9.5 小时；实测 bge-m3 在 GPU 上 139ms/条，降不下来）
是把它变成可用配置的必要一步，代价需要单独决定。

### 11.10 全库口径的答案在 2026-11-03 就已经测过（2026-11-14 核对）

§11.8/§11.9 用的是 `C:/tmp/c3/bench.sqlite`（单题 haystack，3,926 / 9,696 条），
而基线 `docs/../bench/memory-baseline.json` 的 45.09% 跑在 `C:/prts-benchmark/memory-s.sqlite`——
**246,607 条 turn / 23,854 个 session 的全库**（本轮实测：`mem_bodies` 246,607 行、
`distinct sha256` 189,515、`mem_vectors` 只有 833 条 profile 向量、turn 向量 0 条）。
两个库不是同一口径，所以「小库 any@8 10%→30%」不能直接读成「全库也会涨 20pp」。

**全库口径的实验早就做过**：`docs/memory-recall-criteria-retest-2026-11-03.md` §七。

| 口径 | @8 | 显著性 |
|---|---|---|
| 未预热（`SEMANTIC_SCAN_CAP = 50_000`，仅 19.9% turn 向量可见） | 72/236 = 30.5% | — |
| 预热后（`MemVectorIndex` 全量 247,428 条） | **80/236 = 33.9%** | 配对只冷 8 / 只热 16，**McNemar p = 0.1516** |
| 同批的探针态手工融合（turn 相对名次、候选池 64） | 36.9% | p = 0.0357 |

分型变化：user 42.2→46.9、multi 27.2→31.2、preference 3.3→3.3、temporal 58.8→58.8。
参数扫描（`minSim` 0.25→0、`topK` 15→64，四组）**p = 1.0000**——不是旋钮问题。
33.9% 与 36.9% 的差额已被该文判定为**口径差异**（绝对名次 vs turn 相对名次、候选池深度），
不是产品缺陷；「fact/profile 命中挤占前 8」这条嫌疑也已用 40 题实测排除（0 题）。

**结论（本轮核对后的修正）**：
1. 全库口径下向量的真实幅度是 **+3.4pp、p=0.15 不显著**，不是小库看到的 +20pp。
   两者的差别是竞争者数量（24.6 万 vs 9,696，25 倍），属低基数放大。
   §11.9 推翻的是「只重排不召回」，**没有**推翻「小库增益不可外推」。
2. 生产代码路径（`src/memory/vector-index.ts` 的 `MemVectorIndex` + `store.ts:1360`）
   本来就是为全量 24.6 万条设计的（文件头注释写明了这段历史），所以「实现没跟上」也不成立——
   缺的从来不是代码，是「值不值得为 +3.4pp 花 8 小时重新嵌 24.6 万条」。
3. **建向量成本本轮实测**（`.rivet\scratch\embed-throughput-probe.mjs`，320 条真实 turn、
   平均 853 字，Ollama 0.34.4 + bge-m3 F16）：CPU（`num_gpu=0`）**116 ms/条 → 全量约 7.9 小时**；
   GPU（`num_gpu=99`）**104 ms/条 → 约 7.1 小时**，只快 10%，瓶颈不在算力。
   与 §11.9 记的 140ms/条同量级（不同服务端的少量差异）。

**因此下一步的正确问法不是「全库口径还涨不涨」，而是「要不要用 8 小时换 +3.4pp」**。
若答案是否，抬 any@8 只剩两条路：改表示（事实级抽取 + 图谱）或改粒度（session 级召回再下钻），
都在 §八 的 P2/P3 里，不需要重跑向量。
