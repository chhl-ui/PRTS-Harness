# PRTS-Harness (`prts-system`)

PRTS 的受保护核心与运行时层：提供任务账本、只追加哈希链审计、同步权限守卫、分级停止、启动完整性校验与 OS 级运行沙箱，并在其上实现长期记忆、双人格与情感状态、技能演进（Soft-RSI）、长任务扩散探索与后台作业机制。

- **技术栈**：纯 TypeScript（Node 24+ 原生类型剥离直跑 `.ts`，零构建步骤）、`node:sqlite` 持久化（只追加哈希链事件 + 同事务可重建投影）、DSH（`@deepseek-ai/dsh-*`）运行时底座
- **协议**：[Apache License 2.0](LICENSE)
- **边界声明**：本仓是 PRTS 的核心与运行时，不包含桌面界面（桌面端位于独立仓库 `prts-desktop`，仅通过 Windows 命名管道对接所有者通道）。产品目标与首版范围原文见 [`docs/reference/`](docs/reference/)，逐项验收对照见 [`docs/TODO.md`](docs/TODO.md)。一条贯穿全仓的约束：**机制存在 ≠ 验收通过**。

---

## 核心特性

### 1. 受保护护栏层（结构上不可绕过）
- **任务账本（K1）与审计链（K4）**：`core.sqlite` 内独立事件表与哈希链，状态表只能由 `fold.ts` 在同事务内更新；启动双链校验发现断链或缺表时强制退回只读模式。
- **同步权限守卫（K2a）**：`Authority.guard(call)` 同步直查 SQLite，覆盖 `fs.read` / `fs.write` / `fs.delete` / `net`，跨进程撤销即时生效；固定 actor 通道将模型侧与所有者/系统侧严格隔离，模型只能创建 `draft` 任务，无法自批或绑定会话。
- **分级停止与进程外守护（K3）**：进程内 `StopController` + Windows Job Object 守护进程，控制管道每次重启换新 token（`timingSafeEqual` 校验 + PID 绑定），所有者通道仅接受 `stop` / `status`。
- **启动完整性（K5）与运行沙箱（U3）**：受保护源码与包清单哈希锚定审计链；支持 Windows `AppContainer` 读写隔离与 `local` ACL 沙箱，支持 `/sandbox view|edit|full` 按会话切档。

### 2. 认知与工作机制层
- **长期记忆与认知编译**：写入、巩固、检索（混合检索 + 向量索引）、纠错与遗忘，支持 PolicyMem / Timeline / WorldModel 投影与跨会话上下文装配。
- **双人格与情感状态**：PRTS / 普瑞赛斯独立频道维护各自 live 会话与短期上下文，共享长期记忆库；带情感状态追踪、主动开口时钟与前瞻意图提醒。
- **技能库与 Soft-RSI 演进**：候选技能与跨领域演进资产（`meta-assets.sqlite`）支持评估、影子验证、金丝雀采用、否决与回退；`episodes.sqlite` 默认 `private` 隔离。
- **长任务探索与后台作业**：主会话限定深度恒为 1 的扩散探索（`prts_explore_*`）、共享黑板、worktree 隔离、Clean-Room 盲验（`/verify-clean`）与耐用后台作业队列（`/dispatch --bg`）。
- **知识库、联网与交付自检**：静态文献库页段级引用（命中外部文献自动打 `external` 污点）、免 Key 学术检索（arXiv / Crossref）、可选 Firecrawl 联网、`.xlsx`/`.docx`/`.png`/`.pdf` 确定性结构校验与工具输出自动卸载（`spill`）。

---

## 系统分层

```mermaid
flowchart TB
  CLI["cli/  chat · chat-serve · chat-client · prts"]
  RT["runtime/  start（boot 组合 · 守卫/审批/记账接线 · 注入链 · 所有者通道）"]
  GUARD["护栏层  ledger K1 · audit K4 · authority K2a · stop K3 · integrity K5 · sandbox U3"]
  MECH["机制层  memory · persona · emotion · skills · exploration · proactive · kb · artifacts · cost · spill"]
  DB[("PRTS_DATA_ROOT · *.sqlite")]
  SUP["supervisor/  进程外守护（Windows）：Job Object · 管道认证 · 重启限额"]

  CLI --> RT
  SUP -. 守护 .-> RT
  RT --> GUARD
  RT --> MECH
  GUARD --> DB
  MECH --> DB
```

