# prts-system

## 项目定位（先读这节，再读代码）

**本仓是 PRTS 的受保护核心，不是 PRTS 的全体。**

PRTS 是博士的个人综合智能工作系统：独立进程、自有数据根与界面、模型提供方可替换、核心数据可导出迁移。产品目标是两个人格（PRTS / 普瑞赛斯）加「更像人」的四个方向——**人格与情感、记忆、上下文装配、进化**——以及科研与个人日常工作两类实际工作。定义原文在仓内：

- `docs/reference/PRTS-PROJECT-CHARTER-2026-10-09.md`：产品目标、C01—C12 能力、A01—A12 首版验收、七条产品行为原则。
- `docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md`：§4 受保护核心与插件信任分级、§5 四方向、§7 V1-01—V1-18 第一版范围。

本仓实现的是 §4 护栏层（任务账本 K1、审计 K4、权限入口 K2a、分级停止 K3、启动完整性 K5、运行沙箱 U3、运行时与所有者通道 P1/P2）以及四方向与工程化机制层：`src/memory/`、`src/persona/`、`src/emotion/`、`src/skills/`、`src/exploration/`、`src/proactive/`、`src/reminders/`、`src/cost/`、`src/spill/`、`src/artifacts/`、`src/archive/`、`src/kb/`、`src/devices/`。

**机制存在 ≠ 验收通过**：逐项对照、基线证据与当前活跃挂账见 `docs/TODO.md`。

两条上位约束（摘自原文）：
- **实现现状不缩减产品目标**：既有架构的限制不得自动缩减产品目标，现状只用于估算复用与迁移成本。
- **阶段顺序**：架构需求 → 内核与插件机制 → 记忆/人格/情感/上下文 → 其余模块 → 第一版实现。内核层已按 §4.4 四项决定落地，继续加固不等于推进主线。

技术栈：纯 TypeScript，`node:sqlite` 持久化，只追加哈希链事件 + 可重建投影；运行时以 DSH（`@deepseek-ai/dsh-*`）为底座，Cordis 插件框架由 DSH 维护，不自研。

---

## 命令

```sh
npm install        # 仅 devDependency: typescript / @types/node
npm test           # 分层测试运行器（scripts/run-tests.mjs：Tier 1 并行 + Tier 2 串行 OS/PTY）
npm run test:unit  # 仅跑 Tier 1 并行单元/集成套件
npm run test:os    # 仅跑 Tier 2 串行 OS/PTY/沙箱套件（需避开嵌套 ConPTY）
npm run typecheck  # tsc -p .（strict + erasableSyntaxOnly + noEmit）
```

> Windows 运行提示：本地主力模型 `llama-qwen4-35b`（保留 `llama-sage-q4/q8` 回退）默认监听 `127.0.0.1:18080`；跑全量 `node --test` 时需避开嵌套 ConPTY，建议枚举 `test/**/*.test.ts` 并保持 `--test-concurrency=4`。

---

## 语法约束（Node 原生类型剥离直接运行 .ts）

- 只用可擦除语法：不要 `enum`、`namespace`、参数属性、`import =`、装饰器。
- `tsconfig.json` 已开 `erasableSyntaxOnly`、`allowImportingTsExtensions`、`noEmit`、`strict`、`nodenext`。
- 本地导入一律带 `.ts` 后缀；Node 类型由 `@types/node`（主版本 24）提供。

---

## 固定 actor 通道契约

`verify / ownerAccept / ownerReject / setBudget / stopByOwner / resumeFromStop / chargeUsage / recoverOnStartup`
的 actor 由库内固定，属于所有者/系统通道。面向模型的工具适配层必须把传入 actor 固定为
`{ kind: 'model', sessionId }`，且不得暴露上述方法；库层 `MODEL_OPS`（`src/ledger/ledger.ts`）对越界 op 抛 `FORBIDDEN`。

---

## 核心红线与不变量

