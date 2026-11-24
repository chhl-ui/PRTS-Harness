# Strata 六次 0x116 归因综合分析（2026-11-14）

> 范围：本机 Strata（qwen3.8-flash-next-iq3_xxs，RTX 5080 16 GB，Windows 11 26200，驱动 621.24）在 PRTS 长跑下的六次蓝屏。
> 口径：**已核实**附来源；**推算**写依据；**未知**单列。不作「已修好」的结论。

## 一、结论

六次蓝屏是同一条链：**GPU 在执行 prefill 时停止推进 → 显示驱动看门狗判定超时（LiveKernelEvent 117 / 141）→ TDR 恢复失败（`0xc000009a` STATUS_INSUFFICIENT_RESOURCES）→ bugcheck `0x116`**。

- 引擎日志里的 `reading the prompt` 停滞是**症状**，不是原因；GPU 卡住之后引擎自然读不动。
- 进程级干预无效：第六次在停滞 5.1s 时 kill 掉 `strata.exe`，但 **TDR 在约 2.4s 时就已由 dxgkrnl 判定**（WATCHDOG dump 19:43:03.4），kill（19:43:06.755）落在 TDR 之后；0x116 于 19:43:23.8 发生（kill 后约 17 秒），19:43:49 重启。TDR 一旦发起，杀进程不能撤销。
- **0x116 的直接原因是复位失败**：栈为 `dxgkrnl!TdrBugcheckOnTimeout` ← `dxgkrnl!ADAPTER_RENDER::Reset` ← `dxgkrnl!DXGADAPTER::Reset` ← `dxgkrnl!TdrResetFromTimeout`，复位入口在 nvlddmkm（+0x1992de0）——不是「引擎慢」本身，而是「驱动复位没把 GPU 救回来」。
- 资源不足不是充分条件：后三次崩前可观测的 commit 最低 14.31 GiB、显存最低 1,248 MiB、RSS 40.6–47.5 GB，无单调恶化；第六次崩前 47 秒还有 20.85 GiB commit、1,354 MiB 显存。
- 本机 GPU 有**长期**看门狗历史：2026-08-21 起至少 49 个 `WATCHDOG-*.dmp`（绝大多数 P1=141 VIDEO_ENGINE_TIMEOUT_DETECTED），2026-08-25 还有一次 `0x119`（VIDEO_SCHEDULER_INTERNAL_ERROR，dump `082526-8515-01`）。这说明 GPU/驱动栈本身不稳定，Strata 的重 prefill 只是把它推到不可恢复。

原因层面的定位已推进到栈：WATCHDOG dump 已提权复制并用 cdb 分析（2026-11-14 20:2x），117 的负责模块是 **nvlddmkm**，栈是 dxgmms2 的硬件进度检查 → 报告硬件挂起 → TDR 恢复；0x116 的 Arg2 也在 nvlddmkm。NVIDIA 无公开符号，驱动内具体函数（+0x1992a30 / +0x1992de0）解析不了；dxgkrnl 符号未下载，挂住的引擎类型与所属进程仍未知。

## 二、已核实（附来源）

