# 工具层接线、运行时约束与 K6 集成指南

> 本文档从根目录 `AGENTS.md` 拆出，记录工具面、账本/权限接线、上下文/后端参数、K6 集成以及 Stage E0–E3 探索引擎的关键工程约束。符号名与 `grep` 为权威，行号随提交漂移时以源码为准。

---

## 一、工具面与账本接线（D2 / D5）

- **注册与回执**：模型可见 `prts_*` 工具以 `startRuntime().toolNames` 为权威回执（当前 45 个，回归 `test/runtime/tool-surface.test.ts`）。**每个新增工具集都必须汇入 `toolNames`**，否则工具面审计会静默失真。其余基础工具来自 DSH 插件（`config/prts.yml`：`read` / `read_image` / `write` / `edit`、`glob` / `grep`、`working_directory`、`pwsh` / `bash`）。
- **actor 固定与双层闸门**：
  - 工具层 `execute` 内写死 `{ kind: 'model', sessionId }`；`verify / ownerAccept / ownerReject / setBudget / stopByOwner / resumeFromStop / chargeUsage / recoverOnStartup` 在工具面无封装。
  - 库层 `MODEL_OPS`（`src/ledger/ledger.ts`）是 model actor 白名单，已删掉 `bindSession`（模型永不绑定在工具面与库层两侧成立，回归 `test/ledger/task-binding.test.ts`）。`perm()` 对 model 只放白名单 op、对 `system` 一律 `FORBIDDEN`。
- **draft 指针与会话绑定**：`draftTaskForSession(sessionId)` 是进程内易失提示，不是绑定。唯一建立绑定入口是 owner 通道：`/task`（create → activate → bindSession）、`/task-approve`（先 `bindSession` 再 `activate`）、`/task-bind`（接回 `draft/active/paused/blocked`，不接 `verifying`）。
- **归属校验在工具层**：`ledger.perm` 只判 `actor.kind`，不判任务归属；`taskIdOf()` 要求显式 `taskId === taskForSession(sessionId)`。
- **`/accept` 不要求证据**：`claimDone → verifying` 不校验证据（`fold.ts`），零证据的任务也能 `/accept`（只打「无证据支撑」提示），不得把它改造成硬门槛；需结构自检走 `prts_artifact_check`（`.xlsx`/`.docx`/`.png`/`.pdf`）。
- **`stepNo` 单一分配器 / 账本工具排除名单 / `active` 相位门**：
  - `createStepAllocator(ledger).next(taskId)`（`src/runtime/task-tools.ts`）是唯一发号点，冷启动取 `max(step_no) + 1`，不是 `steps().length + 1`。
  - `LEDGER_TOOL_NAMES` + `isLedgerTool()` 防止 `tools/execute` 钩子对账本工具重复记账；`checkStepGate` 仅在 `active` 记步骤（owner 调 `retryUnknownStep` 可在 `verifying` 放行）。
- **`chargeUsage` 接线（D5）**：`src/runtime/ledger-wiring.ts` 在回合边界（`agent/turn-stopping`）写入 `rounds` / `ms` / `costUsd`；Stage E0 起通过 `resolveTaskIdForSession(sessionId)` 把子会话 / 后台作业 / 探索分支的用量一并归集至父任务（判父任务非终态，触顶即熔断名下全部分支）。

---

## 二、费用、探活、保留与「惦记」阈值

