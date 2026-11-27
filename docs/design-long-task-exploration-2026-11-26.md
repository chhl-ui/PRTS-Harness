# PRTS 长任务扩散探索与协作架构设计（含非参数 RSI 双向闭环）（2026-11-26）

> **状态**：Stage E0–E3 代码、Phase 1 门禁/接线/引用/`run-dual` 加固及 **317 文件 / 1638 用例**单测全绿；2026-11-27 `Pool E` 本地 `sage-a1.5-q4` `guided` 第二轮实测（`usedExplore=6/10`，`E09/E10` KB 引用修复双通，但 Explore 受单卡串行 240s 上限与 `err=3..8` 降至 `40%` vs Single `80%`），L0 门禁正确判定 `keep-manual-opt-in`，严格维持 `triggerMode='manual'`
> **上位依据**：
> - `docs/reference/PRTS-PROJECT-CHARTER-2026-10-09.md`（§五.4 负结果留存、§七 单智能体优先与并行自证铁律、`C04 / C05 / C06 / C08 / C12`、`A01 / A04 / A06 / A07 / A10 / A11 / A12`）
> - `docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md`（§4.2 权限归属与插件信任分级、§5.3 子任务隔离与稳定前缀硬约束、§5.4 非参数进化与不可进化对象、§7 `V1-09 / V1-10 / V1-12 / V1-16`）
> - `docs/design-superagent-fusion.md`、`docs/design-rsi-closed-loop-2026-11-26.md`、`docs/HANDOFF-20261126-session-s.md`、`docs/TODO.md`
> - `C:\Users\Administrator\Desktop\设计和计划\PRTS-DESIGN-09-UNIFIED-ARCHITECTURE-2026-11-21-REV2.md`（`ADR-04 / 06 / 11 / 14 / 15 / 17 / 18 / 19 / 20 / 21 / 22`）
> - 本地参考库审查依据：`C:\Users\Administrator\Desktop\参考库\deer-flow`（commit `e64bc8a3`，`subagents/batch_service.py`、`subagents/batch_acceptance.py`、`tools/builtins/batch_task_tool.py`）与 `@deepseek-ai/dsh-agent` / `@deepseek-ai/dsh-agent-loop` / `@deepseek-ai/dsh-jobs`（`0.2.2-rc.1`）
> **代码基线**：`HEAD = 06083fa`
> **标注规范**：`【已核实】` 仅用于直接阅读仓内源码/实测产物确认的事实；`【复核新发现】` 为本轮源码级复核揪出的既有隐藏陷阱；`【设计提案】` 为本稿提出的新增契约与接线；`【待验证假设】` 为需通过 Stage E2 配对 A/B 基准验证的判断。

---

## §1 上位约束、现状盘点与复核发现

### 1.1 上位铁律与算力/预算硬边界（【已核实】）

1. **单智能体优先与并行自证铁律**（`PRTS-PROJECT-CHARTER-2026-10-09.md` §七）：
   > 「若单智能体更可靠，就采用单智能体；引入并行执行须证明它改善完成时间或质量，并处理共享状态冲突。」
   因此，探索协作能力不能默认在所有任务上开启，必须通过冻结基准集的配对 A/B 自证有效后方可设为按条件自动升级。
2. **安全与终裁底线**（`PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md` §4.2 / §5.4）：
   - 非代码内容（模型输出、黑板条目、工具结果）永不持有权限；子会话绝不继承父会话持久 Grant 或全局 Grant（`src/authority/authority.ts:330-341`）；
   - 模型最多声明完成，不得靠两个同源子代理互相点赞替代独立校验；失败试验与负结果必须保留（章程 §五.4）。
3. **算力与月度费用硬边界**（`docs/HANDOFF-20261126-session-s.md`、`docs/TODO.md` §0/§A）：
   - **本地主力 `llama.cpp · Sage-A1.5-Q4`**（`127.0.0.1:18080`，默认 `kv_unified='true'`）：单卡显存在 4 个独立会话同时灌满槽位时会因显存紧缩显著减速；已接入 `LocalGpuMutex`（`src/runtime/gpu-mutex.ts`）保证前台绝对优先、后台排队让路。
   - **云端 DeepSeek API**：月度混合路由与进化硬上限 **`$5.00`**（`src/runtime/hybrid-router.ts:14` `DEFAULT_HYBRID_MONTHLY_CAP_USD = 5`、`src/runtime/evolution-scheduler.ts:27` `DEFAULT_EVOLUTION_MONTHLY_CAP_USD = 5`），受 `CostArbiter`（`src/cost/arbiter.ts`）五路预算分桶约束。

### 1.2 已有底座 vs 六大能力缺口（【已核实】）

PRTS 已落地单跳子任务、后台 Actor 池与 Clean-Room 盲验底座，但面向「跨多路假设的扩散探索与人机/代理协作」存在 6 处结构缺口：

