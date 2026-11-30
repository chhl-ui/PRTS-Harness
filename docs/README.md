# `docs/` 文档总索引

> 本目录保持既有设计稿与专项报告文件路径稳定（以兼容 `src/` / `test/` / `scripts/` 源码注释中的交叉引用），按角色分类编目如下。

---

## 1. 上位规范（`docs/reference/`）

- [`reference/PRTS-PROJECT-CHARTER-2026-10-09.md`](reference/PRTS-PROJECT-CHARTER-2026-10-09.md) — 项目章程：产品目标、C01–C12 能力表、A01–A12 首版验收判据、七条产品行为原则
- [`reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md`](reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md) — 架构需求：§4 受保护核心与插件分级、§5 四方向、§7 V1-01–V1-18 首版范围

## 2. 工程操作指南（`docs/guides/`）

- [`guides/sandbox-and-owner-channel.md`](guides/sandbox-and-owner-channel.md) — AppContainer 沙箱（U3 / K2b）、`.git` 只读保护、`pwsh.exe` 迁移、所有者命名管道与 E10 验收边界
- [`guides/wiring-and-runtime.md`](guides/wiring-and-runtime.md) — 工具面、K1/K2a 接线、费用/探活/压缩预算、本地模型、模块耦合、K6 集成与探索引擎（Stage E0–E3）约束
- [`guides/architecture-weight-profile.md`](guides/architecture-weight-profile.md) — 整体架构“重量”分布基线（双仓 LOC、SQLite 体积、Tier 0/3 上下文税、本机单卡并发上限与可复现重采样命令）

## 3. 账本、挂账与归档

- [`TODO.md`](TODO.md) — 活跃待办清单、初版 18 项实现/验收对照表、阶段里程碑与冻结决策
- [`archive/todo-closed-2026-11.md`](archive/todo-closed-2026-11.md) — 2026-11 月度已闭环历史项、G2 缺口闭环、DSH 升级记录与 env 守卫审计详录归档
- [`PENDING-2026-11-05.md`](PENDING-2026-11-05.md) — 首版待验收项详细判据与恢复命令
- `docs/handoffs/`（本地 `.gitignore` 排除，不进仓库）— 各会话交接记录 `HANDOFF-YYYYMMDD-session-<字母>.md`

## 4. 架构与模块设计

- [`design-long-task-exploration-2026-11-26.md`](design-long-task-exploration-2026-11-26.md) — 长任务扩散探索与协作架构（Stage E0–E3：共享黑板、worktree 隔离、Clean-Room 盲验、活体引导）
- [`design-rsi-closed-loop-2026-11-26.md`](design-rsi-closed-loop-2026-11-26.md) — Non-Parametric RSI（Stage 0–3）闭环设计：EpisodeStore、MetaAssetGraph、PolicyBundle 与双池 Pareto 门禁
- [`design-t2bc-deliverables-and-research-2026-11-24.md`](design-t2bc-deliverables-and-research-2026-11-24.md) — T2-b 科研双场景盲验（A04）与 T2-c 日常文档结构校验（A05）
- [`design-kb-citation-2026-11-23.md`](design-kb-citation-2026-11-23.md) — T2-a 外部静态知识库（页段级引用、外部污点、A02）
- [`design-t1a-write-path-cards-2026-11-24.md`](design-t1a-write-path-cards-2026-11-24.md) — T1-a 写入侧会话心智卡蒸馏（复用 `mem_facts` 槽位与配额门禁）
- [`design-unbounded-context-2026-11-14.md`](design-unbounded-context-2026-11-14.md) — 无限上下文设计稿与 P1/P2 检索/摘要/向量负正结果实录
- [`design-memory-v1.md`](design-memory-v1.md) — 长期记忆 V1 模块总设计（DDL、巩固、检索与生命周期）
- [`design-memory-forget.md`](design-memory-forget.md) — 记忆所有者删除与纠正（P0-2a 级联规则）
- [`design-intent-memory-v1-14.md`](design-intent-memory-v1-14.md) — V1-14 前瞻记忆与意图队列设计
- [`design-superagent-fusion.md`](design-superagent-fusion.md) — 超级代理融合设计（子任务、分派器、任务提醒）
- [`design-session-identity.md`](design-session-identity.md) — 会话身份注册、释放与权限作用域隔离
- [`design-switch-session.md`](design-switch-session.md) — `/switch` 会话切换设计
- [`design-tool-output-spill.md`](design-tool-output-spill.md) — 工具输出卸载（spill）与多尺度回读设计
- [`design-net-policy.md`](design-net-policy.md) — 出境网络（`net:`）授权与防火墙策略
- [`design-archive-v1-12.md`](design-archive-v1-12.md) — V1-12 数据导出与归档校验设计
- [`task-entry-design.md`](task-entry-design.md) — 任务入口与账本工具层设计
- [`cross-module-contract.md`](cross-module-contract.md) — 跨模块隔离与调用契约
- [`context-assembly-status.md`](context-assembly-status.md) — 上下文装配状态与注入链清点
- [`context-and-persona-landscape.md`](context-and-persona-landscape.md) — 上下文与人格设定生态调研

## 5. 记忆、检索与情感评测实录