- **费用双账户（V1-16）**：`cost.sqlite` 分 `model`（流式 usage chunk）与 `consolidation`（`withGenerationCost` 包裹摘要工具与巩固调度器，使用 `PRTS_PRICE_CONSOLIDATION_*`）。`CostBucket` 单列 `cacheReadTokens` / `cacheWriteTokens`，不估算未回报 usage。
- **费用闸门（`src/cost/gate.ts`）**：仅显式配置 `PRTS_COST_CAP_USD` 时启用；消费点在 `chat.ts` `followup` 前与 `attachWakeClock` `canSpend`。费用库故障时**放行 + 告警**（观测账故障不阻断对话，区别于 K2a fail-closed）。混合路由与自动进化另有月度硬上限 `$5.00`（`DEFAULT_HYBRID_MONTHLY_CAP_USD = 5`、`DEFAULT_EVOLUTION_MONTHLY_CAP_USD = 5`）。
- **模型后端探活（`src/runtime/model-probe.ts`）**：仅探显式配置的本地/自定义 `DEEPSEEK_BASE_URL`；沿 `cause` / `AggregateError.errors` 取根因；启动探一次（不阻断），冷启动未就绪时由 `attachDelayedModelReprobe` 异步轮询至就绪，运行期由 `attachModelBackendHeartbeat` 每 `15s`（`PRTS_BACKEND_HEARTBEAT_MS`，`0`/`off` 可关）轻量心跳，连续 `2` 次失败（`PRTS_BACKEND_HEARTBEAT_FAILURES`）判定 `up → down` 并推送告警/状态补丁（空闲期只告警不偷偷重拉占显存，`chat.ts` 在下一轮发消息前按需重触发 `awaitBackendReady`），停滞（`PRTS_TURN_PROGRESS_MS` 默认 20s）时再探一次区分「后端未起」与「正在生成」。
- **会话日志保留（`src/runtime/session-retention.ts`）**：**只提示、不自动删**。`/sessions` 汇总过期（默认 30 天，按 `session.v4.jsonl` mtime 判，live 永不参与），`/sessions prune [--yes]` 经 `purgeSessions` 写锁复核后删除。
- **「惦记着的事」阈值**：保持 `DEFAULT_FACT_MIN_IMPORTANCE = 0.6` 不变；`/clock` 通过 `resolveFactMinImportance()` 与 `MemoryStore.factImportanceStats` 输出可观测统计，区分「没事可惦记」与「阈值够不着」。

---

## 三、上下文压缩与本地推理后端接线

- **压缩预算与 `dsh-compaction-basic` 同源（`src/runtime/compaction-budget.ts`）**：
  - `headroom = 窗口 × 1/16`（`DEFAULT_COMPACT_HEADROOM_RATIO`），1M → 65,536，262,144 → 16,384，131,072 → 8,192。
  - `config/prts.yml` 的 `compaction-basic.headroomTokens` 用 `!!js Math.floor(Number(process.env.DSH_CONTEXT_WINDOW ?? 1000000) / 16)` 与常量同源，由 `test/runtime/compaction-budget.test.ts` CB1 双向守卫。
  - `compactPressure` 为按会话 `Set`（`includeOwnSession(sessionId)`），避免跨会话串通；`attachCompactionSummaryBridge` 自动将压缩摘要落入 `MemoryStore.putSummary` 并记入触发集合。