| 维度 | 仓内已有资产（【已核实】） | 真实缺口 |
|---|---|---|
| **1. 发散探索扇出** | `src/runtime/subtask.ts`（`prts_subtask` 单次同步调用，`delegationDepth = 1`）、`src/runtime/dispatcher.ts`（`dispatchTasks` 并发 1..5，仅限 `/dispatch`） | 模型侧**无受控多路假设扇出、渐进剪枝与异步收集能力**；只能串行阻塞式调 `prts_subtask`，且无法跨分支对比。 |
| **2. 代理间协作介质** | 父→子仅传 `task` + `contextFiles`，子→父仅回纯文本 `summary` | **兄弟分支彼此盲视**：无法共享已核实发现或已证伪死胡同，易重复试错；无强类型黑板，也无多支收敛评分与晋升机制。 |
| **3. 长程耐用与断点续跑** | `src/runtime/background-actors.ts`（内存 `Map` 队列、默认 `maxConcurrent = 2`、遇越权置 `blocked` 并推 `action.card`） | ① **纯内存态**，进程重启即丢失队列与探索现场；② 遇越权转 `blocked` 后立即释放/销毁子会话，**博士批准动作卡后无原地续跑**（DSH 已有 `agents.resume` / `agent.steer` / `seed`，见 `dsh-agent/lib/types/index.d.ts` 与 `runtime-types.d.ts`，PRTS 尚未启用）。 |
| **4. 账本结构与预算穿透** | `src/ledger/ledger.ts`（扁平任务、`task_bindings` 1:1 绑定）、`src/runtime/ledger-wiring.ts`（回合结束 `chargeUsage`） | ① 账本无探索分支谱系；② **预算归集漏缝**：`ledger-wiring.ts:211-217` 仅查 `ledger.taskForSession(sessionId)`，子会话/后台会话未绑定任务，导致**探索消耗的 token/费用/轮次未计入父任务预算**。 |
| **5. 写隔离与产物晋升** | 子会话写入收窄在空目录 `.prts-subtask/<id>/`（`authority.ts:359-371`），`src/ledger/lineage.ts` 已支持内容寻址 DAG | 对**多方案并行代码实验/重构**缺少轻量 `git worktree` 写隔离；缺少从 `.prts-subtask/<id>/` 校验后**原子晋升**到主工作区 `out/` 的闸门。 |
| **6. 人机协同控制面** | `src/runtime/owner-protocol.ts` 已有 `query` / `owner/mutate` / `action.card`；`C:\prts-desktop\renderer\pages.js` 为玻璃盒工作台 | `owner-query` 缺 `background` / `runs` 查询；`owner-mutate` 缺分支引导（`steer`）、剪枝（`prune`）、晋升（`promote`）与动作卡续跑（`bg.resume`）；桌面端缺探索树与黑板面板。 |

### 1.3 本次源码级复核新发现的 7 处关键陷阱与确定性修法（【复核新发现】）

以下 7 条均在定稿前通过直接读码核实，是 Stage E0–E3 施工前必须钉死的防线：

| # | 核实位置与现象 | 破坏后果 | 确定性修法 |
|---|---|---|---|
| **F1** | `src/audit/fold.ts:68-87` 与 `src/authority/authority.ts:336,366`：`session.registered` 用裸 `INSERT INTO audit_sessions`（主键唯一），`session.released` 置 `released_at_ms` 后 `grantsForSession` 与 `decideSessionScoped` **永久不可逆拒绝**该 `sessionId`；而 `background-actors.ts:314-316` 在 `finally` 中即使 `status === 'blocked'` 也调用 `releaseSession`。 | 动作卡批准后调用 `agents.resume` 原地续跑时，原 `sessionId` 已被永久吊销，写与授权全部被拒；若重注册同 ID 还会触发 SQLite 主键冲突。 | `blocked` 与进程异常中断（`interrupted`）态视为**挂起未终结**：销毁内存活 `agent` 句柄，**不调用 `releaseSession`**，直至进入终态（`completed`/`failed`/`cancelled`/TTL 过期）才释放；恢复时直接复用 `agents.resume({ resumeSessionId })`。补负向单测确保挂起态无活句柄可调用且终态必释放。 |
| **F2** | `src/runtime/background-actors.ts:245-254`：调用 `agents.create` 时未传 `setup: (agentCtx) => applySubtaskToolPolicy(...)`，也未传 `reasoningEffort`。 | 后台 Actor 暴露全部 ~35 个主会话工具，绕开 `PolicyBundle.subtaskAllowedTools` 白名单且消耗多余 Tier 0 token。 | Stage E0 抽离共享 `createWorkerAgent` 工厂，使 `subtask.ts`、`background-actors.ts` 与 `exploration/runner.ts` 同源走 `applySubtaskToolPolicy` 与按角色区分的 `reasoningEffort`。 |
| **F3** | `src/ledger/ledger.ts:723-729` 与 `ledger-wiring.ts:71`：`ledger.blockForApproval(taskId)` 要求 `active` 并把**整条任务**置 `blocked`，`ledger-wiring` 在非 `active` 时跳过步骤记账。 | 多分支共享同一父任务时，一条分支遇越权把父任务置 `blocked`，会连带打断健康兄弟分支的记账并污染全局任务相位。 | 区分「单作业后台任务（`/dispatch --bg`，保持原 `blockForApproval` 兼容）」与「多分支 `ExplorationRun`」：单分支遇越权只置 `branch.status = 'blocked'` 并推带 `runId`/`branchId` 的 `action.card`，**父任务与健康兄弟分支维持 `active`**；仅全分支阻塞或 Lead 受阻时上报运行级待决。 |
| **F4** | `src/ledger/ledger.ts:940-952` 与 `ledger-wiring.ts:204-221`：`chargeUsage` 对终态任务抛 `INVALID_TRANSITION`，且 `ledger-wiring` 仅查 `taskForSession(sessionId)`。 | 子会话/后台用量漏出父任务预算；父任务先进入 `done`/`cancelled` 时，迟到的子会话收尾会抛错。 | 新增共享 `resolveTaskIdForSession(sessionId)`（主会话查绑定、子/后台会话映射回 `parentTaskId`）；`turn-stopping` 先判父任务非终态再调用 `chargeUsage`；归集后检查 `usageExceeded`，超限立即取消名下全部分支。 |
| **F5** | `src/runtime/start.ts:841`、`src/runtime/gpu-mutex.ts:208`、`src/runtime/session-table.ts:94`：沉默预算跳过、GPU 前台保护与 `/sessions` 标注均隐式依赖 `sessionId.startsWith('subtask-')`。 | 若探索分支另起前缀（如 `exp-`），会误触发主会话沉默计数、抢占前台 GPU 锁或被当成主会话。 | 所有探索分支与耐用后台作业强制复用 `planSubtask` 生成 `subtask-` 前缀 ID（如 `subtask-exp-<runShort>-<branchId>`），同时注册 `explorationRunner.isExplorationSession(sid)` 做双保险。 |
| **F6** | `src/runtime/start.ts:1214,1231`、`episode-recorder.ts:324-325`、`meta-asset-inject.ts:193-207`：三者均只认 `ledger.taskForSession(sid)`，`recordUnboundTurns` 默认 `false`；`recordTaskOutcome(taskId, success)` 按任务一锅端回写。 | `EpisodeRecorder` 静默丢弃全部子会话/探索分支回合；多分支注入不同资产时，失败分支资产会蹭胜出分支的 `success=true`。 | 通过 `resolveBranchContext(sessionId)` 贯通 `taskId`/`runId`/`branchId`/`branchRole`；将资产归因细化到 `(taskId, branchId)`（胜出记 `true`、能力失败/盲验 FAIL 记 `false`、超时/剪枝不记负样本）。 |
| **F7** | `src/runtime/start.ts:1236-1240`、`src/runtime/closure-sentinel.ts:131-179`：每次 `turn-stopping` 触发哨兵，且 `cache-hit-drop` 将所有会话混在同一均值窗口对比。 | 新派 3 个冷启动探索分支（首步 `cacheReadTokens ≈ 0`）会人为砸穿前半 vs 后半均值，触发 `enforceSentinelCanaryRollback` 误杀正常 `canary` 资产。 | `closure-sentinel.ts` 计算 `cache-hit-drop` 按会话类别分桶（`primary` 与 `subagent` 分开，并排除子会话第 1 步冷启动样本），`assembly-drop-rate` 保持全量监督。 |

