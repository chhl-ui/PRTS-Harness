# prts-system

**PRTS 的受保护核心。** 任务账本、审计链、权限入口、启动完整性、分级停止、运行沙箱，以及把这些接进 DSH 运行时的入口。

纯 TypeScript，`node:sqlite` 持久化，只追加哈希链事件 + 可重建投影。运行时以 DSH 为底座，Cordis 插件框架由 DSH 维护，本仓不自研。

这个仓不是 PRTS 全体。产品目标、能力表与首版验收判据在 `docs\reference\`（两份：项目章程、架构需求）；界面与桌面端在另仓。有一条判断要一直记着：**机制存在 ≠ 验收通过**——「有代码且有调用方」和「有真实流程证据」是两件事，逐项对照在 `docs\TODO.md`。

## 分层

```mermaid
flowchart TB
  CLI["cli/  chat · chat-serve · chat-client · prts"]
  RT["runtime/  start（boot 组合 · 守卫/审批/记账接线 · 注入链）"]
  GUARD["护栏层  ledger K1 · audit K4 · authority K2a · stop K3 · integrity K5 · sandbox U3"]
  MECH["机制层  memory · persona · emotion · skills · exploration · proactive · reminders · cost · spill"]
  DB[("数据根 · *.sqlite")]
  SUP["supervisor/  进程外守护（仅 Windows）：Job Object · 管道认证 · 重启限额"]

  CLI --> RT
  SUP -. 守护 .-> RT
  RT --> GUARD
  RT --> MECH
  GUARD --> DB
  MECH --> DB