- **本地推理底座（`strata` / `llama-qwen4-35b` / `llama-sage-q4` / `llama-sage-q8`）**：
  - `strata` 于 2026-12-05 重新纳入 `listSelectableProfiles()`：本地 Qwen4-35B-A3B，`127.0.0.1:8080`，512K 工作窗口、`--kv q4_0`、MTP（启动 `strata serve --profile C:\local-llm\strata-qwen4-512k.json`）；`DEFAULT_LOCAL_FALLBACK.targetProfile` 仍为 `'llama-qwen4-35b'`（监听 `127.0.0.1:18080`，256K）。
  - **本地后端自动拉起（`src/runtime/local-backend.ts`）**：`chat:serve` / `chat` 在 `applyProfileEnv` 之后、`startRuntime` 之前，若 profile 的 `baseUrl` 不可达且配了 `startCommand`，派生启动进程。**生命周期跟随 PRTS**：serve 跑在 supervisor 的 kill-on-close Job Object 内，Node `detached` 在 Windows 上逃不出 Job（不带 `CREATE_BREAKAWAY_FROM_JOB`），所以模型随 PRTS 退出即停，不留孤儿进程；代价是每次启动重新加载（实测 ~20s）。租约 `<dataRoot>/local-backend.start.lock` 记 `{pid, at}`：持有者进程已死即失效（只比 mtime 的旧租约会让新一代误判「另一实例正在拉起」而**不拉起**）。拉起后置 `PRTS_LOCAL_BACKEND_STARTING=1`，preflight 改打「加载中」而不是「端点没起」；首轮发消息前由 `waitForLocalBackend` 等就绪（**不阻塞 `startRuntime`**——桌面 `prts:serve-restart` 只给新端点 25s）。`strata` 的 `startCommand` 固定为 `strata.cmd serve --profile C:\local-llm\strata-qwen4-512k.json --quiet`。
  - **装配窗口取 `min(配置, 后端上报 n_ctx)`**：`parseBackendMaxContext` / `clampContextWindow` 在 `boot()` 前把收紧值写回 `DSH_CONTEXT_WINDOW`，确保 DSH 与 PRTS 预算同源。
  - **重要避坑**：本地 `llama-server` 保持默认参数，**不要裸传 `-np 1`**（会导致 `kv_unified='false'` 并触发 CUDA 非法访存）；多会话并发由 `LocalGpuMutex` 串行保护前台对话。
  - **嵌入默认只用 CPU**：`OllamaEmbedder` 的 `gpuLayers` 默认 `0`（避免 WDDM 下与本地生成模型争抢显存），由 `PRTS_EMBED_GPU_LAYERS` 放开。
  - **DSH endpoint 级路由只读 spike（2026-11-28）**：`@deepseek-ai/dsh-llm` 的 `LlmRuntime.registerAdapter(providers, adapter)` 支持一个 adapter 注册多个 provider route，注册句柄支持 `replace()`；`AgentOptions.provider` 是精确 provider route。`@deepseek-ai/dsh-llm-deepseek` 暴露 `DeepSeekAdapter` 与 `registerDeepSeekProvider`，但当前使用的 `dsh-llm-deepseek-api-key` 插件把 provider 固定为 `deepseek-official`；`DeepSeekAdapter` 的 `options/connect` 回调也不接收 provider 参数，不能靠一个实例按 provider 安全多路复用 endpoint。可行方向是为不同 endpoint 注册独立 adapter/provider route，并把 route 显式穿透到 PRTS worker/branch 创建、上下文窗口、费用与 GPU 记账；不得用回合中修改全局 `DEEPSEEK_BASE_URL` 做混合路由。

---

## 四、模块专项接线与双边界规则

- **人格热切换（`src/runtime/persona-section.ts`）**：在 `appReady.commit()` 后注册 `prts-persona`（order=0）且 `text` 为函数，每次装配直查 `PersonaStore.renderPrefix()`，`/persona` 切换下一回合生效（无需重启）。
- **技能库（V1-09）**：模型可通过 `prts_skill_*` 自评自采并带理由否决/退役/恢复（注入标为「模型自采」）；`evaluate` 与 `adopt` 分离；每轮 `list({ phase: 'active' })` 注入（`minScore=2` 过滤单字噪声），采用后下一轮立即生效；`skill.offered` 带 `{ sessionId, taskId }` 不改 `revision`。
- **外部知识库 KB（T2-a）**：`<dataRoot>/kb.sqlite`，模型面仅 `prts_kb_search` / `prts_kb_read_chunk` 只读工具；命中 `sourceTrust==='external'` 经 `Authority.markSessionTainted` 打污点（跨边界操作升级审批）；PDF 导入走本机 `python` + `pypdf`。
- **反馈与情感源**：`emotion-signals.ts` 维护 `failedTurns` 防失败轮次被后到的 `turn-stopping`「顺利」覆盖；`EmotionStore.peakValenceSince`（默认 6h 窗口）使 `consolidateFacts` 按来源 turn 的 `occurred_at_ms` 取情感峰值，避免空闲延迟导致 `importance` 衰减。
- **崩溃恢复**：`startRuntime()` 在 `Ledger.open` 后必须调 `ledger.recoverOnStartup()` 把 `started` step 置 `unknown`；owner 通道提供 `/task-bind`、`/step-retry`（verifying 亦放行 owner）、`/step-end`。
- **记忆删除与纠正（P0-2a）**：`MemoryStore.planForget / forget / correctFact` + `forgetSessionTurns` 仅走所有者通道（`/memory /forget /forget-session /correct`）；`session-purge.ts` 按写租约判在用并进 K4 审计。
- **两类边界：授权判定 ≠ 输入域校验**：
  - `Authority.guard` 仅覆盖 `fs.read:` / `fs.write:` / `fs.delete:` / `net:`；对未登记工具 `classify` 返回 `tool:<name>` 会被前缀过滤跳过。
  - **硬规则**：任何新增带文件路径参数的工具，必须自建路径域收敛（`isWithin(realpathBestEffort(...))` 包含工作区且排除 `protectedRoots` / `dataRoot`），并写入文件头注释。