---

## §2 总体架构：受控「发散 → 协同 → 收敛 → 晋升」四相探索引擎

### 2.1 四条否决清单（【设计提案】）

1. **否决无界递归 Swarm（`delegationDepth > 1`）**：继续锁死**星型扁平拓扑（深度上限恒为 1）**——仅主会话（Coordinator）可派生与管理分支，子分支永不可再派生。扩散靠**宽度 + 漏斗阶段 + 活体续跑**实现，不靠递归层级失控。
2. **否决自由多 Agent 聊天室**：禁止子代理间自由互发长对话（造成 $O(N^2)$ token 消耗、回音室幻觉与责任链断裂），改用**强类型只追加共享黑板（Shared Blackboard）**。
3. **否决本地单卡盲目高并发**：本地 `Sage-A1.5-Q4` 不强跑 5 路并行推理；采用**算力感知自适应宽度**与**同前缀 KV Cache 友好调度**。
4. **否决模型互相投票代替验证**：多分支收敛必须以**确定性校验器 + `Clean-Room Verifier` 独立盲验 + 博士终裁**为准。

### 2.2 全景协作拓扑（【设计提案】）

```mermaid
flowchart TB
  subgraph Human["博士控制面 (CLI + PRTS Desktop 玻璃盒)"]
    UI["探索拓扑 / 共享黑板 / 分支对比 / 动作卡"]
    Mut["owner/mutate: steer · prune · promote · bg.resume"]
  end

  subgraph Coord["主会话 Coordinator (Focus Lane)"]
    Lead["Lead Agent (唯一允许发起扩散与收敛)"]
    Gate["ExplorationBudgetEnvelope + CostArbiter + LocalGpuMutex"]
  end

  subgraph Persist["持久化探索状态层 (exploration.sqlite, WAL)"]
    RunDB["ExplorationRun / BranchSpec / BgJobs (重启可恢复)"]
    Board["Typed Blackboard<br/>hypothesis · finding · dead_end · artifact_candidate · question"]
  end

  subgraph Workers["受限 Worker 池 (depth = 1, 权限单调收窄)"]
    S["Phase A · Scout 侦察分支<br/>只读 / 低思考 / 快速证伪"]
    D1["Phase B · Deep-Dive 分支 1<br/>独立写目录 / 可选 worktree"]
    D2["Phase B · Deep-Dive 分支 2<br/>独立写目录 / 可选 worktree"]
    V["Phase C · Clean-Room Verifier<br/>源码读隔离 · 同基准交叉盲验"]
  end

  subgraph Core["受保护核心 (既有不变量不变)"]
    K1["K1 账本 (父任务预算归集 + 证据/血缘 DAG)"]
    K2["K2a Authority (子会话屏蔽全局 Grant + 污点单调传染)"]
    Prom["Promotion Gate (路径校验 + verifyArtifact + repro 6字段)"]
    RSI["EpisodeRecorder → MetaAssetGraph / PolicyBundle"]
  end

  Human <-->|"owner-protocol"| Coord
  Mut -->|"固定 owner actor"| Persist & Workers
  Lead <-->|"prts_explore_* 工具"| Gate --> RunDB
  S & D1 & D2 <-->|"受限读写 + 污点继承"| Board
  Board -.->|"ephemeral-tail 瞬态尾块<br/>零破坏前缀缓存"| Lead & D1 & D2
  D1 & D2 -->|"候选产物 + repro 胶囊"| V
  V -->|"盲验对比矩阵"| Prom --> K1
  RunDB & D1 & D2 -->|"全部用量归集父任务"| K1
  Workers --> K2
  RunDB & Board -->|"胜出与负结果轨迹"| RSI
```

### 2.3 五大核心机制详述

#### ① 渐进扩散探索漏斗（Progressive Divergent Exploration）
用三阶段漏斗取代「开局盲目并发重型子代理」：
- **Phase A · Scout（廉价侦察，宽度 2–4）**：每个 Scout 强制声明互斥的 `angle`（探索轴）与 `falsificationCriterion`（证伪条件），防止相同思路空烧预算。工具面进一步收窄为只读（`read` / `glob` / `grep` / `prts_kb_search` / `prts_kb_read_chunk` / `prts_doc_inspect` / `prts_board_post` / `prts_board_read`），本地 `thinking` 固定低档（`384`），限时短轮次，快速在黑板输出 `finding` 或 `dead_end`。
- **Phase B · Deep-Dive（聚焦深潜，宽度 1–3）**：Lead 读取黑板后对未证伪的高价值假设晋级深潜；支持基于 DSH `CreateAgentOptions.seed` 注入精简统一问题前缀以复用 KV Prefix Cache，并按任务类型分配写隔离区：
  - **科研/数据分析**：只读共享主工作区输入 + 独立可写目录 `.prts-subtask/<runId>-<branchId>/` + 强制产出 6 字段 `repro` 胶囊。
  - **代码工程（git 仓库）**：可选 `isolation: 'worktree'`，宿主在 `.prts-subtask/<runId>-<branchId>/` 创建 detached `git worktree`（同时执行 `prematerializeLocalWriteGrant` 预物化 ACL 消除 `FS_STALE_VERSION`，并对 `.git` 施加与主仓同源的只读保护）。
