# prts-system

## 项目定位（先读这节，再读代码）

**本仓是 PRTS 的受保护核心，不是 PRTS 的全体。**

PRTS 是博士的个人综合智能工作系统：独立进程、自有数据根与界面、模型提供方可替换、核心数据可导出迁移。产品目标是两个人格（PRTS / 普瑞赛斯）加「更像人」的四个方向——**人格与情感、记忆、上下文装配、进化**——以及科研与个人日常工作两类实际工作。定义原文在仓内：

- `docs/reference/PRTS-PROJECT-CHARTER-2026-10-09.md`：产品目标、C01—C12 能力、A01—A12 首版验收、七条产品行为原则。
- `docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md`：§4 受保护核心与插件信任分级、§5 四方向、§7 V1-01—V1-18 第一版范围。

本仓实现的是 §4 那一层：任务账本（K1）、审计（K4）、权限入口（K2a）、启动完整性（K5）、运行沙箱（U3）、运行时与终端通道（P1/P2）。除此之外，四方向的**机制层**已陆续落地：`src/memory/`（长期记忆与检索）、`src/persona/`（人格设定）、`src/emotion/`（情感状态）、`src/skills/`（进化：候选/评估/采用/回退）、`src/cost/`（费用计量）、`src/proactive/`、`src/reminders/`、`src/spill/`（工具输出卸载）。护栏层仍是产品目的之外的那道边界——它服务的是架构需求 §5.4 那句「用得越久越懂博士，做事越熟练，同时不会变坏、不会悄悄改掉自己的底线」。

**机制存在 ≠ 验收通过**：V1-03/04/05/06/08/09 等仍是「有机制、缺真实流程或盲评」，判据对照 `docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md` §7 原文；当前项目的未完成事项见 `docs/HANDOFF-20261105-session-f.md` 与计划文件 `.rivet/plans/prts-后续建设方案-2026-11-04.md`。

两条约束直接抄自原文，动手前先认：

- 实现现状不缩减产品目标。目标书 §一：「既有架构的限制不得自动缩减产品目标」；§十：「现状只用于估算复用与迁移成本，不定义产品上限」。
- 阶段顺序：架构需求 → 内核与插件机制审查与决定 → **记忆/人格/情感/上下文审查与决定** → 其余模块 → 第一版实现（架构需求 §10）。内核层已按 §4.4 四项决定落地，继续加固不等于推进主线。

纯 TypeScript，`node:sqlite` 持久化，只追加哈希链事件 + 可重建投影。运行时以 DSH 为底座（`src/runtime/`），Cordis 插件框架由 DSH 维护，不自研。

## 命令

```sh
npm install        # 仅 devDependency: typescript
npm test           # node --test（node:test + assert/strict）
npm run typecheck  # tsc -p .（strict + erasableSyntaxOnly + noEmit）
```

## 语法约束（Node 原生类型剥离直接运行 .ts）

- 只用可擦除语法：不要 `enum`、`namespace`、参数属性、`import =`、装饰器。
- tsconfig 已开 `erasableSyntaxOnly`、`allowImportingTsExtensions`、`noEmit`、`strict`、`nodenext`。
- 本地导入一律带 `.ts` 后缀。
- Node 类型由 `@types/node`（devDependency，主版本 24）提供；tsconfig 已设 `"types": ["node"]`。

## 固定 actor 通道契约

`verify / ownerAccept / ownerReject / setBudget / stopByOwner / resumeFromStop / chargeUsage / recoverOnStartup`
的 actor 由库内固定，属于所有者/系统通道。面向模型的工具适配层必须把传入 actor 固定为
`{ kind: 'model', sessionId }`，且不得暴露上述方法；本库不验证 actor 的真实来源。

## 工具层接线事实（2026-11-01 核对）

写工具、改接线、动绑定之前先读这节。行号会随提交漂移，**符号名与 `grep` 才是锚点**，文中行号只对应核对时的快照（HEAD `5941df5` + D1/D2 在办工作区）。

### 工具面 ↔ `MODEL_OPS`：谁能做什么，闸在哪一层

- **注册点**：PRTS 自有工具经 `tools.register` 注册——`src\runtime\start.ts`（`prts_task_create`）与 `src\runtime\task-tools.ts`（D2 起收拢 `prts_task_*` 工具集）。权威清单是 `grep -rn "name: 'prts_task_" src`，不抄文档。其余工具全部来自 DSH 插件（`config\prts.yml`：`tool-fs` 的 `read`/`read_image`/`write`/`edit`、`tool-fs-search` 的 `glob`/`grep`、`working_directory`、`pwsh`（win32）/`bash`（非 win32，两者互斥））。`fs-observation-policy` 不是工具，是 `fs/*` 意图槽的第一个裁决者：`edit` 未读即拒（`FS_NOT_OBSERVED`），`write` 覆盖「会话从未接触过的已存在文件」被拒——注意写成功本身也会记录观察，同一会话写完再覆盖是允许的。
- **actor 固定发生在工具内部**：`execute` 里写死 `{ kind: 'model', sessionId }`，`sessionId` 取 `exec.agent?.session?.id`；参数 schema 没有 actor 字段，模型无从传入。
- **固定 actor 通道没有工具封装**：`verify` / `ownerAccept` / `ownerReject` / `setBudget` / `stopByOwner` / `resumeFromStop` / `chargeUsage` / `recoverOnStartup` 在工具面不存在入口，它们由库内常量 actor 驱动（`src\ledger\ledger.ts` 的 `OWNER` / `VERIFIER` / `BUDGET` / `STOP` / `RECOVERY`）。
- **第二道闸在库层**：`MODEL_OPS`（`ledger.ts:121`）是 model actor 的白名单，`perm()`（`ledger.ts:304`）对 model 只放名单内的 op、其余抛 `FORBIDDEN`，对 `system` 一律 `FORBIDDEN`（system 只能走固定 actor 路径），owner 全放。名单外的方法即使日后被工具包起来，model 调用也会被库拒。
- **「模型永不绑定」在工具面与库层两侧都成立（2026-11-06 收紧）**：`MODEL_OPS`（`ledger.ts:121`）已删掉 `bindSession`——此前只在工具面成立，库层允许 model actor 绑定，任何新工具或内部调用走到那里就会静默失去这条不变量。现在 model 调它经 `perm`（`ledger.ts:309`）抛 `FORBIDDEN`，owner 通道不受影响；回归见 `test/ledger/task-binding.test.ts` 的「model actor 不能 bindSession」用例（先红后绿）。

### AppContainer 沙箱（U3 读隔离层，`src/sandbox/`）

