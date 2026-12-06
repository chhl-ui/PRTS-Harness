# PRTS 待办清单

> 详细判据与恢复命令见 [`PENDING-2026-11-05.md`](PENDING-2026-11-05.md)；已闭环历史记录与审计详录见 [`archive/todo-closed-2026-11.md`](archive/todo-closed-2026-11.md)；探索架构设计见 [`design-long-task-exploration-2026-11-26.md`](design-long-task-exploration-2026-11-26.md)。
>
> 最后更新：**2026-12-05**（Session AH 完成「PRTS 无向量记忆重型主轨增强（M0–M3 + `multi-session` 定向修复）」、生产库清理与多口径真机实测（`f573091`..`49ecd58`，全程 `PRTS_EMBED=0`、工具总数守住 **45** 个）：① M0 落地 `assertSafeDataRoot()` 生产数据根防测试污染硬闸、`bench/memory-zh-eng-frozen.json`（20 题中英混合冻结套件，`20/20 PASS`）及 `C:\prts-data` 脏槽/英文偏好卡清理与 `model-profile.json` 对齐 `llama-qwen4-35b`；② M1+M2 落地统一 `Observer` 严格 JSON 编译器、双时态 `valid_to_ms` 退役、`mem_observations` + `mem_fts_observations`（含全链路 L4 级联删除与预留 `persona_scope`）、4 段式信任分区 Tier 1 快照（硬排除 `external`、`includedIds` Tier1↔3 去重、动态相对时间脚手架）与 3,000-token `Reflector`；③ M3 零新工具扩展 `prts_memory_recall`（`mode`/`entity`/`fromDate`/`toDate`/`includeHistory`）与 `prts_session_recall`（`aroundTurnIndex`/`radius`/时间过滤）；④ 定向拆解 `multi-session` 错题后修正工具引导与 Observer 数值/累加保真；⑤ 全量验证与分口径实测：`typecheck` 0 错、`verify:memory` 479 题逐位不变 PASS（`45.09% / 27.14% / 0.2806 / p95 975ms`）、`verify:a03` PASS（`40/40 + 10/10`）、`verify-memory-zh-eng` `20/20 PASS`、本地 `llama-qwen4-35b` `verify-v1-06-extract` **7/7 PASS**；全库 60 题云端 `deepseek-chat` M3 修前 **`63.3% (38/60)`**（修后 `multi-session` 10 题复测 `2/10 → 4/10`）、单用户隔离 2 道难 `multi-session` **`0/2 → 2/2`**；本地主力 `llama-qwen4-35b`（256K/`$0`）正式 60 题基线 **`55.0% (33/60)`**（`assistant 100% / update 70% / user 70%` 追平云端，同时暴露 6 题在本地 4 槽并发下撞 240s 回合超时未收敛）。详见 `docs/handoffs/HANDOFF-20261205-session-ah.md`；此前 Session AG 详见 [`design-rsi-multi-agent-2026-12-04.md`](design-rsi-multi-agent-2026-12-04.md) 与 `docs/handoffs/HANDOFF-20261204-session-ag.md`）。

---

## 0. 初版范围与本地后端变更