| # | 事实 | 来源 |
|---|---|---|
| 1 | 六次 0x116 同签名：`0x116 (…, nvlddmkm 地址, 0xffffffffc000009a, 0x4)` | 系统日志 BugCheck 1001：13:24:55 / 13:42:26 / 14:02:24 / 18:38:54 / 19:33:16 / 19:43:49；minidump `111426-11703-01`、`-11171-01`、`-11609-01`、`-12421-01`、`-12453-01`、`-11390-01` |
| 2 | 每次 0x116 前都有 LiveKernelEvent 117（VIDEO_TDR_TIMEOUT_DETECTED）与 WATCHDOG dump | WER 报告：`WATCHDOG-20261114-1341/1358/1932/1943.dmp`（今天至少 4 个 117）；13:23 那个是 P1=141 |
| 3 | 本机 2026-08-21 起至少 49 个 WATCHDOG dump，绝大多数 P1=141（VIDEO_ENGINE_TIMEOUT_DETECTED） | WER 报告队列里的 dump 名：`WATCHDOG-20260821-0053` … `WATCHDOG-20261107-1556`；2026-11-02 有 7 个、11-05 有 10 个 |
| 4 | 2026-08-25 有一次 0x119 蓝屏（VIDEO_SCHEDULER_INTERNAL_ERROR） | WER：`Minidump\082526-8515-01.dmp`，`P1: 119 P2: 2 P3: c000000d` |
| 5 | 崩点都在 prefill：`reading the prompt` 同一值重复 10–40 秒后蓝屏 | 第三次 46,616/66,838；第四次 151,462/156,969；第五次 153,112/217,151；第六次 90,611/96,118 |
| 6 | 第六次崩前可观测资源正常 | `samples.jsonl` 19:43:02：commit 20.85 GiB、显存 1,354 MiB、RSS 44.9 GB |
| 7 | kill 落在 TDR 之后，不能阻止 bugcheck | `kill.json` 19:43:06.755（停滞 5.1s）→ kill `strata.exe`；TDR 的 WATCHDOG dump 早在 19:43:03.4 已生成；0x116 于 19:43:23.8 发生（kill 后约 17s），19:43:49 重启 |
| 8 | 系统在 TDR 发起后失去响应能力 | 19:43:05 的采样 WMI 调用失败（`psError`），比 kill 早 1.7s；killer 的收尾快照也没返回 |
| 9 | 已排除的单一原因 | 换驱动 621.14→621.24、`--vram-reserve-mib 1344`、窗口 8000/131072/262144、32 GB 页文件——都仍崩 |
| 10 | 崩溃与压缩/轮数无关 | 第六次第 3 次请求、96k、无压缩；第五次 1 次压缩、217k；第四次 3 次压缩、157k |
| 11 | 117/116 的栈（cdb 分析，2026-11-14 20:2x） | 117（`WATCHDOG-20261114-1943.dmp`）：`dxgmms2!VidSchiCheckHwProgress` → `VidSchiReportHwHang` → `dxgkrnl!TdrIsRecoveryRequired` → `TdrCollectDbgInfoStage1`，`FAILURE_BUCKET_ID=LKD_0x117_IMAGE_nvlddmkm.sys`，Arg2 在 nvlddmkm（+0x1992a30）；116（`111426-11390-01.dmp`）：`dxgkrnl!TdrBugcheckOnTimeout+0x101` ← `ADAPTER_RENDER::Reset+0x12d` ← `DXGADAPTER::Reset+0x58a` ← `TdrResetFromTimeout`，SYMBOL_NAME nvlddmkm+1992de0，`FAILURE_BUCKET_ID=0x116_IMAGE_nvlddmkm.sys`。NVIDIA 无公开符号，驱动内函数未解析 |

## 三、因果链（推算，证据最一致的解释）

```
prefill 大段读入（GPU 执行）
  → GPU 引擎停止推进（约 2.4s 后 dxgkrnl 判定超时）
  → dxgmms2!VidSchiCheckHwProgress → VidSchiReportHwHang → dxgkrnl!TdrIsRecoveryRequired
  → 生成 WATCHDOG dump（LiveKernelEvent 117，负责模块 nvlddmkm）
  → TDR 恢复：dxgkrnl!ADAPTER_RENDER::Reset → nvlddmkm 复位处理（+0x1992de0）失败（约 20s）
  → 恢复失败：0xc000009a（STATUS_INSUFFICIENT_RESOURCES）
  → bugcheck 0x116 VIDEO_TDR_FAILURE（19:43:23.8）
  → 引擎进程在此期间被挂住，reading the prompt 停在同一值
```