- **它解决什么**：模型 shell 能读 `<数据根>/secrets/deepseek.key`。四条传统路径与「专用账号 + CreateProcessAsUser」都已实测证伪（`docs/u3-key-read-isolation.md`），AppContainer 是唯一在**未提权**上下文中可用的读隔离机制。
- **与 K2b 的分工**：`dsh-sandbox-windows-acl` 管**写**（WRITE_RESTRICTED token，restricting SID 只参与写检查）；`src/sandbox/appcontainer.ts` 是**读**侧的另一条通道。两者不是替代关系，不要拿一个去解释另一个的行为。
- **local 后端在 `C:\` 下 workspace 的 shell 故障根因是 WRITE_OWNER**（实测 2026-11-02，三轮 E2E ACL 实验）：`dsh-sandbox-windows-acl` 的 `grantWrite` 对 workspace 根做 `SetNamedSecurityInfoW(securityInfo=20=DACL|LABEL)`（`types-Cl_DXjhk.js:485`），其注释（`:583`）明说「the label lives in the SACL; owner-implicit rights cover only READ_CONTROL and WRITE_DAC」——目录必须被调用者所有**且授予 WRITE_OWNER**。UAC 未提权下 `C:\` 自建目录只有继承 ACL（`Authenticated Users:(M)`），没有显式 WO，于是 Win32 5。**修法已实现**：`src/sandbox/workspace-acl.ts` 的 `ensureWorkspaceWriteOwner` 启动时给当前用户 SID 授 `(OI)(CI)(WO)`（实测仅 WO 即可，D 臂），local 现在在 `C:\` 浅层 workspace 上可用。
  **现状**：WO 自动授权落地后 local 在 `C:\` 浅层 workspace 可用；`%TEMP%` workspace 原本就可用。WO 授权失败只降级为 shell 不可用（warn 给出管理员命令），不阻断启动。
  **两个后端的位置要求不同**：appcontainer 要浅层（`C:\prts-workspace`，否则祖先链 traverse 失败，见 `confine.ts` 的 `workspaceTraversalRisk`）；local 在 WO 自动授权后对浅层 `C:\` 路径也可用（深层路径未实测，仍不推荐）。启动时 WO 失败不阻断（warn 出确切的管理员命令），.git 保护失败则拒绝启动。
- **`.git` 对 shell 只读**（`workspace-acl.ts`，与 K2a `readOnlySubpaths` 共用 `DEFAULT_READ_ONLY_SUBPATHS`）：K2a 只挡 `fs.write`/`fs.delete`，pwsh 不受管，shell 层另有机制。local：`.git` 上对能力 SID（`workspaceWriteSid(realpathSync.native(ws))`，`S-1-4-…`）加显式 DENY `DE,WDAC,WO,WD,AD,WEA,DC,WA`——必须与 DSH `canonicalPath` 同源用 `realpathSync.native`（`dsh-sandbox/lib/index.js:150`）：JS 版 `realpathSync` 保留传入拼写（如小写盘符），SID 算错会让 DENY 落在错误 SID 上、读回照样「通过」而保护静默失效；appcontainer：容器包 SID **忽略 DENY_ACCESS ACE**（A0b/A1 实测 allow-only 模型），只能 `icacls .git /inheritance:d` → `/remove:g *CSID /T` → `/grant *CSID:(OI)(CI)(RX) /T`。两个坑：能力 SID 用 icacls/`FileSystemAccessRule(string)` 映射不了（IdentityNotMapped/1332），DENY 要走 `SecurityIdentifier` 对象 + `Set-Acl`；**每次 ACL 写入必须读回验证**（`Set-Acl` 对部分对象会报 SeSecurityPrivilege 假成功）。边界：只护根下 `.git`（启动后才 `git init` 的不受护直到下次启动；worktree `.git` 文件按文件分支处理；嵌套仓库不覆盖；appcontainer 修法断开 `.git` DACL 继承）。
- **模型在容器里跑不了 node / git，原因是「谁发起 CreateProcess」而不是笼统的「未授权」**（实测 2026-11-01，结论与初判相反，记下来免得再踩）：
  - 宿主（普通用户令牌）直接 `CreateProcess` 启动 `C:\Program Files\nodejs\node.exe` → **成功**，返回 `v24.19.0`；`git --version` → `2.55.0.windows.4`。
  - 容器内的 pwsh 再启动同一个 exe → **失败**：`where.exe node` 返回「找不到」，直调报「无法识别」。AppContainer 的读隔离生效——容器只被授予 workspace 与 `--read-path` 列表，Program Files 不在其中。
  - 差异的本质：访问检查发生在**发起方**上下文。宿主能读 `node.exe` 所以能加载映像；容器的受限令牌读不到。
  - **判据**：不要用「宿主直 spawn」的探针去证明「模型能用」，那测的是宿主的能力，模型走的是容器内 pwsh 那条路。写探针时必须让 pwsh 去执行目标程序。
  - **修法（已验证 2026-11-01）**：用管理员权限对这两处做一次 AppContainer SID 的读授权，脚本 `scripts/grant-sandbox-read.ps1`（未提权时只打印 SID 与待执行命令，不改动）。授权后容器内实测：`where node` → `C:\Program Files\nodejs\node.exe`、`node --version` → `v24.19.0`、`git --version` → `2.55.0.windows.4`；真机 `prts chat` 里模型自己跑出的结果相同。
  - **结论随之修正**：appcontainer 现在 **shell 与 node/git 都能跑**，「shell 能用但干不了活」不再是它的缺陷。默认后端要不要切过去是决策问题，不再是能力性阻塞。
- **横向对比见 `docs/harness-sandbox-comparison.md`**：Codex / NanoClaw / pi / goose / DSH / PRTS 六家在「Windows 上怎么给模型 shell」这件事上的取舍。结论：Windows 上默认不开沙箱是业界常态（Codex 这么重的实现也默认 `Disabled`）；PRTS 与 NanoClaw 同走「白名单而非黑名单」这条路，方向没偏。
- **依赖 koffi**（`^3.3.6`）。它是原生模块，install 时有预编译下载脚本——**新机器上 `npm ci` 若被 `allow-scripts` 拦下，koffi 的二进制不会就位，`require('koffi')` 会失败**。这是部署约束，不是代码缺陷。
- **实现要点（踩过的坑，别重踩）**：
  - `DWORD_PTR`（UpdateProcThreadAttribute 的 attr 参数）是 64 位，传 Number 会被 koffi 拒，必须 `BigInt`；`lpReturnSize` 可传 `NULL`。
  - `CreateProcessW` 的 `lpCommandLine` 必须可写缓冲区（UTF-16LE `Buffer`），传 `string` 会落到只读内存。
  - 模块加载时自检 `STARTUPINFOEX=112 / STARTUPINFO=104 / SECURITY_CAPABILITIES=24`，对不上直接抛。`cb` 错了会得到 `87 (ERROR_INVALID_PARAMETER)`，**87 是参数错误不是权限错误**——权限类是 `5` / `740`。
  - **起 `powershell.exe`（5.1）必须剥掉 `PSModulePath`**（2026-11-14 实测）：从 pwsh 7 启动时子进程继承 `…\PowerShell\7\Modules`，5.1 的 `Get-Acl` 命中 PS7 的 `Microsoft.PowerShell.Security` 后加载失败（`CouldNotAutoloadMatchingModule`），脚本**仍以 0 退出**、输出 `{"protected":null,"rules":[]}`——读回看着成功、实际空壳，表现为 ACL 检查假失败 / 有 `.git` 的工作区启动被拒。`workspace-acl.ts` 的 `realExec` 统一走导出的 `aclChildEnv()`（合并后再 `delete PSModulePath`）；新增任何 spawn `powershell.exe` 的路径都要复用。**复现必须用 node 的 `spawnSync`**，从 pwsh 里用 `&` 直调不复现。回归：`test/sandbox/workspace-acl.test.ts` T11/T12。
  - 任何 Win32 失败都抛，不降级成不受限运行。
- **第一版边界（写死的，不要当成 bug 去"修"）**：
  - **stdio 合并捕获**：stdout 与 stderr 走**同一个**管道。分开读两个管道时，若子进程写满其中一个（64KB）而父进程正在读另一个，写端阻塞、读端等 EOF——双死锁。合并后单一读端，读到 EOF 即结束。`wait()` 返回 `{ exitCode, output }`，`output` 是两者合并的文本。**不要为了「区分 stderr」改成两个管道**，除非同时实现异步并发读。
  - **读必须先于等**：`wait()` 里先 `drainPipe` 再 `WaitForSingleObject`。反过来「先等子进程退出再读」会在输出超过管道缓冲时死锁。父进程的写端必须在 `CreateProcessW` 之后立刻关闭，否则读端永远等不到 EOF。
  - 授权走 `icacls` 子进程而非手写 `SetNamedSecurityInfo`（后者有「pSacl 要 ACL 指针而不是整个 SD」的坑）。
  - **已接线到运行时**（2026-11-01 更正，原记「尚未接线」）：缺的那个实现层就是 `src/sandbox/provider.ts` 的 `AppContainerSandboxProvider`——它继承 `SandboxProvider`（`extends Service`，`new` 出来即顶替 `ctx.sandbox`），`start.ts` 在 `PRTS_SANDBOX_BACKEND=appcontainer` 时实例化它，DSH 的 shell 工具由此走到 `runner.ts`。**默认 `local` 时不实例化**：那条链路上是 `dsh-sandbox-local`，shell 根本不经过 AppContainer。所以「已接线」与「默认能用」是两件事，别混。
- **runner 协议（`src/sandbox/runner.ts`）**：`node runner.ts --profile <名称> --workspace <路径> -- <命令> [参数...]`。子进程 stdout/stderr 合并写入本进程 stdout，退出码**原样透传**；自身失败用 sysexits 风格（64 用法错误 / 70 内部错误），**失败绝不返回 0**——静默成功会让上游把「沙箱没起来」当成「命令跑完了」。实测两层管道（子进程→CreatePipe→runner→调用方）在 210KB 输出下不丢不死锁。
- **两条实测出来的硬约束**：
  1. **spawn 必须显式设 `cwd` 到已授权的工作区**。不设就继承 runner 的当前目录，AppContainer 对它没有 traverse：`cmd` 不敏感看不出来，**`pwsh` 直接报「当前目录无效」而根本不执行命令**。runner 早期漏了这一条，靠 pwsh 回归才暴露。
  2. **workspace 必须在祖先链可 traverse 的浅层路径下**。放在 `%TEMP%` 这类深层目录时，PowerShell 解析相对路径要 realpath 整条链，`AppData` / `Temp` 对 AppContainer 无权限 → 「对路径 … 的访问被拒绝」。`C:\prts-workspace` 符合要求；`C:\Users\ADMINI~1\AppData\Local\Temp\...` 不符合。node 那个 `EPERM: lstat 'C:\'` 是同一类问题。
- **`denialSignatures` 只能留空**（实测结论）：AppContainer 下越界操作的错误文本是**系统本地化**的——本机（中文）上读/写/删/列全是「拒绝访问。」，pwsh 是「对路径 … 的访问被拒绝。」，没有可跨语言匹配的稳定子串。填中文签名换台机器就失效，填英文在本机匹配不上。上游不能依赖 denial 分类做安全判断；沙箱是否生效要靠退出码与 ACL 本身，不靠文本嗅探。
- **接线形态：必须是 runner，不能直接接 `SandboxProvider`**（2026-11-01 查证）：
  `dsh-sandbox` 的 `SandboxProvider.confine()` 返回 `ConfinedArgv`，其 `argv` 是
  「runner + profile + 分隔符 + 调用方 argv」，由上层用普通 `child_process` 启动
  （`node_modules/@deepseek-ai/dsh-sandbox/lib/types/index.d.ts:79-112`）。
  AppContainer 不是 argv 包装——它要在父进程里 `CreateProcessW` 并传
  `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES`，没法表达成一段 argv。
  所以要接入 DSH，得写一个 **runner 可执行**：`[ac-runner, --profile X, --workspace W, --, cmd.exe, /c, ...]`，
  由 runner 内部建容器、起子进程、转发 stdio、透传退出码。**绕过 DSH 自己重写 shell 工具是另一条路，但会丢掉持久 shell 与既有沙箱策略，不推荐。**
