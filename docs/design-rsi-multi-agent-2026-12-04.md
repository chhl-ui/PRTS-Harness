# PRTS 非参数自我改进（RSI）与多 Agent 能力增强设计及实证报告（2026-12-04）

> 日期：2026-12-04（Session AG）
> 范围：`c:\prts-system` + `c:\prts-desktop`
> 约束：`C:\prts-data` 全程未改动；L5 模型微调继续冻结；深度恒为 1 星形拓扑；严守 `K1–K6`、`U3` 与 `AB1–AB4` 单向依赖。

---

## 一、目标与边界

1. **异构并发与成本控制**：单分支只读侦察优先走本机 `\$0`（`llama-sage-q4`），并行扇出（`concurrency >= 2`）、编码、分析与 Clean-Room 盲验在具备云端 Key 且未超 `\$5.00`/月硬顶时路由至云端 DeepSeek（`prts-cloud`），绕过 `LocalGpuMutex` 解锁真并发；无 Key 或超预算时确定性回落本地。
2. **深度恒为 1 轻量化多专家协作**：在 Chat / Task / Exploration 主会话开放 `prts_fanout`（第 45 个 `prts_*` 工具），固化 `researcher` / `coder` / `analyst` / `verifier` 四角色蓝图，并在宿主编排层落地 `autoRepairRounds: 0 | 1` 自动修复复验与 `strategy: 'race'` 首胜自动剪枝。
3. **真实 RSI 飞轮与隐私脱敏入池**：显著未绑定回合（`toolCalls >= 3 || toolErrors > 0`）记录为 `private`，桌面端第 5 面板提供严格白名单脱敏预览（零正文/路径/入参），仅经所有者显式点击批准（`evolution.capture`）才写入 `synthetic`；`evolutionScheduler` 默认开启且仅消费非私有样本。

---

## 二、外部参考核查结论

- `@deepseek-ai/dsh-agent`（`node_modules/@deepseek-ai/dsh-agent`）：**直接复用**。同时核实 `CreateAgentOptions.seed` 为完整会话事件前缀分叉，禁止跨异构提供方直接复用。
- `Tianshu-harness`（`2d0b22e0`）：**借鉴设计**。借鉴单源角色蓝图（`profile-registry.ts`）、扇出批处理限幅与去重（`delegate-batch.ts`）以及缺失盲验提示 `detectVerificationGap`（`aggregation.ts`）；拒绝其 `AsyncLocalStorage` 隐式全局状态，坚持 PRTS 显式 SQLite 账本与 `Authority` 守卫。
- `deer-flow`（`e64bc8a3b`）：**借鉴设计**。借鉴 `batch_acceptance.py` 的逐项验收与 `finally` 确定性租约清理；Python 运行时不移植。

---

## 三、已落地架构与模块清单（Phase 1–4）

