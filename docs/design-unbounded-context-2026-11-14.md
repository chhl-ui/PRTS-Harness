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
| P1 | temporal + multi-session 检索（时间线索解析、session/entity 聚合、时间窗） | P0 | 进行中（P1a 时间线索 → P1b 多会话聚合） |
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
