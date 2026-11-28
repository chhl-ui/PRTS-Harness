# PRTS 待办清单

> 详细判据与恢复命令见 [`PENDING-2026-11-05.md`](PENDING-2026-11-05.md)；已闭环历史记录与审计详录见 [`archive/todo-closed-2026-11.md`](archive/todo-closed-2026-11.md)；探索架构设计见 [`design-long-task-exploration-2026-11-26.md`](design-long-task-exploration-2026-11-26.md)。
>
> 最后更新：**2026-11-28**（完成整合阶段预算感知与 adjudicate 指定复核路径切片 `b3a66f2`：`integration.budgetOutlook` 注入 run 墙钟与分支实测执行成本证据，finishContract 严禁整合期全量重算并定 adjudicate 为采信任一候选的指定独立复核路径，adjudicate 候选并行 cap 2 + verifier 90s 有界 + 异常降级 inconclusive 不毁矩阵；E01–E04 同受控复跑采用率突破（E02/E04 父会话真实派生 verifier）但 Explore 仍 0/4 全死于 GPU 时间算术而非答案错误，门禁维持 `keep-manual-opt-in`，240s 本地单卡研究数值测试床结论为结构性负收益，待博士定夺冻结/云端/重设计三选项；全量 **321 文件 / 1676 用例 0 失败**，`npm run typecheck` 0 错误，`C:\prts-data` 零污染）。

---

## 0. 初版范围与本地后端变更

- **V1-11 语音移出初版**（2026-11-05 博士决定）：`src/` 零音频代码，改为后续作为独立插件实施，作为 V1-01「可选功能插件化」的首个真实用例。
- **本地推理底座定案（`llama-sage-q4` 取代 `strata`）**：
  - 原 Strata 6 次触发 `0x116` VIDEO_TDR_FAILURE（2026-11-25 确认物理链路为 PCIe 5.0 Riser + ASPM，BIOS 锁 `PCIe Gen4 ×16` + `ASPM=0` 后 `Replays 0→0`，50 题 `A02` 本机 `50/50 PASS`；详录见 [`strata-crash-rootcause-2026-11-14.md`](strata-crash-rootcause-2026-11-14.md)）。
  - `strata` 已从 `listSelectableProfiles()` 移除（仅保留兼容解析），本地主力切至 `llama-sage-q4`（`127.0.0.1:18080`，128K 工作窗口）与 `llama-sage-q8`（64K）；巩固/摘要统一走 `resolveConsolidateOpenAiTarget()` / `resolveSummaryOpenAiTarget()` 跟随 `:18080`。
  - **纪律**：本机保持「单一生成模型（`llama-sage-q4`）+ CPU `bge-m3` 嵌入」共存；启动 `llama-server` 保持默认参数（勿裸传 `-np 1`，避免禁用 `kv_unified` 触发 CUDA 非法访存）。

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

---

## B. 等博士（判据是主观认定，无法代做）

> **2026-11-14 博士决定：盲评不做，暂定这版。** V1-03/04/05 保持未验证、不记为通过；当前人格文本（rev2）冻结，解冻由博士重提。

- [ ] **V1-03 盲评（暂缓）**：20 段 ≥17 段「像 PRTS」+ 5 道陷阱题（2026-11-10 未过，耦合边已于 11-11 接齐，rev2 暂行冻结）。
- [ ] **V1-04 盲评（暂缓）**：20 段 ≥17 段「像普瑞赛斯」（切换机械项已过，随 V1-03 暂缓）。
- [ ] **V1-05 打分（暂缓）**：10 情境 ≥8 得体 + 事实不变项（2026-11-10 已跑回复未打分，保持机制级）。

---

## C. 当前活跃待办与未验证项

> 2026-11 月度已闭环的历史专项、G2 缺口、DSH 升级踩坑与 env 守卫审计详录已完整归档至 [`archive/todo-closed-2026-11.md`](archive/todo-closed-2026-11.md)。