- [`memory-eval-inventory-2026-11-14.md`](memory-eval-inventory-2026-11-14.md) — LongMemEval 检索基线、T0-b 60 题 QA 基线与全库认知编译实测盘点
- [`memory-recall-criteria-retest-2026-11-03.md`](memory-recall-criteria-retest-2026-11-03.md) — 全库口径向量检索与重排复测
- [`memory-landscape.md`](memory-landscape.md) · [`memory-landscape-graphiti-hipporag-2026-11-02.md`](memory-landscape-graphiti-hipporag-2026-11-02.md) — 记忆架构与图谱检索调研
- [`memory-roadmap-2026-11-02.md`](memory-roadmap-2026-11-02.md) · [`memory-hybrid-productization-plan-2026-11-02.md`](memory-hybrid-productization-plan-2026-11-02.md) — 记忆产品化路线图
- [`memory-call-site-2026-11-02.md`](memory-call-site-2026-11-02.md) · [`memory-lifecycle-2026-11-02.md`](memory-lifecycle-2026-11-02.md) · [`memory-consolidation-wave2-2026-11-02.md`](memory-consolidation-wave2-2026-11-02.md) — 调用点、生命周期与巩固实测
- [`memory-injection-e2e-2026-11-02.md`](memory-injection-e2e-2026-11-02.md) · [`memory-profile-wave3-30q-2026-11-02.md`](memory-profile-wave3-30q-2026-11-02.md) — 注入端到端与 30 题画像评测
- [`memory-recall-2026-11-02.md`](memory-recall-2026-11-02.md) · [`memory-recall-weighted-gated-2026-11-02.md`](memory-recall-weighted-gated-2026-11-02.md) · [`memory-rerank-2026-11-02.md`](memory-rerank-2026-11-02.md) · [`memory-spread-activation-2026-11-02.md`](memory-spread-activation-2026-11-02.md) · [`memory-vector-retrieval-2026-11-02.md`](memory-vector-retrieval-2026-11-02.md) — 召回路径、加权门控、激活扩散与向量实验
- [`vector-rerank-negative-result-2026-11-05.md`](vector-rerank-negative-result-2026-11-05.md) · [`a5-embedding-backend-2026-11-05.md`](a5-embedding-backend-2026-11-05.md) — 向量重排负结果与嵌入后端调研

## 6. 后端排障、安全审计与首版验收实录

- [`strata-crash-rootcause-2026-11-14.md`](strata-crash-rootcause-2026-11-14.md) — `0x116` 蓝屏七轮归因与 11-25 PCIe Gen4 Riser 物理链路定案
- [`strata-local-integration-2026-11-14.md`](strata-local-integration-2026-11-14.md) — 本地推理后端接线与窗口上限实测
- [`context-compaction-audit-2026-11-14.md`](context-compaction-audit-2026-11-14.md) — 上下文压缩预算同源审计
- [`u3-key-read-isolation.md`](u3-key-read-isolation.md) — U3 密钥读隔离四路径证伪与 AppContainer 方案
- [`k2b-exec-boundary-design-2026-11-05.md`](k2b-exec-boundary-design-2026-11-05.md) — K2b Shell 执行边界设计
- [`harness-sandbox-comparison.md`](harness-sandbox-comparison.md) — 六家 Agent 沙箱方案横向对比
- [`u5-uncertain-assessment.md`](u5-uncertain-assessment.md) — 不确定性评估记录
- [`external-reference-research.md`](external-reference-research.md) — 外部参考库规范与 30 个归档项目清单
- [`v1-01-plugin-acceptance-2026-11-05.md`](v1-01-plugin-acceptance-2026-11-05.md) · [`v1-02-independence-acceptance-2026-11-05.md`](v1-02-independence-acceptance-2026-11-05.md) · [`v1-02-second-provider-strata-2026-11-05.md`](v1-02-second-provider-strata-2026-11-05.md) — V1-01 / V1-02 验收实录
- [`v1-04-05-persona-emotion-sources-2026-11-05.md`](v1-04-05-persona-emotion-sources-2026-11-05.md) · [`v1-05-scenario-run-2026-11-05.md`](v1-05-scenario-run-2026-11-05.md) · [`prompt-priestess-persona-2026-11-05.md`](prompt-priestess-persona-2026-11-05.md) · [`persona/priestess/`](persona/priestess/core.txt) — 人格与情感材料
- [`v1-10-real-tasks-2026-11-09.md`](v1-10-real-tasks-2026-11-09.md) · [`real-tasks-2026-11-14.md`](real-tasks-2026-11-14.md) — V1-10 真实任务演练与实测
- [`v1-12-archive-verify-2026-11-05.md`](v1-12-archive-verify-2026-11-05.md) · [`v1-18-host-vs-self-2026-11-05.md`](v1-18-host-vs-self-2026-11-05.md) — V1-12 导出校验与 V1-18 对照
- [`dead-exports-2026-11-14.md`](dead-exports-2026-11-14.md) · [`orphan-commit-2026-11-14.md`](orphan-commit-2026-11-14.md) · [`stale-crossrefs-2026-11-14.md`](stale-crossrefs-2026-11-14.md) — 2026-11-14 代码与文档交叉审计报告