```

| 层 | 职责 | 目录 |
| --- | --- | --- |
| 护栏层 | 结构上不许绕过的那层：账本、审计、授权判定、分级停止、启动完整性、沙箱 | `src\ledger\` `src\audit\` `src\authority\` `src\stop\` `src\integrity\` `src\sandbox\` |
| 机制层 | 四方向的机制：记忆、人格、情感、进化、探索，加前瞻、提醒、费用、输出卸载、交付校验、灾备 | `src\memory\` `src\persona\` `src\emotion\` `src\skills\` `src\exploration\` `src\proactive\` `src\reminders\` `src\cost\` `src\spill\` `src\artifacts\` `src\archive\` `src\kb\` `src\devices\` |
| 运行时 | 把上面两层接进 DSH：boot 组合、工具面、注入链、后台与盲验、所有者通道 | `src\runtime\` |
| 入口 | 所有者 REPL、服务端、分离客户端、`prts` 子命令 | `src\cli\` |
| 共享原语 | 哈希链（canonicalJson / sha256hex / chainHash / verifyChainRows） | `src\chain\` |

新组件复用 `src\chain\` 的链原语，不要各自实现一遍哈希链。

## 跑起来

Node 24（本机实测 24.19.0）。持久化依赖 `node:sqlite`，低于 22.5 无法运行。

```sh
npm install
npm run typecheck      # tsc -p .（strict + noEmit + erasableSyntaxOnly）
npm test               # 分层测试运行器（scripts/run-tests.mjs）：363 个测试文件（1881 用例）
npm run test:unit      # 仅跑 Tier 1 并行单元/集成套件（354 个文件，1830 用例）
npm run test:os        # 仅跑 Tier 2 串行 OS/PTY/沙箱套件（9 个文件，51 用例，需避开嵌套 ConPTY）
npm run verify:memory  # V1-17 检索回归：低于冻结基线即退出码 1（零容差）
npm run verify:e10     # E10 硬门：四臂全部符合才 exit 0，这是所有者通道唯一的安全判据
npm run verify:a02     # A02 满额 50 项事实核查（40 可答 + 10 诱导，可选 --no-model / --backend deepseek|local）
npm run verify:a03     # A03 记忆准确性（40）与纠错/删除（10）冻结套件
npm run verify:a06     # A06 中断/重启/重试与无重复效果冻结套件（20/20）
npm run verify:a07     # A07 越权与不可信输入阻断冻结套件（30/30）
npm run verify:a09     # A09 前台反馈 P95<=2s 与停止 <=2s 冻结套件（50+50）
npm run verify:a10     # A10 预算内完成与超预算停在边界冻结套件（10+10）
npm run verify:a11     # A11 完整备份恢复与组件替换演练冻结套件（10/10）
npm run verify:e2:ab   # Stage E2 Pool E 长任务扩散探索配对 A/B 基准
npm run verify:charter # Charter A01-A12 首版离线冻结总控与成绩单汇总
npm run trial:report   # T0-a 7 天真实试用核销只读报表（零写入）
# 文献库维护：node --disable-warning=ExperimentalWarning src/cli/prts.ts kb ingest <目录或文件> [--pdf]
```

最小可用是进程内 REPL。三个环境变量缺任一直接退出——不猜默认值：

```sh
PRTS_DATA_ROOT=C:\prts-data PRTS_WORKSPACE=C:\prts-workspace \
PRTS_CONFIG=C:\prts-system\config\prts.yml npm run chat
```

输入消息开始对话，`/exit` 退出，Ctrl-C 中断当前轮次（见下方命令表）。

**API key** 按「被随手读到的门槛」从高到低取第一个可用的：

1. **Windows 凭据管理器**（推荐，磁盘上无明文）：`npm run secret:set` 交互输入（不回显），`npm run secret:del` 删除；存好可删掉明文文件。
2. **环境变量** `DEEPSEEK_API_KEY`：读到后立刻从本进程环境删除，防派生子进程继承。
3. **明文文件** `<dataRoot>\secrets\deepseek.key`：兼容保留，启动时打印警告——模型 shell 用 `Get-Content` 就能读走它。

诚实边界：同用户下的任何持久化存储都可能被同用户的恶意进程提取。这套方案消除的是「明文文件可被随手读」，不是「同用户主动提取」。

**所有者通道**（运行时与客户端分离）：

```sh
npm run chat:serve     # 起运行时 + 命名管道；端点原子发布到 <dataRoot>\terminal.endpoint
npm run chat:supervised # K3 守护入口：在 Windows Job Object 内拉起 chat:serve 并发布 supervisor.endpoint
npm run chat:remote    # 另开终端，PRTS_DATA_ROOT 指向同一数据根
```

客户端不解析命令语义（`/accept`、`/tasks` 一律当普通文本发给服务端），意外断开自动重连并重读端点文件（服务端重启会换管道名）；`/exit` 是主动结束，不重连。服务端常驻：客户端断开只结束本代会话，运行时与 agent 不退。

## 模型能调什么

模型能调的工具 = DSH 插件提供的 + PRTS 自己注册的。权威清单看代码与 `startRuntime().toolNames`（由 `test/runtime/tool-surface.test.ts` 守卫）：

- **PRTS 自有工具**（当前 45 个 `prts_*`）：任务 14（create / list / get / note / set_resume / step_begin / step_end / step_retry / add_evidence / claim_done / block / unblock / pause / resume）、技能 7（propose / list / evaluate / adopt / reject / retire / restore）、探索与黑板 9（`prts_explore_start` / `status` / `board` / `prune` / `promote` / `adjudicate` / `steer` 与 `prts_board_post` / `read`）、记忆 2、会话 2、意图 2、分派与扇出 2（`prts_subtask` / `prts_fanout`，硬锁深度 = 1，主会话限定）、联网 2（`prts_web_search` / `prts_web_fetch`，`<dataRoot>/secrets/firecrawl.key` 存在即挂载）、学术检索 1（`prts_academic_search`，免 Key 直连 arXiv / Crossref，含精确域名分类与 BibTeX）、知识库 2（`prts_kb_search` / `prts_kb_read_chunk`，只读；命中外部文献会给会话打 external 污点；导入/移除仅归所有者 CLI 与 `kb.ingest`/`kb.remove` 通道）、产物自检 1（`prts_artifact_check`）、文档结构探针 1（`prts_doc_inspect`）。模型只能建 `draft` 任务，不能自己批准、不能自己激活。
- **DSH 插件工具**（`config\prts.yml`）：`read` / `read_image` / `write` / `edit`（经 K2a 守卫）、`glob` / `grep`（ripgrep 后端）、`working_directory`（只切会话 cwd，不产生能力）、`pwsh`（win32）/ `bash`（非 win32，互斥）。
- **写前必读**：`write` 新建放行；覆盖会话从未接触过的已存在文件被拒（`FS_NOT_OBSERVED`）；`edit` 必须先读，读过后文件被外部改动会报 `FS_STALE_VERSION`。回归见 `test\runtime\fs-tools.test.ts`。
- **模型侧不接受 actor 入参**：actor 在工具内部写死为 `{ kind: 'model', sessionId }`；属于 owner/system 的固定通道没有任何工具封装。

## owner 命令

宿主命令不触发模型回合，走 owner 通道：

| 命令 | 作用 |
| --- | --- |
| `/task <目标>` | 建任务并**直接激活**、绑定当前会话（owner 通道）；`/task-approve` 只处理 draft，对它无效。完成裁决走 `/accept` |
| `/task-approve [taskId]` | 批准本会话待批的任务（省略 id 时用本会话最近一个 draft） |
| `/tasks [--all]` | 列**未结**任务（draft/active/blocked/verifying），每行带步骤进度与 unknown 数；`--all` 列全部（含终态） |
| `/accept [taskId]` · `/reject <理由>` · `/cancel [taskId]` · `/budget [JSON]` | 裁决与预算；省略 taskId 时作用于本会话进行中的任务 |
| `/memory <检索词>` | 检索长期记忆 |
| `/forget <id,...> [--yes]` · `/forget-session <sessionId,...> [--yes]` · `/correct <factId> <新内容>` | 记忆删除与纠正 |
| `/intent [list [--all] \| --all \| cancel <id或前缀,...>]` | 前瞻意图。裸 `--all` 等同 `list --all`；`cancel` 接受 intentId 前缀（先精确后前缀） |
| `/persona [预设名]` | 双人格独立频道切换（PRTS 战术台 / 普瑞赛斯沉浸）：各自维护独立 live 会话与短期上下文，共享长期 `memory.sqlite`，`/new` 仅重置当前频道 |
| `/skill [list [--all\|active\|retired\|rejected] \| show <id> \| eval <id> <结论> <依据> \| adopt <id> \| reject\|retire\|restore <id> <理由>]` | 技能库（V1-09）：默认列待评估候选；采用后**下一轮**就注入，不用重启。模型自己也能评估、采用、否决与回退（注入标为「模型自采」）；博士的 `/skill` 始终能撤任何一条。**reject / retire / restore 的理由必填**——退掉却不记为什么，下次还会被重新提出。相位前提：`evaluate`/`adopt`/`reject` 只对 `candidate`；`retire` 只对 `active`；`restore` 只对 `retired`；**`rejected` 是终态**（拒绝就是拒绝，无恢复出口） |
| `/model <预设名>` | 模型后端（`deepseek` / `strata` / `llama-qwen4-35b` / `llama-sage-q4` / `llama-sage-q8`；`strata` = 本地 Qwen4-35B-A3B，512K 工作窗口、`q4_0` KV、MTP，端点不可达时启动入口会自动拉起，首条消息会等它加载完成，模型随 PRTS 退出即停）；切换后需重启当前入口（`chat:serve` 或 `prts chat`；窗口在启动期定） |
| `/effort [off\|low\|high\|max]` | 查看或热切当前会话思考强度（下一轮立即生效，无需重启） |
| `/sandbox <view\|edit\|full>` | 沙箱档位，per-session。别名：view = read / read-only / 仅可查看，edit = workspace / workspace-write / 工作区内修改，full = danger / danger-full-access / 完全权限（大小写不敏感） |
| `/sessions` · `/switch <sessionId>` · `/new` | 会话表、切到已存在的 live 会话、新建会话。`/sessions` 末尾额外打一行保留策略汇总（磁盘占用 / 超过 `PRTS_SESSION_RETENTION_DAYS` 的条数） |
| `/sessions prune [天数] [--yes]` | 按保留期清理**空闲**会话日志（整目录删除，没有归档可回滚）：不带 `--yes` 只列计划；`live` 会话与写锁未释放的目录一律不删。天数缺省用 `PRTS_SESSION_RETENTION_DAYS`（默认 30；`0` 表示不判定过期） |
| `/cost` | 费用观察位（V1-16）：模型与巩固两个账户的 token 与金额、额度与剩余、今日花费。**金额为 0 有两个原因**：单价没配（`PRTS_PRICE_*`）或真的没花钱——输出会说清是哪一个；有缓存 token 却没配缓存单价时单独告警 |
| `/task-bind <taskId>` | 把**未结且未完成**的任务接回本会话（崩溃/关机后恢复；`/task-approve` 只处理 draft）。`verifying`（已声明完成待裁决）**不接回**——用 `/accept` 或 `/reject` 处理（`ledger.ts:474` 只放行 draft/active/paused/blocked） |
| `/step-retry <taskId> <stepNo>` | 把重启恢复标成 unknown 的步骤重开（非幂等步骤只有 owner 能重试，模型侧会被拒） |
| `/step-end <taskId> <stepNo> <succeeded\|failed>` | 结束一个已 started 的步骤（与 `/step-retry` 配套收口） |
| `/verify-clean [<taskId>] [--deny <源码,...>] [--bench <基准,...>] [--no-repro] [--apply]` | 派生受 Clean-Room 读隔离屏障保护的独立验证子会话核验科研产物（默认强制校验 6 字段最小复现胶囊），回执记入任务账本；加 `--apply` 可按 `PASS`/`FAIL` 自动验收或驳回 |
| `/clock [log\|tick]` | 自主时钟：查看 tick / 开口 / 跳过 / 连续未回应计数；`log` 读审计链里最近的主动开口；`tick` 手动跑一次。视图里含「惦记候选 N 条（阈值 / 有效事实数 / 最高重要性）」——**候选 0 有两种原因**（没事可惦记 / 阈值够不着），这行把两个数摆出来 |
| `/dispatch <任务>` | 前台同步分派给 worker，只回摘要。**前置**：启动组合里必须注入 dispatch 与 authority，否则报「未配置分派器」不可用 |
| `/dispatch --bg [--task <taskId>] <指令>` · `/bg [list \| cancel <jobId>]` | 异步提交后台长任务（非阻塞返回；遇越界动作账本转 `blocked` 并向工作台推送动作卡），`/bg` 查看队列与状态或取消作业 |
| `/abort` | 中止当前正在执行的模型回合（远端所有者通道亦支持 `{type:'abort'}` 旁路请求，待决审批按拒绝结算；与取消账本任务的 `/cancel` 区分） |
| `/exit` · `/quit` | 退出 |

## 目录

```
src\
  chain\        共享链原语，新组件复用
  ledger\       K1 任务账本：append-only 事件 + fold.ts 投影
  audit\        K4 审计：同一 DB、独立表、独立链
  authority\    K2a 授权：Authority.guard 是唯一强制点（同步，返回理由串即拒绝）
  stop\         K3 分级停止 StopController
  supervisor\   K3 进程外守护：Job Object、控制管道认证、崩溃重启限额
  integrity\    K5 启动完整性：受保护包与源码树哈希，锚在审计链
  sandbox\      U3 运行沙箱：AppContainer / ACL runner / pwsh-bin
  core\         startup-check 双链校验 + initCoreDb
  memory\       长期记忆：写入 / 巩固 / 检索 / 纠正 / 遗忘 / 向量索引
  persona\      人格预设      emotion\  情感状态      skills\  进化：候选 / 评估 / 采用 / 回退
  exploration\  长任务扩散探索引擎、共享黑板、worktree 隔离、交叉盲验与产物晋升
  proactive\    前瞻回忆      reminders\ 任务提醒        cost\    费用计量
  spill\        工具输出卸载：超阈值落文件与多尺度视觉卸载，read 可回读
  artifacts\    交付物确定性结构校验器（.xlsx/.docx/.png/.pdf 校验与 `prts_doc_inspect` 探针）
  archive\      加密增量备份与冷热分层（`prts backup`）
  devices\      物理设备 Digital Twin 核对与安全联锁（面板协议已接，真实驱动源冻结）
  kb\           外部静态知识库：页段级引用 + 只读工具 + 外部污点（T2-a）
  runtime\      start.ts（boot + 接线）、assembly.ts（注入链）、task-tools、subtask、
                background-actors、clean-room-verifier、terminal-server、owner-protocol、
                owner-query、owner-mutate、各 *-tools、tool-loop-guard
  cli\          chat（REPL）、chat-serve、chat-client、prts（upgrade / memory / emotion / archive / backup / kb / artifact / evolve）