- **容器生命周期（实测支撑）**：空工作区上 `create` 中位 9.8ms、`spawn+wait` 6.5ms、`dispose` 7.3ms
  （`.scratch/probe-ac-cost.mjs`）。建容器本身很便宜，**但 `icacls (OI)(CI)` 是递归的**——
  大工作区的授权会随树规模增长（`dsh-sandbox-windows-acl` README 记着「tens of seconds on large workspace trees」）。
  所以 runner 要么复用已建的 profile + 已授权的 ACL，要么在授权前先判断 ACL 里是否已有该 SID，别每次全树走一遍。
- **沙箱三档切换 `/sandbox <view|edit|full>`**（`src\cli\chat.ts` 的 `runSandbox`，owner 通道）：
  映射上游 `dsh-sandbox-policy` 三档 `read-only` / `workspace-write` / `danger-full-access`，
  写 `sandbox/mode` 会话事件——per-session、随会话日志回放重建，部署默认仍是 `workspace-write`。
  生效层次：fs 工具每次调用解析，切完立即生效；持久 pwsh **只在起 shell 时 confine 一次**，
  所以命令先 kill 活 PTY 再 append——上游 `sandboxModeFence` 在有活终端时**拒收** mode 事件
  （append 直接抛），且留着旧 shell 档位本来也不会生效。
  - `danger-full-access`：上游 `spawnArgv` 直接绕过 confine——shell 不进容器、密钥可读、全盘可写；
  - `read-only`：runner `--mode` 透传 → `createAppContainer` 对 workspace 只授 `(OI)(CI)(RX)`
    （此前 read-only 与 workspace-write 同构、容器仍授写，2026-11-06 收紧才名副其实）；
    fs 侧由 `tools.guard` 补齐——`dsh-fs-local` 不消费 sandboxPolicy（本地后端没有
    mode 概念），不拦的话 `write`/`edit` 只过 K2a 授权判定、read-only 名不副实
    （2026-11-06 真机 chat 实测漏过：切 view 后 write 照写，随后补守卫拒绝）。
    实现：`resolveSandboxMode(ctx, session)` 取档，`read-only` 时守卫直接拒
    `fs.write:`/`fs.delete:`；`tools/pre-execute` 同步跳过审批（问了守卫照样拒）。
  - `danger-full-access` 下 fs 仍走 K2a：mode 是 OS 沙箱档，Authority 是审批层，
    full 档只放开 shell 边界，不绕过 owner 授权。
    runner argv 协议相应扩为 `--mode <read-only|workspace-write>`，缺省按 workspace-write
    兼容旧 argv；未知值直接 EX_USAGE（fail-closed，不静默当可写）。

### 所有者通道（P2）：管道、双通道输出、断开语义、E10

- **`ChatDeps` 只在 `src/cli/owner-chat-deps.ts` 组装一次**（2026-11-14 收口）：本地 `chat-main.ts` 与远端 `chat-serve.ts` 都调 `buildOwnerChatDeps`。传 `term` = 远端形态（模型增量 `onAssistantDelta`、审批 `approvalChannel`、回合结束 `onTurnEnd` 接管道）；不传 = 本地 REPL（增量由 chat.ts 落到 `out`，审批保留本地 `[y/N]` 交互——**别给本地塞假通道**，那会把交互审批挤掉）。`out` 与 `onIdle` 显式传入，本地不传 `sessionId`（每次启动新会话）。漏接 `memory` 在远端表现为「未配置记忆库」且 `/accept` 的经验事实被静默跳过；回归 `test/cli/owner-chat-deps.test.ts`（两种形态）+ `terminal-pipe.test.ts` ⑥b / ⑫c（⑫c 同时检查两个入口）。
- **端点**：随机管道名 `\\.\pipe\prts-term-<32 hex>`，服务端**先 listen 成功**再把名字**原子**发布到 `<数据根>/terminal.endpoint`（写 `.tmp` → rename）；退出顺序相反。反过来会有「文件已存在但还没人听」的窗口，固定名实现里更会变成抢注窗口。随机名只消除发布瞬间的抢注，**不是安全边界**——endpoint 在数据根下，而沙箱可读数据根（H3 实测），读到名字就能连。
- **安全边界只有 E10 那一道**：Low 完整性进程发起命名管道连接一律 `EPERM`。实测比「禁止向上写」更强：**Low 连 Low 也不行**（`.scratch/probe-pipe-il.test.ts` 臂 C 失败），所以凡涉及「Low 进程连管道」的推断不要写成「向上写被拦」。防线来自 Windows 完整性控制的默认行为，PRTS 没有给管道加安全描述符。
- **E10 的验收判据是 `npm run verify:e10` 的 exit 0**，不是 `npm test` 全绿。四臂缺一不可：A 普通连得上（基线）、B 沙箱被挡且 `EPERM`、B' 沙箱连不存在管道得到 `ENOENT`（证明 errno 可区分）、C' 普通进程能连沙箱创建的管道（对照臂，证明失败归因于发起方 IL 而非环境残缺）。环境不具备时脚本 exit 2——**2 不是通过**。
- **双通道输出**：模型文本走 `event{kind:'delta'}`（`deps.onAssistantDelta`），宿主回显走 `event{kind:'host'}`（`deps.out` 被 chat-serve 接到管道）。chat.ts 里这两条路径**互斥**：流式与日志兜底都走同一个分流判断，双写会让同一段模型文本以 host 身份再出现，而 `host 通道只承载宿主输出` 正是要被测的东西。
- **状态机由 `approvalChannel` 驱动，不靠文本推断**：`requestApproval()` 进入 awaiting 并记 pendingCallId；应答必须 `callId` 逐字相等，否则 `stale-approval` 且不结算；审批期内的 prompt 回错**不入队**（排队会让审批结束后凭空多出一轮对话）。
- **单客户端**：runChat 是单会话长循环，多客户端会争抢同一个输入迭代器，后来者收 `busy` 并被断开。这是会话语义，不是性能限制。
- **断开语义**：只做两件事——未结算审批按 false 结算（fail-closed），送 EOF。**不中断飞行中的回合**（收敛由 chat.ts 的 `waitIdle` 控制，默认 120s，本层拿不到 agent 句柄）。因此「断开后模型调用数还在涨」是预期行为；衡量「是否停止接新活」的指标是**新回合起始数**，不是模型调用次数——用后者断言会把正确实现判红。
- **词表无 `cancel`、中止当前回合用 `abort` / `/abort`（P2b，2026-11-21 落地）**：`/cancel` 在 chat.ts 是 `ledger.cancel`（账本相位变更），与「中止回合」是两回事。协议请求 `{ type: 'abort' }` 或发送 `/abort` 走 `terminal-server` 旁路：先按 `false`（fail-closed）结算待决审批，再经 `ChatDeps.onAbortRegister` 调当前活跃会话 `agent.cancel({ kind: 'user' })`，不排入下一轮 prompt 队列。回归：`test/runtime/terminal-abort.test.ts` AB1—AB3。
- **`type:'tool'` 推送（M3，2026-11-06 加）**：`attachToolFeed(ctx, term)`（terminal-server.ts 尾）
  把 `tools/execute`（waterfall，守卫已过工具未跑）→ `phase:'call'`、`tools/result`（emit）
  → `phase:'result'` 翻译成推送，detail 是参数 JSON 截断（call）或错误摘要（result isError）。
  纯观测、绝不否决（execute 臂必须调 next()）。chat-serve 与 terminal-pipe rig 都要挂它
  ——rig「与入口同构」是该测试文件自己的纪律。桌面 UI（C:\prts-desktop）靠它渲染活动流水。

### 账本工具集（D2 落地）与两处未接/取舍

- **工具面**：`src\runtime\task-tools.ts` 的 `createTaskTools()` 注册 14 个 `prts_task_*` 工具（create / list / get / note / set_resume / step_begin / step_end / step_retry / add_evidence / claim_done / block / unblock / pause / resume）。返回的 `names` 是**注册回执**，`startRuntime()` 以 `toolNames` 透出——工具面清单不手抄常量，避免与注册漂移。**每个工具集都要进 toolNames**：2026-11-14 审计发现 `prts_subtask` 注册了却漏在回执里（29 vs 30），回归 `test/runtime/tool-surface.test.ts`。
- **draft 指针**：`draftTaskForSession(sessionId)` 是进程内易失提示（`Map`），只为无参 `/task-approve` 寻址。**它不是绑定**：draft 仍不属于任何会话（`task-tool.test.ts:70` 钉住这条）。重启丢指针只影响便利性，显式 id 路径仍可用。
- **会话绑定的唯一入口是 owner 通道**：`/task <目标>`（开即绑），或 `/task-approve` 批准模型 draft 时的 `bindSession → activate`。顺序不能反：`bindSession` 允许 draft，失败时任务停在 draft、无半途副作用；反序会在 bind 失败时留下「已 active 但无人推进」，而 `activate` 要求 draft、无法回退。
- **归属校验在工具层**：`ledger.perm` 只判 `actor.kind`，不判「这个任务是不是你的」（`ledger.ts:303-312`）。`taskIdOf()` 要求显式 `taskId` 必须等于 `taskForSession(sessionId)`，否则拒——没有这一步，模型拿到任意 taskId 就能改写别人的任务。
- **`/accept` 不要求证据：这是取舍，不是缺陷**：`claimDone → verifying` 不校验证据（`fold.ts:104-108`），`ownerAccept` 只查 phase，所以零证据的任务也能被验收。门在博士，账本只负责让人知情——`/accept` 会打印步骤/证据摘要，零证据时额外提示「无证据支撑」。**不要把它"修"成硬门槛**：那会把「帮我查个资料」这类没有文件产物的任务判成永远无法完成。验收用例负向⑦同时钉住两侧：零证据 accept 必须成功，且必须打出提示。
- **`chargeUsage` 已接线（D5，2026-11-14）**：`start.ts` 在**回合边界**（`agent/turn-stopping`）把本回合用量写进绑定任务：
  `rounds` +1（一次回合，不是一次模型调用——工具循环一回合可能多次调模型）、
  `ms` = `agent/inbox/claimed` → turn-stopping 的墙钟、
  `costUsd` = 该回合每个 `agent/assistant-stream` usage chunk 经 `priceOf` 折算后累加（单价未配时为 0，与 cost.sqlite 同口径）。
  只为 `ledger.taskForSession(sessionId)` 有绑定的会话计费（时钟 `prts-clock-*` 与子任务会话不绑定）；写失败只打日志，不改回合结果。
  回归 `test/runtime/task-usage-charging.test.ts`：U1 rounds/ms/costUsd、U2 未绑定不计、U3 `maxRounds=0` → blocked（by=system）。
  **仍未做**：单价未配时 usd 恒 0（`rounds`/`ms` 与 `costUsd` 的计量路径都已通，见下条闸门）。