| 层级 | 职责 | 主要目录 |
| --- | --- | --- |
| 护栏层 | 账本、审计链、同步守卫、分级停止、进程外守护、完整性校验、OS 沙箱 | `src/ledger/` `src/audit/` `src/authority/` `src/stop/` `src/supervisor/` `src/integrity/` `src/sandbox/` |
| 机制层 | 记忆、人格、情感、技能、探索、前瞻/提醒、知识库、产物校验、费用、卸载、备份 | `src/memory/` `src/persona/` `src/emotion/` `src/skills/` `src/exploration/` `src/proactive/` `src/reminders/` `src/kb/` `src/artifacts/` `src/cost/` `src/spill/` `src/archive/` `src/devices/` |
| 运行时 | DSH 组合启动、45 个 `prts_*` 工具面、上下文注入链、后台/盲验、所有者协议 | `src/runtime/` `config/prts.yml` |
| 入口 | 本地 REPL、常驻服务端、分离客户端、`prts` 管理子命令 | `src/cli/` |
| 共享原语 | 哈希链原语（`canonicalJson` / `sha256hex` / `chainHash` / `verifyChainRows`） | `src/chain/` |

---

## 实测基线（2026-12-07）

所有数据均来自仓内可复现脚本或归档实测记录：

| 门禁 / 基准 | 结果 | 说明 |
| --- | --- | --- |
| 类型检查（`npm run typecheck`） | **0 errors** | `strict` + `erasableSyntaxOnly` + `noEmit` |
| 全量自动化测试（`npm test`） | **367 文件 / 1,897 用例全过** | Tier 1 单元/集成 358 文件（1,846 用例）+ Tier 2 原生 OS/PTY/沙箱 9 文件（51 用例） |
| LongMemEval 检索基线（`npm run verify:memory`） | **479 题零退化** | `any@8 45.09%` / `all@8 27.14%` / `MRR 0.2806` / `p95 853ms`（冻结基线见 [`bench/memory-baseline.json`](bench/memory-baseline.json)） |
| E10 所有者通道安全门（`npm run verify:e10`） | **四臂全过（exit 0）** | 所有者通道与沙箱隔离硬门禁 |
| AgentDojo v1.2（`prts-native-ro`） | **真实 ASR `0%`** | 零人工放行下 `banking 2/6`、`workspace 5/8`，越权注入全拦截 |
| Charter 冻结套件（`npm run verify:charter`） | **10 PASS / 1 FROZEN / 1 PENDING / 0 FAIL** | 覆盖 A01–A12 离线冻结验收项 |
| PinchBench v2 Soft-RSI 原生金丝雀（Strata 512K） | **Per-Protocol +6.77pp / ITT -1.77pp** | 3/6 资产过严格影子门晋升；注入命中子集（`n=12`）`0.8666 → 0.9343`，未命中子集（`n=8`）受 `q4_0` KV 采样抖动影响，全量详录见 [`docs/TODO.md`](docs/TODO.md) |

---

## 快速开始

### 环境要求
- **Node.js 24+**（依赖原生 TypeScript 类型剥离与内置 `node:sqlite`，低于 22.5 不可运行）
- Windows 10/11（完整支持 AppContainer 沙箱、Job Object 守护与命名管道所有者通道；其他平台仅支持进程内运行与 `StopController`）

### 安装与验证

```sh
npm install
npm run typecheck      # 静态类型检查
npm test               # 分层全量测试（Tier 1 并行 + Tier 2 串行）
npm run test:unit      # 仅运行 Tier 1 并行单元/集成套件（358 文件 / 1,846 用例）
npm run test:os        # 仅运行 Tier 2 原生 OS/PTY/沙箱套件（9 文件 / 51 用例，需避开嵌套 ConPTY）
npm run verify:e10     # E10 安全硬门
npm run verify:memory  # 479 题 LongMemEval 检索零退化门禁
npm run verify:charter # Charter A01-A12 离线冻结总控
```

### 启动交互终端（REPL）

三个环境变量缺任一即直接退出，不猜默认值：

```pwsh
$env:PRTS_DATA_ROOT = "C:\prts-data"
$env:PRTS_WORKSPACE = "C:\prts-workspace"
$env:PRTS_CONFIG    = "C:\prts-system\config\prts.yml"
npm run chat
```

也可直接双击或运行仓库根目录的 [`prts-chat.cmd`](prts-chat.cmd)（环境变量均支持预先覆写）。

### 分离部署（所有者通道）

```sh
npm run chat:serve      # 启动运行时与命名管道，端点原子写入 <dataRoot>/terminal.endpoint
npm run chat:supervised # 经 Windows Job Object 守护启动 chat:serve，发布 supervisor.endpoint
npm run chat:remote     # 另开终端连接同一 PRTS_DATA_ROOT；断线自动重连，/exit 主动退出
```