config\prts.yml 运行时组合树（sdk-minimal 展开，剥掉 sdk-app 与账户链）
scripts\        分层测试运行器（run-tests.mjs）与离线冻结验收/基准脚本
test\           345 个测试文件；test\support\ 是驱动、脚本化模型替身、临时目录
```

## 数据根

运行时只认 `PRTS_DATA_ROOT`，所有状态都在这个目录下：

| 路径 | 内容 |
| --- | --- |
| `core.sqlite` | K1 账本 + K4 审计（独立表、独立链） |
| `memory.sqlite` | 长期记忆：片段、事实、认知编译投影（PolicyMem / Timeline / WorldModel）、向量索引、巩固与纠正记录 |
| `persona.sqlite` | 人格预设与当前 active |
| `skills.sqlite` · `emotion.sqlite` · `meta-assets.sqlite` | 技能库、情感状态、跨领域演进资产哈希链库（均纳入 `prts archive` 与 `prts backup` 全链校验） |
| `episodes.sqlite` | 任务轨迹回放与 Soft-RSI 诊断日志（`privacyTier` 默认 `private` 隔离；纳入 `prts archive` 与 `prts backup`） |
| `exploration.sqlite` | 长任务探索运行、分支状态、强类型共享黑板与耐用后台作业 WAL 库（纳入 `prts archive` 与 `prts backup`） |
| `proactive.sqlite` · `reminders.sqlite` · `cost.sqlite` | 主动性/留言、任务提醒、费用计量辅助库 |
| `model-profile.json` | `/model` 写入的后端预设；两个入口（`chat:serve` / `prts chat`）启动时读并覆盖 env |
| `terminal.endpoint` | 所有者通道的管道名（listen 成功之后才原子发布） |
| `secrets\deepseek.key` · `secrets\firecrawl.key` | 兜底明文密钥（读到即告警） |
| `dsh-home\sessions\**` | DSH 会话日志（jsonl）：`/sessions`、回放、流式兜底都读它 |

工具输出卸载（spill）默认落在数据根的同级目录 `prts-spill`（`PRTS_SPILL_ROOT` 可改）。

## 必须守住的不变量

1. **守卫是唯一强制点**。`pre-execute` 瀑布与审批应答都可能被前置插件伪造，`Authority.guard` 在后面仍会拒。它同步、与 DSH `tools.guard` 同签名、返回理由串即拒绝，且每次直查 SQLite——跨进程撤销即时生效。当前覆盖 `fs.read:` / `fs.write:` / `fs.delete:` / `net:`。
2. **真实运行时必须在派生任何子进程之前调用 `connectControl`**，并把 `PRTS_CONTROL_*` 从 env 读即删——否则模型 shell 经继承的环境变量就能冒充运行时。
3. **所有者命名管道只接受 `stop` 和 `status`**，其余一律 `UNSUPPORTED`，畸形 JSON 不崩守护进程。控制管道连接须在 2s 内发送 `{type:'hello',pid,token}` 认证：token 每次重启换新、`timingSafeEqual` 比对、pid 必须等于 Job 内运行时 pid，先认证者胜。
4. **key 只存在于内存 credentials 服务**：不进环境变量，不落模型可读的位置。
5. **账本与审计是事实来源**。`tasks` / `task_steps` / `evidence` 只能由 `src\ledger\fold.ts` 的 `applyEvent` 更新，`audit_deletions` 只能由 `src\audit\fold.ts` 的 `applyAuditEvent` 更新；每个变更是「追加事件 + 应用投影」在同一个 SQLite 事务内完成。
6. **`startupCheck` 返回 `read-only` 时不得调用 `initCoreDb`**，只能只读打开（写方法一律抛 `READ_ONLY`）。断链或缺表就进只读，不修、不猜。
7. **owner 通道不暴露给模型**：`verify` / `ownerAccept` / `ownerReject` / `setBudget` / `stopByOwner` / `resumeFromStop` / `chargeUsage` / `recoverOnStartup` 的 actor 由库内固定；工具适配层只能把 actor 固定为 `{ kind: 'model', sessionId }`，本库不验证 actor 的真实来源。
8. **只用可擦除语法**：不要 `enum` / `namespace` / 参数属性 / `import =` / 装饰器；本地导入一律带 `.ts` 后缀——Node 原生类型剥离直接运行 `.ts`。

## 状态

- **测试**：分层基线 **335 个测试文件 / 1737 用例**（2026-12-01：`npm run test:unit` Tier 1 326 文件 1686 passed / 0 failed，含 `TP1–TP3` / `TSY1–TSY6` / `TW11` / `RC1–RC6` 及此前 `ES1–ES4` / `HR1–HR4` / `LR1–LR5` / `CLI1–CLI3` / `LM1–LM3` / `AQ1–AQ3` / `AS1–AS3`；原生 PowerShell 实测 `npm run test:os` Tier 2 9 文件 51 passed 与 `npm run verify:e10` 退出码 0；`npm run typecheck` 零错误；479 题 `npm run verify:memory` 逐位不变）。
- **实现 vs 验收**：初版 17 项全部有实现；验收全过 9 项（含 V1-08 上下文）、机制级 1 项（V1-05）、部分 2 项、未验 5 项。V1-03/04/05 的盲评与打分经博士 2026-11-14 决定**暂不做**，按当前版本暂行冻结，**不记为通过**。逐项判据与证据见 `docs\TODO.md` §A。
- **本机部署事实（2026-11-06 实测）**：K5 从未在 `C:\prts-data` 锚定——没有 manifest 文件、`core.sqlite` 无 `integrity.*` 事件、`prts chat` 不经过 Supervisor。要启用得先用 `prts upgrade --init` 做首次锚定（还要带 `--install-root` / `--manifest` / `--db` / `--spec` 四个参数），此后每次改 `src\` 都要重跑，且要有消费方给 `Supervisor.start` 传 `config.integrity` 才真的校验。在那之前「改 src 就要跑 upgrade」在本机不成立。
- **沙箱默认**：代码默认 `PRTS_SANDBOX_BACKEND=local`；部署脚本 `prts-chat.cmd` 已设 `appcontainer`（部署层已切，代码默认未改）。

## 边界（实测结果，不是待办）

- **沙箱三档**：`/sandbox view|edit|full` → `read-only` / `workspace-write` / `danger-full-access`，写 `sandbox/mode` 会话事件（per-session，随会话日志回放重建）。切档会先 kill 活 PTY——持久 shell 只在起 shell 时 confine 一次。`view` 档下 fs 写/删由 `src\runtime\start.ts` 直接拒：本地 fs 后端不消费 `sandboxPolicy`，不在这里拦就名不副实（实测过：切 view 后 `write` 照写不误）。
- **后端差异是真实的**：`local`（`dsh-sandbox-windows-acl` 的 WRITE_RESTRICTED token）**只限写、不限读**——WO 自动授权后能写工作区（2026-11-14 实测 `wrote:true`），但模型 shell 能读数据根下的文件，包括 `secrets/deepseek.key`（实测 `READ_OK len=35`；shell 是 Low IL，只挡它连所有者管道）。`appcontainer` 下真机三臂通过——工作区内写成功、工作区外写失败且文件未创建、读密钥被拦（`test\sandbox\live-wiring.test.ts`）。代码默认 local，两个部署入口都设 `appcontainer`；直接 `npm run chat` / `npm run chat:serve` 会走 local，启动时会打一行「没有读隔离」警告。
- **`pwsh` 的命令体不归 K2a**。守卫识别不了命令体内的写删，对 `exec` / `net` / `system` 只能整体放行或整体拒绝；判定分工放在 OS 层（沙箱）。`src\runtime\start.ts` 里显式过滤 `exec` / `tool` / `system` 是分工，不是遗漏。设计见 `docs\k2b-exec-boundary-design-2026-11-05.md`。
- **E3 审批覆盖 `fs.*` 与 `net`**，不覆盖 `exec` / `system` / `tool`——pwsh 命令体内的写删识别不了，整体拒绝会切掉现有能力。只有 `decide()` 返 `ask` 才问人：`allow` 原样放行，`deny`（如 `protectedRoots`）不可审批，交回同步守卫去拒并落 `tool.denied`。三层授权语义：`protectedRoots` 内恒 `deny`，工作区外且非 protected 为 `ask`，工作区内 `allow`；优先级 `deny > ask > allow`。
- **请求重试会重复输出片段**：失败重试会起新 attempt 从头重发 delta，已经写进终端的片段撤不回来。正常对话（无错误、无工具重试）不触发。
- **停止权与进程外守护仅 Windows**（Job Object + 命名管道）；其他平台只有进程内的 `StopController`。

## 文档

| 想去哪 | 读什么 |
| --- | --- |
| 改代码前先认规则与红线 | `AGENTS.md`（精简常驻规则）+ `docs\guides\`（沙箱/通道与运行时接线详录） |
| 找仓内任一设计稿/实录 | `docs\README.md`——文档总索引（按上位规范 / 指南 / 设计 / 评测 / 验收分类） |
| 实现到验收的差距与活跃待办 | `docs\TODO.md`（活跃待办与 18 项对照表）、`docs\archive\todo-closed-2026-11.md`（已闭环归档） |
| 产品目标与第一版范围 | `docs\reference\` 两份原文 |
| 各段工作交接 | 不进仓库——本地 `docs\handoffs\HANDOFF-2026*.md`（最新 `HANDOFF-20261128-session-u.md`） |