- [ ] **Stage E2/E3 真实多分支净增益定位与策略进化（当前维持 `triggerMode='manual'`）**：执行控制面 `52b14ce`、报告遥测 `736470d`、预算/等待语义切片与本轮 GPU 后台槽位切片 `e926856` / 实验自描述 harness `c85692b` 已落地。2026-11-28 本机 `sage-a1.5-q4` 双槽受控复跑 `E02/E03/E06`（`240s/臂`，`PRTS_GPU_BACKGROUND_SLOTS=2`，隔离 seed policy `localMaxConcurrent=2`，benchmark suffix 显式 `budget.maxConcurrent=2`；证据 `C:/prts-benchmark/exploration-ab-2026-11-28-slot2-concurrent/pool-e-guided.json`，sha256 `90b5be22a035f38e989450e762467f061fd1d843464a8b25eb171ad112641a38`）：`usedExplore=3/3`，6 条 scout 全部真重叠，`queueWaitMs=3–5ms`、`resourceWaitMs=0–1ms`、`setupMs=4–10ms`，本地后台准入瓶颈已消除；但 5/6 scout 精确 `branch-timeout` 于 60s（仅 E02 一条 34.0s 完成），Single `2/3`、Explore `1/3`、中位墙钟 `125.2s→240.2s`，门禁仍 `keep-manual-opt-in`。注意该复跑是资源机制探针，不是与原 guided 提示同条件质量对照。2026-11-28 后续父会话整合机制探针 v4 已证明 E02 可完成证据登记与完成声明（sha256 `bd7bd4f13ddd77a11493a6714deea6f4b31b784d9ee6bdb46d63152dd2520c34`），但仍只是单样本收尾闭环，不是净增益证据。下一轮不要再扩大 GPU 槽位。2026-11-28 同受控预算 E02 paired 复跑（sha256 `d7ba6486e0cd998e73875ebddb700e91f4355cf4175492bdfecef01712d74ac5`）首次让 Explore 臂 `223428ms PASS`，但 Single 臂当次 `240193ms` 未收尾、上一轮同题 Single 又 `116152ms PASS`，n=1 且单臂采样翻转过大，不能采纳 harness 原始 `enable-adaptive` 建议。分支终态语义已在本轮后续修正：已交付 `finding/artifact_candidate` 且 `evidenceRefs` 非空的分支超回合记 `completed` 而非 `pruned`（EC14 回归）。多题 paired 扩样已完成（E01–E04 r4 协议，证据 `exploration-ab-2026-11-28-terminal-fix-pool-e0104`）：终态语义修正生效（3 首分支 `completed` 干净交付 38–51s），但 Explore `0/4` vs Single `3/4`，门禁 `keep-manual-opt-in`。根因已从分支层转移到父会话时间预算结构：wait=100s 等待窗 + 串行 GPU 第二分支（resourceWait 38–51s）+ 未受约束的整合工作量，使父会话在 240s 臂帽内来不及登记证据；promote/adjudicate 采用率 0/4。父会话等待预算第一刀已落地：wait 有界等待新增证据就绪提前醒（高置信条目+终态分支即返回，EC15，全量 321/1674 通过），E01–E04 场景可把整合起点从 +100s 提前到约 +40–50s。提前醒复跑已完成（`exploration-ab-2026-11-28-earlywake-pool-e0104`）：wait 降至 45–90s 但 Explore 仍 0/4——根因确认在整合工作量本身：父会话把独立复核理解为全量重算，重数值任务复算成本超剩余预算，promote/adjudicate 采用率 0/4。下一刀（已落地，`b3a66f2`）：整合阶段预算感知与「adjudicate 即独立复核」强指令——`integration.budgetOutlook` 注入 run 墙钟态势与终态分支实测 `executionMs` 重算成本下限证据，finishContract 定 `prts_explore_adjudicate` 为采信任一候选（含单一候选）的指定复核路径、严禁整合期全量重算、inconclusive 显式非重算许可；`adjudicateExplorationRun` 候选并行（cap 2）、verifier 超时 90s 有界（不再继承整回合超时）、verifier 异常降级 inconclusive 不毁矩阵（EC16/EC17 回归，全量 321/1676 通过）。同受控复跑（E01–E04 r4，证据 `exploration-ab-2026-11-28-budgetaware-pool-e0104`，sha256 `c5f8b6bd86172b2cb25fcd3a186a43292ffe0ea2923a3693fced401d97a994e9`）：**采用率突破**——E02/E04 父会话真实调用 adjudicate 派生 verifier 会话，机制链首次端到端跑通；但 **Explore 仍 0/4 且全死于 `runtime.settled` 超时，无一人死于答案错误**：verifier 活跃窗 +151s..+215s 被 b2 串行执行（4/4 九十秒超时零产出）的 GPU 抢占拖垮，adjudicate 调用从未返回即撞 240s 臂帽；E01/E03 因分支 pruned/failed 无干净终态而未采用（E03 父会话自行发明 `prts_subtask` 当复核替身失败）。结构性结论：llama.cpp 并发不产生吞吐，parent+双分支+verifier 总 GPU 秒数 160-310s 对比单臂 100-150s，在 240s 帽、单卡、重数值、单智能体本就能解（3/4）前提下探索算术上不可能净收益；single 臂 E03 同样失败印证该题本身超预算。**该测试床配置（240s×本地单卡×research-numerical）继续调机制是强递减收益**；机制链对生产环境（预算更大/云端并行）成立。待博士定夺：A. 冻结此测试床结案转主线（推荐）；B. 云端付费实验验证净收益（需单独批准额度）；C. 重设计实验协议（不推荐本轮做）。云端付费实验仍需博士单独批准额度与范围。
- [ ] **观察 `ast-9bff0c9a`（原 `ast-a9ff9088` 生产导入版，`canary` L2 `PolicyBundle`）代谢晋升**：`0087928` 已打通 `loadedPolicy.sourceAssetId` → `recordTaskOutcome`、`owner/mutate` `asset.sweep` 及 `prts evolve status` / `import-asset --allow-protected` 入口，并已将 `ast-a9ff9088-2260-45c9-8c76-af1b4e897608` 正式导入 `C:\prts-data\meta-assets.sqlite` 为 **`ast-9bff0c9a-54e8-4ef0-9d48-07df07df7401`**（`soft/canary`，哈希链 3 事件 `ok=true`，进度 `0/3`）。日常使用经 `/accept` 或桌面端 `task.accept` 累计满 `canaryWindowRuns=3` 次后，通过 `asset.sweep` 或 `prts evolve sweep --data-root C:\prts-data --allow-protected` 核验晋升 `active`。
- [ ] **`T0-a` 7 天真实试用与 `A12` / `V1-07/12/13/16` 核销**：`verify-charter.mjs` 已注册 `A01` 三池 `54/60 (90.0%)` 终审回执，`npm run verify:charter` 全景已达成 **PASS 10 项 · Wave 2 冻结 1 项（`A08`） · 待真实试用 1 项（`A12`） · 失败/缺失 0 项**；`npm run trial:report`（2026-11-27）核销：活跃日历天 `10/7`、主动留痕 `26` 条、`verifier` 经验事实 `1/20`、驳回后修复轨迹 `0/5`、当前费用因本地零计费显示 `$0.00`。
- [ ] **V1-17 检索基线与无限上下文 P2 后续**：479 题检索硬门禁维持 `45.1 / 27.1 / 0.2806`（p95 ≤ 1s）。P1 四路线与摘要腿已证伪（[`design-unbounded-context-2026-11-14.md`](design-unbounded-context-2026-11-14.md) §11.5–11.7）；后续重心在写入表示（事实/心智卡抽取、偏好专项与 50 题级 QA 评测）。
- [ ] **模型后端「运行中途挂掉」独立探活**：`model-probe.ts` 已覆盖启动探活与 20s 回合停滞探活，运行期心跳独立监测尚未单列。

---

## D. 冻结（库层保留，生产运行时暂不接线；冻结 ≠ 废弃）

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