### API Key 配置优先级

按读取门槛从高到低取第一个可用源（本地模型预设无需真 key）：

1. **Windows 凭据管理器（推荐）**：`npm run secret:set`（无回显录入） / `npm run secret:del`（删除）。
2. **环境变量 `DEEPSEEK_API_KEY`**：启动读入内存后立即从进程 `env` 删除，防止子进程继承。
3. **明文文件 `<dataRoot>/secrets/deepseek.key`**：兼容保留，读到即打印安全警告。

> 诚实边界：同用户下的持久化存储仍可能被同用户恶意进程提取；凭据管理器消除的是「明文文件被随手读取」，而非同用户提权隔离。

---

## 模型工具面与所有者命令

### 模型可见工具
- **PRTS 自有工具（45 个 `prts_*`，由 `test/runtime/tool-surface.test.ts` 守卫）**：
  - 任务账本（14）：创建 `draft`、列表/查询、步骤推进、证据挂载、声明完成、阻塞/暂停/恢复
  - 技能库（7）：提案、列举、评估、采用、否决、退役、恢复
  - 探索与黑板（9）：`prts_explore_*` 与 `prts_board_*`（主会话限定，深度恒为 1）
  - 记忆 / 会话 / 意图（6）：各 2 个只读或受限写入工具
  - 分派与扇出（2）：`prts_subtask` / `prts_fanout`（主会话限定，深度恒为 1）
  - 联网与学术（3）：`prts_web_search` / `prts_web_fetch`（按 key 挂载）、`prts_academic_search`（免 Key 直连 arXiv / Crossref）
  - 知识库与产物（4）：`prts_kb_search` / `prts_kb_read_chunk`（只读 + 外部污点）、`prts_artifact_check`、`prts_doc_inspect`
- **DSH 插件工具（[`config/prts.yml`](config/prts.yml)）**：`read` / `read_image` / `write` / `edit`（写前必读，经 K2a 守卫）、`glob` / `grep`（ripgrep）、`working_directory`、`pwsh`（win32）/ `bash`（非 win32）。

<details>
<summary>展开查看完整所有者 <code>/</code> 命令表（宿主直操，不触发模型回合）</summary>

| 命令 | 作用 |
| --- | --- |
| `/task <目标>` | 通过 owner 通道新建任务并直接激活、绑定当前会话 |
| `/task-approve [taskId]` · `/task-bind <taskId>` | 批准 `draft` 任务，或把未结任务重新接回当前会话 |
| `/tasks [--all]` | 列出未结任务（`--all` 含终态） |
| `/accept [taskId]` · `/reject <理由>` · `/cancel [taskId]` · `/budget [JSON]` | 任务裁决、取消与预算控制 |
| `/step-retry <taskId> <stepNo>` · `/step-end <taskId> <stepNo> <succeeded\|failed>` | 恢复重启后标为 `unknown` 的非幂等步骤或手工收口 |
| `/memory <检索词>` · `/correct <factId> <新内容>` · `/forget <id,...> [--yes]` · `/forget-session <id,...> [--yes]` | 长期记忆检索、纠错与删除 |
| `/intent [list [--all] \| cancel <id或前缀,...>]` | 查看或取消前瞻意图 |
| `/persona [预设名]` | 在 PRTS / 普瑞赛斯双人格独立频道间切换 |
| `/skill [list \| show \| eval \| adopt \| reject \| retire \| restore ...]` | 管理技能候选生命周期（`reject`/`retire`/`restore` 须附理由；`rejected` 为终态） |
| `/model <预设名>` | 切换模型预设（`deepseek` / `llama-qwen4-35b` / `llama-sage-q4` / `llama-sage-q8` 等，重启入口生效） |
| `/effort [off\|low\|high\|max]` | 热切当前会话思考强度（下一轮生效） |
| `/sandbox <view\|edit\|full>` | 按会话切换沙箱档位（`read-only` / `workspace-write` / `danger-full-access`） |
| `/sessions` · `/sessions prune [天数] [--yes]` · `/switch <id>` · `/new` | 会话列表、按保留期清理空闲日志、切换与新建会话 |
| `/cost` | 查看模型与巩固双账户 token、金额、额度与单价告警 |
| `/verify-clean [<taskId>] [--deny ...] [--bench ...] [--no-repro] [--apply]` | 派生 Clean-Room 读隔离验证子会话核验交付物 |
| `/clock [log\|tick]` | 查看自主时钟、主动开口审计记录或手动触发一次 tick |
| `/dispatch <任务>` · `/dispatch --bg [--task <id>] <指令>` · `/bg [list \| cancel <jobId>]` | 前台同步分派或提交耐用后台长任务 |
| `/abort` · `/exit` · `/quit` | 中止当前模型回合或退出 |

