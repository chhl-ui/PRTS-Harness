# 记忆评测盘点（2026-11-14）

> 目的：把仓里那个「LongMemEval any8 45.09%」的口径、配置与失败分布钉清楚，作为「无限上下文」路线的起点。
> 口径：**已核实**（附文件/命令）、**推算**（写明依据）、**未知**单列。

## 一、结论

1. **45.09% 是检索层的 any@8，不是问答准确率。** 它回答「top-8 里有没有至少一条 gold turn」，不回答「模型答对了没有」；不能与公开 LongMemEval 的 QA accuracy（如 94.6%）比较。
2. **今天复跑逐位一致**：479 题、any@8 45.1%、all@8 27.1%、any@32 57.8%、MRR 0.2806，与 2026-11-05 建立的基线完全相同。11-05 之后的两笔记忆提交与今天的代码都没有让检索基线漂移。
3. **失败高度集中**：temporal-reasoning + multi-session 占全部漏检的 **63.9%**（168/263）；再加上 single-session-preference 就是 **74.9%**。
4. **preference 不是排序问题**：any@8 3.3%、any@32 6.7%——扩 K 几乎不动，说明偏好信息没有被表示成可检索的证据，调排序权重无效。
5. **knowledge-update 是「检索到、答错旧值」的另一类问题**：检索 any@8 已有 70.8%，但更早的 24 题分层样本 QA 只有 25%，失败样本答的是旧值。检索层修不好它。

## 二、基线原文（已核实）

`bench/memory-baseline.json`（提交 `bb7e340`，`establishedAt` 2026-11-05T17:11:18Z）：

| 项 | 值 |
|---|---|
| 数据 | `C:/prts-benchmark/longmemeval/longmemeval_s_cleaned.json`（277,383,467 字节） |
| 库 | `C:/prts-benchmark/memory-s.sqlite`（3,012.2 MB，246,607 turn） |
| 题数 | 479（无 gold 跳过 21） |
| 指标 | any@8 0.4509 / all@8 0.2714 / any@32 0.5783 / all@32 0.3653 / MRR 0.2806 |
| 延迟 | 均值 420ms；p50 375 / p95 853 / max 1329 |
| 脚本 | `scripts/eval-longmemeval-retrieval.mjs`（生产检索路径 `MemoryStore.search`，纯字面，`EMBED` 未开） |

**这个 45.1% 是 v2.9 修复后的数字**：修复前 38.8%，根因是「英文短词也触发全表 LIKE 兜底」，修复后与纯 FTS 探针逐位相同（`docs/design-memory-v1.md` v2.9 节）。

## 三、复跑（2026-11-14 20:4x，已核实）

命令：`node --disable-warning=ExperimentalWarning scripts/eval-longmemeval-retrieval.mjs`
结果：479 题、220.9s，与基线**逐位一致**；延迟 p50 408 / p95 934 / max 1498ms（比 11-05 慢约 10%，仍在 1s 线下、属机器负载波动）。

| 题型 | n | any@8 | all@8 | any@32 | all@32 | MRR | ms/题 |
|---|---|---|---|---|---|---|---|
| temporal-reasoning | 132 | 39.4% | 12.9% | 54.5% | 23.5% | 0.2039 | 430 |
| multi-session | 125 | 29.6% | 6.4% | 48.0% | 13.6% | 0.1753 | 380 |
| knowledge-update | 72 | 70.8% | 40.3% | 80.6% | 56.9% | 0.5292 | 376 |
| single-session-user | 64 | 45.3% | 45.3% | 59.4% | 59.4% | 0.2623 | 332 |
| single-session-assistant | 56 | 82.1% | 82.1% | 83.9% | 83.9% | 0.5422 | 854 |
| single-session-preference | 30 | 3.3% | 3.3% | 6.7% | 3.3% | 0.0101 | 684 |
| **加权** | **479** | **45.1%** | **27.1%** | **57.8%** | **36.5%** | **0.2806** | **461** |

## 四、失败集中度（推算，按 n − any8 计数）

| 题型 | 漏检数 | 占 263 条漏检 |
|---|---|---|
| multi-session | 88 | 33.5% |
| temporal-reasoning | 80 | 30.4% |
| single-session-user | 35 | 13.3% |
| single-session-preference | 29 | 11.0% |
| knowledge-update | 21 | 8.0% |
| single-session-assistant | 10 | 3.8% |

- temporal + multi-session 合计 **168/263 = 63.9%**；再加 preference = **197/263 = 74.9%**。
- 这三类的共同点：证据跨会话、或依赖时间/顺序、或根本不是「某条 turn 里的一句话」。

## 五、QA 准确率是另一本账（已核实，样本小）

`docs/v1-18-host-vs-self-2026-11-05.md`：LongMemEval `s_cleaned` 分层 **30 题**，`deepseek-chat` 作答、`deepseek-reasoner` 判分：

| 模式 | 准确率 |
|---|---|
| 宿主装配（memory-inject 自动注入 + recall 工具） | 46.7%（14/30） |
| 模型自管（关自动注入，只给 recall 工具） | 43.3%（13/30） |

30 题样本的 95% 区间约 ±18pp，**不是可用的 QA 基线**；仓里目前没有 479 题级的 QA 分数线。

## 六、对「无限上下文」的含义

- 记忆检索这个底座是**能用的**：246k turn 里 top-8 命中 45.1%，p95 < 1s，零 API 成本可回归。
- 但离「无限上下文」最近的三块短板已经点名：**跨会话（multi-session）、时间推理（temporal）、偏好（preference）**。这三类不是窗口问题，扩到 1M 窗口也不会自动变好。
- knowledge-update 提醒：**检索命中 ≠ 答对**。更新类问题需要「新值优先」的规则，而不只是把旧证据捞出来。

## 七、下一步（单一推荐）

1. **temporal + multi-session 已在 P1 打完并收口为负结果**（2026-11-14）：时间线索加权、多会话多样性、实体扩散、会话级长度归一化粗筛四条路线全部无效，见 `docs/design-unbounded-context-2026-11-14.md` §11。结论是这 64% 的 gold 在字面 FTS 层根本没有可用信号——**别再在检索排序/候选上试第五条**，改做表示层（P2：事实抽取、摘要回表、向量表示），门仍是同一 479 题（any8/all8/MRR 任一低于 `bench/memory-baseline.json` 即拒绝）。
2. **preference 单独做机制**：偏好抽取 + 常驻注入（pinned），不混进检索排序——any@32 只有 6.7% 已证明排序不是杠杆。
3. **建一个 50 题级 QA 分数线**（分层抽样 + DeepSeek 判分），作为第二步的门；30 题样本太小，不能当基线。
4. **不碰窗口/GPU**：这条线与 262144 长跑无关，不需要再跑 Strata。

## 八、未知

- 45.1% 在真实用户问句分布上是否同样（LongMemEval 是英文、构造语料）。
- preference 的「可检索表示」该长什么样（抽取成 fact？单独偏好表？）未定。
- knowledge-update 的 QA 准确率在全量 479 题上未测（只有 24 题与 30 题样本）。
- `single-session-assistant` 854ms/题是当前最慢的一类，离 1s 线很近；负载波动会破线。