- **Phase C · Converge & Clean-Room Adjudicate（对抗式收敛与晋升）**：
  - 汇总各分支提交的 `artifact_candidate` 生成对比矩阵（数值/误差/结构校验结果/耗时/费用）。
  - 对数值/科研/关键代码产物，调用 `runCleanRoomVerification`（`src/runtime/clean-room-verifier.ts`）对候选分支做**同基准、源码读隔离交叉盲验**。
  - 胜出分支经 `Promotion Gate`（`resolveWorkspacePath` + 冲突检测 + `verifyArtifact`）原子落入主工作区并登记 K1 `evidence`；**落败分支与已证伪假设不销毁，作为负结果留存于 `exploration.sqlite` 与 `episodes.sqlite`**。

#### ② 算力感知调度与预算包络（Hardware-Aware & Budget-Safe）
- **统一父任务预算归集**：通过 `resolveTaskIdForSession(sessionId)` 将派生/探索/后台会话的全部 `costUsd`、`ms`、`rounds` 归集至父任务；父任务触顶（`usageExceeded`）时立即触发 `ExplorationRunner` 中止该任务名下全部在跑分支。
- **探索预算包络（`ExplorationBudgetEnvelope`）**：每次运行创建时钉死 `{ maxBranches, maxConcurrent, maxRoundsPerBranch, maxTotalCostUsd, maxWallMs }`（受 L0 硬上限裁剪）。
- **本地单卡 vs 云端异构策略**：
  - 指向本地回环端点（`Sage-A1.5-Q4`）时：默认 `maxConcurrent = 1`（可显式配至 `2`），以「同前缀时分串行扩散」执行，经 `LocalGpuMutex` 严格让路前台对话。
  - 指向云端或启用 `HybridRouter`（月上限 `$5.00`）时：支持「**本地 `$0` 跑 Scout + 脚本执行，云端仅做高难收敛 / 盲验裁判 / 连续报错升级**」的异构分工，并统一过 `CostArbiter('background-task')` 保护 `focusReserveUsd`。

#### ③ 强类型共享黑板与单调污点隔离（Typed Blackboard + Taint）
- **黑板 5 类强类型条目**：`hypothesis`、`finding`、`dead_end`、`artifact_candidate`、`question_for_owner`。单条内容硬限 `500` 字符（大日志/数据必须走 `src/spill/` 或工作区文件，黑板只记引用路径与 `sha256`）。
- **零缓存破坏同步**：通过 `ephemeral-tail.ts` 新增的 `explore-board-` 瞬态链，在 `llm/stream` 阶段将新增 `dead_end` / `finding` 摘要（硬上限 `500 tokens`）拼入请求末尾，**不写入 `session.v4.jsonl`**，保护跨轮前缀缓存。
- **污点单调传染（对齐 ADR-15）**：黑板每条记录保存 `sourceTrust: 'owner' | 'local' | 'external'`；当子会话 `authority.isSessionTainted(sid)` 为真时，其写入的黑板条目强制标 `'external'`；任何会话（含主会话或兄弟分支）读取或注入含 `'external'` 的条目时，宿主自动调用 `authority.markSessionTainted(...)`，彻底堵死「借黑板洗白外部提示注入」的旁路。

#### ④ 耐用后台池、动作卡原地续跑与活体协同（Durable Actors + Live Steering）
- **SQLite 持久化状态机**：`bg_jobs` 与 `exploration_*` 表在 WAL 模式下持久化全部排队、运行与阻塞状态。进程重启时，上次处于 `running` 的作业统一置为 `interrupted`（保留 `sessionId` 与 `.prts-subtask` 现场），**绝不静默重放非幂等动作**；启动线索与桌面端列出可续跑项，由博士或 Lead 核对外部状态后显式续跑。
- **Blocked 动作卡原地续跑**：遇 `ask` 转 `blocked` 时，销毁活 `agent` 句柄但保留 `sessionId` 授权作用域（不立即 `releaseSession`）；博士批复动作卡后，经 `owner/mutate` 的 `bg.resume` 签发会话级限时/一次性 Grant，并调用 `agents.resume({ resumeSessionId })` 原地续跑。
- **活体引导与循环熔断**：接入 DSH 原生 `agent.steer()` 支持运行中段纠偏；`ToolLoopGuard` 的 `tool.loop.suspected` 事件接入**探索分支级自动早停**（停单条打转分支并在黑板记 `dead_end`，不误杀主会话），同时采集真实误报率数据反哺 `V1-12` 停机权验证。

#### ⑤ 人机协同玻璃盒控制面（State-First Collaboration）
- 所有者协议增量支持探索树/后台队列只读查询（`runs` / `background`）、确定性控制直操（`bg.cancel` / `bg.resume` / `run.steer` / `run.prune` / `run.promote`）以及节流进度推送（`run.progress`）。
- `C:\prts-desktop` 玻璃盒新增「探索协作」面板：实时展示分支树、黑板发现/死胡同时间线、动作卡一键批复+原地续跑、多分支产物对比与一键晋升。

---

## §3 与非参数 RSI（Stage 0–3）的双向闭环配合

长任务扩散探索与非参数 RSI（`docs/design-rsi-closed-loop-2026-11-26.md`）构成同一个自我进化飞轮的**在线探索侧**与**离线固化侧**。

### 3.1 双向闭环数据流（【设计提案】）

```mermaid
flowchart LR
  subgraph Online["在线 · 长任务扩散探索与协作"]
    Lead["Lead Coordinator"] --> Funnel["Scout → Deep-Dive → Converge"]
    Funnel <--> Board["共享黑板<br/>(finding / dead_end / candidate)"]
    Funnel --> CRV["Clean-Room 交叉盲验"]
  end

  subgraph Bridge["四处关键咬合桥"]
    Contrast["1. 同题反事实对照提取<br/>(winner vs dead_end)"]
    Credit["2. 分支级资产归因<br/>(按 branchId 记胜负)"]
    PolicyE["3. PolicyBundle.exploration<br/>(L0 裁剪参数化)"]
    Prio["4. 三级算力与预算让路<br/>(focus > explore > rsi)"]
  end

  subgraph RSI["离线 · 非参数 RSI 闭环 (L0–L4)"]
    Ep["EpisodeStore (episodes.sqlite)"]
    Diag["diagnoseEpisodes (L1/L2/L3/L4)"]
    Gate["双池 Pareto 门禁<br/>(Pool A/B 防误触发 + Pool E 增益)"]
    Graph["MetaAssetGraph<br/>(candidate → canary → active)"]
    Sent["ClosureSentinel<br/>(分桶监控 + 自动回滚 canary)"]
  end

  Board & CRV --> Contrast --> Ep
  CRV --> Credit --> Graph
  Ep --> Diag --> Gate --> Graph
  Graph -->|"L1 反例剪枝与方法论"| Lead & Funnel
  Graph -->|"L2 编排参数"| PolicyE --> Funnel
  Sent -.->|"critical 告警秒回滚"| Graph
  Prio -.-> Funnel & Gate
```