**dump 时间线**：117 dump 19:43:03.4 → killer kill 19:43:06.755 → 116 dump 19:43:23.8 → 重启 19:43:49。kill 比 117 晚 3.4 秒、比 116 早 17 秒——任何 5s 级的日志看门狗都必然落在 TDR 之后。

**为什么 kill 无效**：0x116 是驱动恢复路径的失败，不是引擎进程继续犯错。TDR 发起后，即便进程被杀，GPU 引擎的复位/资源回收已在驱动内部进行，失败即 bugcheck。

**为什么「资源见底」不是充分条件**：第五、六次的最后健康采样都有 20 GiB 级 commit 与 1.3 GiB 级显存；第六次崩前 47 秒才刚采到正常值。资源可能参与（见 H2），但不能解释「为什么是 96k、为什么有时 217k 反而过」。

## 四、剩余假设（按支持度排序，均未证实）

### H1 驱动/内核在 prefill 路径上挂死（已被 dump 栈支持）
- 支持：全部崩在 prefill；117 的栈就是 dxgmms2 判硬件挂起、负责模块 nvlddmkm；0x116 的栈显示 `ADAPTER_RENDER::Reset` 进 nvlddmkm 后失败；本机 141 历史从 8 月起。
- 反对/未知：NVIDIA 无公开符号，指不到 nvlddmkm 内具体函数；无法区分「驱动 bug」与「内核执行超时/死锁」；成功的 259k 冷预填说明同样的 kernel 多数时候没事。

### H2 prefill 峰值显存不足，连带恢复失败
- 支持：`0xc000009a` 是资源状态；崩前显存 1.25–1.38 GiB，贴着引擎自定的 1024 MiB 下限；expert cache 8.24 GiB + KV 流式本身吃满 16 GB。
- 反对：259k 冷预填在 1,302 MiB 下通过；96k 崩点不是显存最低点；`--vram-reserve-mib 1344` 已抬高余量仍崩；**dump 栈显示的是「引擎没进展」的判定，不是分配失败路径，0xc000009a 出现在恢复阶段**。

### H3 显卡/供电/硬件层面的不稳定
- 支持：141 事件从 8 月起、跨多个驱动版本；8 月还有一次 0x119；两次 621.x 都崩；**复位失败本身更像 GPU 固件/硬件或驱动复位路径的问题**，不是显存分配。
- 反对：短探测（8 轮、128K 试用）全过；没有直接硬件证据（温度/功耗/PCIe 错误未采）。

### H4 多显示适配器/虚拟显示干扰
- 支持：本机同时有 ToDesk Virtual Display Adapter、AMD 核显、NVIDIA 5080；显示引擎超时（141）常与显示栈相关。**ToDesk 5.2.3.0 已于 2026-11-14 20:12 全量卸载，虚拟显示适配器消失**；本变量已从环境里移除。
- 反对：今天只有 2 条 nvlddmkm 153；116 的故障地址在 nvlddmkm，与 ToDesk/AMD 无直接关联证据。

### H5 压缩机制（风险放大器，不是必要条件）
- 支持：压缩会把历史重写成新前缀，下一次请求变成**整段冷预填**。r2 的引擎日志给了一条完整链路：压缩摘要（726 token）→ 紧接着 `reading the prompt: 5,656 of 126,839` 冷读 → 读到 126,834 时 `logits became non-finite`，引擎丢缓存从头重读（64s）后自愈。262144 下压缩阈值约 183.5k，压缩越频繁，这种大段冷预填与数值不稳定窗口越多。
- 反对：**第六次没有发生压缩**（第 3 次请求、96k、带缓存前缀的增量预填）仍然崩；无压缩的 8 轮探针里 259k 冷预填也成功；第四次崩点请求是带缓存前缀的增量（135,078/156,969）。
- 结论：压缩是暴露量的放大器，不是触发必要条件。关掉压缩不能保证不崩，且在 262144 下关压缩跑不到崩点（第 8 轮左右撞满窗口）。不建议为「关压缩」再跑一次。

