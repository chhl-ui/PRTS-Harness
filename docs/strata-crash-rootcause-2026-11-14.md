# Strata 六次 0x116 归因综合分析（2026-11-14）

> 范围：本机 Strata（qwen3.8-flash-next-iq3_xxs，RTX 5080 16 GB，Windows 11 26200，驱动 621.24）在 PRTS 长跑下的六次蓝屏。
> 口径：**已核实**附来源；**推算**写依据；**未知**单列。不作「已修好」的结论。

## 一、结论

六次蓝屏是同一条链：**GPU 在执行 prefill 时停止推进 → 显示驱动看门狗判定超时（LiveKernelEvent 117 / 141）→ TDR 恢复失败（`0xc000009a` STATUS_INSUFFICIENT_RESOURCES）→ bugcheck `0x116`**。

- 引擎日志里的 `reading the prompt` 停滞是**症状**，不是原因；GPU 卡住之后引擎自然读不动。
- 进程级干预无效：第六次在停滞 5.1s 时 kill 掉 `strata.exe`，42 秒后仍蓝屏。TDR 一旦发起，杀进程不能撤销。
- 资源不足不是充分条件：后三次崩前可观测的 commit 最低 14.31 GiB、显存最低 1,248 MiB、RSS 40.6–47.5 GB，无单调恶化；第六次崩前 47 秒还有 20.85 GiB commit、1,354 MiB 显存。
- 本机 GPU 有**长期**看门狗历史：2026-08-21 起至少 49 个 `WATCHDOG-*.dmp`（绝大多数 P1=141 VIDEO_ENGINE_TIMEOUT_DETECTED），2026-08-25 还有一次 `0x119`（VIDEO_SCHEDULER_INTERNAL_ERROR，dump `082526-8515-01`）。这说明 GPU/驱动栈本身不稳定，Strata 的重 prefill 只是把它推到不可恢复。

原因层面的最终定位仍缺一份东西：`C:\WINDOWS\LiveKernelReports\WATCHDOG\*.dmp` 的栈（当前会话无权限读取，见 §五）。

## 二、已核实（附来源）

| # | 事实 | 来源 |
|---|---|---|
| 1 | 六次 0x116 同签名：`0x116 (…, nvlddmkm 地址, 0xffffffffc000009a, 0x4)` | 系统日志 BugCheck 1001：13:24:55 / 13:42:26 / 14:02:24 / 18:38:54 / 19:33:16 / 19:43:49；minidump `111426-11703-01`、`-11171-01`、`-11609-01`、`-12421-01`、`-12453-01`、`-11390-01` |
| 2 | 每次 0x116 前都有 LiveKernelEvent 117（VIDEO_TDR_TIMEOUT_DETECTED）与 WATCHDOG dump | WER 报告：`WATCHDOG-20261114-1341/1358/1932/1943.dmp`（今天至少 4 个 117）；13:23 那个是 P1=141 |
| 3 | 本机 2026-08-21 起至少 49 个 WATCHDOG dump，绝大多数 P1=141（VIDEO_ENGINE_TIMEOUT_DETECTED） | WER 报告队列里的 dump 名：`WATCHDOG-20260821-0053` … `WATCHDOG-20261107-1556`；2026-11-02 有 7 个、11-05 有 10 个 |
| 4 | 2026-08-25 有一次 0x119 蓝屏（VIDEO_SCHEDULER_INTERNAL_ERROR） | WER：`Minidump\082526-8515-01.dmp`，`P1: 119 P2: 2 P3: c000000d` |
| 5 | 崩点都在 prefill：`reading the prompt` 同一值重复 10–40 秒后蓝屏 | 第三次 46,616/66,838；第四次 151,462/156,969；第五次 153,112/217,151；第六次 90,611/96,118 |
| 6 | 第六次崩前可观测资源正常 | `samples.jsonl` 19:43:02：commit 20.85 GiB、显存 1,354 MiB、RSS 44.9 GB |
| 7 | kill 不能阻止蓝屏 | `kill.json` 19:43:06.755（停滞 5.1s）→ kill `strata.exe` → 19:43:49 蓝屏；`postmortem.json`、`verdict.json` 均未写出 |
| 8 | 系统在 TDR 发起后失去响应能力 | 19:43:05 的采样 WMI 调用失败（`psError`），比 kill 早 1.7s；killer 的收尾快照也没返回 |
| 9 | 已排除的单一原因 | 换驱动 621.14→621.24、`--vram-reserve-mib 1344`、窗口 8000/131072/262144、32 GB 页文件——都仍崩 |
| 10 | 崩溃与压缩/轮数无关 | 第六次第 3 次请求、96k、无压缩；第五次 1 次压缩、217k；第四次 3 次压缩、157k |

## 三、因果链（推算，证据最一致的解释）