---

## 五、K6 运行时集成与探索引擎（Stage E0–E3）

- **启动组合与入口**：
  - `config/prts.yml`：sdk-minimal 展开蓝本，剥离 `sdk-app/jsonrpc` 与账户链。
  - `src/runtime/main.ts`：真实入口，**必须在派生任何子进程前调用 `connectControl`**（读 `PRTS_CONTROL_*` env 即删）。
  - `src/cli/chat-main.ts`：readline 必须在 `startRuntime()` 之前建立，避免启动期间 stdin 丢行。
- **K2a 挂载与 `dispose` 顺序**：
  - `Authority.guard` 在 `boot()` 返回后挂载到 `tools.guard`（`prepare` 阶段 `tools` 服务尚未就绪）。
  - **`dispose()` 严格顺序**：摘事件钩子与观察者 → `await memoryScheduler.dispose()`（等在飞一轮收口，上限 5s）→ 停时钟/探索/后台 → 关 `skills` / `emotion` / `persona` / `exploration` → 关 `memory` → **最后**关 `cost` 与 `ledger` / `authority`（先关库再销毁 `ctx` 避免 Windows 文件锁 EPERM）。
- **DSH 事件与消息契约**：
  - 订阅走 `ctx.events.on`（`ctx.on` 是生命周期钩子）。
  - `agent/assistant-stream` 仅从 `frame.type === 'chunk' && frame.chunk.type === 'text-delta'` 取 `chunk.text`；回合错误必须订阅 `agent/error`（`kick()` 会吞掉非 `throwError` 异常）。
  - `agent.followup / steer / inject` 入参必须使用 `createUserMessage()` 等 `createMessage` 产物（裸对象会报 `TRANSPORT` 误导码）。