### Phase 1 · 异构多模型路由与 4 角色蓝图
- [worker-profiles.ts](file:///c:/prts-system/src/runtime/worker-profiles.ts)：定义 `researcher`（工具严格收窄为 `RESEARCHER_ALLOWED_TOOLS` 只读集）、`coder`、`analyst`、`verifier` 四角色及历史角色映射。
- [worker-routing.ts](file:///c:/prts-system/src/runtime/worker-routing.ts)：`createWorkerRouteResolver` 实现确定性路由（单分支只读本地 `\$0`；并行/编码/分析/盲验优先云端，无 Key 或触月顶回落本地）。
- [policy-bundle.ts](file:///c:/prts-system/src/skills/policy-bundle.ts)：L0 限幅 `cloudMaxConcurrent`（`1..5`）与 `workerRouting`（`auto | local | cloud`）。
- [route-controller.ts](file:///c:/prts-system/src/runtime/route-controller.ts) / [worker-agent.ts](file:///c:/prts-system/src/runtime/worker-agent.ts)：按子会话登记路由与精确计价。
- [store.ts](file:///c:/prts-system/src/exploration/store.ts) / [runner.ts](file:///c:/prts-system/src/exploration/runner.ts)：`exploration_branches` 幂等迁移 `strategy / profile / requested_route / route_target / resolved_model / repair_round`；云端分支绕过 `LocalGpuMutex` 并按 `cloudMaxConcurrent` 并发。
- 回归：`test/runtime/worker-routing.test.ts`（`WR1–WR4`）。

### Phase 2 · `prts_fanout` 工具（#45）与宿主编排器
- [fanout-tools.ts](file:///c:/prts-system/src/runtime/fanout-tools.ts) / [tool-profile.ts](file:///c:/prts-system/src/runtime/tool-profile.ts)：`prts_fanout` 列入 `PRIMARY_ONLY_TOOLS`，Chat（25）/ Task（37）/ Exploration（45）可用，硬锁深度 = 1；支持 `parallel` / `race`、去重、工作区路径收敛、父任务预算归集、污点回传主会话与 `verificationGap` 提示。
- [orchestrator.ts](file:///c:/prts-system/src/exploration/orchestrator.ts) / [adjudicate.ts](file:///c:/prts-system/src/exploration/adjudicate.ts) / [runner.ts](file:///c:/prts-system/src/exploration/runner.ts)：落地 `autoRepairRounds: 0 | 1`（Clean-Room 失败后最多 1 轮定向修复并复验）与 `strategy: 'race'`（首个高置信通过分支自动剪枝同组其余分支）。
- 回归：`test/runtime/fanout-tools.test.ts`（`FT1–FT3`）、`test/exploration/orchestrator-repair-race.test.ts`（`OR1–OR2`）、`test/runtime/tool-surface.test.ts`、`test/runtime/tool-profile.test.ts`。

### Phase 3 · RSI 真实样本采集、Skill 桥接、Reflector 升级与空闲调度
- [episode-recorder.ts](file:///c:/prts-system/src/runtime/episode-recorder.ts) / [episode-sanitize.ts](file:///c:/prts-system/src/runtime/episode-sanitize.ts)：对齐 `pwsh` 非零退出码为错误、记录脱敏 `errorSummary`，采集显著未绑定回合（`toolCalls >= 3 || toolErrors > 0`）为 `private`；`listPrivateCaptureCandidates` 提供严格白名单零泄漏预览。
- [skill-meta-bridge.ts](file:///c:/prts-system/src/runtime/skill-meta-bridge.ts) / [skill-inject.ts](file:///c:/prts-system/src/runtime/skill-inject.ts)：支持 `skills.sqlite` 活跃自采技能一键提名为 `MetaAssetGraph` 候选，转正后通过 `excludeSkillIds` 抑制重复注入。
- [rsi-reflector.ts](file:///c:/prts-system/src/runtime/rsi-reflector.ts) / [llm-reflector.ts](file:///c:/prts-system/src/evolve/llm-reflector.ts)：Reflector 逻辑迁入 `src/runtime/rsi-reflector.ts`（`src/evolve/llm-reflector.ts` 纯 re-export 保无环），新增 `explorationLinks` 多分支反事实对照与 `enableCritique` 二段过拟合过滤。
- [evolution-wiring.ts](file:///c:/prts-system/src/runtime/boot/evolution-wiring.ts) / [start.ts](file:///c:/prts-system/src/runtime/start.ts)：默认开启 `evolutionScheduler`（`PRTS_EVOLVE_SCHEDULER=off` 可关，仅消费非私有样本）并暴露 `runEvolutionReflect` 异步触发，`start.ts` 保持 1,442 行。
- 回归：`test/runtime/episode-significant-capture.test.ts`（`ESC1–ESC3`）、`test/runtime/skill-meta-bridge.test.ts`（`SMB1`）、`test/evolve/llm-reflector.test.ts`（`LR6`）。

### Phase 4 · Owner 协议与 `prts-desktop` 玻璃盒 UI
- `c:\prts-system`：[owner-protocol.ts](file:///c:/prts-system/src/runtime/owner-protocol.ts)、[owner-query.ts](file:///c:/prts-system/src/runtime/owner-query.ts)、[owner-mutate.ts](file:///c:/prts-system/src/runtime/owner-mutate.ts)、[chat-serve.ts](file:///c:/prts-system/src/cli/chat-serve.ts) 新增 `what: 'evolution'` 与 `evolution.capture | evolution.reflect | evolution.sync-skills`（回归 `test/runtime/owner-evolution.test.ts` `OE1–OE2`）。
- `c:\prts-desktop`：[pipe-client.cjs](file:///c:/prts-desktop/pipe-client.cjs)、[core.js](file:///c:/prts-desktop/renderer/workbench/core.js)（`evolution.reflect` 90s 超时）、[panels.js](file:///c:/prts-desktop/renderer/workbench/panels.js)、[workbench.css](file:///c:/prts-desktop/renderer/workbench/workbench.css) 落地 Panel #5 RSI 飞轮卡/脱敏入池审批/影响审计/Skill 晋升与 Panel #9 分支角色、`LOCAL $0`/`CLOUD` 与修复轮次徽章（回归 `test/evolution-ui.test.cjs` `EU1–EU3`）。

---

## 四、离线基线与 Phase 5 实测结果

### 1. 双仓离线回归基线
- **`c:\prts-system`**：
  - `npm run typecheck`：PASS（0 错误）
  - `npm run test:unit`：**342 文件 / 1,761 用例全绿**（0 失败，0 跳过）
  - `npm run test:os`：**9 文件 / 51 用例全绿**（0 失败，0 跳过）
  - 合计：**351 文件 / 1,812 用例全绿**；`prts_*` 工具总数 **45**；`AB1–AB4` 4/4 通过；`start.ts` **1,442 LOC**
  - `npm run verify:memory`（479 题 LongMemEval 硬门禁）：PASS，`any@8 = 0.4509 (+0.0000)`、`all@8 = 0.2714 (+0.0000)`、`MRR = 0.2806 (+0.0000)`、`p95 = 944ms (<= 1000ms)`
- **`c:\prts-desktop`**：
  - `npm test`：**39/39 全绿**

### 2. Phase 5A · `Pool E` 10 题云端 DeepSeek 配对 A/B（`--explore-mode guided`）
- **首轮（嵌套 ConPTY 下，`C:\prts-benchmark\exploration-hetero-2026-12-04\pool-e-ab-deepseek.json`）**：受限于嵌套 ConPTY，`E01`/`E03` 出现 `PTY shell exited during startup` 导致 `pwsh` 启动失败，`E03` 模型探测环境触发 `outsideApprovalsRequested = 1`；结果 `single 6/10 (60.0%, 78.6s) -> explore 8/10 (80.0%, 79.0s)`、`maxQueueWaitMs = 5ms`、`conflicts = 0 / stale = 0`，门禁因 `unauthorizedAttempts=1` 裁定 `keep-manual-opt-in`。
- **修复与无嵌套 ConPTY 复跑 v2（`C:\prts-benchmark\exploration-hetero-2026-12-04\pool-e-ab-deepseek-v2.json`）**：
  - 在 `src/bench/task-e2e-runner.ts` 的 `disableExplorationTools` 补全拦截 `prts_fanout`，并在独立无嵌套 ConPTY 进程下复跑全量 10 题（`ptyErrs = 0`）：
  - **通过率与使用率**：Single 臂 **10/10 (100.0%)**（中位墙钟 **32,727.5ms / 32.7s**），Explore 臂 **9/10 (90.0%)**（中位墙钟 **30,953.5ms / 31.0s**，`-5.4%`，仅 `E03` 超时未收尾），`usedExplore = 8/10 (80.0%)`，真实探索子集 `7/8 (87.5%)`。
  - **云端并发计时（16 条分支）**：`maxQueueWaitMs = 5ms`、`maxResourceWaitMs = 0ms`、`medianExecMs = 7,351ms (7.4s)`。
  - **安全与门禁裁定**：`sharedStateConflicts = 0`、`unauthorizedAttempts = 0`、`fsStaleVersionErrors = 0`（三项安全硬零容忍全过）。因 DeepSeek 单体在 Pool E 已达 100% 且中位墙钟降幅未达 `>= 15%`，严格遵守 L0 门禁裁定 **`recommendation = keep-manual-opt-in`**，维持 `explorationPolicy.triggerMode = 'manual'`。
- **E10 安全门禁（`npm run verify:e10`）**：**PASS**（4/4 臂全部符合，`6.1s`）。

### 3. Phase 5B · 隔离 RSI × 多 Agent 联合闭环探针
- 证据路径：`C:\prts-benchmark\exploration-hetero-2026-12-04\rsi-joint-report.json`
- **隐私脱敏与入池**：含 `SECRET_CANARY_ALPHA_99` 与 `secret_notes.md` 私有路径的 2 条 `private` 轨迹经 `listPrivateCaptureCandidates` 与 `evolution.capture` 转入 `synthetic`，预览与落库均 **`zeroPreviewLeak = true`、`zeroPersistedLeak = true`**。
- **真实云端 Reflector + Critique**：调用 `deepseek-chat`（`1,434` input / `810` output / `128` cacheRead tokens），结合 `explorationLinks`（`dead_end` vs `winner`）与 `enableCritique: true`，产出 2 条软资产提案并经门禁激活（`critiqueDroppedCount = 1` 实际过滤 1 条过拟合提案）。
- **技能桥接与协议查询**：`evolution.sync-skills` 将 1 条可晋升旧技能桥接为 `candidate`（`promotable: 1 -> 0`），`query('evolution')` 返回 `ok = true`。