- **V1-11 语音移出初版**（2026-11-05 博士决定）：`src/` 零音频代码，改为后续作为独立插件实施，作为 V1-01「可选功能插件化」的首个真实用例。
- **本地推理底座定案（2026-12-04 升级至 `llama-qwen4-35b`，保留 `llama-sage-q4/q8` 回退）**：
  - 原 Strata 6 次触发 `0x116` VIDEO_TDR_FAILURE（2026-11-25 确认物理链路为 PCIe 5.0 Riser + ASPM，BIOS 锁 `PCIe Gen4 ×16` + `ASPM=0` 后 `Replays 0→0`，50 题 `A02` 本机 `50/50 PASS`；详录见 [`strata-crash-rootcause-2026-11-14.md`](strata-crash-rootcause-2026-11-14.md)）。
  - `strata` 已从 `listSelectableProfiles()` 移除（仅保留兼容解析）。2026-12-04 本机升级至 `llama.cpp b12977 (CUDA 13.5)` + `Qwen4-35B-A3B UD-Q4_K_XL`（`llama-qwen4-35b`，`127.0.0.1:18080`，256K 工作窗口，`-ot per_layer_token_embd=CPU` + `q8_0` KV；核显输出下 5080 空载 568 MiB）：原 `--n-cpu-moe 33` + `mmap` + MTP 实测 42.8K 针尖 100% 召回且 decode **69.4 t/s**、`verify-v1-06-extract` **7/7（10/10 召回）**、`verify:e2e` 12 题全运行时基准 **12/12（100%，均耗时 71.0s）**；**2026-12-05 升级至 `DFlash2 Q8_0`（`foobarbif/Qwen4-35B-A3B-DFlash2-GGUF`，`--spec-type draft-dflash2 --spec-draft-n-max 2`）+ 动态 GPU MoE 缓存（`-cmoe --moe-cache-mib 5500 --moe-cache-cpu-share 0.94`）+ `--load-mode none --lazy-mode auto` + 留空 Core 0（`-t 7 --cpu-mask 0x5554 --poll 100`）**：4 项固定提示词实测均速从 `58.94` 提升至 **78.47 t/s（+33.1%）**，32K 针尖真机验收冷预填 **461.73 t/s**、热复用 TTFT **0.065 s** / decode **68.31 t/s**、冷热双 100% 召回、显存 **13,986 MiB**（仍保 `kv_unified='true'`；草稿缺失自动回退 `draft-mtp + 4800 MiB`；待上游 PR `#33695` 合入后升级二进制并调高 `n_max` 至 `3–4`）。巩固/摘要统一走 `resolveConsolidateOpenAiTarget()` / `resolveSummaryOpenAiTarget()` 跟随 `:18080`。
  - **2026-12-05 接入 PRTS**：`src/runtime/model-profile.ts` 的 `strata` 预设更新为 Qwen4-35B-A3B / `127.0.0.1:8080` / 512K / `q4_0` KV + MTP，并重新纳入 `listSelectableProfiles()`；`/model strata` 切换后重启入口生效。新增 `src/runtime/local-backend.ts`：`chat:serve` / `chat` 启动时若本地端点不可达，按 profile 的 `startCommand` 自动拉起。**生命周期跟随 PRTS**（serve 在 kill-on-close Job 内，`detached` 逃不出 Job）：PRTS 退出即停、每次启动重新加载（实测 19s）；租约记 `{pid, at}`，持有者已死即失效（否则新一代会误判「另一实例正在拉起」而不拉起）；拉起后首轮等就绪、preflight 不再打「端点没起」。当前数据根已选 `strata`。
  - **纪律**：本机保持「单一生成模型（`llama-qwen4-35b`）+ CPU `bge-m3` 嵌入」共存；启动 `llama-server` 保持默认参数（勿裸传 `-np 1`，避免禁用 `kv_unified` 触发 CUDA 非法访存；`b12977` 在 `sm_120` 上已实测支持 `q8_0` KV + `-fa on`）。
  - **Strata 跑 qwen4 的实测（2026-12-05，引擎 `shapes/q4_lite 0.1.74` + `packs/qwen4-35b-a3b-ud-q4_k_xl`，全部冷预填、针在开头且必须答对）**：
    - **速度**：同一组 4 条固定提示词（1 热身 + 4 计量，`max_tokens=1024`）decode 均值 **207.38 t/s**（服务端自报 194.4–225.9，草稿接受 72–81%），对照同脚本 `llama-qwen4-35b`（DFlash2 `n_max 2`）**71.85 t/s**（接受 32–43%）→ **2.89×**；对仓内 `78.47 t/s` 基线为 2.64×。
    - **窗口阶梯**：`--max-context` 262144 / 524288 / 1048576 都能起并跑满，实测冷预填 **257,405 tok / 67.3 s**、**517,090 tok / 157.5 s**（505K 复跑两次一致）、**1,028,068 tok / 390.8 s**（复跑两次一致）；1M 档物理内存仅余 4.3–4.7 GB、显存 ~520–600 MiB（低于引擎 1024 MiB 告警线），只适合一次性验证。
    - **A/B（同会话同脚本）**：`--kv q4_0` 净赢——128K 档 decode 170.9→**178.5 t/s**、KV 常驻 RAM 1.29→**0.70 GiB**；512K 档 155.8→**160.0 t/s**、5.16→**2.81 GiB**（−45.5%）；代价是预填 −2.1%～−6.5%，针仍命中。`--spec 4 --lookup-chain 2` 无收益（−4.1%），且 `--spec-min-p` 会被 Auto drafter 策略按回 0.5（args 层压不过，需改 `qwen4_mtp_*` 或走 `--set`）。`--kv-resident 65536` 在 128K 窗口无可测收益。
    - **引擎硬规则**：为答案强制留 1024 token，超窗直接 400、**从不截断**（128K 窗口提示上限约 130,048 tok）。
    - **固化（2026-12-05 15:38–15:42 验证）**：`C:\local-llm\strata-qwen4-512k.json`（**512K** + `--kv q4_0` + `--kv-resident 32768` + `--vram-reserve-mib 1024` + `--ple-io direct`，日志 `C:\local-llm\logs\strata-qwen4-512k.engine.log`）；启动用 `strata serve --profile <该文件>`（`strata runtime start` 起的实例会随 shell 退出而停）。验证：498,492 tok 冷预填 151.9 s（3276.5 t/s）、decode 153.4 t/s、针命中，KV 常驻 RAM 2.81 GiB、显存空闲 1109 MiB、PLE direct 178,784 rows/s；短提示 decode 198.4 t/s。旧的 `strata-qwen4-256k.json` 保留作回退（含 `--ple-io direct`）。
    - **补充 A/B（2026-12-05 14:00–14:26，128K + `--kv q4_0`，`strata serve --profile`，4 条固定提示词 + 126K 针）**：`--vram-reserve-mib 1024` 短提示 decode 215.5 t/s（512 基线 213.2/215.5）、126K prefill −1.5%/decode +0.6%，显存空闲 **601→1115 MiB**（越过引擎 1024 MiB 告警线）→ 已固化 1024；`--mtp-q4 proj` 短提示 +2.3%（220.2/218.2）但 126K decode 无稳定收益（181.1/176.6 vs 179.0/179.4）且接受率 67.7% vs 69.4%，不固化；`--mtp-hnorm stream` 126K decode 170.9（−4.6%），淘汰；`k8v4`/`fp8` 维持此前结论（无优势/无收益）。
    - **DFlash2（Qwen4）暂不可用**：已用 `tools/dflash2_pack.py` 将 `RadixArk/Qwen4-35B-A3B-Dflash2` 打成 bf16 与 `q4_0-selq4` pack；引擎 0.1.74（官方最新）报 `the pack's shape is not the Flash-Next drafter this engine was written for`，加 `--draft-tap block-input` 仍被拒并静默退回 MTP。引擎的 DFlash2 只接受 Flash-Next 几何（hidden 2560/32 heads/8 kv；Qwen4 为 2048/16/2），官方 `strata drafting` 也只提供 `incoai/Qwen3.8-Flash-Next-DFlash2` → 等上游支持。
    - **256K 定向 A/B（2026-12-05 14:38–14:45，固化 profile + `strata serve --profile`，126K 针）**：`--kv-grow` 126K decode +1.9%（179.6 vs 176.2 t/s）但短提示 −0.9%，不固化；`--pool-workers 8` 短提示 −3.4%/长上下文 −2.4%，`--pcie-frac 0.5` 短提示 −4.1%，均变差，维持 auto。官方 `strata tune` 不适用：12 trials 只是 20160 种组合的枚举前缀（首个候选即 `kv=fp16/expert-cache=0/vram=256/pcie=0`），且 `--hold` 会把固定维度以字面量 `None` 传给引擎导致启动失败。
    - **并发实测（2026-12-05 14:57–15:03，4 条短提示 × 512 tok，`--batch N`）**：256K `--batch 2` 聚合 178.9 t/s（单请求 decode 91.1、p95 TTFT 180 ms）、`--batch 4` 210.0（53.5、369 ms，且每 slot K/V 1.41 GiB pinned 触发内存余量告警）；128K `--batch 4` **222.9**（56.9、360 ms、无告警），加 `--batch-mtp` 反而 218.2（55.7）。batch 总吞吐与单用户无 batch 的 216 t/s 基本持平、单请求延迟 ×4 → 日常单用户不启用；仅多客户端批处理场景用 128K + `--batch 4`。
    - **PLE（n-gram 表）驻留实测（2026-12-05 15:09–15:14，256K 固化配置）**：`--ple-io direct` 相对 residency policy 自动选的 `ram`，引擎 Working Set **35.11→24.46 GB（省 10.65 GB）**、系统可用 RAM 17.95→28.77 GB；短提示 decode 199.8→202.4、126K prefill 3975→3973、126K decode 181.5→186.2（均在噪声内），针 100%；PLE direct 探测 173,126 rows/s。已固化 `--ple-io direct`（表 10.7 GiB 不再锁 RAM）。
    - **KV q4_0 vs int8 质量对照（2026-12-05 15:19–15:23，256K 固化配置，greedy）**：6 道客观题 6/6 vs 6/6；126K 上下文中/首/尾三针 3/3 vs 3/3（KVQA-A/B/C 均精确答出）；长文摘要语义一致（字符相似度 0.59，q4_0 短 30%）；4 条短提示 greedy 无逐字一致（平均字符相似度 0.52）但人工审阅语义与代码正确性等价，属量化噪声导致的分叉而非质量退化。q4_0 本次短提示 decode 平均快约 6% → 维持 q4_0。
    - **512K 上下文复测（2026-12-05 15:26–15:33，`--max-context 524288`、498K token 文档）**：int8 vs q4_0 三针（首/中/近尾）均 3/3 精确命中（KVQA-A/B/C）；客观题 6/6 vs 6/6（SYN,ACK 两版均答对，仅字符串匹配口径差异）；摘要语义一致（相似度 0.43，q4_0 短 10%）；冷预填 3345 vs 3275 t/s（q4_0 −2.1%），短提示 decode 199.7 vs 204.0（+2.1%）；KV 常驻 RAM 5.16→2.81 GiB（−45.5%）。512K 下 q4_0 仍无可测质量损失。
    - **Loop（`--loop on`）实测（2026-12-05 15:52–16:06，512K profile，Qwen4 Loop adapter T=2、coda=universal）**：非思考 20 道中等推理题 **16/20 vs 16/20**（打平，错题不同）；思考模式 10 道难题 **10/10 vs 10/10**，Loop 的 reasoning 字符 −25%（1408→1053）、completion tokens −20.5%（785→624），但总耗时 **+76%**（5.1→9.0 s）；短提示 decode 203.7→147.9 t/s（−27%），MTP 被顶掉（lookup 12→8）。质量无提升、速度代价大，不开启；Loop adapter 保留在 `models/Qwen4-...-Loop.safetensors` 备查。

