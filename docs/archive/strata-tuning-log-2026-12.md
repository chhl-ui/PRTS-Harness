# Strata 512K (Qwen4-35B-A3B) 本机调优与 A/B 实测归档（2026-12-05）

> 本文件自 `docs/TODO.md` §0 拆出归档，保留 2026-12-05 全量实测数字与淘汰项结论，避免活跃待办清单过长。

## 固化配置
- 配置文件：`C:\local-llm\strata-qwen4-512k.json`（**512K** + `--kv q4_0` + `--kv-resident 32768` + `--vram-reserve-mib 1024` + `--ple-io direct`，日志 `C:\local-llm\logs\strata-qwen4-512k.engine.log`）
- 启动方式：`strata serve --profile C:\local-llm\strata-qwen4-512k.json`（`strata runtime start` 起的实例会随 shell 退出而停）；旧 `strata-qwen4-256k.json` 保留作回退。
- 固化验证（15:38–15:42）：498,492 tok 冷预填 151.9 s（3276.5 t/s）、decode 153.4 t/s、针命中，KV 常驻 RAM 2.81 GiB、显存空闲 1109 MiB、PLE direct 178,784 rows/s；短提示 decode 198.4 t/s。

## 引擎硬规则与窗口阶梯（引擎 `shapes/q4_lite 0.1.74` + `packs/qwen4-35b-a3b-ud-q4_k_xl`）
- **速度**：同一组 4 条固定提示词（1 热身 + 4 计量，`max_tokens=1024`）decode 均值 **207.38 t/s**（服务端自报 194.4–225.9，草稿接受 72–81%），对照同脚本 `llama-qwen4-35b`（DFlash2 `n_max 2`）**71.85 t/s**（接受 32–43%）→ **2.89×**；对仓内 `78.47 t/s` 基线为 2.64×。
- **窗口阶梯**：`--max-context` 262144 / 524288 / 1048576 都能起并跑满，实测冷预填 **257,405 tok / 67.3 s**、**517,090 tok / 157.5 s**（505K 复跑两次一致）、**1,028,068 tok / 390.8 s**（复跑两次一致）；1M 档物理内存仅余 4.3–4.7 GB、显存 ~520–600 MiB（低于引擎 1024 MiB 告警线），只适合一次性验证。
- **引擎硬规则**：为答案强制留 1024 token，超窗直接 400、**从不截断**（128K 窗口提示上限约 130,048 tok）。

## 逐项 A/B 与淘汰记录
- **KV 量化（`--kv q4_0` 净赢）**：128K 档 decode 170.9→**178.5 t/s**、KV 常驻 RAM 1.29→**0.70 GiB**；512K 档 155.8→**160.0 t/s**、5.16→**2.81 GiB**（−45.5%）；代价是预填 −2.1%～−6.5%，针仍命中。`--spec 4 --lookup-chain 2` 无收益（−4.1%），且 `--spec-min-p` 会被 Auto drafter 策略按回 0.5（args 层压不过，需改 `qwen4_mtp_*` 或走 `--set`）。`--kv-resident 65536` 在 128K 窗口无可测收益。
- **补充 A/B（14:00–14:26，128K + `--kv q4_0`）**：`--vram-reserve-mib 1024` 短提示 decode 215.5 t/s（512 基线 213.2/215.5）、126K prefill −1.5%/decode +0.6%，显存空闲 **601→1115 MiB**（越过引擎 1024 MiB 告警线）→ 已固化 1024；`--mtp-q4 proj` 短提示 +2.3%（220.2/218.2）但 126K decode 无稳定收益（181.1/176.6 vs 179.0/179.4）且接受率 67.7% vs 69.4%，不固化；`--mtp-hnorm stream` 126K decode 170.9（−4.6%），淘汰；`k8v4`/`fp8` 无优势/无收益。
- **DFlash2（Qwen4）暂不可用**：已用 `tools/dflash2_pack.py` 将 `RadixArk/Qwen4-35B-A3B-Dflash2` 打成 bf16 与 `q4_0-selq4` pack；引擎 0.1.74 报 `the pack's shape is not the Flash-Next drafter this engine was written for`，加 `--draft-tap block-input` 仍被拒并静默退回 MTP（Qwen4 几何 2048/16/2 vs Flash-Next 2560/32/8）→ 等上游支持。
- **256K 定向 A/B（14:38–14:45）**：`--kv-grow` 126K decode +1.9% 但短提示 −0.9%，不固化；`--pool-workers 8` 短提示 −3.4%/长上下文 −2.4%，`--pcie-frac 0.5` 短提示 −4.1%，均变差，维持 auto。官方 `strata tune` 不适用（枚举前缀 + `--hold` 传字面量 `None` 报错）。
- **并发实测（14:57–15:03，4 条短提示 × 512 tok，`--batch N`）**：256K `--batch 2` 聚合 178.9 t/s（单请求 91.1、p95 TTFT 180 ms）、`--batch 4` 210.0（53.5、369 ms，每 slot 1.41 GiB pinned 告警）；128K `--batch 4` **222.9**（56.9、360 ms、无告警），加 `--batch-mtp` 218.2 → 日常单用户不启用，仅多客户端批处理用 128K + `--batch 4`。
- **PLE（n-gram 表）驻留实测（15:09–15:14）**：`--ple-io direct` 相对 `ram`，引擎 Working Set **35.11→24.46 GB（省 10.65 GB）**、系统可用 RAM 17.95→28.77 GB；短提示 decode 199.8→202.4、126K prefill 3975→3973、126K decode 181.5→186.2，针 100%；PLE direct 173,126 rows/s → 已固化 `--ple-io direct`。
- **KV q4_0 vs int8 质量对照（256K & 512K，greedy）**：256K 客观题 6/6 vs 6/6、126K 三针 3/3 vs 3/3；512K（498K 文档）三针 3/3、客观题 6/6、摘要语义一致、冷预填 −2.1%、短提示 decode +2.1%、KV RAM −45.5% → 512K 下 `q4_0` 无可测质量损失。
- **Loop（`--loop on`）实测（15:52–16:06，512K，T=2、coda=universal）**：非思考 20 题 16/20 vs 16/20；思考 10 题 10/10 vs 10/10，reasoning 字符 −25%、completion tokens −20.5%，但总耗时 **+76%**（5.1→9.0 s）、短提示 decode −27%（203.7→147.9 t/s）、MTP 被顶掉 → 不开启，adapter 保留备查。