### 3.2 探索 → RSI：提供高信噪比反事实对比与深度诊断
1. **同题反事实对照样本（打破单轨轨迹信号稀缺）**：
   - 单智能体跑题通常只有一条 `EpisodeRecord`，导致 `diagnoseEpisodes` 目前只能按固定规则模板出提案。
   - 多分支探索在同一输入与同一 Clean-Room 盲验标尺下，天然产出 **「胜出分支（`winner`）」vs「证伪/落败分支（`dead_end` / `loser`）」** 对照组：
     - `dead_end` 黑板条目 + 精确失败签名 → 提炼为 **L1 `antipattern`**；
     - `winner` vs `loser` 的步骤与工具差异（经 `supersedesEpisodeId` 关联）→ 提炼为 **L1 `methodology` / `skill`**；
     - 多分支反复撞上的底座/解析缺口 → 聚合为 **L3 `cordis-plugin`** 提案（待博士审批）或 **L4 Meta-Patch** 诊断。
2. **隐私硬边界不松动**：
   - 严守 `privacyTier = 'private'` 绝不进入自动诊断（`rsi-runner.ts:189`）。基准探索（`'benchmark'` / `'synthetic'`）自动流转；真实博士任务（`'private'`）仅支持**博士在玻璃盒手动点选某条胜出做法或教训，经脱敏摘要提交为 `candidate`**，加既有 `verifier` 经验事实路径。
3. **复用只读 Scout 作离线深度诊断器（`prts evolve diagnose --deep`）**：
   - 仅限非私有失败样本集、受 `CostArbiter('shadow-replay')` 与 `$5.00` 月度硬上限管束；提案无任何特权，仍须过不可进化的 L0 `runEvolutionGate`。

### 3.3 RSI → 探索：发散前剪枝、参数外部化与秒级回滚
1. **L1 软认知发散前剪枝**：Lead 在拆分假设前，`meta-asset-inject.ts` 按结构标签（新增 `divergent-exploration`、`multi-hypothesis`、`code-refactor`、`literature-synthesis`）瞬态注入已验证的 `antipattern` 与 `methodology`，开局即避开已知死胡同。Scout 与 Deep-Dive 按角色定向接收资产。
2. **L2 `PolicyBundle.exploration` 外部化**：将触发模式、Scout/Deep-Dive 扇出宽度、本地并发上限、Scout 思考预算、黑板注入上限与循环早停开关外置进 `PolicyBundle`（受 L0 硬边界裁剪），可灰度、可一键回滚。
3. **L3 硬能力结晶**：多分支反复手写的同类脚本（如特定仪器数据解析、参数批查）经识别并由博士审批固结为 `cordis-plugin`，下次同类任务直接单步调用，无需再开多路探索。

### 3.4 四处关键工程咬合点
1. **分支级资产归因**：将 `metaAssetInjection` 归因粒度从 `taskId` 细化为 `(taskId, branchId)`——仅对**胜出分支**注入资产记 `recordOutcome(id, true)`，对**能力失败 / 盲验 FAIL 分支**注入资产记 `recordOutcome(id, false)`，超时或主动剪枝不记负样本。
2. **双池联审 Pareto 门禁（解决 `evaluateParetoDominance` +25% 容忍带张力）**：
   - `src/skills/evolution-gate.ts:166-182` 规定通过率上升时延迟/成本退化不能超 `+25%`，打平时不能超 `+10%`。若在简单题上随意触发扩散，token 必被 Pareto 门禁拒批。
   - **解法**：`PolicyBundle.exploration` 走双池联审——① **常规回归池（`A01` Pool A/B）**充当**防误触发门**（验证简单题不误开扩散，退化 ≤ `+10%`、`regressionCount = 0`）；② **长任务困难池（新增 `Pool E`，8–10 题单智能体低通过率题）**充当**能力增益门**（在单智能体失败而探索通过时允许按探索预算包络评估，仍严格比较探索策略间的帕累托前沿）。
3. **三级算力与 `$5.00` 预算让路**：固定优先级 **`P0 focus` > `P1 background-task / explore` > `P2 shadow-replay / cognitive-compile`**。`evolution-scheduler.ts` 在 `hasActiveRun()` 或 `backgroundActors` 有活作业时立即让路延后。
4. **`ClosureSentinel` 分桶防误杀**：见 §1.3 F7，按 `primary` / `subagent` 分桶并剔除子会话首步冷启动样本。

---

## §4 核心数据模型、存储与接口契约（【设计提案】）

所有新增 TypeScript 代码必须严格遵守仓内语法约束：仅使用可擦除语法（禁用 `enum`、`namespace`、参数属性、装饰器），本地导入一律保留 `.ts` 后缀。

### 4.1 独立状态库 `<dataRoot>/exploration.sqlite`

采用独立 `<dataRoot>/exploration.sqlite`（`WAL` 模式 + `PRAGMA busy_timeout = 5000` + 同进程单句柄），不侵入 `core.sqlite` 账本 schema，并纳入 `src/archive/backup.ts`（`ALL_BACKUP_DBS`）与 `src/cli/archive.ts` 一致性快照导出及表计数校验：