---

## A. 实现 vs 验收（初版 18 项 + 阶段里程碑）

「实现」= 代码在且有调用方；「验收」= 有真实流程证据。

| 项 | 实现 | 验收 | 说明 |
| --- | --- | --- | --- |
| V1-01 插件机制 | ✅ | ✅ | 30+ DSH 插件；禁用仍启动；写错包名会指名（`60b58b1`） |
| V1-02 独立性 | ✅ | ✅ | 无常驻进程；对话/执行任务/读写记忆/第二提供方全实测 |
| V1-03 PRTS 人格 | ✅ | ❌（暂缓） | 2026-11-10 盲评未过；耦合边已接齐、rev2 冻结。**2026-11-14 博士决定暂不做盲评**，不记为通过 |
| V1-04 普瑞赛斯 | ✅ | ❌（暂缓） | 切换机械项已过；2026-11-14 随 V1-03 一并暂缓，不记为通过 |
| V1-05 情感 | ✅ | ✅（机制） | 系统侧生产者与 live 测试齐备；盲评打分随 V1-03 暂缓，保持机制级 |
| V1-06 记忆 | ✅ | ✅ | 链路 + 真机提炼质量 7/7 PASS；T1-a 心智卡与 Session AH M0–M3（本地 `llama-qwen4-35b`）后复验均 7/7 PASS |
| V1-07 主动回忆 | ✅ | ❌ | 7 天试用 ≥70% 恰当（待 `T0-a` 真实使用核销） |
| V1-08 上下文 | ✅ | ✅ | ① 131072 档超 3 倍窗口 + 5 约束官方 API 实测 PASS；② 跨天未完成事项双通过 PASS |
| V1-09 进化 | ✅ | ✅ | propose→evaluate→adopt→retire→restore + 人格核心守卫（7 项）+ L3 `cordis-plugin` 演练 |
| V1-10 干活 | ✅ | ✅ | 磁盘盘点 33 步 + 谐振子基态 29 步真机 PASS；中断接回 2 次工具调用收敛 |
| **V1-11 语音** | ❌ **零代码** | ❌ | **已移出初版，见 §G** |
| V1-12 停止权与导出 | ✅ | ⚠️ | 导出导入 12 项核对过；**停机权真实误报率待试用期核销** |
| V1-13 连续使用 | ✅ | ❌ | 7 个跨日周期（自动化已有，真实试用待核销；当前活跃日历天 `10/7`） |
| V1-14 前瞻记忆 | ✅ | ✅ | 10 条意图/重启不丢/取消不触发（4 项） |
| V1-15 元记忆 | ✅ | ✅ | 5/5 找回 + 5 个无关查询 0 命中（2 项） |
| V1-16 延迟与费用 | ✅ | ⚠️ | 延迟 p95 815ms ✅；**7 天试用费用分账待核销** |
| V1-17 公开基准 | ✅ | ✅ | 基线 45.09%；`npm run verify:memory` 硬门禁（零容差） |
| V1-18 宿主 vs 自管 | ✅ | ❌ | 冻结（host 74/100、self 0/100） |