1. **守卫是唯一强制点（K2a）**：`Authority.guard(call)` 同步、返回理由串即拒绝，每次直查 SQLite；`pre-execute` 瀑布不可作为安全防线。覆盖 `fs.read:` / `fs.write:` / `fs.delete:` / `net:`；`pwsh` 命令体内部写删归 OS 沙箱（U3 / K2b）。
2. **输入域校验 ≠ 授权判定**：`Authority.guard` 不校验未登记工具的文件路径参数。任何新增带文件路径参数的工具，必须在工具内部自建路径域收敛（`isWithin(realpathBestEffort(...))` 包含工作区且排除 `protectedRoots` / `dataRoot`），并在文件头注释写明。
3. **模型永不绑定，只建 `draft`**：`MODEL_OPS` 已移除 `bindSession`；会话绑定唯一入口是 owner 通道（`/task`、`/task-approve`、`/task-bind`）。`toolNames` 必须汇入所有模型可见的 `prts_*` 工具（当前 45 个，由 `test/runtime/tool-surface.test.ts` 守卫）。
   - `prts_fanout` 与 `prts_subtask` / `prts_explore_start` 均属深度恒为 1 的主会话限定编排工具（`PRIMARY_ONLY_TOOLS`）。
4. **控制管道认证与凭证安全**：真实运行时在派生任何子进程前调用 `connectControl` 并从 env 读即删 `PRTS_CONTROL_*`；API key 仅存于内存 `credentials` 服务。所有者管道仅接受 `stop` / `status`。
5. **账本与审计是事实来源**：事件表只追加且复用 `src/chain/` 原语；状态表只能由 `fold.ts` 在同事务内更新。`startupCheck` 返回 `read-only` 时不得调用 `initCoreDb`，`startRuntime` 必须直接拒绝启动。
6. **长任务探索与后台红线（Stage E0–E3）**：
   - **深度恒为 1**：探索分支 / 后台作业绝不可再调 `prts_subtask` 或 `prts_explore_start`；子会话不继承持久 Grant 或全局 Grant。
   - **污点单调传染**：黑板 / KB 的 `external` 污点写入即锁定，读取/注入会话自动打污点。
   - **父任务预算不可穿透**：通过 `resolveTaskIdForSession` 归集全部子分支用量，触顶即全组熔断。
   - **挂起态不提前吊销**：`blocked` / `interrupted` 销毁活句柄但不调 `releaseSession`，支持 `bg.resume` 原地续跑；`interrupted` 重启后不静默重放非幂等动作。
   - **负结果留存与隐私隔离**：落败/证伪分支保留作对照诊断；`privacyTier = 'private'` 永不进离线自动诊断池。
7. **`dispose()` 严格顺序**：先摘钩子与观察者 → `await memoryScheduler.dispose()` → 停时钟/探索/后台 → 关 `skills` / `emotion` / `persona` / `exploration` → 关 `memory` → **最后**关 `cost` 与 `ledger` / `authority`（先关库再销毁 `ctx`）。

---

## 工作方式

- 先写失败测试，再实现；测试使用 `os.tmpdir()` 下独立临时目录，结束清理。
- 符号名与 `grep` 才是权威锚点，文档中的行号仅作历史快照参考。
- 会话收尾遵循 `.agents/skills/prts-session-closeout/SKILL.md`（基线验证、同步 `README.md` / `docs/TODO.md`、写本地 handoff 至 `docs/handoffs/`、环境清场、代码与文档分提交）。

---

## 专题工程指南（按需查阅）

为防止规则文档过长被截断，详细接线事实、实测踩坑与验收判据拆分在以下专题文档，动相关模块前请按需读取：

| 专题 / 文档 | 适用场景 |
| --- | --- |
| [`docs/guides/sandbox-and-owner-channel.md`](docs/guides/sandbox-and-owner-channel.md) | 动 `src/sandbox/`、ACL、PowerShell 调用、`terminal-server`、E10 命名管道或双通道协议前必读 |
| [`docs/guides/wiring-and-runtime.md`](docs/guides/wiring-and-runtime.md) | 动 `src/runtime/`、`task-tools`、费用/探活/压缩预算、本地模型、模块耦合、K6 或 `src/exploration/` 接线前必读 |
| [`docs/README.md`](docs/README.md) | 仓内全部设计稿、内存/检索评测、故障复盘与验收文档总索引 |
| [`docs/TODO.md`](docs/TODO.md) | 初版 18 项实现/验收对照表与当前活跃待办（历史闭环已归档至 `docs/archive/todo-closed-2026-11.md`） |
| [`docs/external-reference-research.md`](docs/external-reference-research.md) | 引入新能力或做技术选型时必读：检索 `C:\Users\Administrator\Desktop\参考库\`（固定 commit、归档 ≠ 采纳、代码核实优先） |