| 表名 | 核心字段 | 职责与重启语义 |
|---|---|---|
| `exploration_runs` | `run_id (PK)`, `task_id`, `parent_session_id`, `goal`, `phase ('scout'\|'deep'\|'converge'\|'done'\|'cancelled'\|'interrupted')`, `budget_json`, `spent_usd`, `winner_branch_id`, `created_at_ms`, `updated_at_ms` | 探索主单；重启时将未终结 `scout/deep/converge` 标为 `interrupted`。 |
| `exploration_branches` | `branch_id (PK)`, `run_id`, `role ('scout'\|'deep'\|'verify')`, `session_id (UNIQUE)`, `work_dir`, `worktree_path`, `angle`, `falsification_criterion`, `status ('queued'\|'running'\|'blocked'\|'interrupted'\|'completed'\|'failed'\|'pruned')`, `summary`, `error_code`, `created_at_ms`, `finished_at_ms` | 分支生命周期与续跑锚点；`blocked`/`interrupted` 保留 `session_id` 不释放权限。 |
| `blackboard_entries` | `seq (INTEGER PK)`, `entry_id (UNIQUE)`, `run_id`, `branch_id`, `kind`, `title`, `content`, `evidence_refs_json`, `source_trust ('owner'\|'local'\|'external')`, `created_at_ms` | 只追加共享黑板；`source_trust` 强制单调继承会话污点。 |
| `bg_jobs` | `job_id (PK)`, `task_id`, `parent_session_id`, `session_id (UNIQUE)`, `work_dir`, `prompt`, `status`, `action_card_json`, `summary`, `error`, `created_at_ms`, `started_at_ms`, `finished_at_ms` | 耐用后台 Actor 队列（`/dispatch --bg`）；支持重启恢复与动作卡续跑。 |
| `exploration_episode_links` | `episode_id (PK)`, `run_id`, `branch_id`, `branch_role`, `branch_outcome`, `contrast_winner_episode_id` | 连接 `episodes.sqlite`，无侵入支撑同题反事实诊断。 |

### 4.2 TypeScript 核心接口契约

```ts
export type ExplorationRole = 'scout' | 'deep' | 'verify'
export type ExplorationPhase = 'scout' | 'deep' | 'converge' | 'done' | 'cancelled' | 'interrupted'
export type BranchStatus = 'queued' | 'running' | 'blocked' | 'interrupted' | 'completed' | 'failed' | 'pruned'
export type BoardEntryKind = 'hypothesis' | 'finding' | 'dead_end' | 'artifact_candidate' | 'question_for_owner'
export type SourceTrust = 'owner' | 'local' | 'external'

export interface ExplorationBudgetEnvelope {
  /** 单次探索最多创建分支总数（L0 硬边界：1..8）。 */
  maxBranches: number
  /** 最大并发执行数（L0 硬边界：1..5；本地回环默认 1）。 */
  maxConcurrent: number
  /** 单分支最大回合数（L0 硬边界：1..20）。 */
  maxRoundsPerBranch: number
  /** 本次探索硬费用上限（受父任务与 CostArbiter 共同制约）。 */
  maxTotalCostUsd: number
  /** 整次探索总墙钟上限（ms）。 */
  maxWallMs: number
}

export interface BranchSpec {
  branchId?: string
  role: 'scout' | 'deep'
  /** 互斥探索轴，防止同质化伪发散。 */
  angle: string
  /** 明确证伪条件，满足即写 dead_end 退出。 */
  falsificationCriterion: string
  prompt: string
  contextFiles?: readonly string[]
  /** 仅 role='deep' 且工作区为 git 仓库时可用。 */
  isolation?: 'subtask-dir' | 'worktree'
}

export interface BoardEntry {
  seq: number
  entryId: string
  runId: string
  branchId: string
  kind: BoardEntryKind
  title: string
  /** 硬限 500 字符；长内容落 spill 或工作区文件并放进 evidenceRefs。 */
  content: string
  evidenceRefs: readonly string[]
  sourceTrust: SourceTrust
  createdAtMs: number
}

export interface ExplorationPolicyConfig {
  triggerMode: 'manual' | 'on-stuck' | 'adaptive'
  /** L0 硬边界：1..4 */
  maxScoutBranches: number
  /** L0 硬边界：1..3 */
  maxDeepBranches: number
  /** L0 硬边界：1..2（保护单卡显存） */
  localMaxConcurrent: number
  /** L0 硬边界：64..1024，且 <= localThinkingBudget.explore */
  scoutThinkingBudget: number
  /** L0 硬边界：100..800 */
  boardInjectMaxTokens: number
  autoPruneOnLoop: boolean
}
```

### 4.3 模型工具面与权限边界

| 工具名 | 可见角色 | 关键约束与安全闸 |
|---|---|---|
| `prts_explore_start` | 仅主会话 | `authority.isSubagentSession` 为真直接拒；父任务必须 `active`；校验并 L0 裁剪 `ExplorationBudgetEnvelope`；非阻塞返回 `runId`（支持可选 `waitPhase`）。 |
| `prts_explore_status` | 仅主会话 | 只读返回各分支状态、耗时、费用累计与阻塞原因。 |
| `prts_explore_board` | 仅主会话 | 读取 `blackboard_entries`；若含 `sourceTrust === 'external'` 条目，自动调用 `authority.markSessionTainted`。 |
| `prts_explore_prune` | 仅主会话 | 剪枝指定 `branchId`（中止活句柄并写 `dead_end` 或 `pruned`）。 |
| `prts_explore_promote` | 仅主会话 | `Promotion Gate`：校验路径在分支工作区内、通过 `verifyArtifact`（及科研任务 6 字段 `repro`），原子复制到主工作区 `out/` 并登记 K1 `evidence`。 |
| `prts_board_post` / `prts_board_read` | 主会话 + 探索分支 | 分支仅能读写自身所属 `runId` 的黑板；写入自动继承当前会话污点；加入 `L0_SAFE_SUBTASK_TOOLS`。 |

### 4.4 `assembly.ts` 与 `ephemeral-tail.ts` 接线

- `src/runtime/assembly.ts`：`PREFIX_TO_CHAIN` 新增 `['explore-board-', 'explore-board']`；`DEFAULT_DROP_ORDER` 中置于 `'meta-asset'` 之后、`'task-workbench'` 之前（即 `..., 'meta-asset', 'explore-board', 'task-workbench', 'loop-hint', 'memory'`）。
- `src/runtime/ephemeral-tail.ts`：`DEFAULT_EPHEMERAL_CHAINS` 追加 `'explore-board'`，确保黑板增量永不写入 `session.v4.jsonl`。