- **费用两个账户（V1-16，2026-11-14 补齐巩固侧）**：`cost.sqlite` 分 `model` / `consolidation` 两本账。
  - `model`：运行时订阅 `agent/assistant-stream` 的 usage chunk 记（`PRTS_PRICE_*` 计价）。
  - `consolidation`：`withGenerationCost`（`src/cost/meter-generation.ts`）包住**摘要工具**与
    **巩固调度器**的 `TextGenerator`（`start.ts` 的两处 `meterGeneration(...)`），在
    `generateWithUsage` 返回后记；单价用 `PRTS_PRICE_CONSOLIDATION_INPUT_PER_M` /
    `..._OUTPUT_PER_M`（未配为 0）——本地巩固与 API 对话不同账本，不拿模型单价冒充。
  - **不估算 token**：生成器响应没给 usage 就不记账（`TextGenerator.generateWithUsage` 是可选方法，
    测试替身/旧适配器自动跳过）；记账抛错只打日志，不改变生成结果。
  - 回归：`test/memory/generate-usage.test.ts`（GU1—GU4 响应字段映射）、
    `test/cost/meter-generation.test.ts`（CG1—CG5 记账/失败隔离/单价隔离/源码守卫）。
  - **仍未做**：CLI 维护命令（`prts memory extract-facts/summarize`）的计量——它们不经
    `startRuntime`、直接构造生成器，目前不计费。
- **费用闸门与观察位（2026-11-14 挂账收口）**：`src/cost/gate.ts` 是唯一判定点，
  `checkCostGate(cost, cfg)` 同步读 `cost.summary({capUsd, sinceMs})`。
  - **只有显式配 `PRTS_COST_CAP_USD` 才启用**；`PRTS_COST_SINCE`（ISO 或毫秒）圈试用窗口；
    `0` 是合法额度；写错的值进 `problems` 并在启动时打出来，**不静默当没配**。
  - 两个消费点：`chat.ts` 每回合 `followup` 之前（含 `/dispatch`）、时钟 `attachWakeClock` 的
    `canSpend`。超限时**不发**（不是发完再截断）；费用库读不出来时**放行 + 告警**——
    观测账的故障不能变成「不许说话」，这条与 K2a 的 fail-closed 不是一回事。
  - `/cost`（owner 通道）打两个账户的 token/金额、额度剩余、今日花费；**金额为 0 时说清原因**
    （单价没配 vs 真没花钱）。
  - **缓存 token 必须单列**：本机 Strata 的 Anthropic 端点实测返回
    `usage:{input_tokens:1, cache_creation_input_tokens:5682}`，DSH 已映射成
    `cacheWriteTokens`；`CostBucket` 因此有 `cacheReadTokens` / `cacheWriteTokens` 两列，
    `summary()` 会累加。缓存单价 `PRTS_PRICE_CACHE_READ_PER_M` / `..._WRITE_PER_M` 未配时
    usd 会低估 prompt 的绝大部分——`/cost` 在有缓存 token 而缓存单价为 0 时单独告警。
  - 回归：`test/cost/gate.test.ts` CG-G1—CG-G6（解析 / 判定 / 渲染 / runChat 不发 / 时钟不发 /
    源码守卫）；真机实测：临时数据根 + Strata，首轮花掉 $0.000806 后第二轮被拒。
- **模型后端探活（2026-11-14 挂账收口，「不可达 = 120 秒静默」）**：`src/runtime/model-probe.ts`。
  - 只探显式配置的 `DEEPSEEK_BASE_URL`（本地/自定义端点），官方端点跳过——启动路径上不值得一次外部请求。
  - 启动时探一次，不可达就打一行含 URL / 原因 / 修复方式的警告，**不阻断启动**；
    失败原因沿 `cause` 链取（Node 的 fetch 只给 `TypeError: fetch failed`，`ECONNREFUSED` 在
    `cause` 或 `AggregateError.errors` 里；只读一层会打出无用的 `TypeError`）。
  - 回合停滞（`PRTS_TURN_PROGRESS_MS`，默认 20s）时再探一次，把「后端没起来」与
    「模型在生成」分开；探活结果晚于回合收敛则丢弃（避免事后炮）。
  - 回归：`test/runtime/model-probe.test.ts` MP1—MP7（含不理会 AbortSignal 的硬截止、
    AggregateError 形状、chat 停滞分支与迟到的探活结果）。
- **会话日志保留（2026-11-14 挂账收口）**：`src/runtime/session-retention.ts` + `/sessions` / `/sessions prune`。
  - 策略是「**只提示、不自动删**」：会话日志同时是 DSH 持久状态与记忆巩固的原文来源，
    删掉没有归档格式可回滚；自动删等于替博士决定「这段历史可以不要」。
  - `PRTS_SESSION_RETENTION_DAYS` 默认 30；`0` = 不判定过期。过期判定用 `session.v4.jsonl`
    的 mtime（不是目录创建时间），**live 会话永不参与**；`prune` 再经 `purgeSessions` 的写锁判一次。
  - `/sessions prune [天数] [--yes]`：不带 `--yes` 只列计划；`0` 被拒（会把历史一次删光）。
  - 回归：`test/runtime/session-retention.test.ts` RE1—RE8（含「不带 --yes 一个文件都不删」）。
- **「惦记着的事」阈值的判定（2026-11-14 核查，**保持 0.6 不变**）**：生产 59 条事实最高 importance
  **0.542**、无一条 ≥0.6，所以 `MemoryStore.lonelyFacts` 在生产上当前不触发。这是策略不是 bug：
  `importance = 0.5 + valence × 0.35`，0.6 需要 valence ≥ ~0.29，而 0.542 只是弱正向噪声——
  降到 0.5 会让她念叨「读取 secrets 密钥」这类操作细节。改为**可观测**：`/clock` 打
  「惦记候选 N 条（阈值 / 有效事实数 / 最高重要性）」（`MemoryStore.factImportanceStats`），
  让「没事可惦记」与「阈值够不着」分得开。阈值解析统一在 `resolveFactMinImportance()`
  （`start.ts` 与 `/clock` 共用，避免显示与判定分叉）。回归：`test/memory/lonely-facts.test.ts` L7/L8、
  `test/cli/clock-fact-stats.test.ts` CLK21—CLK24。

### 上下文压缩预算：与 dsh-compaction-basic 同源（2026-11-14）

- **两套预算模型曾同时存在**：`start.ts` 的压缩决策层此前用装配层的 `DEFAULT_OUTPUT_RESERVE`（8192）+ `DEFAULT_SAFETY_MARGIN`（2048），而真正执行压缩的 `dsh-compaction-basic` 用 `reservedCompletionTokens`（= `config/prts.yml` 的 `maxTokens` 16384）+ `headroomTokens`（默认 65536）。
  - **1M 窗口下两者恰好一致**（都是 `min(0.8×窗口, …)` = 800k），所以生产从未暴露；
  - 131072 档：PRTS 阈值 104,857 vs DSH 49,152（**2.1 倍**）；262144 档差 16%。