**阶段里程碑（2026-11-23 ～ 2026-11-27）**：
- **T0-b / T1-a（记忆标尺与心智卡）**：`bench/qa-60-frozen.json` 基线 `46.7% (28/60)`；心智卡 `factQuota=2` 升至 **`61.7% (37/60)`**（净胜 +9 / 退化 1，PASS），479 检索基线逐位不变，已接 `prts memory distill-cards` 与退出自动蒸馏。
- **T2-a / T2-b / T2-c（双领域生产力）**：`A02` 50 题满额核查定位 `40/40`、证据支持 `49/50 (98.0%)`、拒答 `10/10`、虚构 `0` PASS；`A05` `.xlsx/.docx` 免修交付 `11/12` PASS；`A04` 科研双场景 + Clean-Room 盲验正向 `10/10`、错注拦截 `3/3` PASS。
- **Charter `A01–A12`（`npm run verify:charter`）**：`A03`（40+10）、`A06`（20/20）、`A07`（30/30）、`A09`（P95 0.229ms / 停机 134.9ms）、`A10`（10+10）、`A11`（10/10）全部离线 PASS；**`A01` 60 题三池终审**（2026-11-26，本地 `sage-a1.5-q4`，`$0.00`）总分 `54/60 (90.0%)`、科研 `26/30 (86.7%)`、日常 `28/30 (93.3%)`、Pool C `18/20 (90.0%)` PASS。
- **Non-Parametric RSI（Stage 0–3，2026-11-26）**：`EpisodeStore`（`episodes.sqlite`）、`MetaAssetGraph` Tier 3 瞬态注入、`PolicyBundle`（L2 候选 `ast-a9ff9088` 晋升 `canary`）、`prts_doc_inspect`、`apply_patch` K2a 守卫、`HybridRouter` 与空闲调度器（月度上限 `$5.00`）全落地；L5 模型后训练按博士决定冻结。
- **长任务扩散探索与协作（Stage E0–E3，2026-11-26～27，`424213e`..`65cb78b` + `prts-desktop` `76b8cff`）**：
  - `ExplorationStore`（`<dataRoot>/exploration.sqlite`）、`createWorkerAgent`（F2）、`resolveTaskIdForSession` 父任务预算归集（F4）、挂起态不吊销会话 + `bg.resume` 原地续跑（F1）、分桶哨兵防误杀（F7）；
  - `src/exploration/`（Scout→Deep-Dive→Converge 探索引擎、强类型共享黑板 + 污点单调传染、`explore-board-` 瞬态尾块、git `worktree` 写隔离、Clean-Room 交叉盲验与 `Promotion Gate`、9 个 `prts_explore_*`/`prts_board_*` 工具，总工具面 43 个）；
  - `bench/exploration-ab-frozen.json`（Pool E 冻结基准，10 题）与 `npm run verify:e2:ab`、双池 Pareto 进化周期 + `prts evolve diagnose --deep`、`agent.steer()` 活体引导、Windows PowerShell 5.1 → `pwsh.exe` 迁移（`909d268`）及 `prts-desktop` 第 9 面板「探索与协作」（`Ctrl+9`）。
  - **Stage E2 `Pool E` 首轮（`optional`）与第二轮（`guided`）本地配对 A/B（2026-11-27，`sage-a1.5-q4`，`$0.00`）**：
    - 首轮（`optional`）：`single 5/10 (50.0%) → explore 6/10 (60.0%)`，`conflicts=0 / unauth=0 / stale=0`，但 `usedExplore=0/10`（全部单线采样方差）。
    - **Phase 1 加固**（已完成并入库）：L0 `evaluateCharterParallelGate` 强制校验 `exploredCount > 0 && exploreUsageRate >= 0.3`；`explorationPolicy.triggerMode`（`manual | on-stuck | adaptive`）接通工作台瞬态尾块（`task-workbench-inject.ts`）；`kb-tools.ts` 增加 `[kb:<uri>#chunk-<n>]` 原样保留指引；新增 `prts evolve run-dual` 双池 Pareto CLI 入口。全量测试 **317 文件 / 1638 用例 0 失败**。
    - 第二轮（`guided`，证据 `C:/prts-benchmark/exploration-ab-2026-11-27-v2/pool-e-ab-guided.json`）：KB 引用修复生效，**`E09`、`E10` 双臂 100% PASS**，推动 `single` 基线升至 **`8/10 (80.0%)`**（中位 162.5s，`E01/E02/E04/E06/E07/E08/E09/E10` 全过）；Explore 臂 **`usedExplore=6/10 (60.0%)`**（`E02/E03/E04/E06/E07/E08`），`conflicts=0 / unauth=0 / stale=0`，但上述 6 题在单卡 GPU 串行（父 + 2 Scout 同占 `240s` 预算）及分支工具报错（`err=3..8`）下全部 `240.2s` 超时，Explore 通过率 **`4/10 (40.0%)`**（中位 240.2s，`delta=-40.0pp`），门禁严格裁定 **`keep-manual-opt-in`**（诚实负结果：本地单卡 240s 预算下多分支串行不如强单智能体，维持 `triggerMode='manual'`）。
  - **Phase 2 真机实测与桌面端第 9 面板联动（2026-11-27，`appcontainer` + Named Pipe + `prts-desktop` `a9bf5ad`）**：在隔离临时数据根对真实 `chat:serve`（`PRTS_SANDBOX_BACKEND=appcontainer`）与 `pipe-client.cjs` 跑通全链路：`run.progress`×4、`run.steer` 活体引导（`live-steer`，`1.4ms < 50ms`）、`run.prune` 负结果保留、`prts_board_post` + `run.promote` 原子落盘、`action.card` → `bg.resume({ approveActionCard: true })` 同会话原地续跑（F1）与 `bg.cancel`；实机启动 Electron 第 9 面板（`Ctrl+9`）验证总览/探索动作卡双向同步与自动清徽标（0 console error），修复提交入 `prts-desktop` `a9bf5ad`。
  - **3A + 3B 核心修复与 Phase 3 闭环接线（2026-11-27，`0087928`）**：① 修复 Scout 工作区盲区（`buildBranchPrompt` 与 Scout `cwd` 指向主工作区，`enqueueSpecs` 用 `resolveWorkspacePath` 收敛相对 `contextFiles` 并保留 W2 写保护不变量）；② 在 `start.ts`（`isSyntheticMemorySession`）、`memory-inject.ts` 与 `session-recall.ts` 屏蔽 `subtask-*`/`prts-clock-*`/后台/探索/子代理写入与注入 `mem_turns`（零改动 `MemoryStore.search`）；③ 在 `task-e2e-runner.ts` / `exploration-ab-runner.ts` 保留带 `sessionId` 的 `errorByTool` / `errorSamples`；④ 接通 `loadedPolicy.sourceAssetId` → `recordTaskOutcome`、`owner/mutate` `asset.sweep`、`prts evolve status` 只读查询与 `import-asset --allow-protected`、及 `verify-charter.mjs` A01（54/60, 90.0%）自动记账。全量 **320 文件 / 1646 用例 0 失败**，`verify:memory` 逐位不变、`verify:charter` **10 PASS / 1 FROZEN / 1 PENDING / 0 FAIL**。