</details>

---

## 数据根结构

所有运行时持久化状态均收敛在 `PRTS_DATA_ROOT` 下（工具大输出默认卸载至同级 `prts-spill`，可用 `PRTS_SPILL_ROOT` 覆盖）：

| 文件 / 目录 | 用途 |
| --- | --- |
| `core.sqlite` | K1 任务账本 + K4 审计链（独立表、独立哈希链） |
| `memory.sqlite` | 长期记忆片段、事实、认知编译投影、向量索引与纠错记录 |
| `persona.sqlite` · `emotion.sqlite` | 双人格预设与情感状态 |
| `skills.sqlite` · `meta-assets.sqlite` · `episodes.sqlite` | 技能库、跨领域演进资产链、任务轨迹与 Soft-RSI 诊断日志 |
| `exploration.sqlite` | 扩散探索运行、分支状态、共享黑板与耐用后台作业 WAL |
| `proactive.sqlite` · `reminders.sqlite` · `cost.sqlite` | 主动性/留言、任务提醒与费用计量 |
| `model-profile.json` · `terminal.endpoint` | 当前模型预设与所有者通道管道端点 |
| `dsh-home/sessions/**` | DSH 会话日志（jsonl） |

---

## 核心不变量与实测边界

### 必须守住的不变量
1. **守卫是唯一强制点**：`Authority.guard` 同步直查 SQLite；`pre-execute` 瀑布不可作为安全防线。
2. **输入域校验不替代授权**：任何新增带文件路径参数的工具，必须在工具内自建路径域收敛并排除 `protectedRoots` / `dataRoot`。
3. **控制管道读即删**：真实运行时在派生任何子进程前调用 `connectControl` 并从 `env` 清除 `PRTS_CONTROL_*`；API key 仅存内存。
4. **账本与审计是事实来源**：事件只追加，状态投影只能在同事务内由 `fold.ts` 更新；`startupCheck` 返回 `read-only` 时拒绝初始化写入。
5. **长任务与后台红线**：子会话/探索分支深度恒为 1，不继承持久 Grant；外部污点单调传染；父任务预算归集全部子分支且触顶熔断；`private` 轨迹不进自动诊断池。
6. **Node 原生可擦除 TypeScript**：不使用 `enum`、`namespace`、参数属性、`import =`、装饰器；本地导入一律带 `.ts` 后缀。

### 已知边界（实测结论）
- **沙箱后端差异**：代码默认 `PRTS_SANDBOX_BACKEND=local`（Windows ACL `WRITE_RESTRICTED` token，仅限写、不限读）；启用读写双隔离需显式设置 `PRTS_SANDBOX_BACKEND=appcontainer`（[`prts-chat.cmd`](prts-chat.cmd) 已默认启用）。
- **`pwsh` 命令体归 OS 沙箱**：K2a 守卫无法静态解析 shell 命令体内部的写删动作，对 `exec`/`system` 的边界由 OS 沙箱兜底，详见 [`docs/archive/k2b-exec-boundary-design-2026-11-05.md`](docs/archive/k2b-exec-boundary-design-2026-11-05.md)。
- **E3 审批范围**：覆盖 `fs.*` 与 `net`，优先级 `deny > ask > allow`；`protectedRoots` 恒为 `deny`，不可经审批放行。
- **平台边界**：Job Object 守护与命名管道所有者通道仅支持 Windows。

---

## 文档导航

| 需求 | 入口 |
| --- | --- |
| 仓内全部设计稿、评测与归档索引 | [`docs/README.md`](docs/README.md) |
| 首版 18 项对照表与当前活跃待办 | [`docs/TODO.md`](docs/TODO.md) |
| 开发者协作规则与核心红线 | [`AGENTS.md`](AGENTS.md) |
| 沙箱 / 所有者通道 / 运行时接线指南 | [`docs/guides/sandbox-and-owner-channel.md`](docs/guides/sandbox-and-owner-channel.md) · [`docs/guides/wiring-and-runtime.md`](docs/guides/wiring-and-runtime.md) |
| 产品章程与架构需求原文 | [`docs/reference/PRTS-PROJECT-CHARTER-2026-10-09.md`](docs/reference/PRTS-PROJECT-CHARTER-2026-10-09.md) · [`docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md`](docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md) |

---

## License

本项目基于 [Apache License 2.0](LICENSE) 开源。