- **后果不是日志难看，是功能死连接**：策略永不判 `compact`，而压缩后记忆回填开关只在判 compact 时置位 → `includeOwnSession` 永不打开 → 早期同会话 turn 在压缩后仍被 `memory-inject` 丢弃（`memory-inject.ts` 的 `h.sessionId !== sessionId || includeOwnSession` 过滤）。两轮验收日志里 `压缩决策` 各只有一行 `undetermined`，此后全是静默 skip。
- **修法（已落地）**：`src/runtime/compaction-budget.ts` 是唯一预算源；`start.ts` 用它算策略参数。**压缩余量按窗口比例，不是固定常数**（2026-11-14 同日第二次修）：
  - `headroom = 窗口 × 1/16`（`DEFAULT_COMPACT_HEADROOM_RATIO`）。1M 窗口 → 65,536，与 DSH 上游默认**完全一致**（大窗口行为不变）；262,144 → 16,384；131,072 → 8,192。
  - `config/prts.yml` 的 `compaction-basic.headroomTokens` 写成 `!!js Math.floor(Number(process.env.DSH_CONTEXT_WINDOW ?? 1000000) / 16)`，与常量同源；CB1 用源文件守卫钉住这两处。
  - 覆盖入口：`PRTS_COMPACT_MAX_TOKENS`、`PRTS_COMPACT_HEADROOM_RATIO`、`PRTS_COMPACT_HEADROOM_TOKENS`（显式固定值优先于比例，留给「我知道这个窗口该留多少」的场景），非法值回落并报出。
  - **效果（算术，未重跑验收）**：131072 档压力预算从 49,152（37.5%）变成 106,496（81.3%），压缩阈值从 49,152 抬到 104,857.6 —— 同一份 27 轮填充里压缩次数应从 19 次降到 4–6 次量级，前缀缓存与成本随之改善。**这是推算，不是实测**；要实测得重跑一轮（本轮按博士要求只改不跑）。
  - **改这里的两条纪律**：改 `maxTokens` 必须同步 `config/prts.yml`（CB1 双向守卫）；改 `headroomRatio` 必须同步 config 的 `/ 16` 并重跑 CB1。
- **观测不再全静默**：`record` 按会话记住上一次决策，只在**变化时**打印（`skip` 的首次出现与「skip → compact」都会留痕）。`compactPressure` 已由全局布尔改为按会话 `Set`，`includeOwnSession(sessionId)` 按会话生效——否则任一会话压过之后，时钟离屏会话与子任务会话也会被顺带放开。
- **口径提醒**：`attachCompactionPolicy` 仍是**只观测不动作**，真正压缩由 DSH 执行。所以 `V1-08` 验的是 DSH 的压缩与摘要保真，不是 PRTS 的策略；要验后者得先把策略接成实际决策。核验全文：`docs/context-compaction-audit-2026-11-14.md`。

### 本地后端（Strata）接线：容量 ≠ 工作窗口，窗口上限以后端上报为准（2026-11-14）

- **262144 是引擎容量，不是本机可用工作窗口**：引擎按 `--max-context 262144` 起，`/health` 与 `/v1/models` 的 `meta.n_ctx` 同值；但同一台机器多轮在 66K 级 prompt 上停滞（`C:\local-llm\logs\strata-serve.log:1063-1068` 停在 46,616/66,838，之后日志中断），2026-11-14 三次 `0x116`（BugCheck 1001 于 13:24:55 / 13:42:27 / 14:02:24，dump `111426-11703-01` / `-11171-01` / `-11609-01`）。单次 257,073 token 能跑通，**推不出多轮稳定**；也不要把 API 档 V1-08 PASS 写成 Strata PASS。**2026-11-14 晚复赌**：页面文件改 32 GB 后，同一个 262144 配置 8 轮 40k→215k + 冷预填 259,154（72s）全过、commit 最低 21.89 GiB、0x116 未复现——三次崩与 commit 见底强相关。默认工作窗口仍是 128K，256K 用 `start-strata.cmd C:\local-llm\strata-iq3_xxs-safe.json` 显式开；**27 轮长跑仍未验**。
- **装配窗口取 `min(配置, 后端上报 n_ctx)`**：`parseBackendMaxContext`（`src/runtime/model-probe.ts`）读 `GET /models` 正文（Strata：`data[].meta.n_ctx`，源码 `AppData\Local\Strata\terminal\current\serve\server.py:7770-7787`；NInfer：`data[].context_length`）；`clampContextWindow` 只在「配置 > 后端」时收紧并打一行说明，`start.ts` 在 `boot()` **之前**把结果写回 `DSH_CONTEXT_WINDOW`——`config/prts.yml` 的 `defaultContextWindow` 与 `headroomTokens` 都从这一个变量求值，**只改一处就又是两套预算**。后端没报、正文读不出、不可达一律不动（活着的端点不能因为正文慢被判成没起）。回归 MP8—MP10。
- **工作窗口 = 128K（2026-11-14 博士决定，一次性真机试用通过）**：`src/runtime/model-profile.ts` 的 Strata 预设是 `contextWindow: 131072`、标签「本地 Strata（128K 工作窗口）」。试用内容：短请求、44.8k 冷预填、多轮从 44k 涨到 127,188 token（每轮都要答对开头 `Line 00001`），10 次请求全过、引擎无重启、日志无 WARNING、GPU 余量 960–1013 MiB、commit 余量 0.7–1.07 GiB；证据 `C:\local-llm\logs\strata-serve-128k.log` 与 `C:\prts-ops\strata-128k-trial-1705.log`。**这是工作窗口不是引擎上限**：启动探针仍按后端 `meta.n_ctx` 兜底；256K 档不因这次通过而恢复（那三次 0x116 在多轮 KV 路径）。
- **嵌入默认只用 CPU**：`OllamaEmbedder` 的 `gpuLayers` 默认 0（= Ollama `options.num_gpu: 0`），`PRTS_EMBED_GPU_LAYERS=<n|auto>` 才放开。bge-m3 在 CPU 上约 20ms/条；日志实测 Ollama 在报 `free="14.4 GiB"` 后照样 `offloaded 25/25 layers to GPU`（WDDM 下显存可见性按进程统计，看不到别的进程），**推算**同机再跑 Strata 会叠加超额——那份日志里混着第二个生成模型，未隔离验证，所以别把某次冻结直接归因给它。默认不抢卡是零代价的降风险。`prts memory embed` 用同一条默认。回归 OE1—OE4。
- **Strata 没有 `/v1/embeddings`**：向量路只能是 Ollama（`PRTS_EMBED_BACKEND=ollama`，默认）或独立的 OpenAI 兼容端点（`llama-server --embedding`），两者职责别混。现场证据与三类标注全文：`docs/strata-local-integration-2026-11-14.md`。
- **页面文件（2026-11-14 晚，已改自定义 32768/65536 并二次重启复测）**：`AutomaticManagedPagefile=False`，注册表 `PagingFiles = c:\pagefile.sys 32768 65536`；`AllocatedBaseSize = 32768 MB`，**commit 上限 93.6 GiB（改前 65.5 GiB）、空闲 85.1 GiB**，C 盘空闲 146.2 GB（-28.3 GB）。中间试过「自动管理」（17:15 重启后仍是 3968 MB / 65.5 GiB——系统管理是按需增长、不预分配），那条口径已作废。**17:30 探针实测**：8 轮 43k→127k + 冷预填 124,413 token 全过，commit 最低 21.34 GiB、GPU 最低 1,346 MiB、无 WARNING/重启/新 dump——commit 不再是瓶颈。

### stepNo 单一分配器 / 账本工具排除名单 / active 相位门

三件是同一处设计的三面：自动记账钩子（`tools\execute` → `beginStep`）与模型侧任务工具写的是同一张 `task_steps`，发号与记账必须各自只有一个决定点。

- **stepNo 单一分配器**：`src\runtime\task-tools.ts` 的 `createStepAllocator(ledger).next(taskId)` 是唯一发号点。冷启动取账本投影的 `max(step_no) + 1`，**不是 `steps().length + 1`**——`step_no` 允许空洞（owner retry unknown、上一进程发号后写失败），`length+1` 在空洞场景会撞已有行。进程内 Map 只是可重建缓存，事实是账本里的 `(task_id, step_no)`。**新增任何记账路径都要走这个分配器**：自己推导必撞号，`ledger.beginStep` 对同号不同名抛 `UNEXPECTED_STEP`。跨进程各自冷启动不协调，当前写入路径单进程，不引入跨进程发号。
- **账本工具排除名单**：`task-tools.ts` 的 `LEDGER_TOOL_NAMES`（显式集合，每项要写排除理由）+ `isLedgerTool()`；`start.ts` 的 `tools\execute` 钩子进门第一件事是 `if (typeof exec.name === 'string' && isLedgerTool(exec.name)) return next()`。存在理由：账本工具自身要写 K1，它的调用若再被自动记账，stepNo 序列会被「模型调了几次任务工具」驱动，模型显式 `step_begin` 还会与钩子自动发号撞同一 `stepNo`。名字带 `prts_task_` 前缀但漏登记仍按前缀排除，但该名字首次出现会打一条 stderr——这是防名单静默漂移的告警，**不是许可：加了工具必须补登记**。
- **active 相位门**：`start.ts` 钩子仅在 `task.phase === 'active'` 时 `beginStep`；库层另有 `checkStepGate`（`ledger.ts:328`）兜底——非 active 抛 `INVALID_TRANSITION`，`cancelled` / `stopped-by-owner` 抛 `TASK_STOPPED`，`beginStep` 与 `retryUnknownStep` 都过它。理由：step 是「模型在 active 任务上的执行痕迹」，`draft` 期没有执行权。**代价已显式化**：非 active 的调用不入账，但按 `(taskId, phase)` 打一次 `console.warn`（`warnedPhaseSkips`）——账本从「拒绝记录」退化成「无记录」时不能无声。放宽为「记录 paused-work step」属未做项。

### 人格预设：切换入口与生效边界（2026-11-06，2026-11-14 热切换）

- **入口**：`/persona` 查当前预设，`/persona <名>` 切换（`src\cli\chat.ts` 的 `runPersona`，owner 通道）。
  此前 chat 侧零入口——`grep -c persona src\cli\chat.ts` 为 0，而库层 `switchTo`（`src\persona\store.ts:185`）
  早已存在，于是「每次启动都是普瑞赛斯、想换回 prts 却没有入口」长期无法自解；V1-03 盲评的前置也卡在这里。
