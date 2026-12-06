# 沙箱（U3 / K2b）与所有者通道（P2 / E10）工程指南

> 本文档从根目录 `AGENTS.md` 拆出，集中保留实测踩坑、边界约束与回归锚点。符号名与 `grep` 为权威，行号随提交漂移时以源码为准。

---

## 一、AppContainer 沙箱（U3 读隔离层，`src/sandbox/`）

- **它解决什么**：模型 shell 能读 `<数据根>/secrets/deepseek.key`。四条传统路径与「专用账号 + CreateProcessAsUser」都已实测证伪（`docs/u3-key-read-isolation.md`），AppContainer 是唯一在**未提权**上下文中可用的读隔离机制。
- **与 K2b 的分工**：`dsh-sandbox-windows-acl` 管**写**（WRITE_RESTRICTED token，restricting SID 只参与写检查）；`src/sandbox/appcontainer.ts` 是**读**侧的另一条通道。两者不是替代关系，不要拿一个去解释另一个的行为。
- **local 后端在 `C:\` 下 workspace 的 shell 故障根因是 WRITE_OWNER**（实测 2026-11-02，三轮 E2E ACL 实验）：`dsh-sandbox-windows-acl` 的 `grantWrite` 对 workspace 根做 `SetNamedSecurityInfoW(securityInfo=20=DACL|LABEL)`，目录必须被调用者所有**且授予 WRITE_OWNER**。UAC 未提权下 `C:\` 自建目录只有继承 ACL（`Authenticated Users:(M)`），没有显式 WO，于是 Win32 5。**修法已实现**：`src/sandbox/workspace-acl.ts` 的 `ensureWorkspaceWriteOwner` 启动时给当前用户 SID 授 `(OI)(CI)(WO)`（实测仅 WO 即可），local 现在在 `C:\` 浅层 workspace 上可用。WO 授权失败只降级为 shell 不可用（warn 给出管理员命令），不阻断启动；`.git` 保护失败则拒绝启动。
- **两个后端的位置要求不同**：appcontainer 要浅层（`C:\prts-workspace`，否则祖先链 traverse 失败，见 `confine.ts` 的 `workspaceTraversalRisk`）；local 在 WO 自动授权后对浅层 `C:\` 路径也可用（深层路径未实测，仍不推荐）。
- **`.git` 对 shell 只读**（`workspace-acl.ts`，与 K2a `readOnlySubpaths` 共用 `DEFAULT_READ_ONLY_SUBPATHS`）：K2a 只挡 `fs.write`/`fs.delete`，pwsh 不受管，shell 层另有机制。
  - **local**：`.git` 上对能力 SID（`workspaceWriteSid(realpathSync.native(ws))`，`S-1-4-…`）加显式 DENY `DE,WDAC,WO,WD,AD,WEA,DC,WA`——必须与 DSH `canonicalPath` 同源用 `realpathSync.native`（JS 版 `realpathSync` 保留传入拼写如小写盘符，SID 算错会让 DENY 落在错误 SID 上而保护静默失效）。
  - **appcontainer**：容器包 SID **忽略 DENY_ACCESS ACE**（allow-only 模型），只能 `icacls .git /inheritance:d` → `/remove:g *CSID /T` → `/grant *CSID:(OI)(CI)(RX) /T`。
  - 两个坑：能力 SID 用 icacls / `FileSystemAccessRule(string)` 映射不了（IdentityNotMapped/1332），DENY 要走 `SecurityIdentifier` 对象 + `Set-Acl`；**每次 ACL 写入必须读回验证**（`Set-Acl` 对部分对象会报 SeSecurityPrivilege 假成功）。
  - 边界：只护根下 `.git`（启动后才 `git init` 的不受护直到下次启动；worktree `.git` 文件按文件分支处理；嵌套仓库不覆盖；appcontainer 修法断开 `.git` DACL 继承）。
- **模型在容器里跑 node / git 的授权机制**（实测 2026-11-01）：
  - 访问检查发生在**发起方**上下文：宿主直接 `CreateProcess` 能跑 `node.exe` / `git`，但容器内 pwsh 受限于 read-path 列表。写探针必须让容器内 pwsh 去执行目标程序。
  - **修法（已验证）**：用管理员权限运行 `scripts/grant-sandbox-read.ps1`（未提权时只打印 SID 与待执行命令，不改动）对 Node/Git 路径做 AppContainer SID 读授权。授权后 appcontainer 内 `node` 与 `git` 均可正常跑。
- **横向对比**：见 `docs/harness-sandbox-comparison.md`（Codex / NanoClaw / pi / goose / DSH / PRTS）。PRTS 与 NanoClaw 同走「白名单而非黑名单」路线。
- **依赖 koffi**（`^3.3.6`）：原生模块，install 时有预编译下载脚本——新机器 `npm ci` 若被 `allow-scripts` 拦下，`require('koffi')` 会失败。这是部署约束，不是代码缺陷。
- **Win32 与 PowerShell 实现要点（踩过的坑，别重踩）**：
  - `DWORD_PTR`（`UpdateProcThreadAttribute` 的 attr 参数）是 64 位，传 Number 会被 koffi 拒，必须 `BigInt`；`lpReturnSize` 可传 `NULL`。
  - `CreateProcessW` 的 `lpCommandLine` 必须可写缓冲区（UTF-16LE `Buffer`），传 `string` 会落到只读内存。
  - 模块加载时自检 `STARTUPINFOEX=112 / STARTUPINFO=104 / SECURITY_CAPABILITIES=24`，对不上直接抛。`cb` 错了会得到 `87 (ERROR_INVALID_PARAMETER)`，权限类是 `5` / `740`。
  - **PowerShell 7 迁移与 `PSModulePath` 剥离**：`909d268` 已通过 `src/sandbox/pwsh-bin.ts` 将 Windows PowerShell 5.1 调用迁移至 PowerShell 7（`pwsh.exe`，找不到时回落）。若调用 Windows PowerShell 5.1（`powershell.exe`），从 pwsh 7 启动时继承 `PSModulePath` 会导致 `Get-Acl` 命中 PS7 模块并静默输出空壳（`CouldNotAutoloadMatchingModule` 仍以 0 退出）；`workspace-acl.ts` 的 `realExec` 统一走导出的 `aclChildEnv()`（合并后再 `delete PSModulePath`），回归 `test/sandbox/workspace-acl.test.ts` T11/T12。
  - 任何 Win32 失败都抛，不降级成不受限运行。
- **第一版边界（写死的，不要当成 bug 去"修"）**：
  - **stdio 合并捕获**：stdout 与 stderr 走**同一个**管道，避免 64KB 缓冲双向死锁；`wait()` 返回合并文本 `{ exitCode, output }`。不要为了区分 stderr 改回双管道，除非同时实现异步并发读。
  - **读必须先于等**：`wait()` 里先 `drainPipe` 再 `WaitForSingleObject`；父进程写端必须在 `CreateProcessW` 之后立刻关闭，否则读端等不到 EOF。
  - 授权走 `icacls` 子进程而非手写 `SetNamedSecurityInfo`。
  - **接线形态**：`src/sandbox/provider.ts` 的 `AppContainerSandboxProvider`（继承 `SandboxProvider`）在 `PRTS_SANDBOX_BACKEND=appcontainer` 时顶替 `ctx.sandbox`，DSH shell 经由 `src/sandbox/runner.ts`（`node runner.ts --profile <名称> --workspace <路径> [--mode <read-only|workspace-write>] -- <命令> [参数...]`）执行；自身失败用 sysexits（64/70），绝不返回 0。默认 `local` 时走 `dsh-sandbox-local`。
- **两条硬约束**：
  1. **spawn 必须显式设 `cwd` 到已授权的工作区**（否则 `pwsh` 直接报「当前目录无效」）。
  2. **workspace 必须在祖先链可 traverse 的浅层路径下**（`C:\prts-workspace` 可用，`%TEMP%` 深层目录不可用）。
- **`denialSignatures` 只能留空**：AppContainer 下越界错误文本是系统本地化的（中文为「拒绝访问。」/「对路径 … 的访问被拒绝。」），沙箱是否生效靠退出码与 ACL 本身，不靠文本嗅探。
- **容器生命周期**：空工作区 `create` ~9.8ms、`spawn+wait` ~6.5ms、`dispose` ~7.3ms；但 `icacls (OI)(CI)` 是递归的，授权前先检查是否已有该 SID，避免大树重复全扫。
- **沙箱三档切换 `/sandbox <view|edit|full>`**（`runSandbox`，owner 通道）：
  - 映射 `read-only` / `workspace-write` / `danger-full-access`，写 `sandbox/mode` 会话事件（per-session、随日志重建）。切换先 kill 活 PTY 再 append（上游 `sandboxModeFence` 在有活终端时拒收 mode 事件）。
  - `read-only`：runner `--mode read-only` 对 workspace 只授 `(OI)(CI)(RX)`；fs 侧由 `start.ts` 的 `tools.guard` 补齐拒绝 `fs.write:` / `fs.delete:`（`dsh-fs-local` 不消费 `sandboxPolicy`），`tools/pre-execute` 同步跳过审批。
  - `danger-full-access`：shell 绕过 confine，但 fs 仍走 K2a Authority 审批层。
- **嵌套 ConPTY 非 PTY 管道回退（`PRTS_PWSH_MODE`，`src/runtime/pwsh-pipe-fallback.ts`）**：
  - 在 IDE / CI 等外层已有 ConPTY 的 Windows 终端中，`dsh-tool-pwsh-persistent` 起内层 ConPTY 会报 `Error: PTY shell exited during startup`。
  - `PRTS_PWSH_MODE` 支持 `auto`（默认，命中该启动报错自动透明降级）、`pipe`（直接走管道跳过 ConPTY）、`pty`（严格禁用回退）。
  - **沙箱等价与 fail-closed 红线**：`read-only` / `workspace-write` 下管道回退**强制**经 `ctx.sandbox.confine(argv, policy, signal)` 包装执行（与 ConPTY 路径共用 AppContainer U3 读隔离与 local WRITE_RESTRICTED / `.git` 只读 ACL）；`sandbox` 缺失或 `confine` 抛错直接返回错误，绝不降级成无沙箱直跑。仅 `danger-full-access` 绕过 `confine`。边界：管道模式不支持需要真实 TTY 的交互程序（如 `vim`/`less`）。

---

## 二、所有者通道（P2）：管道、双通道输出、断开语义、E10

- **`ChatDeps` 只在 `src/cli/owner-chat-deps.ts` 组装一次**（2026-11-14 收口）：本地 `chat-main.ts` 与远端 `chat-serve.ts` 都调 `buildOwnerChatDeps`。传 `term` = 远端形态（`onAssistantDelta`、`approvalChannel`、`onTurnEnd` 接管道）；不传 = 本地 REPL（保留本地 `[y/N]` 交互审批，**别给本地塞假通道**）。`out` 与 `onIdle` 显式传入，本地不传 `sessionId`（每次启动新会话）。回归：`test/cli/owner-chat-deps.test.ts` + `terminal-pipe.test.ts` ⑥b / ⑫c。
- **端点**：随机管道名 `\\.\pipe\prts-term-<32 hex>`，服务端**先 listen 成功**再把名字**原子**发布到 `<数据根>/terminal.endpoint`（写 `.tmp` → rename）；退出顺序相反。随机名只消除抢注窗口，**不是安全边界**（沙箱可读数据根，读到名字就能连）。
- **安全边界只有 E10 那一道**：Low 完整性进程发起命名管道连接一律 `EPERM`（实测比「禁止向上写」更强：**Low 连 Low 也不行**）。防线来自 Windows 完整性控制默认行为。
- **E10 的验收判据是 `npm run verify:e10` 的 exit 0**，不是 `npm test` 全绿。四臂缺一不可：A 普通连得上、B 沙箱被挡且 `EPERM`、B' 沙箱连不存在管道得 `ENOENT`、C' 普通进程能连沙箱管道（环境不具备时脚本 exit 2，**2 不是通过**）。
- **双通道输出**：模型文本走 `event{kind:'delta'}`（`deps.onAssistantDelta`），宿主回显走 `event{kind:'host'}`（`deps.out`）。`chat.ts` 里这两条路径**互斥**，禁止双写。
- **状态机由 `approvalChannel` 驱动，不靠文本推断**：`requestApproval()` 进入 awaiting 并记 `pendingCallId`；应答 `callId` 必须逐字相等，否则 `stale-approval` 且不结算；审批期内 prompt 回错**不入队**。
- **单客户端**：`runChat` 是单会话长循环，后来者收 `busy` 并断开。这是会话语义，不是性能限制。
- **断开语义**：未结算审批按 `false` 结算（fail-closed），送 EOF。**不中断飞行中的回合**，衡量「是否停止接新活」的指标是**新回合起始数**，不是模型调用次数。
- **中止当前回合用 `abort` / `/abort`（P2b）**：`/cancel` 是账本 `ledger.cancel`。协议请求 `{ type: 'abort' }` 或 `/abort` 走 `terminal-server` 旁路：先按 `false` 结算待决审批，再经 `ChatDeps.onAbortRegister` 调活跃会话 `agent.cancel({ kind: 'user' })`，不入队。回归：`test/runtime/terminal-abort.test.ts` AB1—AB3。
- **`type:'tool'` 推送（M3）**：`attachToolFeed(ctx, term)` 把 `tools/execute` → `phase:'call'`、`tools/result` → `phase:'result'` 翻译成推送，纯观测、绝不否决（execute 臂必须调 `next()`）。`chat-serve` 与 `terminal-pipe` rig 都要挂它；桌面端（`C:\prts-desktop`）靠它渲染活动流水。
