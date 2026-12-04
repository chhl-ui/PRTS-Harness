# PRTS 待办清单

> 详细判据与恢复命令见 [`PENDING-2026-11-05.md`](PENDING-2026-11-05.md)；已闭环历史记录与审计详录见 [`archive/todo-closed-2026-11.md`](archive/todo-closed-2026-11.md)；探索架构设计见 [`design-long-task-exploration-2026-11-26.md`](design-long-task-exploration-2026-11-26.md)。
>
> 最后更新：**2026-12-04**（Session AG 完成「PRTS RSI 与多 Agent 能力增强」两仓落地与 Phase 5 云端实测：① 异构路由与 4 角色蓝图（`worker-profiles.ts` / `worker-routing.ts` / `policy-bundle.ts` / `route-controller.ts`）：单分支只读默认本机 `\$0`，并行/编码/分析/Clean-Room 盲验在有 Key 且未超月顶 `\$5.00` 时路由云端 DeepSeek（绕过 `LocalGpuMutex` 解锁并发），否则确定性回落本地；② `prts_fanout`（第 45 个 `prts_*` 工具，`PRIMARY_ONLY_TOOLS` 硬锁深度 = 1）与宿主编排器（`orchestrator.ts`：`autoRepairRounds: 0 | 1` 自动修复复验 + `strategy: 'race'` 首胜剪枝）；③ RSI 真实燃料飞轮：`episode-recorder.ts` 对齐 `pwsh` 非零退出码并采集显著未绑定回合为 `private`，`episode-sanitize.ts` 提供零泄漏白名单预览，所有者经 `evolution.capture` 转 `synthetic`；`skill-meta-bridge.ts` 桥接旧技能；`rsi-reflector.ts`（`llm-reflector.ts` 纯重导出保无环）支持多分支反事实与 Critique 过拟合过滤；`evolutionScheduler` 默认开启且仅消费非私有样本；④ Owner 协议与 `prts-desktop` 玻璃盒 UI：新增 `what: 'evolution'` 与 `evolution.capture | reflect | sync-skills`，Panel #5 RSI 飞轮卡与脱敏审批流、Panel #9 分支角色与 `LOCAL $0`/`CLOUD` 徽章；⑤ 双仓离线基线：`prts-system` `typecheck` 0 错、`test:unit` **342 文件 / 1,761 用例**、`test:os` **9 文件 / 51 用例**（合计 **351 文件 / 1,812 用例 0 失败**）、`verify:memory` 479 题零退化 PASS（p95 `944ms`）；`prts-desktop` **39/39 PASS**；⑥ Phase 5 云端实测（全隔离，零触碰 `C:\prts-data`）：Pool E 10 题配对 A/B 无嵌套 ConPTY 复跑 v2（`ptyErrs=0`，`task-e2e-runner.ts` 补齐拦截 Arm A `prts_fanout`）达成 `single 10/10 (100.0%, 32.7s) -> explore 9/10 (90.0%, 31.0s)`、`usedExplore=8/10`、`maxQueueWaitMs=5ms`、`conflicts=0 / unauth=0 / stale=0`，因单体已 100% 且中位墙钟降幅未达 15%，门禁严格裁定 `keep-manual-opt-in`；`npm run verify:e10` PASS（4/4）；RSI × 多 Agent 联合探针 0 泄漏入池、云端 Reflector+Critique 产出 2 条提案并拦截 1 条过拟合提案。详见 [`design-rsi-multi-agent-2026-12-04.md`](design-rsi-multi-agent-2026-12-04.md)。此前 Session AF 详见 `docs/handoffs/HANDOFF-20261203-session-af.md`）。

---

## 0. 初版范围与本地后端变更

- **V1-11 语音移出初版**（2026-11-05 博士决定）：`src/` 零音频代码，改为后续作为独立插件实施，作为 V1-01「可选功能插件化」的首个真实用例。
- **本地推理底座定案（2026-12-04 升级至 `llama-qwen4-35b`，保留 `llama-sage-q4/q8` 回退）**：
  - 原 Strata 6 次触发 `0x116` VIDEO_TDR_FAILURE（2026-11-25 确认物理链路为 PCIe 5.0 Riser + ASPM，BIOS 锁 `PCIe Gen4 ×16` + `ASPM=0` 后 `Replays 0→0`，50 题 `A02` 本机 `50/50 PASS`；详录见 [`strata-crash-rootcause-2026-11-14.md`](strata-crash-rootcause-2026-11-14.md)）。
  - `strata` 已从 `listSelectableProfiles()` 移除（仅保留兼容解析）。2026-12-04 本机升级至 `llama.cpp b12977 (CUDA 13.5)` + `Qwen4-35B-A3B UD-Q4_K_XL`（`llama-qwen4-35b`，`127.0.0.1:18080`，256K 工作窗口，`--n-cpu-moe 33` + `-ot per_layer_token_embd=CPU` + `q8_0` KV + MTP；核显输出下 5080 空载 568 MiB）：实测 42.8K 针尖 100% 召回且 decode **69.4 t/s**、`verify-v1-06-extract` **7/7（10/10 召回）**、`verify:e2e` 12 题全运行时基准 **12/12（100%，均耗时 71.0s）**；巩固/摘要统一走 `resolveConsolidateOpenAiTarget()` / `resolveSummaryOpenAiTarget()` 跟随 `:18080`。
  - **纪律**：本机保持「单一生成模型（`llama-qwen4-35b`）+ CPU `bge-m3` 嵌入」共存；启动 `llama-server` 保持默认参数（勿裸传 `-np 1`，避免禁用 `kv_unified` 触发 CUDA 非法访存；`b12977` 在 `sm_120` 上已实测支持 `q8_0` KV + `-fa on`）。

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
| V1-06 记忆 | ✅ | ✅ | 链路 + 真机提炼质量 7/7 PASS；T1-a 心智卡后复验 7/7 PASS |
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
- [ ] **V1-17 检索基线与无限上下文 P2 后续**：479 题检索硬门禁维持 `45.1 / 27.1 / 0.2806`（p95 ≤ 1s）。P1 四路线与摘要腿已证伪（[`design-unbounded-context-2026-11-14.md`](design-unbounded-context-2026-11-14.md) §11.5–11.7）；后续重心在写入表示（事实/心智卡抽取、偏好专项与 50 题级 QA 评测）。
- [ ] **模型后端「运行中途挂掉」独立探活**：`model-probe.ts` 已覆盖启动探活、本机冷启动延迟重探活（3s×20 次）与 20s 回合停滞探活，运行期心跳独立监测尚未单列。
- [ ] **生产数据根防测试污染硬闸 + 工程语料 E2E 回归线**（2026-12-02 试用复盘新增）：① 自动化验收/金丝雀脚本默认禁止写入生产 `C:\prts-data`（防测试指令被认知编译进长期策略）；② 进一步收窄本地 35B 常驻工具面；③ 固化“工程语料记忆回归 + 最小真机冒烟”防二次退化。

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