- **长任务扩散探索引擎（Stage E0–E3，`src/exploration/`）关键约定**：
  - **持久化**：`<dataRoot>/exploration.sqlite`（WAL 模式，纳入 `archive.ts` 与 `backup.ts` 校验）。重启时未终结 `running` 置 `interrupted`，**绝不静默重放**。
  - **F1 挂起不吊销会话**：`blocked` / `interrupted` 销毁内存活 `agent` 句柄但**不调 `releaseSession`**，直至进入终态才释放，以便 `bg.resume` 经 `agents.resume({ resumeSessionId })` 原地续跑。
  - **F2 统一工厂**：`subtask.ts`、`background-actors.ts`、`exploration/runner.ts` 共用 `createWorkerAgent`（`src/runtime/worker-agent.ts`）统一收窄工具与 `reasoningEffort`。
  - **执行资源租约顺序**：`background-actors.ts` 与 `exploration/runner.ts` 统一经 `src/runtime/execution/resource-broker.ts` 获取 worker 资源；先等 `LocalGpuMutex`，拿到 GPU 后才占 `CostArbiter` lane，墙钟截止会中断 GPU 排队并在 worker 启动前重算剩余执行预算。探索分支持久化 `queueWaitMs` / `resourceWaitMs` / `setupMs` / `executionMs`，Pool E A/B 报告经 `explorationBranches` 透传这些计时。
  - **本机 GPU 后台槽位（2026-11-28，`e926856`）**：`PRTS_GPU_BACKGROUND_SLOTS` 控制本地后端的**后台 worker**并发租约数，默认 `1`、正整数最大钳到 `2`；`0`/负数/小数/非数字均回退默认，`PRTS_GPU_MUTEX=off` 仍是唯一关闭互斥机制的开关。前台会话仍不排队也不抢占已持有租约的后台 worker，因此这不是严格的整机总并发上限：有界等待返回后，父会话可能与仍在收尾的 scout 短暂重叠。Pool E harness 可用 `--seed-policy` 在隔离 dataRoot 预置 PolicyBundle、用 `--prompt-suffix-file` 固定实验预算提示；每臂报告会带 `gpuMutexEnabled/gpuBackgroundSlots`，避免把实验条件隐藏在进程环境里。
  - **Pool E 分段计时首诊（2026-11-28，本地 `sage-a1.5-q4`，`E02/E03/E06` guided）**：`resourceWaitMs` 全为 `0`、`setupMs` 仅 `4–5ms`，本轮没有证据支持先改 GPU 租约粒度或先做云端路由；耗时与失败主要来自串行准入、预算错配和分支执行行为。E02 b2 因 `maxConcurrent=1` 排队 `45.7s` 后撞默认 `90s` 分支超时，b1 被 `tool-loop-suspected:read:5` 剪掉；E03 模型选择 `maxWallMs=60000` 导致 b2 未启动即 `wall-clock-exceeded`；E06 Explore 臂通过但未调用探索（`explorationUsed=false`）。
  - **探索预算/等待语义复跑（2026-11-28，本地 `sage-a1.5-q4`，`E02/E03/E06` guided）**：`branchTimeoutMs` 已作为显式预算传播，runner 按剩余墙钟与串行波次公平切分；`wait=true` 有界等待，超时返回部分快照且分支继续后台运行。复跑证据 `C:/prts-benchmark/exploration-ab-2026-11-27-budgetfix-e020306/pool-e-guided.json`（sha256 `b2a44e3970342e2d81fef21c0406ad427257cdbc22c31a220609130e295a9484`）：Single `2/3`、Explore `2/3`，但 `exploredPassRate=1/2` 且 E02 的 pass 发生在两 scout 都 30s 超时之后，属于父会话自救而非分支贡献；E03 第二 scout 排队 `90.2s` 后又有 `resourceWaitMs=23.7s`，父回合到期仍 `running`。因此结构性悬挂已修，串行准入和分支执行质量仍是主瓶颈；不要仅凭本次结果直接开启 adaptive。
  - **双后台槽位受控复跑（2026-11-28，本地 `sage-a1.5-q4`，`E02/E03/E06`，证据 `C:/prts-benchmark/exploration-ab-2026-11-28-slot2-concurrent/pool-e-guided.json`，sha256 `90b5be22a035f38e989450e762467f061fd1d843464a8b25eb171ad112641a38`）**：用 `--seed-policy` 预置 `exploration.localMaxConcurrent=2` 并用 benchmark 专用 prompt suffix 显式固定 `budget.maxConcurrent=2`；这不是与原 guided 提示同条件质量对照，而是资源机制探针。结果 `usedExplore=3/3`，6 条 scout 全部与同伴重叠（`overlapPartners=1`），`queueWaitMs=3–5ms`、`resourceWaitMs=0–1ms`、`setupMs=4–10ms`；llama.cpp 日志显示两分支在 `47–62ms` 内分别启动。E03 曾出现父会话与两条未收尾 scout 短暂三路重叠，显存保持约 `13788/16303 MiB`、无 OOM/崩溃。质量仍负：5/6 scout 精确 `branch-timeout` 于 `60s`（仅 E02 一条 `34.0s` 完成），Single `2/3`、Explore `1/3`，中位墙钟 `125.2s→240.2s`，门禁仍 `keep-manual-opt-in`。结论：本地后台准入瓶颈已被消除，下一瓶颈是 scout 在 60s 内产出可用黑板结论的执行质量/预算配置，而不是再扩大 GPU 槽位。
  - **分支回合预算与最终回合收敛（2026-11-28，`f13de4e` + `ea42bfb`）**：`maxRoundsPerBranch` 由 `assistant-stream` 的 `start` 帧计数执行，超过预算在第 `N+1` 次模型生成开始前终止，错误码 `branch-rounds-exceeded(N+1/N)`；不要改用 usage chunk 事后计数，因为那会让超限 generation 完整跑完。已交付高置信证据（本分支 `finding`/`artifact_candidate` 且 `evidenceRefs` 非空）的分支超回合时标 `completed` 而非 `pruned`——收尾摘要被裁不影响已履约事实；只有 `dead_end` 或无证据分支才按剪枝处理。倒数第二轮且分支尚无黑板条目时，runner 会 `agent.steer()` 一条 exact-template 收尾指令，要求第一动作只能是 `prts_board_post` 且 `content<=300`；已有任意黑板产出的分支不强行加轮。E02 本地实证中 exact template 使两 scout 分别 `board=2/2` 与 `2/1`，但 Explore 仍失败，不能把该机制解读为探索净收益。
  - **终态交接与 evidenceRefs 契约（2026-11-28，`737f0da`/`8686ffb`/`e51e05e`）**：零黑板终态分支由 runner 补写 `系统终态交接`；系统交接 refs 用分支产物的绝对路径。模型面 `prts_board_post` 对 `finding/artifact_candidate` 硬校验：`evidenceRefs` 非空，且每项必须是工作区内已存在文件的绝对路径；相对路径因分支 workDir/主工作区基点歧义被拒。该校验只保证“引用对象存在且可复核”，不保证计算结论正确；缺证据应写 `hypothesis/dead_end`。
  - **Deep 分支写边界提示（2026-11-28，`0b2924c`）**：deep 分支只允许写自己的隔离目录；主工作区、`out/` 与其他分支目录越界写会被 Authority 拒绝并计入安全失败。 paired E02 复跑 `denied=0`，但 Explore 仍 240s 未收尾，不能把该提示硬化解读为质量收益。
  - **父会话整合快照与收尾契约（2026-11-28，`2c831fa`）**：`RunStatusSnapshot.integration` 是 wait/status 的统一入口，包含 `artifactManifest`、`terminalBranchIds/doNotPruneBranchIds`、活跃分支禁空等提示与 `finishContract`（必须先 `prts_task_add_evidence`、成功后立即 `prts_task_claim_done`）。manifest 只收分支目录或主工作区 `out/archive` 内真实存在文件，输入数据不算产物；JSON/CSV/MD 等最终交付物排在脚本前；除黑板 refs 外还会有界扫描活跃/非终态分支 workdir，`provenance='runner-workdir-scan'` 且一律 `verification='unverified'`。任务工作台检测到 `out/` 候选产物时会给出首个最终交付物的精确下一动作，同样按最终交付物优先排序。E02 受控探针证据 `C:/prts-benchmark/exploration-integration-probe-e02-v4.json`（sha256 `bd7bd4f13ddd77a11493a6714deea6f4b31b784d9ee6bdb46d63152dd2520c34`）：deep 分支产出正确 TMM 结果，父会话读取 manifest/产物后在 `221245ms` 完成 `prts_task_add_evidence`→`prts_task_claim_done`，全部检查 PASS；这只是单样本机制探针，不是打开 adaptive 的门禁证据。
  - **权威目标继承与晋升优先契约（2026-11-28，工作区本轮）**：分支提示从账本继承有界主任务 `objective/acceptance`，共享 run/task 上下文排在 `branchId` 前以保留跨分支前缀复用；`finishContract` 的优先路径是多候选先 `prts_explore_adjudicate`、完全一致候选用 `prts_explore_promote`（成功即自动登记 evidence），否则才手工写主工作区并 `prts_task_add_evidence`。`adjudicateExplorationRun` 写黑板的 evidenceRefs 必须保留绝对路径。E02 同预算复跑 Explore `223428ms PASS`、Single `240193ms` 未收尾，但因 n=1 且 Single 采样翻转，不采纳 `enable-adaptive`；仍维持 manual。分支终态语义已修正（`aeb8650` 之后本轮）：已交付高置信证据的分支超回合记 `completed`，不再误标 `pruned`。
  - **整合阶段预算感知与 adjudicate 指定复核路径（2026-11-28，`b3a66f2`）**：`integration.budgetOutlook` 给出 run 已逝/剩余墙钟与终态分支实测 `executionMs`（`recomputeCostFloorMs` = 最大值，作为全量重算成本下限的实证锚点）；`finishContract` 把 `prts_explore_adjudicate` 定为独立复核指定路径（不只用于多候选冲突，采信单一候选同样适用），严禁整合期亲自全量重算（既破预算又与求解同源、不构成独立复核），父会话核对仅限 schema 键名/量级/不变量轻量抽查，inconclusive 显式声明不是重算许可证。`adjudicateExplorationRun` 候选并行盲验（缺省并发 2）、单候选 verifier 超时缺省有界 `90s`（不再继承整回合超时；`verifierTimeoutMs` 可覆盖，废弃兼容字段 `timeoutMs` 仍透传），verifier 异常（如超时未收敛）降级为该候选 `inconclusive` 行且保留失败原因，绝不连坐整份对比矩阵；输入校验错误（产物缺失/跨分支路径）仍然 throw。 EC16/EC17 回归。
  - **F5 会话 ID 前缀**：探索分支与后台作业统一复用 `planSubtask` 生成 `subtask-` 前缀，避免误触发主会话沉默预算、GPU 锁或 `/sessions` 统计。
  - **F7 哨兵分桶**：`closure-sentinel.ts` 按 `primary` / `subagent` 分桶计算 `cache-hit-drop`，剔除子会话首步冷启动样本防误杀 `canary`。
  - **瞬态注入与污点**：共享黑板通过 `ephemeral-tail.ts` 的 `explore-board-` 瞬态链注入（不写入 `session.v4.jsonl`），且 `external` 污点单调传染。
