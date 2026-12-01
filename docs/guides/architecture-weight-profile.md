# PRTS 整体架构“重量”分布与维护基线

> **用途**：为后续重构、减重、容量规划与模块治理提供可复测的实证基线。
> **采集日期**：2026-11-30（代码基线 `prts-system` `main @ 12b5e53`、`prts-desktop` 跟踪源码、本机 `C:\prts-data` 实测）。
> **维护纪律**：本文件记录的是快照事实，不是静态承诺；动大型重构或新增顶层子系统前，用文末 §5 命令重采样对照。

---

## 1. 核心源码重量分布（`prts-system/src/`：256 文件 / 65,468 LOC）

| 架构层 | 包含模块（LOC） | 文件数 | 代码行数 | 占比 | 结构定位 |
| --- | --- | ---: | ---: | ---: | --- |
| **1. 运行时编排与入口层** | `runtime`(21,352) + `cli`(5,852) | 102 | **27,204** | **41.6%** | **最重层**：启动接线、协议、调度、工具适配、注入链、本地 SSE 兼容 |
| **2. 记忆与知识存储层** | `memory`(11,505) + `kb`(1,000) + `spill`(968) + `archive`(730) | 49 | **14,203** | **21.7%** | 第二支柱；`memory` 单模块占全仓 17.6% |
| **3. 探索、RSI 进化与评测层** | `exploration`(4,495) + `bench`(3,722) + `skills`(2,568) + `evolve`(1,135) | 25 | **11,920** | **18.2%** | 近期增速最快；计入 `runtime/` 侧 RSI/后台/子任务后广义约 **23%** |
| **4. L0 受保护内核与护栏层** | `ledger`(1,892) + `sandbox`(1,300) + `authority`(1,200) + `cost`(832) + `audit`(775) + `supervisor`(562) + `integrity`(207) + `core`(143) + `stop`(135) + `chain`(92) | 49 | **7,138** | **10.9%** | **小内核、硬护栏**：安全边界与事实账本高度浓缩 |
| **5. 人格、情感、主动性与产物** | `artifacts`(1,404) + `proactive`(1,258) + `persona`(1,004) + `emotion`(662) + `devices`(415) + `reminders`(260) | 31 | **5,003** | **7.6%** | 最轻业务层，机制完备且体量克制 |

### `src/runtime/` 内部权重 Top 15（集中度监控重点）

| 文件 | LOC | 职责 |
| --- | ---: | --- |
| `start.ts` | 1,146 | 主运行时装配入口（Session AA 已从 2,242 拆降 48.9%） |
| `task-tools.ts` | 885 | 面向模型的账本/任务工具适配层 |
| `background-actors.ts` | 787 | 耐用后台作业执行器 |
| `owner-mutate.ts` | 598 | 桌面端/所有者写操作路由 |
| `memory-scheduler.ts` | 582 | 巩固/摘要/嵌入后台调度 |
| `episode-recorder.ts` | 543 | RSI 黑匣子与终态收敛 |
| `owner-protocol.ts` | 530 | 所有者管道协议契约（与 `prts-desktop` 跨仓守卫） |
| `wake-clock.ts` | 524 | 定时唤醒与提醒时钟 |
| `terminal-server.ts` | 509 | 所有者命名管道服务端 |
| `memory-inject.ts` | 506 | 记忆召回与 Tier 3 注入 |
| `subtask.ts` | 497 | 受限子任务派生与回收 |
| `assembly.ts` | 473 | Tier 1 冻结 + Tier 3 链级裁剪与合并配额 |
| `rsi-diagnosis.ts` | 471 | 离线诊断、基准导入、代谢清扫与影响审计 |
| `anthropic-sse-compat.ts` | 411 | 本地模型 Anthropic SSE / 思考预算适配 |
| `gpu-mutex.ts` | 390 | 本机单卡 GPU 前后台容量锁 |

---

## 2. 工程外围与双仓体量

| 区域 | 文件数 | LOC | 维护说明 |
| --- | ---: | ---: | --- |
| `prts-system/src/` | 256 | **65,468** | 核心源码 |
| `prts-system/test/` | 342 | **58,391** | 测试 : 源码 ≈ **0.89 : 1**（332 测试文件 / 1,721 用例） |
| `prts-system/scripts/` | 53 | **14,399** | 离线冻结验收、基准与探针脚本 |
| `prts-desktop/`（手写跟踪源码） | 31 | **~9,131** | 原生 Electron 壳 + 工作台（另含 1 个 4,978 LOC 的打包主题资产 `rhinelab`；总跟踪 32 文件 / 14,109 LOC） |

---

## 3. 运行期数据与上下文开销分布

### 磁盘存储（`C:\prts-data`，12 个 SQLite 库，合计 ~9.4 MB）

| 归类 | 库文件 | 大小 | 占比 |
| --- | --- | ---: | ---: |
| 记忆与知识主库 | `memory.sqlite` (7.0 MB) + `kb.sqlite` (1.4 MB) | **8.4 MB** | **~89.8%** |
| 核心账本与审计 | `core.sqlite` | 548 KB | ~5.8% |
| 其余 9 个状态/资产库 | `skills` / `exploration` / `persona` / `cost` / `emotion` / `proactive` / `episodes` / `meta-assets` / `reminders`（单个均 ≤ 100 KB） | ~456 KB | ~4.4% |

### 上下文（Token）与本机算力边界