## 五、判别实验（按信息量/代价排序）

1. ~~**读 WATCHDOG dump 的栈**~~ **已做（2026-11-14 20:2x）**：提权复制 4 个 WATCHDOG dump + 5 个 minidump 到 `C:\prts-ops\dumps\`，用 Windows SDK 的 cdb `!analyze -v` 分析；结果见 §二 第 11 行。**符号路线也已试到尽头（20:3x）**：配 WinHTTP 代理后 dxgkrnl 公共符号下载成功，但 `dxgkrnl!_TDR_RECOVERY_CONTEXT` 是私有类型、公共 PDB 里没有；该结构地址在 dump 里也不可读（`db` 全是 `?`，内存未捕获）。**引擎类型/进程从这些 dump 拿不到**；nvlddmkm 内函数同样无公开符号。
2. ~~**禁用 ToDesk 虚拟显示适配器**（可逆、零成本）~~ **已做（2026-11-14 20:12）**：ToDesk 5.2.3.0 全量卸载（进程/服务/驱动包/虚拟显示适配器/注册表/开机项/计划任务全清，ProgramData 残留提权删除）。后续观察日常使用中 141/117 是否再现。
3. **功耗上限压到 80–85%** 再跑同一形态；若不再崩，指向 H3（供电/瞬态）。
4. **驱动回退到 5xx 分支**（621.14/621.24 都崩）；需先确认回退后可复现原问题，否则只是换环境。
5. **换一台机器/另一张卡**跑同一 Strata 构建；能过则软件侧无辜，崩则引擎/驱动组合有问题。

## 六、处置建议

- **本机停止 262144 长跑实验**；V1-08 长档走 DeepSeek 官方 API；262144 档记「未验收」。
- 128K 工作窗口保留，但本机 GPU 有同签名风险（历史崩过 8000/131072，本次 96k 无压缩也崩）——长会话不在本机跑。
- 不再做「进程级看门狗救机器」的实验：第六次已证伪；看门狗只用于「尽早停实验」，不用于「避免蓝屏」。
- 归因已到驱动栈（§二 第 11 行），dump/符号路线已到尽头；下一步只剩 §五 的功耗上限/换机测试（或厂商分析），不是再跑长跑。

## 七、未知（不放进结论）

- 复位失败是驱动 bug 还是 GPU 固件/硬件问题：没有 NVIDIA 符号与厂商数据，无法判定。
- 挂住的具体 GPU 引擎（3D/Compute/拷贝）与所属进程：117/116 的栈已读；dxgkrnl 符号已下载，但公共 PDB 无 `_TDR_RECOVERY_CONTEXT` 私有类型，且该地址在 dump 里不可读——**这两个字段从现有 dump 无法获得**。nvlddmkm 内函数（+0x1992a30 / +0x1992de0）无公开符号。
- 49 个 141 dump 分别属于哪个适配器（NVIDIA / AMD），未逐个核对。
- `logits became non-finite` 与 TDR 是否同源（r2 自愈后仍崩，不能划等号）。
- GPU 温度/功耗/PCIe 错误在崩前的曲线（未采集）。
- 0x119（8 月）与本次 0x116 是否同一硬件问题（时间跨度大，证据不足）。

## 八、2026-11-24 23:48 第七次 0x116 补录（llama.cpp b12626，ToDesk 已卸载，4K 短 prompt）

> 口径同前：区分**已核实（附来源）**、**新增证伪**、**当前缓解与边界**，不作「已修好」结论。

### 已核实（附来源）

| # | 事实 | 来源 |
|---|---|---|
| 1 | 触发逐位同签名的第 7 次 `0x116`：`BugcheckCode=278`（`0x116`）、`Param1=0xffffb20fe184e010`、`Param2=0xfffff803c76c2de0`（与 11-14 `nvlddmkm+0x1992de0` 同页偏移 `0xde0`）、`Param3=0xffffffffc000009a`（`STATUS_INSUFFICIENT_RESOURCES`）、`Param4=0x4` | 系统日志 `Kernel-Power Id=41`（`EventRecordID=37692`，`2026-11-24 23:49:27` / `2026-11-24T15:49:27.5497171Z`）XML；本次 `C:\Windows\Minidump` 未落新 `.dmp`（crashdump 未刷出），由 Event 41 XML 与 WER 完整记录 |
| 2 | 崩前 40 秒内发生 `LiveKernelEvent 117`（`VIDEO_TDR_TIMEOUT_DETECTED`）并写入 WATCHDOG dump | 应用程序日志 WER `EventID=1001`（报告 ID `7abb0108-d835-49e3-8c95-19195ae7f6b7`）：`C:\WINDOWS\LiveKernelReports\WATCHDOG\WATCHDOG-20261124-2348.dmp`（同日早些时候另有 `WATCHDOG-20261124-0035.dmp`） |
| 3 | 引擎卡点在连续 ~4K token prefill + cache 驱逐：`task 11492`（4,158 tokens）`prompt eval = 2148.94 ms`、`task 11546`（4,036 tokens）`prompt eval = 2026.75 ms`，紧随其后 `14.44.515.721` 在 `task 11629` 驱逐 `343.822 MiB` prompt cache 时卡死 | `C:\local-llm\logs\prts-llama-auto.log`（`llama-server b12626`，`Sage-A1.5-Q4`，当时参数 `-b 2048 -ub 512`，运行 `npm run verify:a02 -- --backend local` 批测） |
| 4 | 环境变量与内核参数状态：NVIDIA 驱动仍为 `621.24`（`32.0.16.2124`，RTX 5080 16 GB，360W 上限），`HKLM\SYSTEM\CurrentControlSet\Control\GraphicsDrivers` 下 `TdrDelay`/`TdrDdiDelay` 未设（默认 2s / 5s），`HwSchMode=1`，`C:\pagefile.sys=32768 MB`；ToDesk 已于 11-14 卸载、不在场 | 2026-11-25 00:1x 注册表 / `nvidia-smi` / 事件日志核查 |
| 5 | 次日 `00:00:14` 的另一次 `Kernel-Power 41`（`EventRecordID=37981`）`BugcheckCode=0`，属独立异常断电，不计入 `0x116` | 系统日志 `Kernel-Power Id=41` XML（`2026-11-24T16:00:14.4753158Z`） |

### 新增证伪的单一归因

1. **非 Strata 引擎专属缺陷**：推理引擎已由 `Strata` 全面替换为 `llama.cpp b12626`（`Sage-A1.5-Q4`），仍复现逐位一致的 `LiveKernelEvent 117 → nvlddmkm+...de0 复位失败 (0xc000009a) → 0x116`。
2. **非 96k–217k 超长上下文专属**：本次全过程仅 ~4.1K 短 prompt 连续批跑，同样踩中 2s WDDM TDR 边缘并复位失败。
3. **非 H4 ToDesk 虚拟显示适配器导致**：ToDesk 5.2.3.0 及虚拟显示适配器已于 2026-11-14 20:12 全量卸载，环境清零后仍复现。

### 当前缓解措施与边界（未证根治）

- **基准批测默认移出本机 GPU**：`scripts/verify-kb-a02-50.mjs`（`npm run verify:a02`）默认后端改为 `deepseek`（实测 49/50 PASS、0 GPU 负载），`--backend local` 仅保留显式触发。
- **桌面自启批大小调保守**：`c:\prts-desktop\local-llm.cjs` 将 `llama-server` 默认参数由 `-b 2048 -ub 512` 调保守为 `-b 512 -ub 256`（支持 `PRTS_LLAMA_BATCH` / `PRTS_LLAMA_UBATCH` 覆盖，仍保持不传裸 `-np 1` 以保留 `kv_unified='true'`）。该改动仅缩短单次 CUDA 提交耗时以远离 2s TDR 线，**不能证明解决 `nvlddmkm` 复位失败 `0xc000009a`**。
- **剩余判别实验（同 §五）**：仍需本机管理员权验证 80% 功耗上限（`nvidia-smi -pl 288`）或 DDU 回退驱动至 WHQL 57x/58x 分支，方能区分 `621.24` 驱动复位缺陷与 RTX 5080 硬件/供电瞬态。

## 九、2026-11-25 01:03–01:38 PCIe 5.0 × ITX Riser 链路定位与 Gen4 压测核验

> 口径同前：并入 `C:\prts-ops`（11-15 / 11-21）已跑过的受控实测与今日硬件遥测对照，区分**已核实（附来源）**与**尚未覆盖边界**，不超越实测边界做外推。

### 补充并入的既有实测（11-15 / 11-21，来源 `C:\prts-ops`）

| # | 事实 | 来源 |
|---|---|---|
| 1 | 纯光栅 `FurMark 2.3 GL @4K`（~360W）在 RMA 原卡维修返厂前后 **5/5 次于 6–13 分钟内必发 `nvlddmkm 153`**：RMA 前 2/2（~9 min / ~6 min，可恢复 TDR），RMA 原卡维修返厂后 `621.24` 下 3/3（~7 / ~9 / ~13 min） | `C:\prts-ops\gputest\FURMARK-TDR-REPRO.md` |
| 2 | 驱动降级至 7 月 Game Ready `610.88`（11-21）未根治：FurMark 4K ~360W 在 ~40 min 双 `153` 后系统硬重启，Strata 262144 在 ~35 min 随机 prefill（30,275）硬重启（耗时拉长 2–3× 仍挂）；同期间 MPO 关（`OverlayTestMode=5`）、HAGS 关（`HwSchMode=1`）仍挂 | `C:\prts-ops\gputest\FURMARK-TDR-REPRO.md`、`C:\prts-ops\repro-116w-step3\` |
| 3 | 系统 `nvlddmkm` 自 `2026-08-26` 起累计 524 条报错（AMD 核显 `amdkmdag` 0 条），且 **RMA 前（`11-15 01:54:50`）与 RMA 后（`11-24 00:35:25`）** 的 `nvlddmkm Id=14` 打出逐字一致的 8 组 32 位故障字（`32575b7c 0002aa50 00000000 2067c21c 206acf50 206ad66e 206bbb5c 206d4316`）→ `UCodeReset` → `PF FLR`（`0x1`） | 系统日志 `nvlddmkm`（Id=13/14/153） |

### 本轮新发现与 Gen4 + ASPM Off 对照实测（2026-11-25）

| # | 事实 | 来源 |
|---|---|---|
| 1 | 物理拓扑确认：Mini-ITX 主板 `Gigabyte X870I AORUS PRO ICE`（BIOS `FA9`，`2026-05-21`）+ `Ryzen 7 9800X3D` + `RTX 5080`（`SUBSYS_209510DE`，VBIOS `98.03.3b.00.01`，`Min Power Limit=300.00 W` / `Default=360.00 W`）**经 ITX PCIe Riser 延长线连接** | 本机 WMI/PnP + 用户确认 |
| 2 | Gen 5 + ASPM=`0x1` 下开机零 GPU 负载即产生大量 PCIe 重传：`00:32` 测得 **`Replays Since Reset = 338`**，`01:03` 重启后测得 **`215`**（`Host Max=5`，空载在 `Gen 1 ↔ Gen 5` 间切换） | `nvidia-smi -q` |
| 3 | BIOS 锁定 **`PCIe Gen 4 ×16`**（`Host Max=4`、`DEVPKEY_PciDevice_CurrentLinkSpeed=4`、`Link Width=16x`）后重启，空载 `Replays Since Reset` 立即降为 **`0`**；随后执行 `powercfg /setacvalueindex SCHEME_CURRENT SUB_PCIEXPRESS ASPM 0` 与 `/setactive SCHEME_CURRENT` 关掉交流 ASPM（`0x00000000`），`Current/Device Current` 稳定锁定在 `4` | `nvidia-smi -q` + `powercfg /q`（`01:13–01:15`） |
| 4 | `Gen4 + ASPM Off` 下按与 `run6` 同口径跑 **20 分钟 `FurMark 2.3 GL @4K`（`--max-time 1200`）全过**：连续运行 **`1212s`（`procExitCode=0`）**，峰值功耗 **`362.71W` / 均值 `357.03W`**，峰值温度 `71.1°C`，`HW Thermal Slowdown = 0 us`、`HW Power Braking = 0 us`，**`Replays Since Reset` 全程 `0 → 0`（`delta=0`）**，期间 `nvlddmkm` / `WHEA` / `20261125` 新 `WATCHDOG` 全为 **`0`**（仅 `01:15:56` WER 例行补报 11-14~11-24 历史队列） | `C:\prts-ops\gputest\furmark-gen4_1-telemetry.log`、`C:\prts-ops\gputest\furmark-gen4_1.out` |
| 5 | `Gen4 + ASPM Off` 下按与昨晚 23:48 同款本地 CUDA 批测重跑 **Charter A02 满额 50 题**（`llama-sage-q4` / `llama-server b12626`、新版默认 `-b 512 -ub 256`、`01:43:18–01:48:52`，约 5 分 30 秒）：4K prefill 拆批耗时 ~5.27–5.87s（722–730 tok/s，单次批稳居 2s TDR 线内）且多次 prompt cache 驱逐（含 `282.046 MiB`）平稳通过；**模型证据支持 50/50（100.0%）、定位 40/40、诱导拒答 10/10、虚构引用 0（`verdict=PASS`）**，赛后 **`Replays Since Reset` `0 → 0`**、`nvlddmkm`/`WHEA`/新 `WATCHDOG` 全 **`0`**、`HW Thermal/Power Braking = 0 us` | `C:\prts-benchmark\kb-a02-50-2026-11-24\verify-result-local-gen4.json`、`C:\local-llm\logs\prts-llama-auto.log` |

### 结论更新与剩余边界

1. **物理层主因基本实锤**：过去 3 个月跨引擎、跨驱动版本（`610.88` / `621.14` / `621.24`）及 RMA 返厂前后反复复现的 `nvlddmkm 153 / UCodeReset / PF FLR / 0x116`，直接物理诱因为 **RTX 5080 在 PCIe 5.0 下经 ITX Riser 延长线运行时的链路信号完整性失稳**（开机空载即触发数百次重传，满载丢包失联触发 TDR → `PF FLR` 复位失败）。仅改 `BIOS Gen4 + ASPM Off` 即让此前 5/5 必在 6–13 分钟挂死的 360W 4K FurMark 完整稳过 20 分钟且重传归 `0`，同时 **排除** 了 850W 电源 360W 带载不足与卡体在 360W 下的热/供电崩溃。
2. **双路径复验全部闭环**：在 `BIOS Gen4 + ASPM Off`（叠合 `local-llm.cjs` 保守批大小 `-b 512 -ub 256`）下，**360W 光栅满载（20 分钟）与本地主力 `llama-sage-q4` 50 题 CUDA 连续批跑（5 分 30 秒）均已以 `Replays=0`、驱动报错 `0` 实测通过**。
3. **长期配置约束与未覆边界**：本机保持 `BIOS PCIe Gen4` + `Windows PCIe ASPM=0`（除非日后显卡直插主板或更换认证短距 Gen 5 Riser）；已退役的 `Strata` 未再复跑，131K–262K 极长本地窗口仍未额外重跑（`verify:a02` 与超长 V1-08 仍推荐默认走 DeepSeek API，或按需再开本地长跑）。