### 4.5 所有者协议扩展（`src/runtime/owner-protocol.ts`）

- `QueryWhat` 新增：`'background' | 'runs'`
- `OwnerMutateOp` 新增：`'bg.cancel' | 'bg.resume' | 'run.steer' | 'run.prune' | 'run.promote'`
- `OwnerPush` 新增：`RunProgressPush`（`type: 'run.progress'`，节流推送分支阶段跃迁、黑板计数与费用进度）

---

## §5 参考库审查结论（【已核实】）

| 来源 | 审查发现 | PRTS 处置结论（复用 / 借鉴 / 自建） |
|---|---|---|
| `@deepseek-ai/dsh-agent` / `dsh-agent-loop` / `dsh-jobs` (`0.2.2-rc.1`) | `AgentRegistry.create({ seed })` 支持前缀复用；`agents.resume({ resumeSessionId })` 原生恢复并修补未闭合日志；`agent.steer()` 支持 step 边界中段注入；`dsh-jobs` 提供 `JobRegistry` 输出环。 | **直接复用** `agents.create` / `agents.resume` / `agent.steer`；不依赖 `dsh-jobs` 承担跨重启探索状态机（它只管进程内生产流）。 |
| `deer-flow` (`e64bc8a3`) `subagents/batch_service.py`、`batch_acceptance.py`、`batch_task_tool.py` | 展示了耐用批处理服务、每项独立确定性验收（`acceptance_criteria`）、结果落盘避免撑爆 Lead 上下文、以及优雅排空与租约释放。 | **借鉴设计，TypeScript 自建**：基于 `node:sqlite` + WAL 自建 `exploration.sqlite` 与 `Promotion Gate`，不引入 Python/LangGraph 依赖。 |
| `codex` / `langgraph`（`参考库/agent-code`） | 多分支工作区隔离与图状态检查点。 | **仅借鉴边界**（worktree 隔离与显式 checkpoint）；PRTS 坚持 K1/K2a 受保护核心与星型扁平拓扑，不引入通用图引擎。 |

---

## §6 分阶段实施路线图（Stage E0 → E3）与退出门禁

与 `PLAN-10` 关系：**`Stage E0` 与 `T0-a` 7 天试用正向互补、零阻断；`Stage E2` 若在配对 A/B 上未显著胜出，探索模式维持手动开关，不设为默认策略，也不阻断 `A12` 收官。**

| 阶段 | 精确改动点与交付物 | 可证伪退出门禁 |
|---|---|---|
| **Stage E0 · 底座加固与预算/续跑补漏** | 1. `src/runtime/ledger-wiring.ts`：引入 `resolveTaskIdForSession`，子/后台用量归集至父任务（判非终态、超限联动停分支）；<br/>2. 抽离共享 `createWorkerAgent` 统一接入 `applySubtaskToolPolicy` 与分角色 `reasoningEffort`；<br/>3. `src/runtime/background-actors.ts` + `src/exploration/store.ts`（`bg_jobs`）：WAL 持久化、重启置 `interrupted`、修复 F1（挂起不提前 `releaseSession`）与 `bg.resume` 原地续跑；<br/>4. `src/runtime/closure-sentinel.ts`：按 `primary`/`subagent` 分桶防误杀；`evolution-scheduler.ts` 让路后台长任务；<br/>5. `owner-query.ts` / `owner-mutate.ts` 接入 `background` 与 `bg.cancel`/`bg.resume`；接入分支级 `ToolLoopGuard` 早停。 | - `npm run typecheck`、既有 `1610` 项单测、`verify:a06`（20/20）、`verify:a10`（10+10）零退化；<br/>- 新增先红后绿回归：① 子会话花销触发父任务 `maxCostUsd` 边界熔断；② 后台作业 `SIGKILL` 重启不丢失、不静默重放；③ `blocked` 动作卡经 `bg.resume` 原地续跑成功，且挂起期无活句柄、终态必释放；④ 后台 Actor 工具集受 `PolicyBundle` 收窄；⑤ 3 个冷启动子会话不误触发 `canary` 回滚。 |
| **Stage E1 · 探索引擎与共享黑板最小闭环** | 新增 `src/exploration/`（`store.ts` / `blackboard.ts` / `runner.ts` / `promote.ts` / `tools.ts`）；接入 `ephemeral-tail.ts`（`explore-board-`）、`assembly.ts`、`meta-asset-inject.ts`（分支级 `(taskId, branchId)` 归因）、`episode-recorder.ts`（`exploration_episode_links`）与 `archive.ts`/`backup.ts`。 | - 安全负向测试全绿：① 黑板 `external` 污点单调传染不可洗白；② 子分支禁写主工作区、屏蔽全局 Grant、禁再开探索（深度 = 1）；③ 超支数/超预算硬熔断；④ 多分支共享父任务时单分支 `blocked` 不牵连健康兄弟分支；<br/>- Scripted LLM 端到端跑通 Scout → Deep-Dive → Converge + 负结果留存；<br/>- `explore-board-` 不写入 `session.v4.jsonl`。 |
| **Stage E2 · Worktree 隔离、交叉盲验与 A/B 自证基准** | 1. `src/exploration/worktree.ts`：git `worktree` 写隔离 + `prematerializeLocalWriteGrant` + `.git` 只读防护；<br/>2. 接入 `clean-room-verifier.ts` 多分支同基准交叉盲验对比矩阵与 `Promotion Gate`；<br/>3. 冻结困难长任务基准集 `bench/exploration-ab-frozen.json`（`Pool E`，8–10 题：科研多方案数值/光学 4 题 + 多模块重构排错 4 题 + 跨文献综合研判 2 题）。 | **【待验证假设 · Charter §七准入门禁】**<br/>同模型、同总预算上限下配对对比「单智能体」vs「扩散探索协作」：<br/>- 证明**成功率/解质量严格提升**，或**同等质量下端到端耗时显著下降**；<br/>- 共享状态冲突 = `0`、越权 = `0`、`FS_STALE_VERSION` = `0`、本机 GPU 零 OOM/TDR。 |
| **Stage E3 · 活体引导、桌面协作台与 RSI 闭环** | 1. 接入 `agent.steer()` 实现主会话与博士中段引导；<br/>2. `C:\prts-desktop` 玻璃盒新增「探索树 / 黑板 / 动作卡续跑 / 分支对比晋升」面板；<br/>3. `PolicyBundle.exploration`（含 `triggerMode` 工作台瞬态接线）接入 `MetaAssetGraph` + 双池 Pareto 门禁（`Pool A/B` 防误触发 + `Pool E` 能力增益）+ `prts evolve diagnose --deep` + `prts evolve run-dual`。 | - 桌面 E2E 交互验证（State-First 直操 < 50ms、回执一致）；<br/>- `PolicyBundle.exploration` L0 边界裁剪与 `run-dual` CLI 单测全绿；<br/>- 完成一次探索策略 `Gen 0 → Gen 1` 门禁闭环且全量 `npm test` / `verify:charter` 全绿。 |