- **Tier 0 固定底座（2026-12-01 动态裁剪后实测）**：全部 43 个 `prts_*` 工具（由 `test/runtime/tool-surface.test.ts` 守卫）保持全局注册，通过 DSH 原生 `tools.register(def, { when })`（`src/runtime/tool-profile.ts`，`PRTS_TOOL_PROFILE=full` 可回退）按粗粒度会话态暴露：
  - **Chat 档**（无绑定任务）：可见 **23** 个 `prts_*`（含 DSH 9 工具共 32 个），`prts_*` Schema 字符 **`20,338 → 9,675`（-52.4%，~4,838 tok）**，总工具 Schema **`26,112 → 15,449`（-40.8%）**；
  - **Task 档**（已绑定任务、无探索单）：可见 **35** 个 `prts_*`（隐藏 8 个探索中后段工具），`prts_*` Schema 字符 **`20,338 → 15,682`（-22.9%，~7,841 tok）**；
  - **Exploration 档**（存在探索单/探索分支）：可见全部 **43** 个 `prts_*`，经描述精简后为 **19,709** 字符（-3.1%）。
- **Tier 3 瞬态尾块（2026-12-01 协同合包后实测）**：11 条注入链经 `ephemeral-tail` + `ephemeral-coalesce.ts`（`PRTS_EPHEMERAL_COALESCE=off` 可回退）在送入 LLM 前合包为 **1 条统一 `[系统态势]` 尾块**并剥离重复免责句（五链并发实测 `5 → 1` 条气泡、`1,037 → 588` 字符，**-43.3%**）；同时经 `step-coordination.ts` 打通主记忆↔主动回忆双向去重与绑定任务三链去重，并保持 `skill + meta-asset` 合并硬顶 800 tokens（`advisoryMaxTokens`）。
- **本机单卡多路并发物理上限（RTX 5080 16 GB / `llama-sage-q4`）**：
  - 显存硬边界：双后台槽位 + 父会话短时三路重叠已达 `13,788 / 16,303 MiB`，且 `sm_120` 禁用 Q8 KV 量化、Windows 2s TDR 线要求保守批大小 `-b 512 -ub 256`、禁裸传 `-np 1`（保 `kv_unified='true'`）。
  - 软护栏：`LocalGpuMutex` 默认 `PRTS_GPU_BACKGROUND_SLOTS=1`（硬上限 `2`）、`PolicyBundle.exploration.localMaxConcurrent` 默认 `1`（L0 上限 `2`）。
  - 实测拐点：2026-11-28 双槽位受控探针已证实资源准入无阻塞，但单卡带宽分摊导致 5/6 scout 撞 60s 超时；本机不建议盲目扩大并发槽位，多路探索优先走云端 API 或后续异构小模型 Scout。

---

## 4. 后期维护与减重优先级建议

1. **守住小内核（不膨胀 `L0` 10.9%）**：新增业务逻辑尽量放外围模块，不往 `ledger`/`authority`/`sandbox`/`core` 塞策略或 UI 逻辑。
2. **控住 `src/runtime/`（当前 32.6%）**：继续沿用 `src/runtime/boot/` 与 `src/evolve/` 的拆法，避免任何新功能重新把 `start.ts` 推回 1,500+ LOC，并保持 `test/architecture/module-boundaries.test.ts`（`AB1`–`AB4`）红线不退化。
3. **Tier 0 工具面与 Tier 3 瞬态尾块已完成首轮减重（2026-12-01）**：已落地 `tool-profile.ts`（Chat 档 -52.4% `prts_*` Schema）与 `ephemeral-coalesce.ts` + `step-coordination.ts`（5 链并发 -43.3% 字符、`5 → 1` 气泡）；后续如需进一步降本，可评估将 DSH 内置工具按场景收窄。
4. **关注 `memory.sqlite` 增长**：它占 75% 磁盘体量，长期使用后重点关注 `mem_turns`/向量索引的定期归档与冗余清理，其余 9 个轻量库短期无需操心。

---

## 5. 可复现的重采样命令（PowerShell）

```powershell
# 1) prts-system/src 按顶层模块统计
$sysSrc = Get-ChildItem 'c:\prts-system\src' -Recurse -File -Include *.ts,*.mjs,*.js
$sysSrc | Group-Object {
  $p = $_.FullName.Substring('c:\prts-system\src\'.Length).Split('\')
  if ($p.Length -gt 1) { $p[0] } else { '(root)' }
} | ForEach-Object {
  [PSCustomObject]@{ Module = $_.Name; Files = $_.Count; LOC = [int](($_.Group | ForEach-Object { (Get-Content $_.FullName).Count } | Measure-Object -Sum).Sum) }
} | Sort-Object LOC -Descending | Format-Table -AutoSize

# 2) prts-desktop 跟踪源码统计（排除 node_modules）
git -C 'c:\prts-desktop' ls-files '*.js' '*.cjs' '*.mjs' '*.ts' '*.html' '*.css' |
  Where-Object { $_ -notmatch 'node_modules' } |
  ForEach-Object { $p = Join-Path 'c:\prts-desktop' $_; if (Test-Path $p) { [PSCustomObject]@{ File = $_; LOC = (Get-Content $p).Count } } } |
  Sort-Object LOC -Descending | Format-Table -AutoSize

# 3) C:\prts-data SQLite 体积分布
Get-ChildItem 'C:\prts-data' -File -Filter '*.sqlite' |
  Select-Object Name, @{N='KB';E={[math]::Round($_.Length/1KB,1)}} |
  Sort-Object KB -Descending | Format-Table -AutoSize
```