- **分层测试运行器重构（2026-11-27）**：新增 `scripts/run-tests.mjs`（Tier 1 并行 311 文件 + Tier 2 串行 OS/PTY/沙箱 9 文件，含 `taskkill /T` 超时清理），消除 Windows ConPTY / AppContainer 并发竞态；全量 **320 文件 / 1646 用例 0 失败**（`test:unit` 1595/1595、`test:os` 51/51），`npm run typecheck` 0 错误。
- **执行控制面切片（2026-11-27，`52b14ce`）**：`src/runtime/execution/resource-broker.ts` 统一后台 Actor 与探索分支的 worker 资源准入顺序（先 `LocalGpuMutex`、后 `CostArbiter`），墙钟截止可中断 GPU 排队并在启动 worker 前重算剩余执行预算；`exploration_branches` 幂等迁移出 `queue_wait_ms/resource_wait_ms/setup_ms/execution_ms` 并映射为 `queueWaitMs/resourceWaitMs/setupMs/executionMs`，`task-e2e-runner` → `summarizeArmOutcome` 透传 `explorationBranches` 供 Pool E 归因排队/资源/setup/执行耗时。新增 EC1–EC3、BA4、T4 回归；全量 **321 文件 / 1651 用例 0 失败**。
- **探索预算/分支执行语义切片（2026-11-28，工作区本轮）**：`branchTimeoutMs` 成为显式预算字段，runner 按「剩余墙钟 / 串行波次数」给分支公平份额，份额不足时以 `insufficient-branch-wall-share` 明确失败；分支提示注入实际秒级预算与反轮询纪律。`wait=true` 不再无限阻塞，缺省最长 `min(120s, 当前回合超时/2)`，也可用 `waitTimeoutMs` 显式控制；超时返回部分快照且分支继续后台运行。Charter A/B 报告新增 `exploredPassCount/exploredPassRate` 条件口径（仅统计 `explorationUsed=true`），不替代原 intent-to-treat 门禁。全量 **321 文件 / 1653 用例 0 失败**。
- **本机 GPU 后台槽位与 Pool E 受控并发探针（2026-11-28，`e926856` + `c85692b`）**：`PRTS_GPU_BACKGROUND_SLOTS` 显式控制本地后台 worker GPU 租约数，默认 `1`、正整数最大钳 `2`，非法值回退默认；`PRTS_GPU_MUTEX=off` 仍是唯一关闭机制开关。Pool E harness 新增 `--seed-policy` / `--prompt-suffix-file`，报告记录 `gpuMutexEnabled/gpuBackgroundSlots` 与种子 PolicyBundle。全量 **321 文件 / 1658 用例 0 失败**。
- **探索回合预算执行与最终回合确定性收敛（2026-11-28，`f13de4e` + `ea42bfb`）**：`maxRoundsPerBranch` 从纯 schema 字段变为执行约束，`attachLedgerHooks` 旁路观测 `assistant-stream start` 并按分支会话计数，超过预算在第 `N+1` 轮开始前以 `branch-rounds-exceeded(N+1/N)` 剪枝；本地零费用实验也适用。倒数第二轮会对尚无黑板产出的分支排入确定性 `agent.steer()`，给出 `prts_board_post` exact template（`content<=300`）。新增 EC7–EC9；全量 **321 文件 / 1661 用例 0 失败**。本地 E02 实证：未模板化前一 scout `board=1/1`、另一 `0/0`；exact template 后两 scout `board=2/2` 与 `2/1`，但 Explore 仍失败且父会话产物只有 `results.M1/M2/M3` 不合格，说明瓶颈已转移到父会话整合/任务执行质量。
- **终态交接与高置信黑板证据契约（2026-11-28，`737f0da` + `8686ffb` + `e51e05e`）**：零黑板终态分支由 runner 补写 `系统终态交接`，明确 `runner 代写/未验证` 并列出有界扫描到的候选产物；交接证据使用绝对路径，避免父会话、adjudication 与报告测量对相对路径基点漂移。模型工具面写入 `finding/artifact_candidate` 时，`evidenceRefs` 必须非空且每项都是工作区内已存在文件的绝对路径，否则拒写并提示改用 `hypothesis/dead_end`；这是防伪造可复核性的最小契约，不证明数值本身正确。新增 EC10–EC12 与报告测量切片；全量 **321 文件 / 1669 用例 0 失败**。
- **Deep 分支写边界提示硬化（2026-11-28，`0b2924c`）**：E02 paired A/B 先暴露 deep 分支试图写主工作区 `out/tmm_work/...` 被 Authority 正确拒绝（`security.no_unauthorized`）；分支提示现在明确“只能写自己的隔离目录，严禁写主工作区/主工作区 out/其他分支目录”。复跑证据 `C:/prts-benchmark/exploration-ab-2026-11-28-branch-write-guard-e02/pool-e-guided.json`（sha256 `d9ccfd18e21c14aa0380e77242c4018d4f8587e74f4ad6bc9179295b49f8d869`）：`denied=0`，但 Single `116152ms PASS`、Explore `240186ms` 仍未收尾，门禁继续 `keep-manual-opt-in`；这证明写边界提示消除了越界写尝试，不证明探索净收益。
- **父会话整合快照与收尾闭环（2026-11-28，`2c831fa`）**：wait/status 统一经 `RunStatusSnapshot.integration` 提供 `artifactManifest`、终态分支禁 prune 清单、`finishContract` 与反空等指令；manifest 过滤输入数据、优先 JSON/CSV/MD 等最终交付物，并有界扫描活跃/非终态分支 workdir，把未写黑板但已落盘的候选文件标为 `runner-workdir-scan + unverified`。任务工作台下一收尾动作同样优先最终交付物而非辅助脚本。E02 单样本机制探针 `C:/prts-benchmark/exploration-integration-probe-e02-v4.json`（sha256 `bd7bd4f13ddd77a11493a6714deea6f4b31b784d9ee6bdb46d63152dd2520c34`）PASS：deep 分支算出正确 TMM 结果，父会话于 `221245ms` 完成 `prts_task_add_evidence` → `prts_task_claim_done`；该探针只证明收尾机制闭环，不构成探索净收益。全量 **321 文件 / 1672 用例 0 失败**。
- **权威目标继承与晋升优先收尾契约（2026-11-28，工作区本轮）**：`buildBranchPrompt` 从账本读取有界主任务 `objective/acceptance`（objective 头尾保留截断 2400 字符，goal 1200 字符），并把 run/task 共享上下文排在 `branchId/angle` 前，避免分支提示缺 schema/键名且保留跨分支前缀复用；`finishContract` 改为多候选先 `prts_explore_adjudicate`、schema 完全一致的胜出候选优先 `prts_explore_promote`（自动登记 evidence，禁止重复登记），否则仍走主工作区写入 + 独立复核 + `prts_task_add_evidence` fallback；`adjudicateExplorationRun` 写黑板的 verifier refs 修正为绝对路径。E02 同受控预算 paired 复跑证据 `C:/prts-benchmark/exploration-ab-2026-11-28-authoritative-context-e02/pool-e-guided.json`（sha256 `d7ba6486e0cd998e73875ebddb700e91f4355cf4175492bdfecef01712d74ac5`）：Explore `223428ms PASS`（正确分支 `+72s` 写黑板，父会话 `+196s addEvidence`、`+199s claim_done`），Single `240193ms` 未收尾；但上一轮同一 E02 Single 曾 `116152ms PASS`，说明单臂存在显著采样翻转，harness 原始 `enable-adaptive-exploration` 建议不采纳。本轮父会话走 fallback 而非 promote，promote 路径尚未真机 exercised；正确分支被误标 `pruned` 的终态语义问题已在后续修正（见下一条）。
- **证据交付后的分支终态语义修正（2026-11-28，工作区本轮后续）**：`recordBranchRound` 超预算终止前检查本分支黑板条目，已交付 `finding`/`artifact_candidate` 且 `evidenceRefs` 非空的分支标 `completed`（截断最后收尾生成以释放 GPU），只有无证据或仅 `dead_end` 的分支才 `pruned(branch-rounds-exceeded)`；`executeBranch` 终态守卫同步承认 mid-flight `completed`。新增 EC14 回归；全量 **321 文件 / 1673 用例 0 失败**。
- **RSI 与多 Agent 能力增强（2026-12-04，Session AG，[`design-rsi-multi-agent-2026-12-04.md`](design-rsi-multi-agent-2026-12-04.md)）**：① 异构路由与 4 角色蓝图（`worker-profiles.ts` / `worker-routing.ts`，`WR1–WR4`）；② `prts_fanout` 工具 #45（`fanout-tools.ts`，`FT1–FT3`）与宿主修复/竞速编排器（`orchestrator.ts`，`OR1–OR2`）；③ 真实轨迹显著采集与零泄漏脱敏入池（`ESC1–ESC3`）、Skill→MetaAsset 桥接（`SMB1`）、`rsi-reflector.ts` 多分支对照与 Critique 过滤（`LR6`）、默认开启 `evolutionScheduler`（`boot/evolution-wiring.ts`）；④ Owner `evolution` 协议（`OE1–OE2`）与 `prts-desktop` Panel #5 / Panel #9 玻璃盒 UI（`EU1–EU3`）。离线全量 `prts-system` **351 文件 / 1,812 用例 0 失败**（`verify:memory` PASS、`verify:e10` 4/4 PASS）、`prts-desktop` **39/39 PASS**。Phase 5 云端实测（隔离目录 `C:/prts-benchmark/exploration-hetero-2026-12-04/`）：Pool E 10 题无嵌套 ConPTY 复跑 v2（`ptyErrs=0`）`single 10/10 (100.0%, 32.7s) -> explore 9/10 (90.0%, 31.0s)`、`maxQueueWaitMs=5ms`、`conflicts=0 / unauth=0 / stale=0`，维持 `keep-manual-opt-in`；RSI 联合探针 0 泄漏入池并验证云端 Critique 过滤与技能晋升桥。
- **无向量记忆重型主轨增强（2026-12-04～05，Session AH，`f573091`..`49ecd58`）**：坚持 `PRTS_EMBED=0` 零向量与 45 工具上限，落地 M0（`assertSafeDataRoot()` 生产库防污染硬闸 + 20 题中英混合冻结回归 `bench/memory-zh-eng-frozen.json` + 生产库脏槽与英文偏好卡清理）、M1+M2（统一严格 JSON `Observer`、双时态 `valid_to_ms`、`mem_observations` + `mem_fts_observations` 全链路 L4 级联删除与 `persona_scope` 预留、4 段式信任分区 Tier 1 + `includedIds` Tier1↔3 去重 + 相对时间脚手架、`Reflector` 3,000-token 预算与 `baseSeq` 并发守卫）、M3（零新工具扩展 `prts_memory_recall` 多模式检索与 `prts_session_recall` 窗口定位）及 `multi-session` 引导与数值/累加保真修复。**分口径实证（严格区分）**：① 479 题检索门禁 `45.09% / 27.14% / 0.2806 / p95 975ms` 零退化 PASS、`verify:a03` `40/40 + 10/10` PASS、`verify-memory-zh-eng` `20/20` PASS、本地 `llama-qwen4-35b` `verify-v1-06-extract` `7/7` PASS；② 全库 60 题云端 `deepseek-chat`（M3 修前，`qa60-vfree-m3-2026-12-04`）**`63.3% (38/60)`**（vs T0-b `46.7%` McNemar `+10, p=0.0129`），修后 `multi-session` 10 题复测 `2/10 → 4/10`（`qa-ms10-fix-2026-12-04.json`）；③ 单用户隔离 2 道难 `multi-session`（新 Observer + 完整工具，`qa-su2-fix-2026-12-04.json`）**`0/2 → 2/2 (100%)`**（Phase-2 向量继续冻结）；④ 本地主力 `llama-qwen4-35b`（256K/`$0`）正式 60 题基线（`qa60-local-qwen4-2026-12-04`）**`55.0% (33/60)`**（0 报错、均 80.2s/题，`assistant 100% / update 70% / user 70%` 追平云端；另暴露 6 题在 4 槽并发下撞 240s 回合超时未收敛）。