- **生效边界（2026-11-14 起热切换，下一回合生效）**：`start.ts` 不再通过 config 下发静态 `personaPrefix`，
  改为在 `appReady.commit()` 后经 `attachPersonaSection`（`src\runtime\persona-section.ts`）注册名为
  `prts-persona`（order=0）且 `text` 为**函数**的 section——DSH 每次装配 system prompt 都重调该函数
  （`dsh-system-prompt/lib/index.js:386`），而 `PersonaStore.renderPrefix()` 直查库不缓存，因此运行中切换
  **下一回合即生效，无需重启**。
- **未知预设必须失败**：`switchTo` 对不存在的预设抛 `NOT_FOUND`，不静默降级成「没有人格」。
  回归：`test\cli\persona-command.test.ts`、`test\runtime\persona-section.test.ts`（PS1—PS5）、`test\runtime\persona-boundary-live.test.ts`（PB1/PB2）。

### 技能库：评估 / 采用入口与生效边界（2026-11-07，2026-11-09 放开 actor）

- **入口**：`/skill`（`src\cli\chat.ts` 的 `runSkill`，owner 通道）。默认列待评估候选；`eval <id> <结论> <依据>` → `adopt <id>` 两步，`reject` / `retire` / `restore` 理由必填。
  此前 chat 侧零入口——`grep -rn "\.adopt(\|\.evaluate(" src` 除 `src\skills` 自身外零命中，于是生产库里那条候选
  （`C:\prts-data\skills.sqlite`）从提出起永停在 candidate。
- **模型也能自评自采（2026-11-09 博士决定完全放开）**：`skill-tools.ts` 暴露 `prts_skill_evaluate` / `prts_skill_adopt`，
  model 走完整 propose → evaluate → adopt 闭环，库层由 `SkillStore.requireWriter` 放行（`skills\store.ts`）。
  依据是事实：技能不参与工具注册、不过 `Authority.guard`，采用它**不等于**拿到新能力，强制点是 K2a 守卫。
  **回退也放开了（同日第二次）**：`reject` / `retire` / `restore` 走同一个 `requireWriter`——模型能自己否决候选、
  撤下已生效的经验、再恢复回来。**理由必填没放松**（没有理由的回退下次还会被重新提出）。
  人工闸门退到 `/skill`（博士随时可撤任何一条）与哈希链（`skill_events` 逐条可 verify）：
  放开的是「不用人批准」，不是「不用留痕」。
  **前提**：一旦技能能携带工具、数据源或授权路径，必须把 `requireWriter` 改回 owner-only。
- **注入按采用者标注**：`skill-inject.ts` 对每条技能查最后一条 `skill.adopted` 事件的 actor（`SkillStore.adoptedBy`），
  渲染成「博士采用」或「模型自采」。不加投影列——采用者本来就是事件事实，重建投影无需迁移。
- **生效边界与 `/persona` 相反**：技能注入是 `attachSkillInjection` 每轮 `list({ phase: 'active' })`（`skill-inject.ts`），
  不是启动期装配——**采用后下一轮就生效，输出里不要提示重启**（提示重启是错的）。
  `/skill` 自开一条连接读写同一 `skills.sqlite`（`PRTS_SKILLS_DB` 与 `start.ts:411` 同源）；跨连接可见性由
  `test\cli\skill-command.test.ts` 的 K3 守着——「命令写进去了、注入层看不见」正是要防的静默失效。
- **评估与采用不合并**：`evaluate` 只记证据、不改相位，`adopt` 要求「最近一次评估是 adopt」（`skills\store.ts`）。
  合并成一个动作后，事后分不清「评估过但没采用」与「根本没评估」，而这两者对「这条经验该不该改」的判断完全不同。
- **id 歧义不猜**：精确 → 唯一前缀 → 报错并列出候选。选错一条技能的代价会持续到有人撤回，多打几位更便宜。
  回归：`test\cli\skill-command.test.ts`（K1—K8）、`test\skills\skill-store.test.ts`（SK3 模型自采 / SK9 模型不能回退）、
  `test\runtime\skill-tools.test.ts`（ST1 工具面 / ST5 闭环 / ST6 未评估不得采用）、`test\runtime\skill-inject.test.ts`（SI9 采用者标注）。

### 外部知识库 KB（T2-a，2026-11-23 解冻）

- **库**：`<dataRoot>/kb.sqlite`（env `PRTS_KB_DB` 可覆盖），与 `memory.sqlite` 物理隔离；无时间衰减、无哈希链（静态文献不是事实账本）。`src/kb/store.ts` 打开时给旧库自动补 `page` 列。
- **引用契约**：`[kb:<uri>#chunk-<n>]`（有页号时追加 `[p.N]`）；`chunkId = <docId>#c<index>`，重新导入后旧 id 失效，`prts_kb_read_chunk` 报「引用已过期」而不是猜内容。**正文是原文的连续切片**（`content.slice(charStart,charEnd)` 逐字相等，回归 `test/kb/kb-page.test.ts` KB4）——合并块不再二次 trim，否则引用区间会对不上。
- **模型面只有两个只读工具**：`prts_kb_search` / `prts_kb_read_chunk`（工具面 32 个，`test/runtime/tool-surface.test.ts` 钉住）。写/删/导入没有工具——导入是所有者命令 `prts kb ingest <dir>`（默认 `external`，支持 `--trust/--tags/--prune/--pdf`）。
- **外部污点**：命中 `sourceTrust==='external'` 时经 `Authority.markSessionTainted(sessionId, {source:'kb', taintId:'kb-external'})` 打会话污点，之后按 capability × taint 矩阵把出境网络/工作区外写/高权变更升级为逐次审批。打标失败只告警，工具返回 `tainted=false` 并明说「未能标记」——不假装已隔离。**污点不净化正文**：提示词层「文献是数据不是指令」+ 跨边界动作升级是两层防线。
- **PDF**：只在导入期用本机 `python` + `pypdf`（BSD，不引 npm 依赖、运行时不依赖 python）；扫描件无文本层需要 OCR，本节点不支持。实测 MRAgent 论文 22 页 / 80,116 字符 / 命中页 12。
- **归档**：`archive.ts` 导出/导入含 `kb.sqlite`，走 `VACUUM INTO` 一致副本 + sha256 + 条数核对（无链校验）；回归 `test/archive/kb-archive.test.ts` KB14。
- **测试坑**：会话日志的注入计数不能按纯文本 `includes('记忆检索')` 过滤——`request/header` 会把工具描述写进日志，任何描述里出现这四个字都会多数一条（2026-11-23 被 KB 工具描述命中）。判据要同时限定 `"type":"user/message"`（`test/runtime/memory-inject-live.test.ts` 已改）。
- **20 题实证核查（2026-11-24，PASS）**：3 篇 arXiv 论文，15 道可答检索定位 **15/15**、5 道诱导拒答 **5/5**（0 捏造）；模型引用诊断 14/15（A01 引到同一事实的结论段——判据保守性，不是缺陷）。冻结件 `bench/kb-a02-frozen.json`；脚本 `scripts/freeze-kb-a02.mjs` / `scripts/verify-kb-a02.mjs`；门禁口径：定位 15/15 且诱导拒答 5/5。PDF 不进仓，按冻结件 sha256 校验。**未做**：扫描件 OCR；语义/重排检索（仍是 FTS5 trigram + LIKE）。

### 反馈回路：技能使用信号与情感事件源（2026-11-09）

两条线补的都是「采用/发生后没有回音」这个缺口。

- **技能使用信号**：`skill.offered` 事件 + `SkillStore.usageStats(id)`（`skills\store.ts`）。
  注入层每会话每条写一次（`skill-inject.ts` 的 `recordOffered`，`seen` 去重），**不改相位、不推进 revision**
  （`fold.ts` 里是 no-op，投影零迁移）——推进 revision 会让后续 `evaluate`/`retire` 误报 `STALE_REVISION`。
  `/skill show` 显示「提供过 N 次」。**这是观测，不是效果证明**：它回答「有没有被用起来」，
  不回答「用了之后结果如何」；后者要任务级归因，未做。
- **情感事件源**：§5.1 要求四类事件驱动情绪，此前只接了 `agent/error` 一类（生产库 `emotion_events=0`
  就是这个缺口的证据）。现在三处：error → 受挫（10 min 节流，沿用 `emotion-trigger.ts`）、
  `agent/turn-stopping` → 顺利（5 min 节流）、`/accept` `/reject` → 被认可 / 受挫（`chat.ts` 的 `recordOwnerFeedback`）。
  第四类「长时间未见」要时钟，未做。
  **失败轮不许写正向**：`agent/error` 是 emit 且先到，turn-stopping 是 serial 随后仍触发，
  所以 `emotion-signals.ts` 自己维护 `failedTurns`，收尾时先消费再判断——否则一次失败的回合会被
  后到的「顺利」覆盖，情绪与实际相反且静默。
  回归：`test\runtime\emotion-signals.test.ts`（ES2 就是钉这条）、`test\runtime\emotion-wiring.test.ts`（真实 runtime 接线）。

### 崩溃恢复：启动收口 + `/task-bind`（2026-11-09）