```
prefill 大段读入（GPU 执行）
  → GPU 引擎停止推进（10s 级无进度）
  → 显示驱动看门狗判定超时：LiveKernelEvent 117（WATCHDOG dump）
  → TDR 恢复：驱动尝试重置 GPU 引擎
  → 恢复失败：0xc000009a（STATUS_INSUFFICIENT_RESOURCES）
  → bugcheck 0x116 VIDEO_TDR_FAILURE（20–42s 后）
  → 引擎进程在此期间被挂住，reading the prompt 停在同一值
```

**为什么 kill 无效**：0x116 是驱动恢复路径的失败，不是引擎进程继续犯错。TDR 发起后，即便进程被杀，GPU 引擎的复位/资源回收已在驱动内部进行，失败即 bugcheck。

**为什么「资源见底」不是充分条件**：第五、六次的最后健康采样都有 20 GiB 级 commit 与 1.3 GiB 级显存；第六次崩前 47 秒才刚采到正常值。资源可能参与（见 H2），但不能解释「为什么是 96k、为什么有时 217k 反而过」。

## 四、剩余假设（按支持度排序，均未证实）

### H1 驱动/内核在 prefill 路径上挂死（最像）
- 支持：全部崩在 prefill；117 是 GPU 引擎超时；`logits became non-finite` 说明同一批 kernel 出现过数值异常（r2 中它自愈）；本机 141 历史从 8 月起。
- 反对：无 dump 栈，无法指到具体 kernel；成功的 259k 冷预填说明同样的 kernel 多数时候没事。

### H2 prefill 峰值显存不足，连带恢复失败
- 支持：`0xc000009a` 是资源状态；崩前显存 1.25–1.38 GiB，贴着引擎自定的 1024 MiB 下限；expert cache 8.24 GiB + KV 流式本身吃满 16 GB。
- 反对：259k 冷预填在 1,302 MiB 下通过；96k 崩点不是显存最低点；`--vram-reserve-mib 1344` 已抬高余量仍崩。

### H3 显卡/供电/硬件层面的不稳定
- 支持：141 事件从 8 月起、跨多个驱动版本；8 月还有一次 0x119；两次 621.x 都崩。
- 反对：短探测（8 轮、128K 试用）全过；没有直接硬件证据（温度/功耗/PCIe 错误未采）。

### H4 多显示适配器/虚拟显示干扰
- 支持：本机同时有 ToDesk Virtual Display Adapter、AMD 核显、NVIDIA 5080；显示引擎超时（141）常与显示栈相关。
- 反对：今天只有 2 条 nvlddmkm 153；116 的故障地址在 nvlddmkm，与 ToDesk/AMD 无直接关联证据。

## 五、判别实验（按信息量/代价排序）

1. **读 WATCHDOG dump 的栈（最高信息量，需管理员）**：`C:\WINDOWS\LiveKernelReports\WATCHDOG\WATCHDOG-20261114-1943.dmp` 等当前会话读不到（Access denied）。在有提权的会话里复制出来，用 WinDbg `!analyze -v` + `lmvm nvlddmkm` + `!devstack` 看挂住的是哪个引擎、哪个调用栈。**这一步能把 H1/H2/H3 分开。**
2. **禁用 ToDesk 虚拟显示适配器**（可逆、零成本），跑一次短压测，看 141/117 是否还出现。验证 H4。
3. **功耗上限压到 80–85%** 再跑同一形态；若不再崩，指向 H3（供电/瞬态）。
4. **驱动回退到 5xx 分支**（621.14/621.24 都崩）；需先确认回退后可复现原问题，否则只是换环境。
5. **换一台机器/另一张卡**跑同一 Strata 构建；能过则软件侧无辜，崩则引擎/驱动组合有问题。

## 六、处置建议

- **本机停止 262144 长跑实验**；V1-08 长档走 DeepSeek 官方 API；262144 档记「未验收」。
- 128K 工作窗口保留，但本机 GPU 有同签名风险（历史崩过 8000/131072，本次 96k 无压缩也崩）——长会话不在本机跑。
- 不再做「进程级看门狗救机器」的实验：第六次已证伪；看门狗只用于「尽早停实验」，不用于「避免蓝屏」。
- 归因的下一步不是再跑，而是 §五 第 1 条（dump 栈）；那是唯一能把「驱动/内核挂死」与「显存不足」分开的证据。

## 七、未知（不放进结论）

- WATCHDOG dump 里挂住的具体引擎与调用栈（未读，需提权）。
- 49 个 141 dump 分别属于哪个适配器（NVIDIA / AMD / ToDesk），未逐个核对。
- `logits became non-finite` 与 TDR 是否同源（r2 自愈后仍崩，不能划等号）。
- GPU 温度/功耗/PCIe 错误在崩前的曲线（未采集）。
- 0x119（8 月）与本次 0x116 是否同一硬件问题（时间跨度大，证据不足）。