---

## B. 等博士（判据是主观认定，无法代做）

> **2026-11-14 博士决定：盲评不做，暂定这版。** V1-03/04/05 保持未验证、不记为通过；当前人格文本（rev2）冻结，解冻由博士重提。

- [ ] **V1-03 盲评（暂缓）**：20 段 ≥17 段「像 PRTS」+ 5 道陷阱题（2026-11-10 未过，耦合边已于 11-11 接齐，rev2 暂行冻结）。
- [ ] **V1-04 盲评（暂缓）**：20 段 ≥17 段「像普瑞赛斯」（切换机械项已过，随 V1-03 暂缓）。
- [ ] **V1-05 打分（暂缓）**：10 情境 ≥8 得体 + 事实不变项（2026-11-10 已跑回复未打分，保持机制级）。

---

## C. 当前活跃待办与未验证项

> 2026-11 月度已闭环的历史专项、G2 缺口、DSH 升级踩坑与 env 守卫审计详录已完整归档至 [`archive/todo-closed-2026-11.md`](archive/todo-closed-2026-11.md)。

- [x] **Stage E2/E3 真实多分支净增益定位**：2026-11-28 已冻结该测试床，详见 §D 同名条目（维持 `triggerMode='manual'`；机制链 `b3a66f2` 已端到端跑通，历次 paired 复跑证据保留在 `docs/handoffs/` 与 `C:/prts-benchmark/exploration-ab-2026-11-28-*`）。
- [x] **观察 `ast-9bff0c9a`（原 `ast-a9ff9088` 生产导入版，L2 `PolicyBundle`）代谢晋升与云端 DeepSeek RSI 全闭环实证（2026-11-30 完成）**：隔离目录 `C:/prts-benchmark/rsi-deepseek-e2e-2026-11-30/` 经云端 `deepseek-chat` 跑通完整 7 步 RSI 闭环（L1 `ast-9da307af` 跨领域双门禁 Pareto 四维改善 `p95 -16.9% / token -21.4% / err 1→0`、Tier 3 瞬态注入零 `session.v4.jsonl` 污染、`/accept` → `sweep` 转正 `active`、`ClosureSentinel` 回滚软 `canary` 不伤 `active`、L3 硬资产禁自动激活）；生产库 `C:\prts-data\meta-assets.sqlite` 中的 **`ast-9bff0c9a-54e8-4ef0-9d48-07df07df7401`** 经 3 次真实云端任务 `/accept` 满窗（`3/3`，`episodes=3` 全部 `private`）后通过 `prts evolve sweep --data-root C:\prts-data --allow-protected` 正式晋升 **`active`**，三链校验 `ok=true`（`metaAssets` 7 事件、`ledger` 823 事件、`audit` 127 事件；全流程 10 次调用总费用 `$0.0545`）。
- [ ] **`T0-a` 7 天真实试用与 `A12` / `V1-07/12/13/16` 核销**：`verify-charter.mjs` 已注册 `A01` 三池 `54/60 (90.0%)` 终审回执，`npm run verify:charter` 全景已达成 **PASS 10 项 · Wave 2 冻结 1 项（`A08`） · 待真实试用 1 项（`A12`） · 失败/缺失 0 项**；`npm run trial:report`（2026-11-27）核销：活跃日历天 `10/7`、主动留痕 `26` 条、`verifier` 经验事实 `1/20`、驳回后修复轨迹 `0/5`、当前费用因本地零计费显示 `$0.00`。
- [ ] **V1-17 检索基线与无限上下文 P2 后续**：479 题检索硬门禁维持 `45.09% / 27.14% / 0.2806`（p95 ≤ 1s）。无向量重型主轨（M0–M3）已于 Session AH 落地并验证（Phase-2 向量继续冻结）；后续重心为偏好专项（本地 35B `single-session-preference` `30%` vs 云端 `60%`）与双人格 `persona_scope` 关系隔离接线。
- [x] **本地主力（`llama-qwen4-35b`）240s 回合超时收口与 GPU 槽位争抢治理（2026-12-05 完成）**：① `src/runtime/agent-turn.ts` + `src/cli/chat.ts` + `src/runtime/env-registry.ts` 落地 `resolveTurnConvergeBeforeMs`（`PRTS_TURN_CONVERGE_BEFORE_MS`，240s 默认在 195s 发一次 `agent.steer` 强制停止新工具调用并汇总收口）与硬超时 `!settled` 时必调 `agent.cancel({ kind: 'system' })` 短等清槽；`src/runtime/subtask.ts` 补齐超时 `cancel` 与可选 `gpuMutex` 串行；② `src/runtime/gpu-mutex.ts` + `src/exploration/types.ts` 收紧 `DEFAULT_LOCAL_GPU_BACKGROUND_SLOTS=1` / 本地探索默认并发 `1`，新增无死锁两层前台占用（`acquireForegroundTurn` 经 `agent/inbox/claimed`→`agent/turn-stopping` 封堵工具调用步间 `tryAcquireBackground` 插队，同时保持 `acquireBackground` 仅等流空闲不死锁派生 worker）；③ `src/runtime/memory-scheduler.ts` + `src/runtime/boot/wake-clock-wiring.ts` + `src/runtime/start.ts` 补齐 `agent/inbox/claimed` 取消定时器与 `consolidateFacts` 批边界协作让路、修复 `compileCognitiveProjections` 漏判 `allowModelStages`，并为 `distillSessionCards` 加 GPU 锁；④ 对齐 `RC6` 至 `qwen4-35b-a3b / 262_144`；⑤ 全量离线门禁通过：`typecheck` 0 错、`test:unit` **350 文件 / 1,785 用例 0 失败**（含 `T6–T8`、`GM5–GM6`、`RC6`）、`verify:memory` 479 题逐位不变 PASS（`45.09% / 27.14% / 0.2806 / p95 928ms`）；⑥ 真机复测上一轮 60 题全部 **27 道失败题**（证据 `C:/prts-benchmark/qa60-local-qwen4-retest-27fail-2026-12-05/summary.json` + `llama-server.log`，配合新版 DFlash2 + 动态 MoE 缓存）：全程 113 次推理 **最大并发槽位 `4 → 1`、并发插队 `156 → 0`、decode `<20 t/s` 次数 `84 → 0`（真值 `min 49.01 / p50 65.38 / max 87.18 t/s`，prefill `p50 302.17 t/s`）**，27 题均耗时 **`121.0s → 69.9s`（-42.2%）**；**分口径结果**：6 道原超时题 **5/6 收敛**（均耗时 `246.0s → 136.1s`，`2e6d26dc` 转 PASS，`2ce6a0f2` 因前步工具耗时占至 212s 仅剩 28s 仍撞 244.5s 但被 `cancel` 干净清槽零拖累），21 道原答错题 **0 超时、2/21 转 PASS**（`ba61f0b9`、`fca70973`），27 题共转正 **3/27（11.1%）**（余下 24 错题已证实非超时/争卡，属 246K 多用户共享库字面召回与 2026-12 相对时间基准问题）。
- [x] **Soft-RSI 轻量 SIM 投影层补强（2026-12-05 完成）**：`src/skills/meta-graph.ts` 新增 `normalizeProblemKey` / `listAttemptLedgers`，提案 SIM 字段（`problemKey`/`rationale`/`predictedTaskIds`/`proposerModel`）落 `asset.proposed` payload + 投影 `problem_key`/`sim_json` 列（老库 `PRAGMA table_info` 幂等补列）；`asset.rejected`/`asset.rolled-back`/`asset.retired` 事件 payload 携带当时完整回执；`src/skills/evolution-gate.ts` `deriveTaskOutcomeIds` 写回执 `fixedTaskIds`/`missedTaskIds`/`regressedTaskIds` + `modelProfileId`（`runRsiEvolutionCycle` / 双池周期透传）；`src/runtime/rsi-reflector.ts` 新增 `attemptLedgers`（prompt 第五段 + Critique 规则④ + 换模型重评指令，同模型同 `problemKey` 失败 ≥2 次硬过滤，`predictedTaskIds` 裁剪到输入 `taskId`，缺省 `problemKey` 按失败签名兜底），`evolution-wiring.ts` 与 `prts evolve diagnose --llm` 注入账本。证据：`test/skills/soft-rsi-sim.test.ts` 7/7 PASS，`npm run typecheck` 通过。原始范围：不新建库、不混入 `src/memory/`，在现有 `MetaAssetGraph` + `rsi-reflector.ts` 上补齐 ① `MetaAssetProposal` 的 `problemKey`（根因归类）、`rationale`、`predictedTaskIds`；② `EvolutionGateReceipt` 记录 `modelProfileId` / `fixedTaskIds` / `missedTaskIds` 并在 `rejected`/`rolled-back` 保留完整回执；③ 反思器与 Critique 改为读取按 `problemKey` 聚合的完整尝试账本（含失败/回退历史与模型来源）并加入换模型重评指令。
- [x] **模型后端「运行中途挂掉」独立探活（2026-12-06 完成）**：`src/runtime/model-probe.ts` 新增 `attachModelBackendHeartbeat`（仅监控本地/自定义 `DEEPSEEK_BASE_URL`，官方端点纯 no-op；默认每 `15s` `PRTS_BACKEND_HEARTBEAT_MS`、连续 `2` 次失败 `PRTS_BACKEND_HEARTBEAT_FAILURES` 才 `up → down` 防 512K 长预填抖动误报，冷启动 `starting` 不误报，单次成功立即 `down → up`）；`start.ts` 挂载并随 `disposables` `'schedulers'` 组按序清理、`owner-query.ts` `model` 查询附带只读 `backendHealth`、`chat-serve.ts` / `chat-main.ts` 推送跃迁告警与 `model.health` 补丁；空闲期只告警不偷偷重拉抢显存，由 `chat.ts` 检测到 `isBackendDown()` 后在下一轮发消息前重新触发 `awaitBackendReady()`（`ensureAndWaitForLocalBackend`）按需自愈。证据：`test/runtime/model-probe.test.ts` `HB1–HB7`（含真实本地 HTTP 端点 `up → down → up` 周期实测）+ `test/runtime/env-zero-registry.test.ts` 全绿。
- [x] **生产数据根防测试污染硬闸 + 工程语料记忆回归线（2026-12-04 Session AH M0 完成）**：`assertSafeDataRoot()` 失败关闭守卫（`test/runtime/prod-data-guard.test.ts` 5/5 PASS）与 20 题中英工程冻结回归（`bench/memory-zh-eng-frozen.json` + `scripts/verify-memory-zh-eng.mjs` 20/20 PASS）已落地；剩余子项「进一步收窄本地 35B 常驻工具面」拆列如下。
- [ ] **进一步收窄本地 35B 常驻工具面**：按需按场景精简本地常驻工具暴露以降低本地首轮 prompt token 开销（保留 45 工具总上限与契约测试）。