- **启动时必须调 `ledger.recoverOnStartup()`**（`src\runtime\start.ts`，紧跟 `Ledger.open` 之后）。
  它把 `started` step 收口为 `unknown`，**不改任务相位**。此前它在 `src` 里零调用点（只有测试用），
  真实后果是：进程被杀后那条 step 永远停在 `started`，「正在执行」与「进程已死」无法区分。
  失败只打日志、不阻断启动。回归：`test\runtime\crash-recovery-wiring.test.ts`。
- **`/task-bind <taskId>` 是「接回来」的唯一入口**（`chat.ts` 的 `runTaskBind`，owner 通道）。
  `/task-approve` 只处理 draft（要 `activate`，而 activate 只接受 draft），接不回 active 任务。
  `bindSession` 允许 draft/active/paused/blocked（`ledger.ts:471`），绑定表按 `task_id` 覆盖，
  所以重绑会顶掉旧会话的绑定。回归：`test\cli\task-bind.test.ts`。



- **绑定的唯一建立点是 owner 通道**。当前 `/task` 走 `create(owner) → activate(owner) → bindSession(owner, …, sessionId)`（`src\cli\chat.ts` 的 `runTaskCommand`）；`/task-approve`（`runTaskApprove`，`src\cli\chat.ts:555-560`）走 `bindSession(owner, …, sessionId) → activate(owner)`（先绑定 draft 再激活，避免 bind 失败留下已 active 却无人推进的孤儿任务）；`/task-bind`（`runTaskBind`）接回未结任务。复核方式：`grep -rn bindSession src`，非测试调用点以它为准，文档过时算文档输。
- `/task` 自身是 `activate → bind`，绑定失败会留下「active 但无归属」的任务，`describeOpenTasks` 里与正常任务看不出差别。两条 owner 通道对同一类失败给出不同后果，要改就一起改。

### 两类边界：授权判定 ≠ 输入域校验

| | 授权判定 | 输入域校验 |
|---|---|---|
| 在哪 | `Authority.decide` / `Authority.guard`（`src\authority\authority.ts`） | 工具自己的入参检查 |
| 依据 | `classify()` 给出的 capability + 审计链里的 grant / once 事实 | 参数形状与范围（绝对路径？在工作区内？文件存在？） |
| 有状态 | 有：`audit_grants` 投影 + 一次性批准（`getOnce` / `consumeOnce`） | 无 |
| 强制点 | DSH `tools.guard`（唯一强制点）；`tools\pre-execute` 只决定「问不问人」 | 工具内部，失败直接 `raise` |
| 拒绝什么 | 一次调用 | 一次入参 |

**中间有一条旁路，它是叠加结果、不是设计**：`classify`（`src\authority\classify.ts`）对未登记的工具名走 `default`，返回 `tool:<name>`；而 `start.ts` 给 `guard` 与 `pre-execute` 的过滤只认 `fs.read:` / `fs.write:` / `fs.delete:` / `net:` 前缀。两者叠加 → 任何带文件路径参数但不叫 `read`/`write`/`edit` 的工具，capability 被整体丢弃，guard 与 E3 都不碰它。**「账本工具不走 guard」不代表「被授权豁免」，它只是没被分类覆盖 + 过滤没命中。**

所以路径域收敛必须由工具自己承担：D2 的 `prts_task_add_evidence` 用 `isWithin(realpathBestEffort(...))` 做「工作区包含 + dataRoot 排除」的双重硬判（`realpathBestEffort` / `isWithin` 在 `src\authority\paths.ts`；规范化必须与 authority 同源，否则比较域不一致会产生假阴性）。库侧 `ledger.addEvidence` 只校验「非空 + 绝对路径 + 文件存在」，**不做域判定**——库不持有 workspace/dataRoot 配置，那是运行时的知识。

**硬规则**：新增任何带文件路径参数的工具，都要在这条工具里自建路径域收敛（工作区包含 + protectedRoots/dataRoot 排除），不得假定「账本工具不走 guard」是安全的——它不安全，只是还没人传越界路径。这条同时要写进实现文件的头注释，不能只留在本文档里。

## 工作方式

- 先写失败测试，再实现。测试用 `os.tmpdir()` 下独立临时目录，结束删除。
- **全量套件在默认并发下偶发挂起**（2026-11-14 两次：`workspace-acl`、`spill/live-wiring`，都是 live 测试；单独跑分别 13/13 与 3/3 通过，第二次全量也全绿）。用 `node --test --test-concurrency=4 "test/**/*.test.ts"` 可稳定跑完（1286 项 / 133s）；默认并发按逻辑核数起 16 个文件、每个可能再起 runtime 与 pwsh，属于资源争用而非用例错误。
- 数据规则：`ledger_events` / `audit_events` 各自是事实来源（只追加、sha256 链）；
  `tasks`/`task_steps`/`evidence` 只能由 `fold.ts` 的 `applyEvent` 更新，
  `audit_deletions` 只能由 `audit/fold.ts` 的 `applyAuditEvent` 更新；
  每个变更在一个 SQLite 事务内「追加事件 + 应用投影」。
- 共享链原语在 `src/chain/`（canonicalJson/sha256hex/ZERO_HASH + chainHash/appendChained/verifyChainRows）；
  新组件复用它，不要各自实现哈希链。
- K4 审计：`src/audit/`（同一 SQLite 文件、独立表独立链）；`deletion.completed` 只允许库内部
  在最后一个派生项完成的同事务自动追加；`src/core/startup-check.ts` 用只读连接双链校验。
- Ledger/AuditLog 均支持 `{ readOnly: true }` 打开：所有写方法抛 `READ_ONLY`。
- 运行时启动顺序：`startupCheck` → 正常则 `initCoreDb` → 打开 Ledger/AuditLog；
  `startupCheck` 返回 `read-only`（断链或缺表）时不得调用 `initCoreDb`——
  `startRuntime` 经 `assertStartupSafe` 直接拒绝启动（运行时没有只读模式，
  降级只读会等到第一轮写操作才抛 `READ_ONLY`，故障信息离根因太远）；
  需要只读查看时**没有专用 CLI**（`prts` 只有 upgrade / memory / archive / emotion，`prts verify` 不存在）：
  以 `{ readOnly: true }` 打开 Ledger/AuditLog（写方法一律抛 `READ_ONLY`），两条链的校验由启动时 `startupCheck` 承担。
- K2a 授权（`src/authority/`）：`Authority.guard(call)` 与 DSH `tools.guard` 同签名（同步、
  返回理由串即拒绝）——**守卫是唯一强制点**，pre-execute 瀑布与审批应答可被前置插件伪造；
  decide 每次直查 SQLite（无进程内缓存），跨进程撤销即时生效。
  pwsh 命令体内的写/删操作守卫无法识别，shell 写入范围留待 K2b 沙箱处理。
- K3 停止权与守护进程（`src/stop/`、`src/supervisor/`，仅 Windows）：
  `StopController` 执行运行时内分级停止；`Supervisor` 在进程外把运行时放进
  kill-on-close Job，S0–S2 经控制管道转发、超时升级 S3 强杀整树；
  运行时意外退出按限额自动重启。**所有者命名管道只接受 `stop` 和 `status`**，
  其他消息一律 `UNSUPPORTED`，畸形 JSON 不崩守护进程。
  控制管道连接须 2s 内发送 `{type:'hello',pid,token}` 认证（token 每次重启换新、
  timingSafeEqual 比对、pid 必须等于 Job 内运行时 pid，先认证者胜）；
  **真实运行时必须在派生任何子进程之前调用 `connectControl`**（读 env 即删），
  防止模型 shell 经继承的 `PRTS_CONTROL_*` 冒充运行时。
- K5 启动完整性（`src/integrity/`、`src/cli/prts.ts`）：受保护包与源码树哈希进清单，
  清单文件的 sha256 由审计链最新 `integrity.manifest-updated` 锚定——清单只能经
  `node src/cli/prts.ts upgrade --install-root <d> --manifest <f> --db <f> --spec <f> [--init] [--yes]`
  修改（`--init` 仅首装、`--yes` 原子覆盖+写事件，否则 dry-run 退出码 2）。
  `Supervisor` 配 `integrity` 时校验失败不启动运行时。
  **本机部署事实（2026-11-06 实测）**：`C:\prts-data` 从未锚定 K5——无 manifest 文件、
  `core.sqlite` 无 `integrity.*` 事件、生产代码无任何处给 `Supervisor.start` 传
  `config.integrity`（`prts chat` 不经过 Supervisor）。所以「改 src/ 就要跑 upgrade」
  在本机是空话——真要启用需先 `--init`（会锚定审计链，此后每次 src/ 改动必须重跑，
  且要有消费方配 `integrity` 才有校验）。`protected-spec.example.json` 已补
  `src/runtime`、`src/sandbox` 两棵树（R4 测试 spec 一直含 runtime；U3 是安全敏感面，缺失属陈旧）。
- 预算：`blocked_json` 记 `by`（owner/model/system）；model 只能 unblock 自己造成的阻塞，
  且 `resume`/`unblock` 时 usage 已超 budget 抛 `BUDGET_EXCEEDED`（判定走 `fold.ts` 的 `usageExceeded`）。
  用量由运行时在**回合边界** `chargeUsage` 写入（D5，2026-11-14，见「账本工具集」一节）——
  usage 不再恒 0，超出即转 `blocked`（by=system）。

## K6（运行时集成 2a）：真实组合与运行时入口