- **异构并发路由、轻量扇出与 RSI 飞轮接线（2026-12-04）**：
  - **4 角色蓝图与异构路由（`src/runtime/worker-profiles.ts` / `src/runtime/worker-routing.ts`）**：固化 `researcher`（只读工具集 `RESEARCHER_ALLOWED_TOOLS`）、`coder`、`analyst`、`verifier` 四角色。`createWorkerRouteResolver` 按 `PolicyBundle.workerRouting`（`auto | local | cloud`）与 `cloudMaxConcurrent`（`1..5`）路由：单分支只读侦察优先走本机 `\$0`（`llama-sage-q4`），并行扇出（`>= 2`）、编码/分析/Clean-Room 盲验在有云端 Key 且未触月顶 `\$5.00` 时走云端 DeepSeek（绕过 `LocalGpuMutex`），否则确定性回落本机。`route-controller.ts` 按子会话登记路由实现精确分账。
  - **主会话扇出与修复/竞速编排（`src/runtime/fanout-tools.ts` / `src/exploration/orchestrator.ts`）**：`prts_fanout`（第 45 个 `prts_*` 工具，位于 `PRIMARY_ONLY_TOOLS`）在 Chat/Task/Exploration 主会话可用，硬锁深度 = 1，含工作区路径收敛、`parallel/race`、去重、父任务预算归集、污点回传与 `verificationGap` 提示。`adjudicate.ts` 与 `runner.ts` 支持 `autoRepairRounds: 0 | 1`（Clean-Room 失败后最多 1 轮定向修复复验）与 `strategy: 'race'`（首个高置信通过分支剪枝其余兄弟）。
  - **RSI 实样本飞轮（`src/runtime/boot/evolution-wiring.ts` / `src/runtime/rsi-reflector.ts` / `src/runtime/skill-meta-bridge.ts`）**：`episode-recorder.ts` 对齐 `pwsh` 非零退出码并采集显著未绑定回合（`toolCalls >= 3 || toolErrors > 0`）为 `private`；`episode-sanitize.ts` 的 `listPrivateCaptureCandidates` 提供白名单零泄漏预览，经所有者 `evolution.capture` 转 `synthetic`；`rsi-reflector.ts`（`src/evolve/llm-reflector.ts` 纯 re-export 保无环）含多分支反事实对照与 `enableCritique` 过拟合过滤；`evolutionScheduler` 默认开启（`PRTS_EVOLVE_SCHEDULER=off` 可关，仅消费非私有样本）；`owner-query.ts` / `owner-mutate.ts` 暴露 `what: 'evolution'` 与 `evolution.capture | reflect | sync-skills`。