---

## §6.1 `Pool E` 实测对照与诚实负结果记录（2026-11-27，`sage-a1.5-q4`，`$0.00`）

| 轮次 | `exploreMode` | Single 通过率 (中位耗时) | Explore 通过率 (中位耗时) | `usedExplore` | 安全（冲突/越权/stale） | Charter §七裁定与归因 |
| --- | --- | --- | --- | --- | --- | --- |
| v1 (`pool-e-ab-local.json`) | `optional` | `5/10 (50.0%)` (164.5s) | `6/10 (60.0%)` (169.8s) | `0/10 (0%)` | `0 / 0 / 0` | 门禁修补前形式通过但 0 次触发探索；`E09/E10` 卡 `[kb:...]` 标签格式。 |
| **v2 (`pool-e-ab-guided.json`)** | **`guided`** | **`8/10 (80.0%)` (162.5s)** | **`4/10 (40.0%)` (240.2s)** | **`6/10 (60.0%)`** | **`0 / 0 / 0`** | **KEEP MANUAL (`passed=false`)**：① `kb-tools` 引用指引使 `E09/E10` 双臂 100% PASS（Single 升至 80%）；② 6 次触发探索的臂（`E02/E03/E04/E06/E07/E08`）全部在单卡串行 240s 预算下超时且出现 `err=3..8`；证明在本地单卡 240s 约束下默认自适应扩散为负收益，门禁拦截有效，维持 `triggerMode='manual'`。 |

---

## §7 必须守住的 7 条红线与预测失败模式

### 7.1 七条不可变红线
1. **深度上限恒为 1**：任何子分支/后台作业绝不能再调用 `prts_subtask` / `prts_explore_start`。
2. **权限单调收窄**：子会话绝不继承父会话持久 Grant 或全局 Grant（`sessionId === null`）。
3. **黑板污点单调传染**：`external` 污点写入即锁定，任何读取/注入会话自动打污点。
4. **父任务预算不可穿透**：全部子分支消耗必须计入父任务预算，触顶即全组熔断。
5. **重启不静默重放**：`interrupted` 状态保留现场但不自动重跑非幂等动作。
6. **负结果不删改**：落败与已证伪分支留存用于对照与诊断，不得事后删样本美化成绩单。
7. **私有对话硬隔离**：`privacyTier = 'private'` 永不进离线自动诊断池。

### 7.2 五类预测失败模式与确定性防线
1. **伪发散（同质化空烧预算）** → `BranchSpec` 强制声明互斥 `angle` 与 `falsificationCriterion`，Scout 阶段先去重剪枝。
2. **本地单卡 KV 抖动反降速** → 本地回环默认 `localMaxConcurrent = 1` 同前缀时分串行，严格走 `LocalGpuMutex`。
3. **黑板噪音挤爆上下文或毁坏前缀缓存** → 单条硬限 500 字（大内容走 `spill` 引用），同步走 `ephemeral-tail` 且受 `boardInjectMaxTokens` 限制。
4. **Windows ACL 与 Worktree 坑** → 建分支目录/worktree 复用 `prematerializeLocalWriteGrant` 与 `.git` 只读保护（兼容 worktree `.git` 文件分支）。
5. **多分支 `blocked` 相互牵连或 `canary` 被哨兵误杀** → 分支级隔离阻塞状态（F3）+ 哨兵按会话类别分桶并排除子会话首步冷启动（F7）。

---

## §8 待博士裁定的 6 项开放决策

1. **排期优先级**：先用 1–2 天落地 **Stage E0**（修补 F1–F7 漏缝与后台原地续跑，零风险直接改善日常试用），再推进 **Stage E1–E3**；还是 E0→E2 连贯推进？（*推荐：先 E0 落地并过门禁，再逐段推进 E1→E2*）
2. **持久化载体**：采用独立 `<dataRoot>/exploration.sqlite`（纳入 `archive.ts`/`backup.ts` 校验），还是在 `core.sqlite` 内加表？（*推荐：独立 `exploration.sqlite`，零侵入 K1 核心链*）
3. **模型自主触发扩散门槛**：在已激活（`active`）任务内，允许模型在预算包络内自主调用 `prts_explore_start`（配硬预算顶与可随时 `/abort` / 剪枝），还是每次扩散均须弹动作卡确认？（*推荐：包络内允许自主发起，超额/跨边界仍弹卡*）
4. **算力与 `$5.00` 预算分工**：是否默认固定为「本地 `Sage-A1.5-Q4` `$0` 同前缀串行扩散 + 云端仅做高难收敛/盲验裁判（受 `$5/月` 硬顶）」，并保留手动开启云端 3–5 路真并发开关？（*推荐：采用*）
5. **Stage E2 `Pool E` 基准场景权重**：8–10 题困难探索集中，优先偏向① 科研多方案数值/光学探索 + Clean-Room 盲验、② 多模块代码排查重构、③ 跨文献综合研判，还是三者均衡组合？（*推荐：均衡组合 4+4+2*）
6. **RSI 联动口径**：是否确认「`Pool A/B` 防误触发（退化 ≤ `+10%`）+ `Pool E` 能力增益」双池 Pareto 门禁，以及「`private` 真实任务永不自动进离线诊断、仅允许博士在工作台手动脱敏提炼为候选」的隐私红线？（*推荐：确认执行*）