- `config/prts.yml`：sdk-minimal 展开蓝本，去掉 sdk-app/jsonrpc 与账户链（credentials-local/authorization/account-platform/llm-deepseek-account）；`sandbox-policy` workspace-write + `!!js process.env.PRTS_WORKSPACE`；`user-approval` policy=ask。
- `src/runtime/start.ts` `startRuntime()`：boot 前设 `DSH_HOME=<dataRoot>/dsh-home`、`PRTS_WORKSPACE`；`prepare` 里 `provideCmdline` + `ctx.provide('credentials',{resolve})`（key 仅内存）。
- `src/runtime/main.ts`：真实入口，**connectControl 先于一切派生**，读 PRTS_* env + `<dataRoot>/secrets/deepseek.key`，boot 后挂完整 StopController。
- 测试支撑（test/）：`scripted-llm.ts` 按脚本应答的 llm adapter（registerAdapter(['deepseek-official'],a)）；`drive.ts` runTurn 发 followup 等 idle。**事件订阅走 `ctx.events.on`，`ctx.on` 是生命周期钩子**；boot() 返回 Runtime 包装对象，Context 经 `ctx.get('agents')`/`ctx.events` 取用。
- 会话持久化落在 `<dataRoot>/dsh-home/sessions/--<cwd>--/<sessionId>/session.v4.jsonl`。
- `agent/assistant-stream` 是进程内 transient 事件，payload 为 `{ frame: AssistantStreamFrame }`（`dsh-agent/lib/types/runtime-types.d.ts:107-140`，事件声明同文件 `:366-369`，emit 站点 `dsh-agent-loop/lib/index.js:1080`）：frame 分 `start` / `chunk` / `end`，可见文本只出现在 `frame.type === 'chunk' && frame.chunk.type === 'text-delta'` 的 `chunk.text`（`dsh-llm/lib/types/types.d.ts:434-441`）。durable 事实仍是 `assistant/message`，事件只作展示。
  **不要用递归白名单「猜」payload 形状**：`src/cli/chat.ts` 曾因白名单只含 `chunks/delta/message/content`、不含 `frame`/`chunk`，导致 7 个事件全部提取为空、终端只能等回合结束走日志兜底；而一旦放宽到能命中 `frame`，同一次回复又会被 `block-end` 的 `block: {type:'text',text}` 重复计入。按契约精确取 `text-delta`，日志兜底只在没收到任何 delta 时启用。
- `prts chat` 的 readline 必须在 `startRuntime()` 之前建立并立即开始收集行（`src/cli/chat-main.ts` 的 `lineSource`）。`startRuntime` 要几秒，这期间 stdin 无消费者会丢行：`printf 'hi\n/exit\n' | node src/cli/chat-main.ts` 曾出现只收到 `/exit`、`hi` 静默丢失，表现为「共 0 轮」且无报错。
- **K2a 已挂到 DSH 唯一强制点 `tools.guard`**（`src/runtime/start.ts`）。挂载点是 **boot() 返回之后**——`prepare` 在 config-tree 挂载前执行（`dsh-app-boot/lib/types/index.d.ts:335`），那时 `tools` 服务还不存在。库路径与守护进程一致：`dbPath ?? PRTS_DB ?? <dataRoot>/core.sqlite`（`supervisor.ts:62`、`:158`），open 前 `initCoreDb` 幂等建表（全是 `CREATE TABLE IF NOT EXISTS`）。sessionId 取 `exec.agent?.session?.id`；`classify` 抛错转成拒绝理由（DSH 对抛异常 guard 的行为未核实，不依赖）；`tools` 服务缺失或 `Authority.open` 失败即 **throw**，不允许以无守卫状态启动；`dispose()` 里必须先 `authority.close()` 再销毁 ctx，否则 Windows 上 sqlite 文件被锁、临时目录清理报 EPERM。
  **当前覆盖 `fs.read` / `fs.write` / `fs.delete` / `net`**：fs 三类命中 `protectedRoots` 一律 deny（`fs.read` 此前是无条件 allow，等于 `<dataRoot>/secrets/*.key` 对模型 shell 敞开——`dsh-sandbox-windows-acl` 只做写限制，读侧原本无人管）；net 在 2026-11-14 前已纳入（`classify` 的代理映射 + 白名单/审批，回归 `test/authority/net-guard.test.ts`）。**仍未受管辖的是 `exec` / `system` / `tool`**，归 K2b。原因——K2a 对 pwsh 只能整体放行或整体拒绝（命令体内的写/删识别不了，见 `src/authority/index.ts` 头注释），整体拒绝会让 `test/runtime/runtime.test.ts` 的 R2（pwsh 写区内文件并断言存在）必红，而且那不是真正的安全边界。
- `ctx.jobs` 作业接口：`start(spec)` 需先 `attachController(name)`；`JobSpec={kind,label,owner?,run(job):JobHooks}`，`JobHooks={cancel(reason?),done:Promise<JobOutcome>}`（done 必须 resolve 不能 reject）；`kill(id,caller?,reason?)`、`wait(id,ms)` 按 JobId 操作，`list()` 返回视图（无 kill 方法）。
- **`startRuntime` 的 dispose 顺序（2026-11-14 修竞态）**：先摘事件钩子与各 attach 的观察者 → `await memoryScheduler.dispose()`（abort 后**等在飞的一轮**收口，上限 `DISPOSE_WAIT_MS=5s`）→ 停时钟 → 关 skills/emotion/persona → 关 memory → **最后**关 cost 与 ledger/authority。顺序反了会在真机 `/exit` 打出两行噪声：`memory scheduler run failed: database is not open`、`consolidation cost record failed: statement has been finalized`——那是「正常退出被写成故障」，不是库坏了。`MemoryScheduler.dispose()` 因此返回 `Promise<void>`，调用方必须 await；dispose 之后的残余失败按预期静默。回归：`test/runtime/memory-scheduler.test.ts` SCH9。
- `agent.cancel({kind:'user'})` 同步方法；`agent.whenIdle()` 等回合收敛；回合内错误只经 `throwError()`（`dsh-agent-loop` 0.2.1-rc.2 `lib/index.js:877-886`：先 `emit('agent/error')`（:880）再 `throw`）上报；`kick()`（:887）的 `catch {}` 随后吞掉异常，所以不经 `throwError` 的抛出既无 emit 也无外部迹象（`unhandledRejection` 也不会响）。要拿错误**必须订阅 `agent/error`**，不能依赖异常传播。
- `agent.followup/steer/inject` 的入参必须是 `createUserMessage()` 等 `createMessage` 系列的结果（`dsh-llm` 0.2.1-rc.2 `lib/index.js:37-43` 补 `id`，`:59-64` 补 `role:'user'`）；三者本身不归一化入参（`dsh-agent-loop/lib/index.js:803` 原样 `inbox.splice`，:806/:809/:812 只转 target+wakeup）。传裸 `{content,source}` 缺 `role`/`id` → `serialize()`（`dsh-llm-deepseek/lib/index.js:1590`，由 `request()` :2190 调用）抛 TypeError，被 `generate()` 的 catch 包成 `LlmError(code:'TRANSPORT')`（:2156）——报错码指向传输，实为入参结构不合法。
- 上述行号按 `dsh-agent-loop`/`dsh-llm`/`dsh-llm-deepseek` 0.2.1-rc.2 实测；升级 RC 后行号会漂，以符号名（`throwError`/`kick`/`createUserMessage`/`serialize`/`TRANSPORT`）为准重核。
- credentials `resolve(ref)`：`credentialRef()` 返回品牌字符串（ref 即 'DEEPSEEK_API_KEY'）；适配器取 `hit.value`；DeepSeek 请求头是 `x-api-key`（无 Authorization）。
- llm 消息 `content` 是块数组 `[{type:'text',text}]`；`baseURL` 经 patch `config:{baseURL}` 可指向假端点（请求路径 `/v1/messages`）。

### 记忆的所有者删除与纠正（P0-2a）

`MemoryStore.planForget / forget / correctFact` + `forget-flow.ts` 编排：turn/fact 级联删除（含 vectors/mentions/孤儿实体/sessions 重算 + FTS optimize + wal_checkpoint 物理收口），fact 可纠正（`superseded_by` 可逆）；turn 只能删不能改。入口：`prts memory find/forget/correct` 与 chat 的 `/memory /forget /correct`——全是所有者通道，模型面零工具。设计与边界见 `docs/design-memory-forget.md`；P0-2b 会话日志删除另起 `src/memory/session-purge.ts`（`/forget-session`：按 DSH 写租约判在用、整目录删、进 K4）。

## 外部参考与选型

实现本项目没有的能力、或做技术选型前，先检索 GitHub（repo 看有没有、code 看怎么实现、issue 看坑）与论文（arXiv / Papers with Code，优先选有开源实现的），评估许可证、活性、真实度、契合度、代价，结论必须是「复用 / 适配 / 借鉴设计 / 自建」四选一并写理由。

归档到 `C:\Users\Administrator\Desktop\参考库\<项目名>`，记录来源 URL 与**固定 commit**（不是分支名）；归档目录只读，不当依赖 import。已有 **30 个条目**（2026-11-14 以磁盘枚举为准修正：此前记 11/13 都已失真；其中 14 条只归档未评估，见 `docs/external-reference-research.md` 的补录表），新增前先看有没有重复。

引用外部结论前，必须在本仓用 grep / read_file 核实该断言成立——「README 说支持」不等于「已实现」，「文档没提」不等于「没做」。归档 ≠ 采纳。

完整规则：`docs/external-reference-research.md`。