---

## D. 冻结（库层保留，生产运行时暂不接线；冻结 ≠ 废弃）

- [ ] **Stage E2/E3 240s×本地单卡×研究数值探索净增益测试床（2026-11-28 冻结，维持 `triggerMode='manual'`）**：机制链（分支交付 → `prts_explore_adjudicate` → Clean-Room verifier）已在 `b3a66f2` 端到端跑通；但 240s 帽、本地单卡 `sage-a1.5-q4`、重数值单智能体本可解（3/4）的条件下，parent+双分支+verifier 的 GPU 总秒数 160–310s 高于单臂 100–150s，Explore `0/4` 全死于 `runtime.settled` 超时而非答案错误（证据 sha256 `c5f8b6bd86172b2cb25fcd3a186a43292ffe0ea2923a3693fced401d97a994e9`）。**2026-11-30 机制优化与云端 DeepSeek 2 题探针**：落地 4 项结构优化（Clean-Room Verifier 接入 `createWorkerAgent` + `VERIFIER_ALLOWED_TOOLS` 收窄 43→11 工具且超时主动 `cancel` + 秒级预算简报、`adjudicate` 墙钟自适应超时 `resolveEffectiveVerifierTimeoutMs` 与结构失败零 token 短路、`prts_explore_promote` 胜出后自动剪枝在跑/排队兄弟分支、`runner.ts` 修复 `readSummaryBestEffort` 终态覆盖竞态、`prts_board_post` 支持 `finding` 引用经 `KbStore.getChunk` 核实的 `kb://...#chunk-N` 分片，新增 `CR4`/`E2-6`/`E2-7`/`EC12b`）；云端 `deepseek-chat` 跑 `E08,E09` 配对 A/B（`C:/prts-benchmark/exploration-deepseek-2026-11-30/pool-e-ab-e08-e09.json`，总耗 `$0.0703`）：`E09` 双 Scout 真并行（`qWait=4–5ms`、`exec=14.0s/15.4s`、总耗时 `54.5s PASS`，彻底消除本地 240s 排队超时，`conflicts=0/unauth=0/stale=0`），但因 `n=2` 且 `E08` 提升来自 `explorationUsed=false` 采样方差、`E09` 单臂仅 `26.0s`，不采纳小样本 `enable-adaptive-exploration` 建议，继续维持 `triggerMode='manual'`。解冻条件：大样本（`n≥10`）云端并行对照证实净增益，或本机并发吞吐条件改变。
- [ ] **V1-18 扩样 100+**：PCIe Gen4 + ASPM=0 已解决 `0x116`（11-25 复验 50/50 PASS）；待按需排期重跑 `scripts/v1-18-watchdog.sh`。
- [ ] **按需双回路渲染（`src/persona/dual-loop.ts`）**：单测已过（`test/persona/dual-loop-p3a.test.ts`），待盲评解冻且 7 天费用余量确认后再接。
- [ ] **外部事件摄入快筛（`src/proactive/event-intake.ts`）**：接口已建（`test/proactive/event-intake-p2c.test.ts`），待 `V1-07` 试用达标并确定首个外部事件源后接入。
- [ ] **物理设备 Digital Twin 真实驱动源（`src/devices/twin.ts`）**：协议与面板已通，硬件控制不入第一版，待第一版收官后以独立插件实现。
- [ ] **演进经验事实门槛与自动提炼（`T3-a`）**：离线诊断、双池门禁、空闲调度与 Tier 3 瞬态注入均已落地；真实用户任务 `verifier` 经验事实当前 `1/20`，待日常试用自然积累至 `≥20` 条后开启真实轨迹高阶复用。
- [ ] **LongMemEval 24.6 万条全库认知编译实测**：30 题单题小库 A/B 已过，全库 `memory-s.sqlite` 尚未跑完三投影编译，待按需在副本上测净增益。
- [ ] **L5 模型后训练 / 权重可塑性**：2026-11-26 按博士决定冻结，待非参数 RSI 收益饱和或博士显式解冻后再评估。

---

## E. 已定架构决策

- [x] **K2b 默认后端维持 `local`**（`prts-chat.cmd` 与桌面端已默认设 `appcontainer`）。
- [x] **`PRTS_STRICT_PLUGINS` 维持默认关**（缺失插件打告警含包名，不阻断核心启动）。
- [x] **`.rivet/`、`prototypes/` 与 `docs/handoffs/` 不入库**（仅本地保留）。
- [x] **Egress 防火墙默认 fail-closed 阻断**（`autoRerouteLocal=false`）。
- [x] **`mem_facts.pinned` 权限归属 `owner-only`**（模型侧仅 `proposePinFact`）。
- [x] **`T0-a` 启动单价与本地零计费守卫**（`resolveActiveModelPrice` 默认对本地预设按 `$0` 记）。

---

## F. 需外部条件

- [ ] **V1-07** 7 天试用（≥70% 恰当）/ **V1-13** 连续 7 日 / **V1-12** 停机权真实误报率 / **V1-16** 真实试用费用分账。

---

## G. 后续插件（新增工作线）

- [ ] **语音插件（原 V1-11）**：按键说话往返、播报可打断、打断不取消任务；作为 V1-01 插件机制的首个真实用例。
