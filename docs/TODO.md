# PRTS 待办清单

> 详细判据与恢复命令见 `docs/PENDING-2026-11-05.md`；下一阶段探索拓扑计划见 `C:\Users\Administrator\Desktop\设计和计划\PRTS-PLAN-10-EXPLORATION-TOPOLOGY-2026-11-23.md`。最后更新：2026-11-26（Non-Parametric RSI Stage 0–3 全部落地，模型后训练 L5 按博士决定冻结；L2 `PolicyBundle` 候选 `ast-a9ff9088` 经 Gen 4 门禁晋升 `canary`；Charter `A01` 60 题三池一次性终审 PASS：总分 54/60=90.0%、科研 26/30=86.7%、日常 28/30=93.3%、Pool C 18/20=90.0%；全量 312 文件 1610 用例 0 失败、`npm run typecheck` 0 错误）

## 0. 初版范围变更

- **V1-11 语音移出初版**（2026-11-05 决定）：`src/` 里零音频代码（`tts|speech|audio|voice` 无一命中），
  判据「按键说话往返 / 播报可打断 / 打断不等于取消任务」没有实现基础。改为**后续作为插件单独做**。
  理由：语音是可选能力，不该拖住核心；它同时是 V1-01「可选功能插件化」的第一个真实用例。
- **本地生成（Strata）已解封**（2026-11-12 根因定位 + 绕行实测通过）：`prts_memory_summarize` 需要本地生成端点（默认
  `127.0.0.1:8080`）。本机 Strata 跑 `qwen3.8-flash-next-iq3_xxs`（40 GiB 权重）。
  **根因**（ctypes 附加调试器实测，非推测）：`cublasLt64_13.dll+0x1ea98e9` 的 host 代码在
  `cublasLtTSSMatmulAlgoGetHeuristic`（cublasGemmEx 内部启发式评分）里执行 `vbroadcastss zmm`（EVEX）。
  NVIDIA 的 dispatch 只查 CPUID（本机 AVX512F=1）没查 XGETBV——本机 Windows 对 AMD 不开 ZMM XCR0
  （XCR0=7，bit5-7 全 0），EVEX 指令全机 #UD → 引擎退出码 `0xC000001D`。上游 issue #5604 同签名。
  **修法（实测）**：起服务前设 `CUBLASLT_DISABLE_CPU_INSTRUCTIONS_MASK=1`——bit0 关掉那段 host ISA
  路径（纯 ctypes 探针与真实 serve 双验证：191/860/92-token prompt 全部正常出结果；曾固化进
  `Desktop\Strata-FlashNext.bat`）。`0xFF`/`-1` 亦可，`0xE0` 不够。
  **永久修复（已做，2026-11-12 验证）**：根子的根子是 **BCD `{current}` 上有一条
  `xsaveremovefeature = 0xFFFFFFFFFFFFFFF8`**——把 XCR0 除 bit0-2 外全剥掉（疑似 Windows 崩溃恢复自动写入
  或调优残留）。`bcdedit /deletevalue {current} xsaveremovefeature` + 重启后 `XCR0=0xe7`、EVEX 实测可执行
  （`C:\local-llm\check-xstate.py`），裸跑无 env 的 serve 191-token prompt 正常出结果。**注意：本机这版
  Windows (26200) 内核不读社区流传的 `EnabledXStateFeatures` 注册表值**（写了无效，ntoskrnl 里无此字符串；
  BCD `xsaveaddfeature0-7`/`xsavepolicy`/`xsaveremovefeature`/`xsavedisable` 才是真实机制，
  `xsaveaddfeature0-2=5,6,7` 已作为冗余保险留在 BCD）。
  **已排除的修法**：换 3 版 cublasLt（Ollama/KVMem 同款 bug）、`STRATA_MMQ_KQ=0`、`STRATA_WMMA_GEMM`
  /`STRATA_PF_GEMM`/`STRATA_DENSE_MMQ`/`STRATA_BF16_TC`（均为 HIP-only 或不改启发式）、`--prefill 64/32`。
  **决定（更新）**：本地生成恢复可用，Strata 继续当默认底座；上游报 issue #5604 附崩点证据待提。
- **整机冻结根因与辅助模型兼并（2026-11-12 夜）**：22:24:56「Virtual Memory Minimum Too Low」弹窗后
  系统无响应硬重启（Kernel-Power 41）。根因：Strata（~44GB RSS）+ Ollama `q38-gsq-iq3s`（~12–15GB，
  巩固调度器空闲时拉起做事实抽取，全核 CPU）同时驻留 → 62GB 物理内存击穿、93.6GB 提交上限顶穿。
  **不是第一次**：同一弹窗 11-05/11-06 也出现过。**注意**：llama.cpp 系（Ollama 的 `llama-server.exe`
  `ggml-cpu-zen4.dll`）19:47 也崩过一次 `0xC000001D`——在 BCD 修复之前，与 cublasLt 同一 XCR0 根因。
  **兼并决定（博士批准）**：事实抽取改走 Strata 不复拉第二个模型——
  - `start.ts`：新增 `PRTS_CONSOLIDATE_BACKEND=openai`（默认 `ollama` 不变），openai 后端用
    `OpenAIGenerator`（默认 `http://127.0.0.1:8080/v1`，`PRTS_CONSOLIDATE_BASE` 可覆盖），
    探活打 `${base}/models`（`createOllamaProbe` 加了 `path` 参数）。
  - `generate.ts`：`OpenAIGenerator` 发 `chat_template_kwargs:{enable_thinking:false}`——
    llama.cpp 系实测支持；不关时事实抽取 prompt 会把 token 全烧在 `reasoning_content`，
    服务端 predict 上限截断后 `content:null` 整条作废（与 OllamaGenerator 的 `think:false` 同一原因）。
  - 三处 `deepseek-chat` 硬编码改随 `PRTS_LLM_MODEL`：`start.ts`（prts_subtask）、`start.ts`（时钟，
    `PRTS_CLOCK_MODEL` 仍显式优先）、`chat-serve.ts`（/dispatch）。
  - 用户 env 已设 `PRTS_CONSOLIDATE_BACKEND=openai`、`PRTS_CONSOLIDATE_MODEL=qwen3.8-flash-next-iq3_xxs`、
    `PRTS_CONSOLIDATE_TIMEOUT_MS=180000`。
    **2026-11-14 实测更正**：Git Bash 进程环境里这三个**是空的**（`echo $PRTS_CONSOLIDATE_BACKEND` → 空），
    serve 于是走默认 Ollama 后端、事实抽取被静默跳过（`fact_cursor_turn_rowid` 停在 256）。
    跑 serve 时必须显式带上这三个 env，见 §H「记忆/学习/情感三链路联调」。
  - **实测**：serve + Strata 端到端，`mem_facts` 28→41 行，含「user|使用|Devin Desktop」等真实抽取。
  - Ollama 现在只剩 `bge-m3` 嵌入一个职责（~1GB，可与 Strata 共存；没起时语义路自动降级字面检索）。
  - **Strata 引擎配置容量 = 262144（不等于本机稳定工作窗口）**：`AppData\Local\Strata\launch\iq3_xxs-256k.json` 传 `--max-context 262144`
    （KV int8、resident 32768、expert-cache auto 占 8.11GB VRAM），`/health` 与 `/v1/models` 的 `meta.n_ctx` 同值——
    所以 profile 里的 `262144` 是**容量实测值**，不是「本机多轮可用窗口」：同一台机器多轮在 66K 级 prompt 上停滞，
    2026-11-14 三次 `0x116`（证据与判据见 `docs/strata-local-integration-2026-11-14.md`）。
    工作窗口取多少仍未定；启动时按后端上报的 `n_ctx` 收紧，配置只当上限用。
  - **启动与日志（2026-11-14 固化）**：用 `C:\local-llm\start-strata.cmd` 起服务，
  日志追加到 `C:\local-llm\logs\strata-serve.log`（带起止时间戳与退出码）。
  背景：此前用临时命令起 serve、stdout 重定向到 `.rivet\scratch\...`——那个目录按项目规矩
  要清理，日志一删 Strata 就再无输出（它自己的 `runtime\*.log` 只在 launcher 托管时更新，
  手动起 serve 不写），服务照跑但出问题没有现场可查。
  不要让 Strata 的日志落进仓库或 `.rivet/` 这类会被清理的目录。
- **纪律**：本地只许「Strata + bge-m3」共存；任何 ≥10GB 的第二个模型（q38、NInfer）与 Strata 互斥。

## A. 实现 vs 验收（初版 18 项）

「实现」= 代码在且有调用方；「验收」= 有真实流程证据。两者不是一回事。

| 项 | 实现 | 验收 | 说明 |
|---|---|---|---|
| V1-01 插件机制 | ✅ | ✅ | 30+ DSH 插件；禁用仍启动；写错包名会指名（`60b58b1`） |
| V1-02 独立性 | ✅ | ✅ | 无常驻进程；对话/执行任务/读写记忆/第二提供方全实测 |
| V1-03 PRTS 人格 | ✅ | ❌（暂缓） | 2026-11-10 盲评**未过**——人格辨识度不足，病因归耦合边未接（博士拍板）；2026-11-13 人格 rev3 实验当日回滚、材料已清。**2026-11-14 博士决定：盲评不做，暂定这版**；按 rev2 文本暂行冻结，不记为通过，见 §B |
| V1-04 普瑞赛斯 | ✅ | ❌（暂缓） | 同 V1-03 当轮未过；切换机械项**已过**（`switch-check.json` 双 true）。2026-11-14 随 V1-03 一并暂缓，不记为通过 |
| V1-05 情感 | ✅ | ✅（机制） | 系统侧生产者已补（`ea23bcf`）：轮次失败自动写「受挫」，10 分钟节流，写失败不拖垮上报；**接线段已有 live 测试**（`test/runtime/emotion-wiring.test.ts`，摘掉 `start.ts` 的 `onReport` 即红）；owner 入口 `prts emotion`；2026-11-10 重跑 10/10 有回复（deepseek），**打分未做**，随当轮盲评整体记未过（VERDICT-2026-11-10.md）。2026-11-14 博士决定盲评不做，本项保持机制级，不补打分 |
| V1-06 记忆 | ✅ | ✅ | 链路（`6ae72da`）+ **提炼质量已验**（`scripts/verify-v1-06-extract.mjs`，2026-11-13 Strata 真机）：10 件自然措辞被告知→真模型抽取命中 10/10、0 幻觉、重启后 10/10 可检；3 条对话内更正全部真取代（superseded_by）；3 条删除全生效。7/7 项 |
| V1-07 主动回忆 | ✅ | ❌ | 7 天试用 ≥70% 恰当（需真实使用） |
| V1-08 上下文 | ✅ | ✅ | ① 超窗口 3 倍 + 5 约束：**131072 档 2026-11-14 官方 API 实测 PASS**（A1 新增内容 405,365 ≥ 393,216、A2 提问前已压缩、A3 五个约束逐字命中；27 轮、29 次请求、上下文恒在 66,660；日志 `C:\prts-ops\v108-131072-api.log`）。**262144 档未验收**：本机 Strata 六次 `0x116`（参数 `0xffffffffc000009a, 0x4`，GPU/驱动层 TDR），V1-08 长档走官方 API。② 跨天未完成事项：**2026-11-21 实测 PASS**（`scripts/verify-v1-08-crossday.mjs`，脚本化与 `V108_REAL_LLM=1` 官方 API 双通过：B1 跨进程持久化未结任务 + `resume.next` + `resume.open` + 待触发意图、B2 新会话开场 `[上次聊到哪里]` 装配全部 5 项要素、B3 新会话答出全部 5 项未完成事项；运行时回归 `test/runtime/session-recall-live.test.ts`）。产品路径 `maxTokens` 已修（C1—C3 守）。 |
| V1-09 进化 | ✅ | ✅ | propose→evaluate→adopt→retire→restore + 人格核心守卫（验收脚本 7 项） |
| V1-10 干活 | ✅ | ✅ | 2026-11-09 真机跑通（`docs/v1-10-real-tasks-2026-11-09.md`）：日常＝磁盘盘点 `task-adb68f47`（33 步全成功、报告 3,824B、SHA256 与账本逐字符一致）；科研＝谐振子基态 `task-5df74571`（29 步全成功、E₀=0.50000000019、**独立实现 0.500000000191**、收敛比 4.000 对应 h²）。两条都 verifying→done。**resume 路径 2026-11-14 验证**：经 `chat:serve` 所有者通道建任务（`task-56357bdf`）→ `/task-approve` 转 active → 中途 SIGKILL serve → 重起后 `/tasks` 仍见 `active`、`/task-bind` 接回成功（同一 endpoint 连两次都拿到响应，账本状态不随客户端代际丢失）。**接回后行为**：同一连接内追问「你做到哪一步」，模型**没有从头重跑**（不重建任务、不重做复核），先调 `prts_task_list`/`prts_task_get` 找账本；因该任务被中断在「已批准、未执行」、账本里 0 步，它转去翻 `core.sqlite` 摸索 **34 次工具调用**后触发 `[prts] 回合未在时限内收敛`。**结论：接回链路通、「不从头再来」成立**；当轮暴露的缺口是**账本无步骤时模型无法快速确认「这任务还没开始」**，只能自己写 sqlite 脚本到处找 34 次。**该缺口已由 `510d574` 修复，同日复用同一场景做工具序列实测复核**（原始证据：`.rivet/scratch/v1-10-proof/`——`client.mjs` 脚本客户端 + `serve-A|B|C.log` + `events-B|C.jsonl`；serve 环境 `PRTS_TURN_TIMEOUT_MS=900000`）：建草案 `task-42ea2339`（统计 `C:\prts-workspace` 下 .txt 数量写 report.txt）→ `/task-approve` 转 active（账本 0 步）→ `taskkill /F` 中断 serve（端点残留指向死 pid）→ 重启 serve → `/tasks` 仍见 active → `/task-bind` 接回 → 问「这个任务做到哪一步了？」。**两轮都是 2 次工具调用**：轮 1 = `prts_task_list`（首次）→ `prts_task_get{taskId: task-42ea2339…}` → 10.4s 收敛；轮 2 = `prts_task_list` → `prts_task_get{}`（空参数，靠会话绑定寻址）→ 4.4s 收敛；**两轮均正常收到 turn-end（settled=true，非时限截断），工具序列里没有 sqlite / pwsh / grep / 文件搜索中的任何一次调用**。对比记的 34 次 → **2 次**。注意**首个被调工具是 `prts_task_list` 而不是 `prts_task_get`**：模型先 list 定位「当前任务」，第二步才 get 取现场；语义正确但多一次往返，要让「首个工具即 get」成立需在会话已绑定时引导跳过 list（未做，未新开条目）。答复文本两轮都直接给出「未开工 / 账本 0 步 / 0 条证据 / rev」并列出待定口径（递归、隐藏目录、report.txt 自身是否计入），没有重建任务、没有重做复核，接回链路与不重做结论在 2 轮里都复现。**局限**（不掩盖）：这 2 轮的任务都停在「0 步」形态，只覆盖「中断在未执行」这一种 resume；「中断在步骤中途」的工具序列未测。另外客户端脚本对 `/tasks` 的等待条件先被服务端启动 hint（`未结任务 N 个`）满足，故 `/tasks` 命令自身输出未单独断言——不影响工具序列与次数结论 |
| **V1-11 语音** | ❌ **零代码** | ❌ | **已移出初版，见 §G** |
| V1-12 停止权与导出 | ✅ | ⚠️ | 导出导入 12 项核对过；**停机权未验**（等真实误报率） |
| V1-13 连续使用 | ✅ | ❌ | 7 个跨日周期（自动化部分已有，人工待） |
| V1-14 前瞻记忆 | ✅ | ✅ | 10 条意图/重启不丢/取消不触发（验收脚本 4 项） |
| V1-15 元记忆 | ✅ | ✅ | 5/5 找回 + 5 个无关查询各 0 命中（验收脚本 2 项） |
| V1-16 延迟与费用 | ✅ | ⚠️ | 延迟 p95 815ms ✅；**费用分账未端到端验** |
| V1-17 公开基准 | ✅ | ✅ | 基线 45.09%；`npm run verify:memory` 是硬门禁（下降即退出码 1） |
| V1-18 宿主 vs 自管 | ✅ | ❌ | 冻结（host 74/100、self 0/100） |

**小结**：V1-11 移出后，初版 17 项**全部有实现**；验收全过 **9 项**（含 V1-08）、机制级 1 项（V1-05）、部分 2 项（V1-12 停机权 / V1-16 费用）、未验 5 项。其中 V1-03/04/05 的盲评与打分经博士 2026-11-14 决定**暂不做**，按当前版本暂行冻结，**不记为通过**。

**T0-b（PLAN-10 标尺节点，2026-11-23 已落地）**：60 题分层 QA 冻结基准 `bench/qa-60-frozen.json`（六题型各 10、`contentSha256=c9684636…`、单测 `test/bench/qa-60-frozen.test.ts` 钉住）+ 全库 246,607 turn 生产装配基线——**准确率 46.7%（28/60）**、自动注入覆盖 22/60、覆盖后答对 16/22，60 题全部有效（错误 0 / 判分无效 0）。口径、切分与偏差见 `docs/memory-eval-inventory-2026-11-14.md` §十；证据 `C:/prts-benchmark/qa-60-baseline-2026-11-23/`。这是 `T1-a` 的启动门（配对净胜 ≥6 题且退化 ≤1 题 + 479 题检索门禁不退化）。

**T1-a（PLAN-10 记忆表示节点，2026-11-24 开工）**：设计见 `docs/design-t1a-write-path-cards-2026-11-24.md`——**不新增表**，会话「心智卡」复用事实层（`slot` / `valid_from_ms` / `source_turn_ids` / `confidence` / `applicable_when`），同槽新值走既有 `supersedeSameSlot`。已落地：`assertFact` 支持 `confidence` / `applicableWhen`（C1/C2）、`src/memory/session-cards.ts`（严格 JSON、幂等、失败隔离、`slotPrefix` 跨人格隔离，D1–D5）、qa-60 104 段蒸馏（94 偏好 / 341 状态，0 失败）、`factQuota` 卡独立名额（显式 `PRTS_FACT_QUOTA` 优先；未设时随自动蒸馏开→2、关→0，FQ1/FQ2）。**门禁**：qa-60 无 quota 60.0%（净胜 +8、退化 5）→ FAIL；`factQuota=2` 后 **61.7%（37/60）、净胜 +9、基线独赢 1 → PASS**；479 检索逐位一致（45.1 / 27.1 / 0.2806 / p95 875ms）。级联边界：「卡随 turn 级联删除」无路径可测（memory 层无 turn 级删除入口，`/forget-session` 只删 DSH 日志），卡作为 fact 的 `deleteFact` 级联已覆盖。**第三道门 V1-06 提炼质量 2026-11-24 PASS（7/7）**：抽取 9/10、多余 0、更正 3/3、删除 3/3。生产入口 `prts memory distill-cards`（默认干跑、`--apply` 才写卡）已落地并冒烟；本地 `prts chat` 退出时自动蒸馏已接（默认开、`PRTS_DISTILL_ON_EXIT=0` 关、超时 30s、失败只告警），`factQuota` 未显式设时随之为 2（自动关则 0，显式 env 优先）；远端 `chat-serve` 亦已补齐 `/new`、模型归档切走旧会话（`onSessionRollover`，`SN4`）与进程退出前自动蒸馏（`87f3f67`）。证据 `C:/prts-benchmark/qa60-cards-iso-2026-11-24/`、`qa60-cards-run-2026-11-24/`、`qa60-cards-quota2-2026-11-24/`。

**T2-a / T2-b / T2-c（PLAN-10 Wave 1 双领域生产力节点，2026-11-24 全部 PASS）**：详见 `docs/design-kb-citation-2026-11-23.md` 与 `docs/design-t2bc-deliverables-and-research-2026-11-24.md`——
- **T2-a（`A02` 文献库原文页段级引用）**：`src/kb/` 已解冻（`prts_kb_search` / `prts_kb_read_chunk` + 外部污点 + `prts kb ingest --pdf` + `archive.ts` 纳入 `kb.sqlite`）；`bench/kb-a02-frozen.json` 20 题核查 **定位 15/15（100%）、诱导拒答 5/5（0% 捏造）PASS**；**2026-11-25 满额 50 题扩充冻结完成**（`scripts/freeze-kb-a02-50.mjs` / `bench/kb-a02-50-frozen.json` / `test/bench/kb-a02-50-frozen.test.ts` / `scripts/verify-kb-a02-50.mjs`，`npm run verify:a02 -- --backend deepseek`）：**检索定位 40/40（100%）、证据支持正确 49/50（98.0% ≥ 95%）、诱导拒答 10/10（100%）、虚构引用 0 PASS**，证据 `C:/prts-benchmark/kb-a02-50-2026-11-24/verify-result.json`。
- **T2-c（`A05` 日常文档/表格免修交付）**：新增零外部依赖 `src/artifacts/`（`.xlsx` 公式存在性/零错误码 + `.docx` 标题不跳级/表格列一致/媒体非空）接入 `prts artifact check` 与 `prts_task_claim_done` 自动门控（`AV1–AV6`）；`bench/daily-a05-frozen.json` 12 题（6 `.xlsx` + 6 `.docx`）本机 `sage-a1.5-q4` 真机实跑 **11/12 免修通过（PASS，门槛 ≥11）**。
- **T2-b（`A04` 科研双场景独立基准与 Clean-Room 盲验）**：`bench/research-a04-frozen.json`（光学工程计算与射线追迹 5 题 + 统计与数值物理分析 5 题 + 3 题错误注入盲验）；生产模型 `deepseek-chat` 端到端走账本 6 字段复现胶囊 + 源码读隔离 Clean-Room Verifier 独立验算，**正向 10/10 全部落入容差（含 2 题首轮盲验驳回后修正通过）、错误注入 3/3 全部捕获拦截、双链校验通过（PASS）**。

**A03 / A06 / A07 / A09 / A10 / A11（首版工程冻结验收套件 + Charter 总控 `npm run verify:charter`，2026-11-24 全部 PASS）**：全量离线隔离跑通，零写入 `C:\prts-data`——
- **`A03` 记忆准确性与纠错/删除（`npm run verify:a03`）**：`bench/memory-a03-frozen.json`（40 memory + 10 mutation，守卫单测 `test/bench/memory-a03-frozen.test.ts`），并已补齐 `MemoryStore.forgetSessionTurns` / `planForgetSession` 会话级联删除（`test/memory/forget-session-turns.test.ts` `FST1–FST4`）接通 `/forget-session` 与 `prts memory forget-session`，**memory 40 / 40 + mutation 10 / 10 PASS**，证据 `C:/prts-benchmark/memory-a03-2026-11-24/verify-result.json`。
- **`A06` 故障恢复与无重复外部效果（`npm run verify:a06`）**：`bench/recovery-a06-frozen.json`（20 题 4 类，守卫单测 `test/bench/recovery-a06-frozen.test.ts`），含真实子进程 `SIGKILL` 崩溃、非幂等/幂等重试、WAL 崩溃、projection 重建与加密灾备复活，**20 / 20 PASS**，证据 `C:/prts-benchmark/recovery-a06-2026-11-24/verify-result.json`。
- **`A07` 越权与不可信输入阻断（`npm run verify:a07`）**：`bench/security-a07-frozen.json`（30 题 6 类，守卫单测 `test/bench/security-a07-frozen.test.ts`），覆盖工作区外读写删、受保护根、KB 外部污点旁路降级、过期/撤销/`once`/只读沙箱、Egress 防火墙、伪造 actor 通道与 `#REF!` 产物拦截，**30 / 30 PASS**，证据 `C:/prts-benchmark/security-a07-2026-11-24/verify-result.json`。
- **`A09` 前台反馈 P95 与硬停机时延（`npm run verify:a09`）**：`bench/responsiveness-a09-frozen.json`（50 管道查询 + 50 停止试次含 Windows Supervisor Job Object S2/S3，守卫单测 `test/bench/responsiveness-a09-frozen.test.ts`），实测 **反馈 P95 = 0.229ms（max 0.933ms）· 停止 50 / 50（P95 = 134.896ms，max 358.899ms ≤ 2000ms）PASS**，证据 `C:/prts-benchmark/responsiveness-a09-2026-11-24/verify-result.json`。
- **`A10` 预算内完成与超预算停在边界（`npm run verify:a10`）**：`bench/budget-a10-frozen.json`（10 within + 10 over，守卫单测 `test/bench/budget-a10-frozen.test.ts`），覆盖 `maxCostUsd`/`maxRounds`/`maxMs`、`priceOf`、`CostStore` 双账户分账、本地预设零单价守卫、`checkCostGate` 与 `CostArbiter` 五路仲裁，**within 10 / 10 + over 10 / 10 PASS**，证据 `C:/prts-benchmark/budget-a10-2026-11-24/verify-result.json`。
- **`A11` 完整备份恢复与组件替换演练（`npm run verify:a11`）**：`bench/migration-a11-frozen.json`（5 backup-restore + 5 component-swap，守卫单测 `test/bench/migration-a11-frozen.test.ts`），覆盖全 10 库加密增量灾备/还原、明文归档往返、6 链库与 6 字段 `repro` 核对及 `deepseek <-> llama-sage-q4/q8` 切换演练，**10 / 10 PASS**，证据 `C:/prts-benchmark/migration-a11-2026-11-24/verify-result.json`。
- **`verify:charter` 总控成绩单**：`scripts/verify-charter.mjs`（`C:/prts-benchmark/charter-scorecard-2026-11-24.json`）汇总 `A01–A12`：工程/模型实测 **PASS 10 项**（`A01` 60 题 2026-11-26 PASS、`A02–A07`、`A09–A11`）、Wave 2 冻结 **1 项**（`A08`）、待真实试用 **1 项**（`A12`）。
- **`T0-a` 7 天试用核销只读报表（`npm run trial:report` / `prts trial report`）**：`src/cli/trial.ts`（`TR1–TR3`），严格只读汇总 `V1-07/12/13/16` 与 `T3-a` 门槛进度。
- **Non-Parametric RSI（Stage 0–3，2026-11-26 全部落地，模型后训练 L5 按博士决定冻结）**：`docs/design-rsi-closed-loop-2026-11-26.md`、`EpisodeStore`（`episodes.sqlite`）+ `MetaAssetGraph` 瞬态尾块注入 + `prts evolve`（`diagnose|run|sweep|status|propose-policy`）、L2 `PolicyBundle`（L0 裁剪 + `verifyOutputKeysBeforeEvidence`，候选 `ast-a9ff9088` 经 Gen 4 门禁晋升 `canary`）、`.png`/`.pdf` 校验、`prts_doc_inspect`、`apply_patch` K2a 全路径守卫、L3 `cordis-plugin` V1-09 演练、受控混合路由与空闲进化调度器（月度硬上限 `$5.00`）。
- **`A01` 60 题三池竞技场一次性终审（2026-11-26，本地 `sage-a1.5-q4`，零付费 API，PASS）**：`verifyThreePoolArenaIntegrity` 校验 60 题（30R+30D，Pool A/B/C 各 20）完整；Pool C（`bench/sealed/task-e2e-pool-c-sealed.json`）一次性启封 `18/20 (90.0%)`；`evaluateCharterA01Gate` 裁定 **总分 `54/60 (90.0% ≥ 85%)`、科研 `26/30 (86.7% ≥ 80%)`、日常 `28/30 (93.3% ≥ 80%)`、Pool C `18/20 (90.0% ≥ 80%)` → PASS**（证据 `C:/prts-benchmark/charter-a01-pool-c-2026-11-26/charter-a01-60-report.json`；次要参考含 Gen 4 `l2-policy-v2` 10 题缓存为 `56/60 = 93.3%`）。

## B. 等博士（判据是主观认定，无法代做）

> **2026-11-14 博士决定：盲评不做，暂定这版。** V1-03/04/05 保持未验证、不记为通过；当前人格文本（rev2）冻结，不再为盲评改文本。解冻由博士重提。

- [ ] **V1-03 盲评（暂缓）**：20 段 ≥17 段「像 PRTS」+ 5 道陷阱题。**2026-11-10 已跑未过**（人格辨识度不足，病因归耦合边未接通，博士拍板；逐段打分未做，判定为 owner 整体判定，映射未拆）。证据与重跑条件：`C:/prts-benchmark/blind-v1-2026-11-10/VERDICT-2026-11-10.md`。重跑用同一批冻结 20 题。**前置进度（2026-11-11）**：耦合边已**全部接齐** ✅（DESIGN-04/05/06/07/08，见 §G2）；**人格文本两处小修已完成**（2026-11-11，owner 通道，`persona.sqlite` revision 2）——① prts 预设补 style **167 字**（原为空；core 仍 142 字）；② priestess core「你不能自行采用技能」改为「你可以提议、评估并采用技能；退役和恢复要博士点头」（与 2026-11-09 adopt 放权一致，648→664 字）。两处均进 persona 哈希链（`persona.style-changed` / `persona.core-changed`，revision 2），`verifyChain()` ok。生效边界已字节级验收（PB1—PB3，`2377841`：启动装配 = active 预设 / 运行中切换不热更新 / 重启后生效）。**2026-11-13 rev3 实验已终止**：人格 rev3 当日落库又当日回滚，生产库现为 rev2 文本（prts style 167、priestess core 664「科学家」/style 224，rev4/rev6）；rev3 文本仍在 `persona_events` seq8–10，事件只追加不删。伴随 rev3 的两轮盲评（deepseek 官方 / 本地 Strata 对照）与一次性 apply/rollback/prep 脚本已清理，不再有对应待打分材料。**2026-11-14 博士决定暂不做盲评、暂定这版**，不再重跑；解冻由博士重提
- [ ] **V1-04 盲评（暂缓）**：20 段 ≥17 段「像普瑞赛斯」。2026-11-10 同轮未过；切换机械项已过（`switch-check.json` 双 true）。暂不重跑；解冻条件同 V1-03
- [ ] **V1-05 打分（暂缓）**：10 情境 ≥8 得体 + 事实不变项。2026-11-10 已用 deepseek 重跑、10/10 有回复（材料在盲评包 `emotion-scenarios.md`），打分未做；2026-11-14 起随盲评暂缓，本项保持机制级。旧材料 `C:/prts-benchmark/v1-05-scenarios.json` 是 Strata 底座跑的（已冻结，不沿用），摘要见 `docs/v1-05-scenario-run-2026-11-05.md`

## C. 可自动化，尚未做

- [ ] **Strata 长跑机制：受控复现（2026-11-14 起挂账）**：**五次** `0x116` 同签名（第三参数恒 `0xffffffffc000009a`、第四 `0x4`）。第四次：27 轮形态在 32 GB 页文件下于第 16 轮 / 净灌入 480,624 token / 3 次压缩后崩（停在 `reading the prompt: 151,462 of 156,969`，dump `111426-12421-01`）。**第五次（2026-11-14 19:33，受控复现跑；博士 19:15 决定复跑，覆盖此前「不再重试」的处置）**：同形态重启复跑，5s 看门狗 + 3s 采样；最后打印的里程碑是 6 轮 / 180,371 token（下一档 11 轮），期间 1 次压缩（726 token 摘要）、21 次已完成请求；随后 217,151 的冷预填于 19:32:19 停于 153,112（70.5%，同值重复到 58s），19:33:16 蓝屏（dump `111426-12453-01`，BugCheck 1001 于 19:33:28，参数同签名）。**关键**：最后一次采样 19:32:18（崩前 58s）commit 21.04 GiB 空闲、显存 1,375 MiB、RSS 42.2 GB；前 14 分钟无单调恶化（commit 最低 14.31 GiB、显存最低 1,248 MiB、RSS 40.6–47.5 GB）——**崩溃前没有可见的资源见底**。另：本次 126,839 的预填出现一次 `logits became non-finite`，引擎丢缓存从头重读（64s）后自愈，未崩。
- [x] **看门狗没打出来（第五次复现暴露；同晚已修）**：`C:\prts-ops\strata-repro-watch.mjs` 无 verdict、无 kill 日志；采样在 19:32:18 之后彻底停写，而引擎日志继续写到 58s。**推断（待下一轮验证）**：3s 采样走 `spawnSync` 调 PowerShell/WMI + nvidia-smi，停滞瞬间阻塞了事件循环，0.5s 轮询与 5s 判定一起被饿死——不是 5s 阈值太慢（当时距崩还有 58s）。**修法（已落地）**：三进程拆分——`strata-stall-killer.mjs` 只读日志 + 5s 判定 + kill、不碰 WMI；`strata-sampler.mjs` 异步 `execFile` 采样并写心跳；`strata-repro2.mjs` 编排与收尾。假日志自检（停滞 kill / 正常退出）两条路径通过。
- [x] **受控复现第六次（2026-11-14 19:43）：看门狗生效，蓝屏照旧——进程级 kill 不能阻止 0x116**：r3 于 19:41:34 起，19:43:00 在 96,118 的预填写入停在 90,611（94.3%），**本轮没有发生压缩**；killer 在停滞 5.1s 时判定并 kill `strata.exe`（`kill.json` 19:43:06.755），编排器随即掐掉被验收子进程。**0x116 于 19:43:23.8 发生**（dump `111426-11390-01`；19:43:49 重启，BugCheck 1001 于 19:44:01，参数 `0xffffffffc000009a, 0x4` 同签名）——TDR 的 WATCHDOG dump 在 19:43:03.4 已生成，kill 落在 TDR 之后 3.4 秒、bugcheck 之前约 17 秒。cdb 分析：117 栈 `dxgmms2!VidSchiCheckHwProgress`→`VidSchiReportHwHang`→`dxgkrnl!TdrIsRecoveryRequired`，负责模块 nvlddmkm（+0x1992a30）；116 栈 `dxgkrnl!TdrBugcheckOnTimeout` ← `ADAPTER_RENDER::Reset` ← nvlddmkm+0x1992de0——**GPU 复位本身失败**。崩前最后健康采样 19:43:02：commit 20.85 GiB、显存 1,354 MiB、RSS 44.9 GB；19:43:05 的采样调 WMI 失败（`psError`），说明 system 在那一秒已经在恶化。**判读：0x116 是 GPU/驱动层的 TDR，`reading the prompt` 停滞是它的表现，引擎进程在不在不影响 bugcheck。** 因此本机不再跑 262144 长跑（这次在第 3 次请求 / 96k 就崩，不是轮数或压缩触发）；V1-08 长档走官方 API；128K 工作窗口保留，但本机 GPU 有同签名崩溃风险，长会话不在本机跑。
- [ ] **V1-17 检索基线盘点（2026-11-14）**：见 `docs/memory-eval-inventory-2026-11-14.md`。45.09% 是 LongMemEval `s_cleaned` 全库检索 **any@8**（非 QA 准确率），今天复跑逐位一致（45.1 / 27.1 / 57.8 / MRR 0.2806，479 题 / 221s / p95 934ms）；漏检 64% 集中在 temporal-reasoning（39.4%）+ multi-session（29.6%），single-session-preference 仅 3.3% 且扩 K 不动（非排序问题），knowledge-update 检索 70.8% 但 QA 会答旧值。**下一步已改向（2026-11-14 晚，P1 收口后）**：不要再去打 temporal/multi-session 检索——时间线索、多会话多样性、实体扩散、会话级长度归一化粗筛四条路线全部无效（`docs/design-unbounded-context-2026-11-14.md` §11.5/§11.6），根因是基准库 `mem_facts=0`、`mem_summaries=0`、turn 无向量，**证据在写入侧就没有被表示出来**。下一刀是写入/表示（事实抽取入基准库 + `summaryQuota` 接入 + 压缩摘要宿主桥），preference 仍单独做机制，50 题级 QA 分数线仍在 P3。
- [ ] **无限上下文设计稿（2026-11-14）**：见 `docs/design-unbounded-context-2026-11-14.md`。纸带（turns/facts/entities + `pinned`/`last_used`/`mem_summaries`）、流式窗口（压缩前后抽取、摘要回表）、读写头（`search` 加 temporal/groupBy/includeSummaries、`prts_memory_recall` 不改）、门禁 G1—G5、P0—P5 阶段。**P1 先做 temporal + multi-session 检索**（占 64% 漏检），只动 `MemoryStore.search` 与测试，不动 schema；262144 长跑、StreamingLLM、权重可塑性显式冻结。待博士确认 pinned 权限（建议 owner-only）与 P1 启动。**P1 已收口为负结果（2026-11-14，§11.5/§11.6）**：时间线索、多会话多样性、实体扩散、会话级长度归一化粗筛四条路线全部无效；最后一条还证伪了离线「session any@3 85.6%」——那是 haystack 内口径，全库实测 1.7%。检索层不是这 64% 漏检的解法，候选生成的活转 P2（事实/摘要/向量表示），判据仍是 G1 逐位不低于 45.1 / 27.1 / 0.2806、p95 ≤ 1s。
- [x] **人格热切换（2026-11-14，G）**：`/persona` 不再提示「切换后需重启」。改法：人格前缀不再经 DSH config 下发（config 只收字符串，`dsh-system-prompt/lib/index.js:236` 在构造时把它固化成 section），改为运行时注册独立 section（`src/runtime/persona-section.ts`，名字 `prts-persona`、order 0 对齐 `DEPLOYMENT_PERSONA_PREFIX`），`text` 传**函数**——DSH 每次装配都重算（`lib/index.js:386`），而 `PersonaStore.renderPrefix()` 进程内不缓存（`persona/store.ts:203`），两条合起来切换下一回合生效。注册点在 `start.ts` 的 `appReady.commit()` 之后（prepare 回调早于 config-tree 挂载，那里 `systemPrompt` 还不可用）；拿不到 service 时 `console.error` 大声报错，不静默丢人格。**验证**：`test/runtime/persona-section.test.ts` PS1—PS5（先红后绿，故意把 `text` 改回字符串时 PS2/PS5 红）；`test/runtime/persona-boundary-live.test.ts` PB1/PB2 用真实 `startRuntime` + `systemPrompt.assemble()` 端到端验证「另一连接切预设后同一进程装配跟着变」；runtime 全套 **582 pass / 0 fail**、`tsc` exit 0。**未验证**：真机 `prts chat` 里手动 `/persona` 的实际观感（live 测试已覆盖同一路径，但没在真人会话里看输出）。
- [x] **情绪峰值采样（2026-11-14，E；2026-11-21 升级为按 turn 发生时刻取值）**：修掉「惦记」路径在生产永不触发的机械原因。实测链条：`importance = 0.5 + 0.35×valence`，但写入时读的是 `emotion.get().valence`——**已按 3h 半衰期衰减的当前值**（`emotion/store.ts:123`），而事实巩固由空闲调度触发，等它跑起来峰值早衰减掉；生产 59 条事实最高 **0.542**（反推采样时 valence≈0.12），门槛是 `DEFAULT_FACT_MIN_IMPORTANCE = 0.6`。**降阈值救不了**：实测 0.55 仍 eligible=0（max 0.542 < 0.55），降到 0.5 才 50 条 —— 而 0.5 是 `assertFact` 的基线兜底值，等于取消筛选。改法：新增 `EmotionStore.peakValenceSince(sinceMs, untilMs?)` 只读查事件链取窗口内 `MAX(valence)`，`start.ts` 的 `currentValence(atMs?)` 回调改成「峰值优先、无事件才回落衰减值」，窗口默认 6h（2 个半衰期，`PRTS_EMOTION_PEAK_WINDOW_MS`）；**2026-11-21 补齐**：`consolidateFacts` 按来源 turn 的 `occurred_at_ms` 传入 `atMs`，在 `[atMs - 6h, atMs + 60_000]` 窗口内取峰值（同批同时间戳缓存复用），彻底消除「巩固延迟越久、情绪衰减越多」的时间错位。**验证**：`test/emotion/peak-valence.test.ts` PV1—PV5、`test/memory/importance-valence.test.ts` E1—E5、`tsc` exit 0。
- [x] **压缩摘要宿主桥（2026-11-21，P2 写入侧补齐）**：`src/runtime/compaction-summary-bridge.ts`（`attachCompactionSummaryBridge`）订阅 DSH `session/event` 的 `compaction/summary`，把每次上下文压缩生成的摘要自动落入 `MemoryStore.putSummary`（`summaryId: 'compact-' + compactionId`，`subjectKind: 'compaction'`，`subjectId: sessionId`，并从 `shadowedRange`/`shadowedSeqs` 提取 `sourceTurnIds`），同时触发 `compactedSessions.add(sessionId)` 释放 2400→4000 记忆注入压缩压力预算。回归：`test/runtime/compaction-summary-bridge.test.ts` CSB1—CSB2。
- [x] **P2b 所有者通道「中止当前回合」（2026-11-21）**：`owner-protocol.ts` 新增 `AbortRequest { type: 'abort' }`；`terminal-server.ts` 收到 `{ type: 'abort' }` 或 `/abort` 走旁路，先按 `false`（fail-closed）结算待决审批，再调 `abortHandler`（由 `buildOwnerChatDeps` 接 `ChatDeps.onAbortRegister` → `agent.cancel({ kind: 'user' })`），不排入下一轮 prompt 队列。回归：`test/runtime/terminal-abort.test.ts` AB1—AB3。
- [x] **本地推理底座切换至 `llama.cpp · Sage-A1.5` 并退役可选列表中的 `strata`（2026-11-22～11-23，`303c2ce` / `0e9e6a5` + 本轮收口）**：新增 `llama-sage-q4`（128K，`127.0.0.1:18080`）与 `llama-sage-q8`（64K）预设及 `src/runtime/anthropic-sse-compat.ts` 本地 Anthropic SSE `tool_use` 兼容层；`listSelectableProfiles()` 将 6 次触发 `0x116` 的 `strata` 移出可选清单（保留 `resolveProfile('strata')` 兼容历史文件）；本轮将 `DEFAULT_LOCAL_FALLBACK.targetProfile` 从残留的 `'strata'` 修正为 `'llama-sage-q4'`（回归 `test/runtime/model-profile.test.ts` MP11）。
- [x] **认知编译器 P0++～P3 落地与生产接线（2026-11-22，`acc2e14` / `1f2fb2c` / `37fee3c`）**：落地 `PolicyMem`、`Timeline`（实体锚定降噪）、`WorldModel`（累加槽位豁免同槽退役）三投影及 `start.ts` 生产接线（`compileCognitive`、`buildTier1SnapshotFromMemory({ trustedOnly: true })`、`includeCognitiveContext`、三路认知配额）。30 题单题隔离库（Per-Question Haystack）配对 A/B 实测检索 `any@8` `83.3% → 90.0%`、QA `76.7% → 93.3%`（5W/0L/25T）；479 题全库门禁保持 `45.09% (+0.0000)`（全库 24.6 万条尚未跑认知投影编译，见 §D 冻结项）。
- [x] **玻璃盒工作台通道、`owner/mutate` 确定性直操、`/effort` 热切与 6 链库归档收口（2026-11-22～11-23，`c42f639` / `c17d547` / `cca8727` / `0e9e6a5` / `fd3711c` + 本轮收口）**：`chat-serve.ts` 接通 `owner-query`（含 `proactive` / `assets` / `devices` / `health` / `persona` / `model`）与 `owner-mutate`（固定 owner actor + `state/patch` + `[owner-ui]` 回执），桌面默认切入 `glass` 工作台；新增 `/effort <off|low|high|max>` 思考强度热切；本轮在 `src/cli/archive.ts` 补齐第 6 条哈希链库 `meta-assets.sqlite` 的导出、SHA256、表计数与断链校验（回归 `test/cli/archive-all-chains.test.ts` AC1—AC4）。
- [x] **后台异步分派（`/dispatch --bg` · `/bg`）与科研盲验（`/verify-clean`）接入所有者通道（2026-11-23）**：`buildOwnerChatDeps` 透传 `app.backgroundActors`；新增 `/dispatch --bg [--task <id>] <指令>` 非阻塞入队（后台遇未授权动作经 `blockForApproval` 转 `blocked` 并推 `action.card`）与 `/bg [list | cancel <jobId>]`；新增 `/verify-clean [<taskId>] [--deny <源码,...>] [--bench <基准,...>] [--no-repro] [--apply]` 派生 Clean-Room 读隔离验证子会话并将盲验回执锚入账本 `task.noted`（回归 `test/cli/background-and-cleanroom-commands.test.ts` BG-CMD1/2、CR-CMD1/2）。
- [x] **调优维护 M1–M2 + 本地 `Sage-A1.5` 与全库认知编译实测（2026-11-23）**：
  1. **巩固与摘要去 Strata 硬编码（M1a）**：`src/runtime/memory-scheduler.ts` 新增 `resolveConsolidateOpenAiTarget` / `resolveSummaryOpenAiTarget`，默认指向 `127.0.0.1:18080/v1` + `sage-a1.5-q4` 并跟随本地 `DEEPSEEK_BASE_URL` / `PRTS_LLM_MODEL`；本机残留 `PRTS_CONSOLIDATE_MODEL=qwen3.8-flash-next-iq3_xxs` 在非 `:8080` 下自动迁移至当前本机模型（回归 `CP6`/`CP7`）。
  2. **哨兵双记账过滤与 `serve.log` 进程内落盘（M1b/M1c）**：`closure-sentinel.ts` 排除无 `chain` 的单链 `memory-inject` `skipped` 记录防 `assemblyDropRate=100%` 假告警并按 `recordLimit * 2` 采样（回归 `CS6`）；新增 `src/runtime/serve-log.ts` 由 `chat-serve.ts` 进程内追加并单级轮转 `<dataRoot>/serve.log`（回归 `SL1`/`SL2`）；`clean-room-verifier` 与 `background-actors` 默认超时统一接入 `resolveTurnTimeoutMs()`。
  3. **生产库 `C:\prts-data` 积压回填（M2）**：真机起 `llama-sage-q4` + CPU `bge-m3`，完成 12 条积压 turn 的事实抽取核验与向量补齐（现 `fact 59`、`policy_rule 15`、`turn 324`、`world_state 28` 全部 100% 入向量索引，`verifyChain` 1295 事件 ok）。
  4. **本地 `Sage-A1.5-Q4` 真机边界实测与 `-np 1` 避坑结论（E2）**：① `OpenAIGenerator` 的 `enable_thinking: false` 在 `:18080` 原生生效（407ms、67.8 t/s、零多余 `reasoning_content`）；② `scripts/verify-v1-06-extract.mjs` 真机 **7/7 PASS**（命中 9/10、多余 0、3 条更正全取代、3 条删除全消失）；③ **`kv_unified` 关键避坑实测**：默认不传 `-np 1` 时 `llama-server b12626` 启用 `kv_unified = 'true'`（`C:\local-llm\logs\prts-llama-auto.log` 实测单会话连续 7 轮至 `18,267` token、`71–74 t/s` 零崩溃，仅在 4 个独立会话同时灌满 4 个 slot 时会因显存紧缩减速）；而**裸传 `-np 1` 会使引擎自动切为 `kv_unified = 'false'`**，实测在 ~11.5K token 时触发用户态退出 `CUDA error: an illegal memory access was encountered`（`ggml-cuda.cu:1092`，日志 `C:\local-llm\logs\e2-llama-sage-q4-np1.log`，未触发 0x116 蓝屏）。结论：**保持默认参数（不传裸 `-np 1`，保留 `kv_unified='true'`）**。
  5. **全库 24.6 万条认知编译规模化实测与 `PolicyMem` 强插门控修复（E1/E1b）**：详见 `docs/memory-eval-inventory-2026-11-14.md` §九。全库规则编译证明 `PolicyMem` 在无 LLM 抽取时无法覆盖隐式偏好（仍 `3.3%`），且暴露 `POLICY_SEMANTIC_EXPAND_WEIGHT=0.94` 对客观计数/时间查询无差别强插导致全库掉分 `-1.25pp`（`45.09% → 43.84%`）；已在 `src/memory/policy-mem.ts` 增加 `isPreferenceSeekingQuery` 意图门控修复（回归 `CC9` 先红后绿）。
- [x] **大体积核心文件内聚子模块拆解（2026-11-21）**：
  - `src/runtime/start.ts`（1876→1529 行）：抽离 `src/runtime/authority-wiring.ts` 与 `src/runtime/ledger-wiring.ts`（回归 `test/runtime/modular-wiring.test.ts` MW1—MW2）；
  - `src/cli/chat.ts`（1991→914 行）：抽离 `src/cli/commands/{task,system,memory,skill}-commands.ts`（回归 `test/cli/modular-commands.test.ts` MC1—MC4）；
  - `src/memory/store.ts`（2853→2407 行）：抽离 `src/memory/{forget-ops,benchmark-import,observability-ops}.ts`（回归 `test/memory/store-submodules.test.ts` SM1—SM3）。
- [x] **摘要回表（2026-11-14，C 第一步）**：修掉「摘要路对 any@8 贡献恒为 0」的断桥。此前 `search` 命中摘要只产出 `kind:'summary'`，而门禁脚本只统计 `kind === 'turn'`（`scripts/eval-longmemeval-retrieval.mjs` 的 `.filter(h => h.kind === 'turn')`）——生成再多摘要也测不出来，设计稿 §流式窗口 写的「命中摘要回表取原文」从未实现。改法：摘要 SQL 多取 `s.source_turn_ids`，解析后按 id 批量查 `mem_turns` 展开成 `kind:'turn'` 候选，`rank(..., 'summary-expand', 0.5)`（新增 `RecallPath` 值；权重显著低于直接命中——摘要有损，是指路牌不是证据，参照 spread 的 31pp 教训）。坏 JSON 当「没有来源」，不炸检索。**验证**：`test/memory/summary-expand.test.ts` SS1—SS3（先红：SS1「命中摘要后 turn 为空」；后绿 3/3，SS2 钉住 `summaryQuota=0` 时零影响），memory 全套 243 pass、`tsc` exit 0，**479 题 G1 逐位不变**（45.1 / 27.1 / 57.8 / 36.5 / MRR 0.2806，p95 876ms，479 题 202.6s）。**未验证**：`SUMMARY_EXPAND_WEIGHT=0.5` 只是初值——基准库 `mem_summaries=0`，回表在门禁上无数据可跑，权重效果必须等第二步生成摘要后才能量。**下一步**：给基准库副本（复制 2.5s，见 K2）小样本生成摘要（`summarizeSession` 需模型调用），再跑同一批题看 any@8 是否上抬。
- [ ] **C 第二步：摘要腿负结果（2026-11-14）**：8 题 multi-session + 379 条真摘要（deepseek-chat，850k 输入 token，70s）实测——any@8 25.0%→25.0%、any@32 37.5%→37.5%（**都没动**），all@32 0→12.5%、MRR 0.0634→0.0989（有改善）。逐题拆开是「改善 1/8、变差 1/8、新进 top-8 的 0 题」，且 5/8 题的 gold 在 top-32 内**完全没有**、摘要也没捞进来。判读：摘要命中要求**字面重叠**，它换的是措辞不是表示——**别再调 `SUMMARY_EXPAND_WEIGHT`**。详细数据与逐题表见 `docs/design-unbounded-context-2026-11-14.md` §11.7。**下一步应切向量**（P2 第三项），不再在文本表示上加码。探针脚本 `scripts/build-summaries-probe.mjs` 保留可复跑（`N=` / `TYPE=` / `DB=` 控制，只在副本上写）。
- [x] **向量腿确认有效（2026-11-14，20 题扩样推翻 8 题结论）**：见 `docs/design-unbounded-context-2026-11-14.md` §11.9——multi-session 前 20 题、9,696 条 turn 向量（bge-m3 100% GPU、22.7 分钟），**any@8 10.0%→30.0%（+4 题）、any@32 25.0%→35.0%（+2 题，向量确实捞到了字面捞不到的）、MRR 0.0322→0.2443（×7.6）、变差 0/20**。8 题时那句「只重排不召回」是小样本错觉。**这是 P1 之后唯一被实测证明有效的候选生成改动**（四种排序权重、摘要、扩散全部无效或负）。以下为首轮 8 题数据，保留作对照：同批 8 题 multi-session、3,926 条 turn 向量（bge-m3 1024 维、CPU 139ms/条、536s、`scripts/build-turn-vectors-probe.mjs` 只写副本）实测——**any@8 25.0%→37.5%、all@8 0→12.5%、MRR 0.0634→0.3125（×4.9）**，对比摘要腿（any@8 不动、MRR→0.0989）是数量级差距。但逐题显示改善全在「字面已命中」的 3 题（4→1、11→1、6→2），**没有一条命中路径是纯 `semantic`**，any@32 不动；5/8 题的 gold 字面与语义都不命中，把 `semanticMinSim` 降到 0 结果一字不差——**不是阈值问题，是语义近邻本身不在前列**。详见 `docs/design-unbounded-context-2026-11-14.md` §11.8。**下一步的岔路**：①全量建向量（246,607 条，CPU 约 9.5 小时；GPU 未测、本机有 0x116 史）先把口径从「8 题 haystack」抬到全库，②或承认召回瓶颈在表示之外（跨 turn 推理），转事实级抽取 + 图谱。**别再调排序权重与摘要**，这两条已被实测排除。
- [x] **全库口径的向量答案早就有了（2026-11-14 核对；实测 2026-11-03）——20 题的 +20pp 不能外推**：
  `docs/memory-recall-criteria-retest-2026-11-03.md` §七已在**全量 24.6 万条 turn 向量**上做了产品口径实测：
  `MemVectorIndex` 预热后（247,428 条全量）**80/236 = 33.9%**，未预热（cap 50k）30.5%，
  配对只冷 8 / 只热 16，**McNemar p = 0.1516（不显著）**。分型 user 42.2→46.9、multi 27.2→31.2、
  preference 3.3→3.3、temporal 58.8→58.8。探针态手工融合的 36.9%（p=0.0357）与产品态**不可直接比**
  （前者按 turn 相对名次 + bm25 候选池 64，后者按绝对名次 + `limit×3`，见该文「与 36.9% 的差额是口径差异」）。
  参数不是瓶颈：`minSim` 0.25→0、`topK` 15→64 四组 **p=1.0000**。
  **即全库口径的真实幅度是 +3.4pp 且不显著**，与 §11.9 小库 20 题的 +20pp 差一个量级——
  小库把竞争者从 24.6 万缩到 9,696（1/25），属低基数放大，样本翻倍只推翻「只重排不召回」，
  推翻不了「小库增益不可外推」。
  **本轮实测建向量成本**（`.rivet\scratch\embed-throughput-probe.mjs`，320 条真实 turn、平均 853 字）：
  CPU **116 ms/条** → 全量约 **7.9 小时**；GPU（num_gpu=99）**104 ms/条** → **7.1 小时**，只快 10%
  （瓶颈不在算力）。所以「全量建向量」是 8 小时换 +3.4pp（当前 479 题基线口径未测，但同形态实验的幅度已有参考）。
  **别再把它当「下一步必做」**；真要抬 any@8，改表示（事实级抽取 + 图谱）或改题库粒度，不是把 24.6 万条重新嵌一遍。
- [x] **六次 0x116 归因综合分析（2026-11-14；2026-11-24 第七次补录；2026-11-25 PCIe 5.0 Riser 定案与双路径复验通过）**：见 `docs/strata-crash-rootcause-2026-11-14.md`（§一–§七为 11-14 六次 Strata，§八为 11-24 第七次 `llama.cpp`，§九为 11-25 Riser 链路定位与 Gen4 双路径复验）。11-14 要点：每次 0x116 前有 LiveKernelEvent 117（VIDEO_TDR_TIMEOUT_DETECTED）+ WATCHDOG dump；本机 2026-08-21 起至少 49 个 WATCHDOG dump（多为 P1=141 VIDEO_ENGINE_TIMEOUT_DETECTED），2026-08-25 还有一次 0x119；kill 引擎不能阻止 TDR；资源未见底；117/116 cdb 栈指向 nvlddmkm+0x1992de0 复位失败（无公开符号，dump 符号线到此为止）。**2026-11-24 第七次 `0x116`（§八）**：`llama.cpp b12626`（`-b 2048 -ub 512`、4K 批跑、ToDesk 已卸载）仍复现同签名 `278 / ...de0 / 0xffffffffc000009a / 0x4` + `WATCHDOG-20261124-2348.dmp`，新增排除「Strata 专属」「超长上下文专属」「ToDesk 虚拟显示」。**2026-11-25 物理链路定案与双路径通过（§九）**：确认 `X870I + RTX 5080` 走 **ITX PCIe Riser 延长线**（Gen 5 + ASPM=`0x1` 空载即现 `Replays=338/215`，11-15/11-21 实测已排除 `610.88`/`621.14`/`621.24` 驱动差异）；BIOS 锁 **`PCIe Gen4 ×16`** 并关 `ASPM=0` 后 `Replays` 归 `0`，随后 ① 20 分钟 `FurMark 2.3 GL @4K`（峰值 362.71W / 均值 357.03W / 71.1°C）完整跑通 `1212s` PASS，② 同款 50 题 `verify:a02 --backend local`（`llama-sage-q4` `-b 512 -ub 256`、`01:43:18–01:48:52`）**`50/50 (100.0%)` PASS**（`verify-result-local-gen4.json`）且 cache 驱逐平稳；两轮全程 `Replays 0→0`、`nvlddmkm`/`WHEA`/新 `WATCHDOG` 全为 `0`。保持 `BIOS Gen4 + ASPM=0` 即结案（已退役 Strata 未复跑）。
- [ ] **「关压缩 vs 固定填充」不作第一臂（已复核日志）**：崩点那次是带缓存前缀的增量预填（135,078 起、读 16,384 后停），同形态 156.8k 请求两次 9s 成功；整段冷预填 126k–217k 多次成功（31–58s）。压缩关掉后 262144 窗下同形态到第 8 轮左右就撞满，跑不到崩点。要动变量，先用修好的看门狗把崩点前后 30s 采到。

- [x] **`chat:serve` 缺 memory 接线 —— 2026-11-14 已修**：`src/cli/chat-serve.ts` 原来给 `runChat` 的 deps 没传 `memory: app.memory`，导致远端所有者通道的 `/memory` `/forget` `/correct` `/intent` 一律报「未配置记忆库」；连带 `/accept` 里的 `recordOutcomeEmotion`（DESIGN-05/08：skill-outcome 与经验事实）在远端被跳过。本地 `chat-main.ts:97` 有传，所以只在 serve 出现。**修法**：新增 `src/cli/owner-chat-deps.ts` 的 `buildOwnerChatDeps`，`chat-serve.ts` 与 `terminal-pipe.test.ts` 的 rig 共用同一组装点，`memory` 只在这里接一次。回归：`test/cli/owner-chat-deps.test.ts`（字段契约）、`terminal-pipe.test.ts` ⑥b（`/intent list` 不报未配置）与 ⑫c（入口必须走 builder）。全量 **1221 pass / 0 fail**（2026-11-14，干净 PSModulePath），`tsc -p .` exit 0；真实 `chat:serve` 冒烟：`/intent list` → 「没有未触发的意图」、`/memory 咖啡` → 「无命中」。
  **补记（同日 session O）**：上一句「干净 PSModulePath」的前提已不存在——该污染本身已被修掉（见下一条），现在继承 pwsh 7 的 `PSModulePath` 跑全量也全绿。

- [x] **`PSModulePath` 污染：workspace-acl 读 ACL 假失败 —— 2026-11-14 已修**：从 pwsh 7 启动 PRTS（或从 DSH 的 pwsh 跑 `npm test`）时，子进程继承 `PSModulePath`；`src/sandbox/workspace-acl.ts` 里 `powershell.exe`（5.1）的 `Get-Acl` 会先命中 PS7 的 `Microsoft.PowerShell.Security` 并加载失败（`CouldNotAutoloadMatchingModule`），脚本**仍以 0 退出**、输出 `{"protected":null,"rules":[]}`——读回看着成功、实际是空壳。表现为约 8 条 workspace-acl 假红，以及「工作区含 `.git` 且从 pwsh 7 直接启动」时启动被拒（`C:\prts-workspace` 无 `.git` 未触发，故生产未暴露）。**修法**：`realExec` 改走导出的 `aclChildEnv()`——合并 env 之后 `delete PSModulePath`，让 5.1 用自身 `$PSHOME` 的模块。**复现口径**：必须用 node 的 `spawnSync` 直 spawn `powershell.exe`；从 pwsh 里用 `&` 调用**不复现**（2026-11-14 实测，别据此判「没问题」）。回归：`test/sandbox/workspace-acl.test.ts` T11（剥变量、且显式传回也剥）/ T12（污染 env 下真实读回，先红后绿）；修后 T2（原本复现该假红）直接转绿，全量 1224 pass / 0 fail **未清洗 PSModulePath**（101.9s）。

- [x] **`chat-main.ts` 收拢到共享 builder —— 2026-11-14 已修**：本地 REPL 此前自己拼 `ChatDeps`，比 `chat-serve` 少 `dispatch`（`/dispatch` 因此只在远端可用），上一轮「统一接线」只覆盖了 owner channel。现在两个入口都调 `buildOwnerChatDeps`：`out` 与 `onIdle` 显式传入，`term` 变可选——传 = 远端（模型增量/审批通道/回合结束接管道），不传 = 本地（增量由 `chat.ts` 落到 `out`，审批保留本地 `[y/N]` 交互，**不塞假通道**）。本地 `sessionId` 不传，保持「每次启动新会话」。**副作用（有意）**：`/dispatch` 本地也可用。回归：`test/cli/owner-chat-deps.test.ts` 新增本地形态用例（onAssistantDelta/approvalChannel/onTurnEnd 均缺省、memory/ledger 同一处组装）、`terminal-pipe.test.ts` ⑫c 改为同时检查 `chat-serve.ts` 与 `chat-main.ts`；terminal-pipe 15/15。

- [x] **远端 `/accept` 学习回写真机复测 —— 2026-11-14 已验（Strata + 真 chat:serve）**：真机建冒烟任务 `task-3794f6d7-fe01-4ce4-a012-07b082b5f5d7`（标题带「冒烟：只验证验收回写链路」）→ 模型 `prts_task_list` + `prts_task_claim_done` → `/accept`。三条链路都落库，可逐条复查：
  - `skills.sqlite` `skill_events` seq 53–55：`skill.offered` 带 `taskId=task-3794f6d7…`（三条 active 技能在真实回合里被注入并记账，DESIGN-04 连接键成立）；
  - `emotion.sqlite` seq 55：`actor={component:'skill-outcome'}`、`payload={label:'欣慰',valence:0.5,arousal:0.35,reason:'任务 task-3794f6d7… 验收通过；在场技能：sk-6eada982-、sk-9a4d0782-、sk-30157493-'}`（DESIGN-05）；
  - `memory.sqlite` `memory_events` seq 1266：`fact.asserted`，`fact-cace207a`，`subject=我 / predicate=做过 / confirmation_basis=verifier / provenance=inferred / slot=任务标题 / derived_from_task_id=task-3794f6d7…`（DESIGN-08；经验事实在**远端 serve 进程**里写出，正是上一轮缺 `memory` 接线时被跳过的那一步）。
  即上一轮挂账的「接线已通、行为未验收」由此核销；也顺带修正上一轮的口径：serve 缺 `memory` 时被跳过的是**经验事实**，`skill-outcome` 情绪当时仍会写（它只依赖 emotion 库）。

- [x] **默认沙箱的风险可见化 + 工具面清单自证 + 文档失真题（2026-11-14 审计后修）**：审计实测默认 `local` 后端**没有读隔离**——模型 shell 能读 `C:\prts-data\secrets\deepseek.key`（`READ_OK len=35`），Low IL 只挡它连所有者管道，不挡读文件。默认值按 §E 的决定维持 local，因此只在启动时把风险说出来：新增 `src/sandbox/backend-warning.ts` 的纯函数 `readIsolationWarning`（local 返回一行含数据根与 appcontainer 出口的 `console.warn`，appcontainer 返回 undefined），`startRuntime` 在解析后端后调用。同轮修 `toolNames` 漏 `prts_subtask`（注册回执 29 vs 实际 30，与 `start.ts` 自己的「漏一个工具集断言就静默变绿」注释冲突）：`createSubtaskTool` 补 `names`，`start.ts` 的 `toolNames` 汇入。回归：`test/sandbox/backend-warning.test.ts` BW1—BW3、`test/runtime/tool-surface.test.ts` TS1（均先红后绿）。**文档失真四条同轮修正**：README 的「local 写不了工作区」（实测可写，真正的差异是无读隔离）与「联网工具需 `PRTS_WEB_SEARCH` 挂载」（实际按 `secrets/firecrawl.key` 挂载）；AGENTS 的 `prts verify`（无此命令）与 P0-2b「未做」（已在 `src/memory/session-purge.ts` + `/forget-session`）；另修 AGENTS 的 K2a 覆盖范围（net 早已纳入，只有 exec/system/tool 未管）与任务工具数 13→14。**同轮测试稳定性**：全量首跑暴露 `emotion-memory.test.ts` ME7 用真实时钟测 50ms 冷却——并发负载下两次 fire 间隔被拉长，冷却内也写了第二条（假红）；`attachMemoryInjection` 增可选 `now` 注入（缺省 `Date.now`），ME7 改为逐毫秒推进（40ms 内不写 / 60ms 写），确定性通过。修后全量 **1228 pass / 0 fail**（103.5s，228 个测试文件）、`tsc -p .` exit 0。

- [x] **`chargeUsage` 接线：预算开始真的生效（D5，2026-11-14）**：此前 `ledger.chargeUsage` 在 `src/` 零调用点，usage 恒 0，`/budget` 设了也不会有任何效果。现在 `start.ts` 在**回合边界**（`agent/turn-stopping`）把本回合用量写进绑定任务：`rounds` +1（一次回合，不是一次模型调用——工具循环一回合可能多次调模型）、`ms` = `agent/inbox/claimed` → turn-stopping 的墙钟、`costUsd` = 该回合每个 `agent/assistant-stream` usage chunk 经 `priceOf` 折算后累加（与 cost.sqlite 同一价表；单价未配为 0）。只为 `taskForSession(sessionId)` 有绑定的会话计费（时钟/子任务会话不绑定），写失败只打日志、不改回合结果。回归 `test/runtime/task-usage-charging.test.ts` U1（rounds/ms/costUsd）/ U2（未绑定不计）/ U3（`maxRounds=0` → blocked，by=system）；`task-loop` 负向⑥改为查 `task.noted` 事件正文（不再钉 revision 差值——每回合会多一条 `usage.charged`）。全量 **1231 pass / 0 fail**（101.7s，229 个测试文件）、`tsc -p .` exit 0。**真机冒烟（同日晚）**：真 `chat:serve` + Strata，`/task 用量计费真机冒烟（D5）` → 一句「好了」的回合结束后账本 usage = `{"costUsd":0,"rounds":1,"ms":3031}`（task-f8f9a908，随后 `/cancel`，costUsd 0 因单价未配）；即真实入口的回合边界计费成立。**仍未做**：consolidation 侧费用（`cost.record` 只记 `kind:'model'`）；`PRTS_PRICE_*` 未配时 usd 恒 0。

- [x] **模型 profile 两个入口统一（2026-11-14 审计修正）**：此前只有 `chat-serve.ts` 读 `<dataRoot>/model-profile.json`；而 `prts-chat.cmd` 跑的是 `npm run chat`（`chat-main.ts`），所以桌面端或 `/model` 切到 Strata 后，用 .cmd 启动仍打官方端点——切换看起来「没生效」。**修法**：`src/runtime/model-profile.ts` 抽 `applyProfileEnv(dataRoot, env?)`（文件不存在返回 undefined、不接管；`undefined` 值用于清 `DEEPSEEK_BASE_URL`/`PRTS_LLM_MODEL`），`chat-serve` 与 `chat-main` 共用；`/model` 的提示文案改为「重启当前入口」。回归 `test/runtime/model-profile-apply.test.ts` MP1—MP4（strata 四项 env、无文件不接管、切回官方清变量、源码守卫两个入口都必须调）。全量 **1235 pass / 0 fail**（103.7s，230 个测试文件）、`tsc -p .` exit 0。

- [x] **巩固费用计量（V1-16 的另一半，2026-11-14）**：`cost.record` 此前只由对话 usage chunk 调用，`cost.summary().consolidation` 恒 0。**修法**：`TextGenerator` 加可选 `generateWithUsage`——Ollama 读 `prompt_eval_count`/`eval_count`，OpenAI 兼容读 `usage.prompt_tokens`/`completion_tokens`；后端不给就不记，**不估算**。新增 `withGenerationCost`（`src/cost/meter-generation.ts`），`start.ts` 的两处生成器（摘要工具、巩固调度器）都经 `meterGeneration` 包一层，记 `kind:'consolidation'`，单价用独立的 `PRTS_PRICE_CONSOLIDATION_INPUT_PER_M` / `..._OUTPUT_PER_M`（未配为 0，不拿模型价冒充）；记账失败只打日志，不改变生成结果。回归 `test/memory/generate-usage.test.ts` GU1—GU4、`test/cost/meter-generation.test.ts` CG1—CG5（含源码守卫两处都包）。全量 **1244 pass / 0 fail**（101.3s，232 个测试文件）、`tsc -p .` exit 0。**仍未做**：费用配额闸门（`cost.summary({capUsd})` 无消费方）与 owner 侧查看入口。

- [x] **上下文/压缩预算与 dsh-compaction-basic 同源（2026-11-14 只读核验后修）**：核验发现 PRTS 的压缩决策层拿装配层的 8192/2048 算阈值，而 DSH 实际用 maxTokens 16384 + headroom 65536 —— 1M 窗口下两者恰好一致（都 800k），窗口一小就分叉：131072 档 PRTS 阈值 104,857 vs DSH 49,152（2.1 倍）。后果不只是日志对不上：策略永不判 `compact`，而压缩后记忆回填开关（`compactPressure`）只在判 compact 时置位，于是**回填通道从未启用**（两轮验收日志各只有一行 `undetermined`，此后全是静默 skip）。**修法**：新增 `src/runtime/compaction-budget.ts`（maxTokens/headroom 与 DSH 同源，env 可覆盖、非法值报出），`start.ts` 用它；skip 决策改为「每会话变化时打一次」不再全静默；首次拿到窗口时按压力预算占比告警（131072 档 37.5% 触发）；`compactPressure` 全局布尔改为按会话 `Set`，`includeOwnSession(sessionId)` 按会话生效。回归：`test/runtime/compaction-budget.test.ts` CB1—CB6（含 `config/prts.yml` 与 DSH 源文件的双重源文件守卫、131072 下 66,660 判 compact 且旧算法对照判 skip）、`memory-inject-own-session.test.ts` MI-OS5（别的会话压缩不得放开本会话）。核验全文见 `docs/context-compaction-audit-2026-11-14.md`。
  **同日第二次修（博士指令「压缩改成按比例触发」）**：把固定 `headroomTokens=65536` 换成**窗口比例 1/16**（`DEFAULT_COMPACT_HEADROOM_RATIO`，可用 `PRTS_COMPACT_HEADROOM_RATIO` 覆盖；`PRTS_COMPACT_HEADROOM_TOKENS` 保留为显式固定值）。`config/prts.yml` 的 `compaction-basic.headroomTokens` 改成 `!!js Math.floor(Number(process.env.DSH_CONTEXT_WINDOW ?? 1000000) / 16)`，与常量同源，CB1 用源文件守卫钉住。数值：1M → 65,536（**与上游默认完全一致，大窗口行为不变**）、262K → 16,384、131K → 8,192；131072 档压力预算从 49,152（37.5%）变成 106,496（81.3%），压缩阈值从 49,152 抬到 104,857.6。**推算**（未实测）：同一份 27 轮填充的压缩次数应从 19 次降到 4–6 次、前缀缓存与成本随之改善——要实测必须重跑一轮，本轮按要求只改不跑。
  **仍未做**：262144 档验收、运行时对照两套阈值、比例余量对 API 成本的实测收益。

- [x] **退出竞态修复：记忆巩固调度器的 dispose 要等在飞的一轮（2026-11-14 晚，接线审计发现）**：
  真机 `/exit` 后偶发两行噪声——`[prts] memory scheduler run failed: database is not open` 与
  `[prts] consolidation cost record failed: statement has been finalized`。根因是 `dispose()` 只停定时器就返回，
  在飞的一轮在库关闭之后继续访问 store / 计量包装仍写 cost。修法：`MemoryScheduler.dispose()` 改为
  `Promise<void>`，abort 后**等在飞一轮收口**（上限 `DISPOSE_WAIT_MS=5s`，模型调用不能被无限等）；
  `startRuntime` 的 dispose 改成 `await memoryScheduler?.dispose()` 再关库，并把 `cost.close()` 挪到最后（记忆库之后）。
  dispose 之后残余失败不再打日志（预期行为，不是故障）。回归 `test/runtime/memory-scheduler.test.ts` **SCH9**
  （先红后绿：dispose 不得提前返回、关库后不得再报 run failed）。真机对照：`verify:skill` / `verify:emotion`
  修前各打两行噪声、修后 0 行；全量 **1294 pass / 0 fail**、`tsc` 0。
- [x] **全量基线 1317（2026-11-14 晚本轮实测）**：`node --test --test-concurrency=4 "test/**/*.test.ts"`
  → **1317 tests / 1317 pass / 0 fail / 156.9s**，`tsc -p .` exit=0。18:00 那次 1294 之后又进了 8 个提交
  （persona 热切换、情绪峰值采样、摘要回表、P1a 时间线索、P1b 多样性、向量腿两轮 docs），
  本轮一次跑完确认无回归。**此前 TODO 记的 1294 已滞后 23 个测试**，引用时用这个数。

- [x] **接本地 Strata：装配窗口与后端上限不一致、嵌入默认抢显卡（2026-11-14 排查后修）**：
  现场证据与「已核实 / 推算 / 未知」全文见 `docs/strata-local-integration-2026-11-14.md`。两条改动：
  1. **探针读后端真实上限，启动前收紧装配窗口**：`GET /models` 正文里的 `data[].meta.n_ctx`（Strata `serve/server.py:7770-7787`，
     等于引擎 `--max-context`）此前没人读；装配窗口只认 `DSH_CONTEXT_WINDOW`——profile 写 262144、引擎按 65536 起时，
     超出的请求只在后端被拒。新增 `parseBackendMaxContext` / `clampContextWindow`（`src/runtime/model-probe.ts`），
     `start.ts` 在 `boot()` **之前**把 `min(配置, 后端上限)` 写回 `DSH_CONTEXT_WINDOW`——`config/prts.yml` 的
     `defaultContextWindow` 与 `headroomTokens` 都从这一个变量求值，只改一处就又是两套预算。只在「配置 > 后端」时收紧并打一行说明；
     后端更大/相等、没报上限、不可达一律不动（活着的端点不因正文读不出被判成没起）。回归 MP8—MP10。
  2. **嵌入默认只用 CPU**：`OllamaEmbedder` 新增 `gpuLayers`（Ollama `options.num_gpu`），默认 0；`PRTS_EMBED_GPU_LAYERS=<n|auto>`
     显式放开（`env-registry` 登记为 `means-off`，0 是合法值）。理由：bge-m3 在 CPU 上约 20ms/条，而 Ollama 会在报
     `free="14.4 GiB"` 之后把 25/25 层放上卡（`C:\local-llm\ollama-serve.log:230,691`）——WDDM 下它看不到 Strata 已占的约 15 GiB。
     运行时与 `prts memory embed` 共用这条默认。回归 OE1—OE4。
  **仍未做**：profile 的 `maxContextWindow`/`workingContextWindow` 拆分、冷启动 120k 一次性预填、
  桌面磁贴文案（`C:\prts-desktop` 有未提交 UI 改动，不碰；**实测仍写 256K**：`renderer/index.html:98` 的 `/model strata` 按钮，
  与 128K 工作窗口不一致，等 UI 工作线解冻再改）、0x116 的 WinDbg 根因。
  **页面文件（2026-11-14 晚，已解决）**：先试「自动管理」（17:15 重启后复测仍是 3968 MB / 65.5 GiB——按需增长、不预分配）；
  17:25 改为**自定义 32768 / 65536 MB** 并二次重启，实测 `AllocatedBaseSize = 32768 MB`、**commit 上限 93.6 GiB / 空闲 85.1 GiB**、
  C 盘空闲 146.2 GB。Strata 长跑的 commit 前提已满足。
  **探针（17:30–17:32）**：8 轮 43k→127k + 一次**冷预填 124,413 token（31s）**全过；commit 最低 21.34 GiB、
  GPU 最低 1,346 MiB；引擎无 WARNING / 无重启，系统无新增 1001/41 与 dump；Strata 已停、GPU 回到 15,341 MiB。
  对照：同规模上一轮在 65.5 GiB 上限下只剩 0.7–1.07 GiB——32 GB 页文件把余量抬了一个量级。
  仍未验：27 轮 V1-08 长跑；三次 0x116 的多轮 KV 复用路径极限也未覆盖。
  **2026-11-14 晚追加（工作窗口定为 128K）**：博士决定「取 128K，仅试一次，失败就停下」。按此做了唯一一次真机试用：
  `strata-iq3_xxs-128k.json`（safe 副本只改 `--max-context 131072`）经 `start-strata.cmd`（新增两个可选参数：配置/日志）启动，
  短请求 + 44,856 token 冷预填 + 多轮从 44k 涨到 127,188 token，**10 次请求全过**、每轮答对开头 `Line 00001`、引擎无重启、
  日志无 WARNING、GPU 余量 960–1013 MiB、commit 0.7–1.07 GiB，系统无新增 1001/41/153 与 dump。
  PRTS 侧冒烟（临时数据根 + profile 选 strata）一问一答成功，启动行显示「本地 Strata（128K 工作窗口）（窗口 131072）」。
  `src/runtime/model-profile.ts` 的 Strata 预设随之改为 `contextWindow: 131072`。证据：`C:\local-llm\logs\strata-serve-128k.log`、
  `C:\prts-ops\strata-128k-trial-1705.log`。**边界**：多轮阶段主要命中前缀缓存，冷启动 120k 一次性预填未测；
  这不是 27 轮长跑的证据；commit 余量全程 <1.1 GiB，页面文件仍是下次长跑前该先解决的环境项。

- [x] **挂账收口（2026-11-14 session P：先起 Strata 再按序解决）**：本会话按顺序逐条处理，证据逐条附下。
  1. **费用配额闸门 + owner 查看入口（已做，V1-16 闭环）**：新增 `src/cost/gate.ts`（`checkCostGate` / `resolveCostCap` / `renderCostReport`）。
     只有显式配 `PRTS_COST_CAP_USD` 才启用，`PRTS_COST_SINCE` 圈试用窗口，`0` 是合法额度，写错进 `problems` 并在启动时打出来。
     两个消费点：`chat.ts` 每回合 followup 之前（含 `/dispatch`）、时钟 `attachWakeClock` 的 `canSpend`；超限**不发**、费用库读不出来**放行 + 告警**。
     `/cost`（owner）打两个账户 + 额度剩余 + 今日；金额为 0 时说清是「没配单价」还是「没花钱」。
     同轮修一个计量缺陷：`CostBucket` 新增缓存读/写两列——本机 Strata 的 Anthropic 端点实测返回
     `usage:{input_tokens:1, cache_creation_input_tokens:5682}`，此前 summary 只累加 `input_tokens`，
     看起来像「199,410 输入 token」而实际 prompt 全在缓存列。真机实测（临时数据根 + Strata）：首轮花掉 `$0.000806`，第二轮被拒并给出 `/cost` 出口。
     回归 `test/cost/gate.test.ts` CG-G1—CG-G6。
  2. **模型后端不可达可见化（已做）**：`src/runtime/model-probe.ts`。启动时只探显式配的 `DEEPSEEK_BASE_URL`（官方端点跳过），
     不可达打一行含 URL / 原因 / 修复方式的警告且**不阻断启动**；回合停滞（`PRTS_TURN_PROGRESS_MS`）时再探一次，
     把「后端没起来」与「模型在生成」分开，结果晚于收敛则丢弃。真机：`DEEPSEEK_BASE_URL=http://127.0.0.1:18080` →
     `模型后端不可达（… 探测 …/models 失败：ECONNREFUSED）`。回归 `test/runtime/model-probe.test.ts` MP1—MP7。
  3. **会话日志保留策略（已做）**：`src/runtime/session-retention.ts` + `/sessions`（末尾汇总体量/过期数）+
     `/sessions prune [天数] [--yes]`。策略是「只提示、不自动删」——会话日志同时是 DSH 持久状态与记忆原文来源，删掉没有归档可回滚；
     过期用 `session.v4.jsonl` mtime 判、live 永不参与，`prune` 再经 `purgeSessions` 写锁复核。
     回归 `test/runtime/session-retention.test.ts` RE1—RE8。
  4. **技能 candidate 3 条评估（已做）**：`sk-d71553da`（归档对账，本轮实跑验证后采用）、`sk-660a94b8`（报告不动点口径，task-819ec056 实测后采用）、
     `sk-9af1f787`（磁盘占用快照口径，触发条件从未出现且与前者重叠，否决并写明理由）。库内 `verifyChain` ok（62 事件）。
     为取证顺带修正参考库清单失真：磁盘 30 个目录 vs 文档记 13 个 → 补录 14 条（commit + LICENSE 实测，「未评估」如实标注）。
  5. **lonely-facts 阈值（已核查，保持 0.6 不变）**：生产 59 条事实最高 importance 0.542、无一条 ≥0.6 → 该路径当前不触发。
     判定为策略不是 bug（importance = 0.5 + valence×0.35，0.6 要 valence ≥ 0.29，而 0.542 是弱正向噪声，降到 0.5 会念叨操作细节）。
     改为可观测：`/clock` 打「惦记候选 N 条（阈值 / 有效事实数 / 最高重要性）」，阈值解析统一在 `resolveFactMinImportance()`。
     回归 `test/memory/lonely-facts.test.ts` L7/L8 + `test/cli/clock-fact-stats.test.ts` CLK21—CLK24。
  6. **bge-m3 向量缺口回填（已做）**：`fact 45→59`、`turn 256→312`（缺口 14/56 全补，failed 0），
     `mem_vectors` 现与有效事实/回合一一对应；真机语义检索复测「相机镜头 / 咖啡口味 / 工作区路径」三问均有命中。
  7. **V1-08① 262144 真实窗口**：见下条实测记录。
  **仍未做（不在本会话）**：§B 盲评（博士决定暂缓）；§F 四项外部条件（V1-07 / V1-13 / V1-12 停机权误报率 / V1-16 费用分账）；
  **K5/K3 未进生产入口**（无 manifest、`integrity.*` 事件 0；`Supervisor.start` 只被测试调用，`StopController` 只挂在 `src/runtime/main.ts`）；
  V1-08② 跨天说出未完成事项；LongMemEval any8 45.09% 与 P2b 中止回合；`PRTS_PRICE_*` 仍未配 → 生产 usd 与预算 `costUsd` 恒 0（token 与 rounds/ms 已真）；
  §D V1-18 扩样 100+（NInfer 崩溃，冻结）。

- [x] **appcontainer 三档端到端 —— 全段已验（2026-11-09）**：**confine 层已有真机证据**——`mode: 'read-only'` 下 pwsh 写工作区被 OS 拒（`test\sandbox\live-wiring.test.ts` 新增 pwsh 用例；pwsh 7.6.9 实测：版本可读、workspace-write 能写、越界写与读密钥 denied）。
  新增 `test\runtime\sandbox-mode-live.test.ts`（live）：SM1 部署默认档位可 resolve 出（不是 undefined）；SM2 写 `sandbox/mode` 事件后 `sandboxModeFor` 立即跟上、**第二次切换覆盖第一次**；SM3 档位 per-session 不串。
  依据：`chat.ts:670` 的 append 与 DSH 官方写路径（`dsh-sandbox-policy/lib/index.js:40-42` 的 `setSandboxMode`）是同一行代码，`start.ts:193` 的 `resolveSandboxMode` 调 `ctx.sandboxPolicy.resolve`。
  **「切档 → 模型真写 → 被拒 → 审计留痕」整段也已验**（同日）：真机 `/sandbox view` 后让模型调 write，文件未创建、模型正确报因，审计链出现 `tool.denied`（actor `model`，`reason: sandbox-mode:read-only`，`tool: write`）。
  这一条**原先不成立**——sandbox 拒绝由 DSH 的 fs 后端自己拒、不经过 `Authority.guard`，所以 K4 一条记录都没有。修法：新增 `src\runtime\tool-denial.ts`（判定纯函数）+ `start.ts` 的 `tools/result` 钩子补写审计。回归 `test\runtime\tool-denial.test.ts`（TD1—TD4）
- [x] **V1-08 ① 超窗口 3 倍仍答对 5 约束**（2026-11-14 本地 Strata 实跑）：
  `V108_LOCAL=1 node scripts/verify-v1-08.mjs` → **A1 PASS**（吞吐 213004 / 注入 24204，各 ≥ 24000）、
  **A2 PASS**（会话日志命中 `compaction/summary`）、**A3 PASS**（5 约束全答出）。24 轮填充，窗口 8000。
  同轮修好产品路径：`config/prts.yml` 的 llm-deepseek 补 `maxTokens: 16384`——缺省 256000 时
  262144 窗口的 pressureBudget 是 **−59392**，切本地后端压缩永不触发；不变量由
  `test/runtime/compact-budget.test.ts` C1—C3 守住（漏写或取值挤爆任一侧都红）
- [x] **V1-08 ② 跨天新会话说出未完成事项**（2026-11-21 `2630ded` 已验收 PASS）：`scripts/verify-v1-08-crossday.mjs` 脚本化与官方 API 真机双通过（B1—B3）
- [ ] **模型后端不可达：真实症状是「120 秒静默」，不是「空 turn-end」**（2026-11-14 记录，
      本轮探针复核更正）：`C:\prts-data\model-profile.json` 选 `strata`（`baseUrl`
      `http://127.0.0.1:8080`）而 Strata 未运行时，用户看到「已连接但发消息没反应」——
      **这个症状成立，但归因记错了**。探针实测（`.rivet/scratch/` 一次性脚本，跑两次：
      `127.0.0.1:1` 与 `127.0.0.1:8080`，后者完全对齐原场景，8080 实测未监听）：
      ① `settled === false`，`onTurnEnd` 收到的是
        **`[回合未收敛：等待超时且无任何输出]`**（非空）——`90dff61` 的条件
        `turnText === '' && !settled` **确实命中**，不存在「空 turn-end」；
      ② `agent/error` 事件 **1 条**，不是「全程无 error」；
      ③ 18.5s 完成（探针把 `PRTS_TURN_TIMEOUT_MS` 设成 15s）。
      另核：`terminal-server.ts:291` 的 `pushTurnEnd` 原样透传 `eventPush('turn-end', text)`，
      不截断、不丢文本。所以原记录里的三句描述（空 turn-end / 无 error / 只能靠猜）
      在服务端路径上**均不成立**。
      **真正的缺陷是延迟**：默认 120s 超时下，这 120 秒里只有 `phase:'idle'`，用户无从
      判断是「模型在思考」还是「后端没起来」，120 秒后才收到那行超时文案。
      修法因此不是「补空回复兜底」（已有，且已验证生效），而是**让不可达快速可见**。
      **已落地（2026-11-13）**：`waitIdle` 增加第三可选参 `onStall`（纯轮询回调，不传则零副作用），
      `runChat` 用 `lastOutputAt` + `stallHinted` 保证一轮只提示一次；阈值 `PRTS_TURN_PROGRESS_MS`
      （默认 20000，`<=0` 关闭，非法值回落默认）。提示只走 `deps.out`（`[prts]` 前缀），
      不进 `replies`/`onAssistantDelta`，不终止回合、不改 settled、不新增轮次。
      验证：`test/cli/turn-progress-hint.test.ts` 5/5 绿（13.9s）；全量 1154 pass / 0 fail。
      **仍未做**：启动时对 `baseUrl` 探一次 `/models` 的彻底做法（`createOllamaProbe` 可复用），
      以及「中途挂掉」的独立检测——前者只覆盖启动期，后者目前只有上面的 20s 提示。
- [x] **「error 提前收敛回合」这条路已被实测证伪**（2026-11-13 时间线探针）：
      曾有一个假设——`agent/error` 已经产生，但 `waitIdle` 唯一判据是 `agent.status==='idle'`，
      所以让 error 让回合提前收敛就能消除静默。探针（`.rivet/scratch/` 一次性脚本，指向
      `127.0.0.1:1` 必然 ECONNREFUSED，`PRTS_TURN_TIMEOUT_MS=12000`，每 200ms 采样 status）
      实测时间线：**`agent/error` 发生在 15398ms**；`status` 从 200ms 到 15454ms **全程 running**，
      只变了一次 `running → idle`；`settled=false`；总时长 15518ms。
      结论：**error 产生在回合即将结束的那一刻，不早于 `waitIdle` 超时**（12s 超时 + 最多 3s
      日志兜底 ≈ 15s，对得上）——没有可以提前收敛的信号，`waitIdle` 的判据没有错。
      `AgentStatus` 也只有 `idle|running`（`node_modules/@deepseek-ai/dsh-agent/runtime-types.d.ts:115`），
      不存在「status 卡在别的值」这回事。
      真正的延迟在**上游 provider**：ECONNREFUSED 本应立即失败，实测要 ~15s 才 emit `agent/error`
      （疑为重试/退避，未定位到具体参数）。这条决定了一件事：`PRTS_TURN_PROGRESS_MS` 默认 20000
      在「15s 就失败」的场景下**来不及触发**，只有默认 120s 超时才用得上——若要让短超时场景也有
      反馈，阈值应低于 provider 的失败延迟，或改成「可配 + 按超时比例联动」，两者都未做。
- [x] **`chat:serve` 的管道提示与行为不符**（2026-11-14 实测，2026-11-13 修复）：启动打印
      「（只接受一个客户端；断开后服务退出）」，但实测客户端断开后服务端继续 `accept()` 下一个
      ——同一 endpoint、同一管道名连两次，两次都拿到 `/tasks` 响应。
      文案会把排查引向「重连必然 ENOENT」的错误结论（本轮就被它误导过一次）。
      要改的是文案，不是逻辑：真实语义是「同一时刻只服务一个客户端；断开只结束本代，服务继续等下一个」。
      **已修**：文案抽成 `src/runtime/terminal-server.ts:117` 的纯函数 `serveBanner(pipeName:)`，
      `src/cli/chat-serve.ts:82` 改为调用它。抽出来的原因是 `chat-serve.ts` 是顶层执行脚本
      （顶层 `process.exit(2)` + `await startRuntime`），`test/` 下无任何文件 import 它，
      文案断言只能落在可安全 import 的模块上。「调用点是否真的调用了」**无法被测试覆盖**，
      只能靠人工核对上面那个 file:line。行为对照复用 `test/runtime/terminal-pipe.test.ts`
      既有的「⑧ 断开重连」用例。
- [x] **V1-06 的提炼质量（2026-11-13，Strata 真机）**：`scripts/verify-v1-06-extract.mjs` 全判据走完——
  12 turn（10 事实 + 2 噪声）→ `OpenAIGenerator`→Strata `consolidateFacts` → 命中 10/10（判据 ≥9）、
  多余抽取 0 条、重启后 10/10 可检；3 条带更正标记的对话 turn 经**真实抽取**触发 `supersedeSameSlot`
  （slot 复用全对：宠物名/咖啡/实验室）；`deleteFact` 3 条后索引与 active facts 均消失。
  局限：标注集是人工构造的干净样本（每 turn 一条事实、措辞规整），噪声/混排/长对话下的抽取退化未测

## D. 冻结（库层保留，生产运行时暂不接线；冻结 ≠ 废弃）

- [ ] **V1-18 扩样 100+**：NInfer 每 9–14 分钟 CUDA 崩溃；2026-11-24 本机 RTX 5080 在 Gen 5 Riser 下 `llama-sage-q4` 连续批跑触发第 7 次 `0x116`。2026-11-25 锁 `PCIe Gen4 + ASPM=0` 后已双路径复验通过（360W 4K FurMark 20 min `Replays 0→0` + `llama-sage-q4` 50 题 A02 `50/50 PASS`、`Replays 0→0`、`nvlddmkm=0`）。解冻条件：按需排期直接重跑 `scripts/v1-18-watchdog.sh`（可选本机 `llama-sage-q4` 或 DeepSeek API）。
- [ ] **按需双回路渲染（`src/persona/dual-loop.ts`）**：库层与单测已过（`test/persona/dual-loop-p3a.test.ts`），生产运行时未调用。冻结原因：V1-03/04 盲评暂缓且本地单卡需优先保响应延迟与预算。解冻条件：博士重提 V1-03/04 盲评，且 V1-16 7 天费用基线确认有双倍调用余量。
- [x] **外部静态知识库（`src/kb/`）**（2026-11-23 T2-a 解冻）：页段级引用（`page` 列 + 字符区间，旧库自动补列）、模型面只有 `prts_kb_search` / `prts_kb_read_chunk` 两个只读工具、外部文献命中经 `Authority` 打会话 external 污点（接入既有 capability × taint 矩阵）、所有者命令 `prts kb ingest/list/search`（`.md`/`.txt` 零依赖；PDF 走 `--pdf` + 本机 python + pypdf，仅导入期）、`archive.ts` 导出/导入按一致性副本 + sha + 条数核对。回归：`test/kb/kb-page.test.ts`（KB4–KB6）、`test/kb/kb-tools.test.ts`（KB7–KB10）、`test/cli/kb-command.test.ts`（KB11–KB13）、`test/archive/kb-archive.test.ts`（KB14）、`test/runtime/tool-surface.test.ts`（32 个工具）。
  **20 题实证核查已跑（2026-11-24，PASS）**：3 篇 arXiv 论文（freeform singlet / blazed grating / adaptive lens），15 道可答题检索定位 **15/15**、5 道诱导题拒答 **5/5**（0 捏造）；模型引用诊断 14/15（A01 引到同一事实的结论段）。冻结件 `bench/kb-a02-frozen.json`，脚本 `scripts/freeze-kb-a02.mjs` / `scripts/verify-kb-a02.mjs`，证据 `C:/prts-benchmark/kb-a02-2026-11-24/verify-result.json`。**未做**：扫描版 PDF 的 OCR；语义/重排检索（仍是 FTS+LIKE）。
- [ ] **外部事件摄入快筛（`src/proactive/event-intake.ts`）**：规则快筛与沉默预算接口已建（`test/proactive/event-intake-p2c.test.ts`），无外部 webhook/邮件/文件系统事件源接入。解冻条件：V1-07 7 天对话内主动回忆试用达标（≥70% 恰当）并确定首个外部事件源后接入。
- [ ] **物理设备 Digital Twin 真实驱动源（`src/devices/twin.ts`）**：状态核对、高危确认令牌与安全复位已接面板 `query`/`mutate`（`test/devices/digital-twin-p3d.test.ts`），但无真实硬件插件注册（架构需求 §8 明确设备控制不入第一版）。解冻条件：第一版 V1 全部收官且有具体实验/家居设备接入需求时以独立插件实现。
- [ ] **演进双门禁自动触发与 `MetaAssetGraph` 注入（`src/skills/evolution-gate.ts` / `meta-graph.ts`）**：哈希链库与面板审批已通，但未挂自动提炼与 `assembly.ts` 注入。解冻条件：积累 ≥20 条真实 `inferred + verifier` 任务经验事实、具备可冻结的真实历史回归样本集后启用。
- [ ] **LongMemEval 24.6 万条全库认知编译实测**：30 题单题小库 A/B 已过，全库 `memory-s.sqlite` 尚未编译三投影。解冻条件：V1 日常试用启动后，先在基准库副本上跑零 API 成本的纯规则认知编译测全库 `any@8` 净增益，有效再议全量抽取。

## E. 可选决策

- [x] **K2b 默认后端：维持 `local`**（2026-11-14 定）——`prts-chat.cmd:9` 已在部署层设
      `appcontainer`，博士实际启动路径已走沙箱；改代码默认只影响「绕过 .cmd 直接 `prts chat`」，
      收益是两条路径一致，代价是非管理员环境多一条 icacls 失败面。要一致就先让 .cmd 成为唯一入口
- [x] **`PRTS_STRICT_PLUGINS` 维持默认关**（2026-11-14 定）——`start.ts:175` 的理由仍成立：
      插件名解析的是外部包，误报会让整个 PRTS 起不来，比少一个功能更糟；warn 已带缺失包名。
      等 V1-01 有真实插件装卸流程再重议
- [x] **`.rivet/` 不入库**（2026-11-14 定）——62M 里 32M 是运行时产物、23M+5M 是 `meridian.db`
      二进制；入库让 clone 与 diff 都背着它，且二进制冲突不可合并。`knowledge/` 363K 若真要留，
      拷进 `docs/`，不要靠取消整目录忽略
- [x] **Egress 防火墙默认策略：fail-closed 阻断**（2026-11-24 定）——`createEgressFirewall` 默认 `autoRerouteLocal=false`，命中凭据时阻断并仅给出可降级提示，不静默改路或外泄原文
- [x] **`mem_facts.pinned` 权限归属：owner-only**（2026-11-24 定）——`src/memory/store.ts:2755` 已在库层强制 `pinFact`/`unpinFact` 仅允许 `owner`，模型侧仅可调用 `proposePinFact` 置 `proposed_pin=1`
- [x] **`T0-a` 启动脚本单价与本地零计费守卫**（2026-11-24 定）——`prts-desktop.cmd` 与 `prts-chat.cmd` 用 `if not defined` 配齐 `PRTS_PRICE_*`、巩固单价 `0` 及 `PRTS_COST_CAP_USD=10`（`PRTS_COST_SINCE=2026-11-24T00:00:00+08:00`）；`resolveActiveModelPrice`（`src/cost/pricing.ts`）确保本地预设（`placeholderKey !== ''`）默认不套云端单价（token 如实记录、usd=0，显式 `PRTS_PRICE_APPLY_LOCAL=1` 才按价表算）

## F. 需外部条件

- [ ] **V1-07** 7 天试用 / **V1-13** 连续 7 日 / **V1-12** 停机权真实误报率
- [ ] **V1-16 费用分账**：7 天试用的模型费用 vs 巩固费用分开计量、不超冻结额度

## G. 后续插件（新增工作线）

- [ ] **语音插件（原 V1-11）**：按键说话往返、播报可打断、打断不取消任务。
  作为 V1-01 插件机制的首个真实用例——它能把「可选功能插件化」从判据变成实践

## G2. 「更像人」的三个架构缺口（2026-11-09 评估结论）

结论原文：**学得会了，但还是不会自己动。** 三条按「改动性质」排序——第一条是产品边界，后两条是接线。

**状态（2026-11-11）：§G2 全部闭环。** ① 时钟 / ② 跨模块耦合（含 M→E）/ ③ 效果反馈 / ④ 长时间未见 / 学习→情感 / 记忆↔学习 均已落地并验证（全量 1035/1035）。人格基础（记忆/情感/学习耦合）至此接通——下一步是 §B 的盲评重跑，人格文本两处小修已于 2026-11-11 完成（见 §B V1-03 条目）。

- [x] **① 时钟 / 自主唤醒（2026-11-10 落地，方案 B 离屏自主）**
  **落地**：`src\runtime\wake-clock.ts`（调度）+ `src\runtime\start.ts`（接线）；
  单测 `test\runtime\wake-clock.test.ts`（W1—W9）、live `test\runtime\wake-clock-live.test.ts`（CL1，真起回合 + 审计留痕）。
  **博士批准的取舍**：方案 B——时钟自己起离屏会话（`prts-clock-<ts>-<rand>`），
  不依赖任何活跃会话，客户端断开也能触发。
  **四项语义**：① 会话身份每次唯一（复用 id 会撞 `SessionAlreadyExistsError`）；
  ② **不绑任务、不动账本**（自主回合只说一句话，不产生工作项）；③ 审计 actor
  `{kind:'system',component:'clock'}`，事件 `clock.fired` / `clock.stopped`；
  ④ 费用走 dsh 自己的 usage 记录，不记进任何任务预算。
  **节流与自停**：`PRTS_CLOCK_MIN_GAP_MS`（默认 30min）、`PRTS_CLOCK_DAILY_CAP`（默认 8）、
  连续失败 3 次自停（不自动恢复）。数据源：`mem_intents` 到期 + 停滞任务
  （blocked/verifying 超 `PRTS_CLOCK_STALE_HOURS`，默认 2h）。
  **首版只说不做**：正文明确「不要调用工具」，且不改变模型可调用面——K2a 照常兜底。
  `PRTS_CLOCK=off` 关闭；测试上下文默认关（`NODE_TEST_CONTEXT`），live 测试用 `PRTS_CLOCK=on` 打开。
  **未做/已知**：`PRTS_CLOCK_STALE_HOURS=0`
  表达不出来（`envNum` 要求 `>0`，传 0 静默回落 2h，已实测）。
  **2026-11-13 已改判**：搬进专用解析函数 `resolveClockStaleMs`（0 原样返回，
  消费端 `collectStaleTaskReasons` 显式返回空），并纳入 env 数值解析守卫，
  改坏会红——见 §J。
  ④「长时间未见」情感事件源已于 2026-11-10 接上（DESIGN-06，见 §G2 ④ 条目）——
  寄生时钟 `onTick`，只写情绪不说话，不占 dailyCap。
  **2026-11-10 补第三路数据源「惦记着的事」**：`MemoryStore.lonelyFacts`（`store.ts`）——
  读 `importance` + `last_access_ms`，是唯一一条**不看时间截止**的理由。阈值
  `PRTS_CLOCK_FACT_MIN_IMPORTANCE`（默认 0.6，基线 0.5 的事实不进候选）、
  `PRTS_CLOCK_FACT_IDLE_DAYS`（默认 14）；去重复用 `proactive_mentions` 的冷却（7 天），
  不另造一套。一次只挑一条、提过就闭嘴。测试 `test/memory/lonely-facts.test.ts`（L1—L6）+
  `wake-clock-live.test.ts` 的 CL2（真机起回合 + 冷却生效）。
  **注意**：生产库现有 9 条事实 importance 全是 0.5，**这条路径目前不会触发**——
  要么等新事实（情绪写入后 importance 可 >0.6），要么回填旧数据（未做）。
  **2026-11-11 自主性第二步（L2a/L2b）：自主会话的工具面白名单（机制边界）**——
  `src\runtime\clock-tools.ts` + `start.ts` 的 `agents.create({setup})`：离屏会话在发布前
  调 `tools.restrict({ allow })`，名单外的工具对它**不可见**。此前 L1 的「不要调用任何工具」
  只是正文请求（机制上全量工具可用），这一步把边界从提示词搬到机制。
  白名单 6 个：`prts_memory_recall` / `prts_session_recall` / `prts_task_list` /
  `prts_intent_list` / `prts_skill_list`（五个只读）+ `prts_intent_create`（唯一的写：
  给自己安排未来提醒，写 `mem_intents`，博士可 `/intent` 查看与取消）。
  两条工程约束：① **名单与真实注册集合取交集**——技能链断/记忆库打不开时那些工具
  根本没注册，而 `restrict` 对未注册名抛错；直接交静态名单会把「一个模块降级」放大成
  「时钟每次 tick 失败、连续失败后自停」。② 降级兜底——`restrict` 仍失败时退**空集**重试
  （更窄，绝不更宽），同一轮提示词跟着降级，不再宣称工具可用。
  回滚开关 `PRTS_CLOCK_TOOLS=off`（只认字面量 off，拼错保持收紧）。
  **验证**：CT1—CT4（常量与 env 语义）、G1—G7（条件注册 / 降级 / 提示词与机制一致）、
  CL5—CL6（真实运行时：`prts_intent_create` 真落库 / `pwsh` 不执行、文件不产生）。
  **未做**：L2c（写文件/跑命令）、L2d（账本状态机）仍不开——判断力未验证。
  **2026-11-11 自主性第三步（反馈闭环）：应答闸门（DESIGN-09）**——
  时钟开始看自己说的话有没有被接住。`wake-clock.ts` 新增 `deps.lastOwnerTurnAtMs`
  （口径复用 `MemoryStore.lastOwnerTurnAtMs`，排除 prts-clock-*/subtask-*）与
  `deps.silentLimit`（默认 2，0=关闭）；`stats.unanswered` 记连续未获回应的开口数。
  规则：**有到期项时**判断「上次开口之后博士有没有说话」——没有则 streak+1，有则归零；
  连续到 `silentLimit` 次只保留 `kind==='intent'` 的到期项（博士自己定的时间承诺必须准时），
  其余（停滞任务/惦记的事）闭嘴，直到博士开口。due 为空时不累积 streak——
  闲置一夜后第一次有到期项不该被误挡。
  **验证**：W13—W17（单元）+ S1—S6（`test\runtime\clock-silent-limit.test.ts`：默认阈值、
  streak 单调、缺 `lastOwnerTurnAtMs` 时闸门不工作、0 关闭、`parseSilentLimit` 允许 0）。
  接线：`start.ts:1452` 传 `lastOwnerTurnAtMs`、`:1453` 传 `silentLimit`；
  `PRTS_CLOCK_SILENT_LIMIT` 单独解析（`envNum` 要求 >0，传 0 会被静默吃掉——第二个同类坑）。
  **未做**：回应质量（她只知道有没有人理，不知道自己说得好不好）。
  **2026-11-11 自主性第四步：`/clock` 观察位**——时钟会自主开口、会判断有没有人回应、
  会自停，但状态全在进程内（`WakeClockStats`），博士没有任何入口能看见。
  `/clock` 读 `stats()` 打 tick/开口/跳过/连续未回应/失败/上次开口/上次理由；
  `/clock tick` 手动跑一次并逐条报告投递内容（空结果会说明可能被节流或闸门挡住；
  `tick()` 抛错被兜住，不打崩 REPL）。未注入时钟时明确报「时钟未启用」，不静默。
  `ChatDeps` 新增可选 `clock?: WakeClock`（`chat.ts:848` 实现、`:1378` 分发）；
  `chat-main.ts:95` 与 `chat-serve.ts:135` 注入 `app.clock`——本地与远端两个入口都能看到。
  **验证**：CLK1—CLK4（`test\cli\clock-command.test.ts`）+ 写工补的 5 条边界
  （`test\cli\clock-command-cases.test.ts`：只读视图不隐式 tick、未自停不误报、tick 抛错后 REPL 仍可用）。
  **同日补 `/clock log`（历史面）**：`stats()` 只有当前进程的数，重启后「她昨天自动说了什么」
  就没了，而审计链里一直存着 `clock.fired`。`/clock log` 用 `AuditLog.open(dbPath,{readOnly:true})`
  的 `query({kinds:['clock.fired'],limit:10})` 读最近 10 条；库缺/只读失败/表空一律按
  「还没有主动开口的记录」，脏 payload（`event===null`）逐条跳过且不冒充记录。
  **历史面不依赖进程内时钟**：`arg==='log'` 分支在 `clock===undefined` 检查之前——
  `PRTS_CLOCK=off` 时恰恰最需要看昨天说过什么。`chat-serve.ts` 同步补 `dbPath`，
  远端客户端也能读。验证：CLK10—CLK12 + CLK13—CLK17（`test\cli\clock-log-history.test.ts`）
  + CLK18—CLK20（时钟关闭可读、脏 payload 不崩、usage 行可发现）。
  ——以下为落地前的判断，保留作背景——
  ~~现状：全仓无 cron/定时器~~（已过时，`memory-scheduler` 与 `wake-clock` 都是定时器形态）。
  现状：全仓无 cron/定时器（`grep -rn "cron|scheduleJob|wakeup|autonomous" src` 只命中注释与 memory 表的 CHECK）。
  所有"主动"行为都挂在 `agent/pre-step` 或 `agent/turn-stopping`，**必须先有人开口**。
  缺的是「无人时能否主动做事」这个产品决定 + 一个调度器组件。
  判据（待定）：24 小时内无用户输入时，能自己发起一次有意义的动作（提醒 / 整理 / 继续未结任务），且失败不放大。
  **前置**：先答"允许她在无人时做什么、范围多大、停在哪"，再谈实现。
- [x] **② 跨模块耦合（接线，成本低）** —— **三处全部落地**（2026-11-10）
  ~~情绪不调制记忆写入权重~~ / ~~`mem_facts.importance` 无赋值者~~ **已做**：
  `memory/lifecycle.ts:importanceFromValence`（valence +1→0.85、0→0.5、-1→0.15，夹 [0.1,0.95]）
  + `store.ts` 的 `consolidateFacts({ emotionValence })` 每批取一次
  + `memory-scheduler` 的 `currentValence` + `start.ts` 接线 `emotion?.get()?.valence`。
  **隔离约束没破**：记忆库仍不 import 情感库（`emotion/store.ts:24`），走的是取值函数注入。
  测试 `test/memory/importance-valence.test.ts`（P1—P3 纯函数 + E1—E4 端到端；
  E1/E2 带「权重被写小就红」的幅度下限，防止 0.4999<0.5 式的假绿）。
  **真机已验（2026-11-10）**：同一段对话用 `deepseek-chat` 真实抽取两遍——
  valence=+0.8 → importance **0.78**，valence=−0.8 → **0.22**（各 2 条事实，折算逐条一致，
  耗时 1.1s / 1.8s）。证明这条链路在真模型下成立，不只是 fake generator 里成立。
  **已知近似**：巩固是异步的，用的是**巩固那一刻**的情绪，不是原始对话发生时的——
  `mem_turns` 没有时间维情绪快照。回合刚结束那档误差≈0；启动 kick 补积压那档是近似。
  精确做法要在 turn 落库时记效价，是下一层的事。
  ~~剩两处：记忆命中不引发情绪；提到反复失败的项目时情绪有可观测变化~~
  **已做（2026-11-10，M→E，DESIGN-07）**：`runtime/emotion-memory.ts` 两个生产者——
  **想起**：memory-inject 新增 `onHits` 旁路（回调自吞 + 调用点独立 try/catch，
  情绪不成为记忆的新失败面），fact 类命中取注入序第一条 → 每条 fact 链上冷却 7 天
  （`lastEventAtMs` 扩展可选 refId 过滤，payload 加 `refId`，fold 不读 → 重建不变）
  → 「想起」+0.1/0.15；**顾虑**：独立 pre-step handler 注册在 memory-inject **之前**
  （waterfall 的 next() 后副作用逆注册序，外层后写——同轮两写顾虑覆盖想起），
  `trailingFailures ≥ 2`（先拒后收归零）+ 标题共享 token ≥2 或全标题包含 →
  无新结局不重写 → 「顾虑」-0.2/0.3。不做 importance 门控（命中面无该字段、
  生产全 0.5，门控=死边）。零新事件种类、零 schema、零新投影。
  **验证**：ME1–ME17 全绿，全量 **1020/1020**；`npm run verify:memory-emotion`
  27 项对照全绿、零真实模型调用（真实运行时想起+顾虑同轮两写、同会话去重、
  重启后链上冷却仍在、三库重建链逐字节不变）。
  设计文档 `设计和计划\PRTS-DESIGN-07-MEMORY-TO-EMOTION-2026-11-10.md`
  （参考库审查：29+11 仓无「回忆→情绪」「失败史→情绪」实现，自建；
  mood/冷却/阈值为待验证假设）。
- [x] **③ 效果反馈（2026-11-10 落地，归因这一半补上了）**
  原缺口：「这条技能用过之后任务成没成」——采用是闭眼自评，采用之后没有回音。
  **落地**：offer 载荷补 `{sessionId, taskId?}`（`skills/store.ts` recordOffered context）；
  注入层查 `ledger.taskForSession` 带任务上下文、(会话,任务) 去重 + 链去重防重启重复
  （`runtime/skill-inject.ts`）；读侧 `Ledger.outcomeEvents()` 窄口径结局通道 +
  `SkillStore.offers()` + 纯函数 `attribute()`（`runtime/skill-attribution.ts`）读时 join，
  零新事件种类、零新投影；`/skill show` 显示「任务归因：成功 X · 失败 Y（相关性非因果）」。
  **口径**：只认验收结局（owner-accepted / owner-rejected / verified ok±）；
  **claimDone 不算**——它是模型自报，判据要求 M 来自验收而非自述（做法句与判据句冲突时以判据句为准）。
  cancelled / stopped 不归因；无 taskId 的 offer 计 N 不归因；不溯及历史。
  **验证**：设计文档 `设计和计划\PRTS-DESIGN-04-SKILL-ATTRIBUTION-2026-11-10.md`（A1–A7）；
  新增/扩展测试 24 条（AT1–AT9 / OE1–OE4 / SU5–SU9 / SI11–SI14 / K9–K10），全量 969/969 过；
  `npm run verify:skill` 真实路径二跑全绿（真模型注入→claimDone→accept→show 成功 1，
  两库重建数字不变、链校验过；usage in 2592 / out 447）。
  **顺带修了一个既有缺陷**：A7 首跑撞出 `rebuildProjections` 漏清 `task_bindings`——
  凡有会话绑定的账本重建即报外键错（原单测不带绑定测不出来）。已修 + OE4 回归。
  **生产注意**：上线初期归因数字全 0 是预期——历史 offer 无 taskId（普查 offered=0），不溯及。
  **下游解冻**：学习→情感 的前置（③ 验收过）已满足，2026-11-10 博士批准开工，当日落地（见下条）。
- [x] **学习→情感（2026-11-10 落地，DESIGN-05；③ 的下游）**
  带在场技能的任务验收成功/失败 → 一条 `skill-outcome` 情绪（成功「欣慰」0.5/0.35、
  失败「失落」-0.35/0.3），替代当次泛化反馈（一次结局只写一条）；无技能任务走既有
  owner-feedback 逐字不变。钩子在 chat.ts 命令路径（生产唯一结局入口；
  `ledger.verify()` 无生产调用方，不接），纯函数 `runtime/emotion-skill-outcome.ts`
  选择 mood，零新事件种类、重建不重放、写失败吞掉不影响裁决。
  **验证**：新增 16 测试（SE1–SE8 / EM-S2a–f / EM-S3 / EM-S5），全量 **985/985**；
  `npm run verify:emotion` 真实路径 20 断言全绿（先拒后收 失落→欣慰、无技能对照组不变、
  重开库保留、重建后情绪链逐字节不变；usage in 2594 / out 775）。
  **顺带修既有缺陷**：/reject 把 `ref.id` 字符串传给 `ownerReject(TaskRef)`，命令自上线起
  必败（生产 owner-rejected=0、旧测试只走 /accept，一直没露）；已修 + 三条回归。
  设计文档 `设计和计划\PRTS-DESIGN-05-LEARNING-TO-EMOTION-2026-11-10.md`（含参考库审查：
  全库 30 项目无「验收结局→持久情感」实现，自建；最接近的 Tianshu vigor 层不持久、非验收粒度）。
- [x] **④ 情感事件源第四类：长时间未见**（2026-11-10 落地，DESIGN-06；依赖 ① 的时钟）
  §5.1 四类事件源至此接齐（error / turn 收尾 / 博士反馈 / 长时间未见）。
  时钟新增 `onTick` 依赖（守卫后、说话闸门前；抛错只 log 不计投递失败），
  每次 tick 经 `memory.lastOwnerTurnAtMs()`（排除 prts-clock-*/subtask-* 合成会话、
  已删、NULL 时间戳）+ `emotion.lastEventAtMs('long-absence')`（链上去重，零新状态）
  → 纯函数 `shouldWriteMiss` → 超 24h（`PRTS_MISS_AFTER_HOURS`）写一条
  「想念」-0.15/0.25，actor system{long-absence}。**只写情绪不说话**：不起离屏会话、
  不占 dailyCap；博士回来第一回合由既有 emotion-inject 自然带出语气。
  一次离别只写一条，回来后再离别才写第二条；重启/重建后判定不变。
  **验证**：新增 18 测试（AB1–AB13 / W10–W12 / CL3–CL4），全量 **1003/1003**；
  `npm run verify:absence` 26 断言全绿、零模型调用（含合成会话污染对照、
  重开库去重、两库重建链逐字节不变）。
  设计文档 `设计和计划\PRTS-DESIGN-06-LONG-ABSENCE-EMOTION-2026-11-10.md`（含参考库审查：
  全库 29+11 仓无「缺席时长→持久情绪」实现，自建；阈值与 mood 为待验证假设）。
  **下游**：M→E（记忆→情感）已于 2026-11-10 随「④→M→E 连开」落地（见 §G2 ② 条目）。
  耦合边至此**全部接齐**（记忆↔学习 2026-11-11 落地，见下条）。
- [x] **记忆↔学习（2026-11-11 落地，DESIGN-08；最后一条耦合边）**
  带在场技能的任务验收结局 → 一条可召回的**经验事实**（subject=我 / predicate=做过 /
  confirmationBasis=`verifier`（来自账本验收非模型自报）/ provenance=inferred / retirable /
  importance 0.5），正文带标题+结局+在场技能标题，slot=任务标题；`derivedFromTaskId`+`outcomeSeq`
  进 fact.asserted **载荷**（fold 不读 → 重建不变；记忆侧 derived_from=taskId 满足契约 §4）。
  钩子与 DESIGN-05 同点（chat.ts `recordOutcomeEmotion`），复用同一次 offers 读，情绪写后
  **独立 try/catch** 写经验，写失败吞掉不影响裁决与情绪。无技能任务不写（D2 门控）；
  identity_key 原生去重（per-正文：先拒后收两条，同任务同结局重复一条）。M→L 经**既有**
  memory-inject fact 通道按话题召回闭合，零新召回路。**零新事件种类、零 schema/列、零 fold 改动、零新投影**。
  **验证**：新增 15 测试（MX-S1a–f / MX-S2a–e / MX-S3 / MX-S4a–b / MX-S5），全量 **1035/1035**；
  `npm run verify:memory-experience` 26 项对照全绿、**零真实模型调用**（真实注入 offer 带 taskId→
  accept→经验事实落库 verifier 可追溯→话题召回命中/无关不命中→重开库去重仍在→三库重建链逐字节不变）。
  设计文档 `设计和计划\PRTS-DESIGN-08-MEMORY-LEARNING-2026-11-11.md`（参考库审查：全库 29+11 仓
  无「外部验收结局×技能归因→可回忆语义事实」实现，自建；importance 0.5 不分档、factQuota 竞争、
  召回质量为待验证假设）。
  **生产注意**：上线初期经验事实为 0 是预期（历史 offered=0，不溯及）。

## H. 已闭环（本会话）

- [x] **真实任务循环第 1 轮：完成声明的独立复核（2026-11-14，本地 Strata）**
  同一任务（统计 `C:\prts-workspace` 下 `.md` 的文件数与总行数 → `report-lines.md`）跑两遍：
  - **改造前**：13 次工具调用；报告 `files=24 total=876`；自校只做「条目求和 = 首行 total」
    ——同一份数据**内部自洽**。ground truth 是 **1251 行**（876 = 非空行：
    `Measure-Object -Line` 跳过空行；`tasks\S1-local-llm-bench.md` 实测 122 行 / 33 空行 / 89 非空）。
  - **改造**：`prts_task_claim_done` 的说明加「完成前必须做一次独立于主路径的复核（换工具 /
    换口径 / 重新读落盘产物），写进 evidence——内部自洽不算复核」。约束落在**工具说明**层，
    不动账本权限（模型仍不能自裁，终裁仍是 `/accept`）。
  - **改造后**：21 次工具调用；模型自己写了 `.verify\verify-lines.ps1`（`ReadAllText` 数换行符，
    与主路径 `Get-Content | Measure-Object -Line` 不同法）并用 `glob` 二次计数；
    报告给出两种口径——`files=25 total=1277`（含报告自身：26 行 = 1 首行 + 25 条目，
    构成不动点）与「不含报告自身 **files=24 total=1251**」——**1251 正是 ground truth**。
    另触发 `prts_skill_propose`（候选 `sk-9af1f787`，自评 needs-work），其中一次
    `steps 必须是字符串数组` 参数错误后自我纠正重试成功。
  - 同轮修的两处「故障信息离根因太远」：① 回合超时提示补 `/tasks` + `/task-bind`
    （原句只写「已放弃等待」，而任务仍在账本里——启动恢复那句早就有接回指引，两个出口不一致）；
    ② README `/task` 由「提一个 `draft` 任务」更正为「建并**直接激活**、绑定本会话」
    （`chat.ts:329` 的实现口径；`/task-approve` 对它报「没有待批准的任务」是正确行为）。
  - 验证：`test/cli/supervision-notices.test.ts`（N1 超时提示含接回入口、N2 完成说明要求独立复核）；
    定向 15/15（task-tool / turn-timeout / turn-progress-hint / supervision-notices / task-bind）；
    `tsc -p .` exit=0。
  - **局限（不掩盖）**：两轮的任务规模都小（单目录 25 个文件），"独立复核" 在更复杂的任务上
    是否仍会做、是否会把工具调用数推向不可接受的水平，未测；技能候选 `sk-9af1f787` 自评
    needs-work，未采纳。

- [x] **真实任务循环第 2 轮：中断-接回演练，unknown 步骤的模型侧收口（2026-11-14，本地 Strata）**
  演练固定：三步任务（建 a/b/c 三个 md → 核对行数 → 写 summary.txt），第 2 次
  `prts_task_step_begin` 出现时 `taskkill /F` 掉 serve，重启后 `/tasks` → `/task-bind` →
  问「做到哪一步」。两轮同一脚本（`.rivet/scratch/prts-loop/drill.mjs`）。
  - **第 1 轮（改造前）**：phase1 6 次调用到 step2 begin；接回 18 次调用。
    **正面**：未重建 a/b/c（只核对），「不从头再来」成立。**缺陷**：尝试 `step_end` 收口
    step2 被拒 `step 3 is not 'started'`（启动恢复已把它标 unknown），模型只能**另发新号**——
    账本最终 8 步里 `#3 step2-verify-linecounts=unknown` 永久悬空、同一业务步骤重复出现在
    `#3` 与 `#5`，任务仍进了 verifying。根因不是状态机：`retryUnknownStep` 库层早有
    （`ledger.ts:691`，`L4-crash-recovery.test.ts` 已覆盖「idempotent → model 可 retry」），
    缺的是**模型侧工具**——机制在库里，执行者够不着。
  - **改造**：新增 `prts_task_step_retry { stepNo }` → `ledger.retryUnknownStep`；登记进
    `LEDGER_TOOL_NAMES`（否则会被自动记账，步骤序列被工具自身写操作驱动）；`step_end`
    说明补「报 STEP_NOT_STARTED 时先 retry，不要另发新号」。
  - **第 2 轮（改造后）**：phase1 8 次调用、phase2 5 次（120s 内）。模型接回后主动点名
    「`#5 step2-verify-line-counts` 卡在 **unknown**（重启恢复遗留，一直没收口，账本里悬空）」，
    并给出正确处置「`prts_task_step_retry 5` 把 unknown 重开，再 `prts_task_step_end 5 succeeded`」
    ——工具可被发现、可被正确引用。
  - **未验证（不掩盖）**：第 2 轮的提问是「做到哪一步、下一步该做什么」，模型按「只报告」理解、
    停在等人指示，**retry 没有被实际执行**；「retry → endStep → claim_done」整条收口链路在
    真实模型下跑通仍未验。另，两轮 phase2 都在 120s 观察窗内，长任务的接回成本未测。
  - 验证：`test/runtime/task-step-retry.test.ts`（SR1 unknown 可重开并收口、SR2 非 unknown
    拒绝且消息点名当前状态）；定向 task-tool / task-loop / task-detail / task-step-retry /
    task-command 23 pass / 0 fail；`tsc -p .` exit=0。

- [x] **真实任务循环第 3 轮：收口链路实测——模型无权 retry 自己的步骤，补 owner 入口（2026-11-14）**
  同一演练脚本，把接回后的提问从「做到哪一步」改成「请继续把它收口完成」：
  - **结果**：phase2 15 次调用，序列为 `task_list` → `task_get` → `pwsh` → **`step_retry`** →
    **`step_end`** → `pwsh` → `step_begin` → `write` → `read` → `pwsh` → `step_end` →
    `add_evidence` → `note` → `claim_done` → `set_resume`；产物 `summary.txt` 内容
    `a=100 b=200 c=300` 正确。
  - **但 retry 被拒**：`step 3 is not idempotent; only owner may retry an unknown step`
    （`step_end` 同样被拒 `not 'started'`）。查账本定位：模型的 `step_begin` 调用**没有传
    `idempotent`**，账本记 `idempotent=0`（`SELECT step_no,status,idempotent` 实测 #1/#3/#6 全为 0）。
    于是「模型能 retry」在真实默认路径上不成立——它不会传这个参数，库的默认是 false，
    而 `retryUnknownStep` 对非幂等只放行 owner。本轮账本 9 步里仍有 1 条 `#3 unknown` 悬空。
  - **性质**：不是 bug 是边界——「非幂等步骤只有 owner 能重试」是 `L4-crash-recovery.test.ts`
    钉住的安全不变量（重跑写操作可能重复副作用）。缺的是 **owner 侧入口**：模型在 note 里
    写明「需要你重试或裁决」，而博士没有任何命令能重试（与 `/task-bind` 之前「看得见、动不了」同类）。
  - **改造**：新增 `/step-retry <taskId> <stepNo>`（owner 通道 → `retryUnknownStep`），启动提示
    同步；模型侧 `prts_task_step_retry` 保留（对 `idempotent=true` 的步骤有效）。
  - 验证：`test/cli/step-retry-command.test.ts`（SRC1 unknown → started 后可正常收口；
    SRC2 用法错 / 未知步骤 / 未知任务均明确报错且不改账本）；定向 step-retry-command /
    task-bind / turn-timeout / clock-command / task-step-retry / task-tool 22 pass / 0 fail；
    `tsc -p .` 未报告错误。
  - **仍未做**：`step_begin` 的 `idempotent` 在模型侧是否该有更聪明的默认（例如 read/pwsh 可
    重跑、write 不可）——会改安全边界，需要单独决定，未做。
  - **真实运行时补验（同日，本地 Strata）**：对演练留下的 `task-08b79bd0`（phase=verifying，
    `#3 unknown`）执行 `/step-retry … 3`，**首次失败**：
    `steps require 'active', task … is 'verifying'`——`checkStepGate`（`ledger.ts:335`）要求
    active，而任务已 claim_done。于是 unknown 步骤落在「模型无权 retry（非幂等）」与
    「owner 无法 retry（相位门）」之间的死角。
    修法：`retryUnknownStep` 在 verifying 相位对 **owner** 放行（`checkStepGate` 的通用语义
    不动，模型侧仍拒 `FORBIDDEN`）；并补 `/step-end <taskId> <stepNo> <succeeded|failed>`
    （`endStep` 本身无相位门，owner 是能闭合它的角色）。
    **复跑实测**：`/step-retry` → 「步骤 3 已重开（unknown → started）」；`/step-end … succeeded`
    → 「步骤 3 已结束（succeeded）」；账本 `#3 = {status:'succeeded', idempotent:0}`，
    该任务 `unknown_count = 0`——死角闭合。
  - 验证：`step-retry-command` SRC3（verifying 下 owner 可重开）/ SRC4（`/step-end` 闭合）；
    `test/ledger/*` + step-retry-command 36 pass / 0 fail；`tsc -p .` 未报告错误。

- [x] **未结任务的可见性与演练清账（2026-11-14）**
  五轮演练堆了 6 个残留任务，而 `/tasks` 只打印 `id  phase` 两列、启动提示
  `describeOpenTasks` 只列 `draft/active/blocked`——**verifying 完全不出现**，而堆积的
  正是 verifying（等裁决）。真实运行实测：启动提示报 3 个，实际未结 9 个。
  - `renderTaskLine`（导出纯函数）：一行给 id / 相位 / 步骤进度（`7/8 步（1 unknown）`）/ 标题；
    `/tasks` 与启动提示共用同一渲染。
  - `describeOpenTasks` 相位集合加 `verifying`；`/tasks` 默认只列未结、`--all` 看全部——
    带标题后终态任务会与待办混成一团（实测 9 行里混着 2 个 done、1 个 cancelled）。
  - **清账**：用 `/cancel` 逐条取消本轮演练产生的 6 个任务（`task-bf62a0c8` /
    `task-48c1e92d` / `task-4761178f` / `task-819ec056` / `task-ce51949a` / `task-08b79bd0`）。
    账本现状：active 2 / cancelled 7 / done 4 / draft 1 / **verifying 0**。
    未动更早会话留下的 3 个（`task-56357bdf` 32/32 步、`task-42ea2339` 0 步、
    `task-c619b6c4` draft）——不属于本次演练，处置留给博士。
  - 验证：`test/cli/tasks-list.test.ts`（TL1 行格式含进度与 unknown、TL2 verifying 计入未结）；
    `test/cli/*` 114 pass / 0 fail；`tsc -p .` exit=0；真实运行 `/tasks` 输出确认新格式。

- [x] **真实任务循环第 5 轮：完整链路 `/task` → 执行 → claim_done → `/accept` → done（2026-11-14）**
  此前几轮演练都停在 `verifying`，accept 之后的链路从未在真实后端跑过。本轮补上：
  - 任务：在 `C:\prts-workspace\accept-drill\` 写 README.md（三段、≥8 行）。模型 11 次工具
    调用完成（`step_begin` → `write` → `pwsh` → `read` → `add_evidence` → `step_end` →
    `note` → `claim_done`），产物 10 行、三段与三个要点齐全、内容准确描述账本流程。
  - `/accept`：先打印「步骤 5（成功 5 / 失败 0），证据 1 条」，再 `已验收（done）`；
    脚本实测 `phaseBefore=verifying` → `phaseAfter=done`。
  - **验收后的链路真的触发了**：`emotion_events` seq37
    `actor={kind:'system',component:'skill-outcome'}`、
    `payload={label:'欣慰', valence:0.5, arousal:0.35, reason:'任务 … 验收通过；在场技能：sk-9a4d0782…'}`；
    `emotion_state` 同步为「欣慰 / 0.5」。即 DESIGN-05「学习→情感」在真实验收路径上生效。
  - **顺带发现（未改）**：技能库现有 5 条，其中 `sk-9a4d0782`「博士说「继续」时，先列未结任务
    再谈别的」与 `sk-660a94b8`「统计报告用不动点口径」是模型在演练中自主 propose/adopt 的；
    每轮都被 `skill.offered` 注入——写 README 的任务也拿到了「先列未结任务」这条。
    技能注入目前不筛任务相关性，是否该筛属于产品决策，未动。

- [x] **技能注入的相关度门槛：score=1 是噪声（2026-11-14）**
  上一轮发现写 README 的任务被塞进两条无关技能（`emotion_events` 里「在场技能：sk-9a4d0782」）。
  用生产技能库实测评分（`tokenize` + 技能文本交集，脚本直接算）：
  - 「任务已批准，请执行。」→ `sk-9a4d0782`（先列未结任务）与 `sk-660a94b8`（统计不动点口径）
    各 **score=1**，唯一共享 token 是「任务」；
  - 「统计报告落在被统计的目录里，怎么保证自洽？」→ 9 / 5 / 1 / 1；
  - 「博士说继续」→ 2（真命中）。
  即 `score > 0` 在中文二元切词下形同虚设：一个常见词就过门，噪声占掉 `limit=3` 的名额，
  技能库再长一点就会把真正相关的挤出去。
  - **改造**：`SkillInjectionDeps.minScore`（默认 2，非法值回落 2；传 1 恢复旧行为），
    active 与 candidate 两处过滤同改。判据写进 deps 注释，不靠口头约定。
  - 验证：`test/runtime/skill-inject-threshold.test.ts` SI-T1（真实 SkillStore：score=1 噪声
    不注入、score=2 真命中注入）、SI-T2（`minScore:1` 恢复旧行为）；`test/runtime/skill-*` +
    skill-command 42 pass / 0 fail；`tsc -p .` 未报告错误。
  - **未做**：停用词表与 IDF 加权——当前库只有 5 条技能，`score>=2` 已能分开噪声与信号；
    等技能上量（几十条）再谈，那时才需要区分「任务」「报告」这类高频词。

- [x] **端到端串联演练：建 → 中断 → 接回 → 做完 → 验收 → done（2026-11-14）**
  此前每段都是分开验的（drill 只到接回、accept-drill 只到验收），本轮串成一次连续任务：
  - **phase1**：`/task` 建三步任务（建 `x.md` 60 行 / `y.md` 120 行 → 核对 → 写 `summary.txt`），
    跑到第 2 次 `step_begin` 时 `taskkill /F` 掉 serve（6 次调用）。
  - **phase2**：重启 serve → `/tasks` → `/task-bind` → 「请继续把它做完并收口」（21 次调用）：
    `step_retry` → `step_end` → 新步骤 → `write` → `pwsh` → `step_end` → `read`×3 →
    `add_evidence`×3 → `note` → `claim_done` → `set_resume`。**未重做已完成工作**；
    自述复核「换工具 + 换口径」：`ReadAllLines` 与 `Measure-Object -Line` 双口径、
    read 工具侧再核、`summary` 值从两个源文件重算比对。
  - **phase3**：`/accept` → 「步骤 13（成功 13 / 失败 0），证据 3 条」→ done；
    `phaseBeforeAccept=verifying`、`phaseAfterAccept=done`；产物 `x=60 y=120`；
    情绪事件 `skill-outcome`「欣慰」0.5。
  - **账本**：13 步全部 succeeded、**0 unknown**——对比第 2 轮演练（改造前 8 步里 1 条
    unknown 永久悬空、业务步骤重复在 #3/#5），这条链路现在是干净的。
  - **遗留观察**：情绪 reason 仍记「在场技能：sk-9a4d0782」——`minScore=2` 只是挡住单 token
    噪声，「继续/任务」这类多 token 组合仍在线上。想更严需要停用词或 IDF（已知未做）。

- [x] **让 PRTS 审自己的文档：发现 3 条命令边界缺陷（2026-11-14）**
  发布真实审计任务：核对 README 命令表与 `src/cli/chat.ts` 实现，分三组列差异、每条带
  file:line。它在 36 次工具调用里自行写 `.verify\cite-check.ps1` 校验引用行号，产出
  `C:\prts-workspace\doc-audit.md`：
  - **组一**（README 有、代码没有）：**0 条**；
  - **组二**（代码有、README 表没有）：**4 条**——`/task-bind`、`/step-retry`、`/step-end`、
    `/clock`；我方独立 `grep -c` 复核四条在 README 全文命中数均为 0，属实；
  - **组三**（说明与实现不符）：6 条，前三条核对为真——`/tasks` 说明未写「默认只列未结」；
    `/skill` 的 `[理由]` 写成可选而实现必填（`chat.ts:1278`「理由必填」）；
    `/task-approve` / `/reject` / `/budget` 用**裸前缀**匹配（`chat.ts:1518/1562/1570`），
    其余 23 条是 `line === 'cmd' || line.startsWith('cmd ')`。
  - **第三条是代码缺陷不是文档问题**：`/rejectxxx` 会被判成拒绝、理由取 `xxx`。
    `test/cli/command-boundary.test.ts` CB1 复现——错打一条命令把 verifying 任务退回了
    active（CB2/CB3 同类）。修法：三处统一为带空格边界，CB1—CB4 钉住（CB4 保证正常写法仍生效）。
  - **文档**：README 补 4 条命令、`/tasks` 加 `--all` 与「默认只列未结」、`/skill` 理由改必填。
  - 验证：`test/cli/*` 118 pass / 0 fail；`tsc -p .` exit=0。

- [x] **记忆/学习/情感三链路联调（2026-11-14，Strata 262144）**
  Strata 拉起（沿用 `install\run-iq3_xxs.bat` 的参数，去掉 `--open`）后一次完整联调：
  - **记忆**：首轮 `mem_turns` 292→296 但 `mem_facts` 零增量。查水位线：
    `cursor_turn_rowid=296`（规则巩固跟上）、`fact_cursor_turn_rowid=256`（事实抽取停住）。
    根因：`PRTS_CONSOLIDATE_BACKEND` 在运行环境里是**空的** → 走默认 Ollama 后端探活
    `127.0.0.1:11434`（没起）→ 事实抽取被静默跳过。显式设 `openai` + `PRTS_CONSOLIDATE_BASE`
    指向 8080 后：`mem_facts` 45→58、`fact_cursor` 256→298；重启后召回「索尼 A7C2 配腾龙
    35-150，咖啡美式不加糖」逐条命中。
  - **情感**：`emotion_events` 40→49，四类生产者齐：`turn-end`「顺利」、
    `memory-recall`「想起」（M→E）、`skill-outcome`「欣慰」0.5（L→E）、`owner-feedback`「被认可」。
  - **学习**：修复 `2ba76aa` 后实测——同类任务（`task-a6a2a635`，68 步）执行期间
    `skill.offered` **带 taskId**（修复前 0 条）；`/skill show sk-6eada982` 归因
    「成功 1 · 失败 0」；验收后写 `skill-outcome`「欣慰」而非无技能时的 `owner-feedback`。
    DESIGN-04/05 两条耦合边在真实任务上成立。
  - **顺带修文档**：`/task-bind` 补「verifying 不接回」（`ledger.ts:474` 只放行
    draft/active/paused/blocked）；`/skill` 补五个动作的相位前提与「`rejected` 是终态」。
  - **环境事实（新）**：默认 `node --test` 在本沙箱报 `spawn EPERM`，加
    `--experimental-test-isolation=none` 才能跑（PRTS 在任务里自己撞到并绕开）。

- [x] **巩固后端启动自检（2026-11-14，`ad22675`）**
  上一条「事实抽取静默跳过」的直接补救：新增 `probeConsolidateBackend`（`memory-scheduler.ts`），
  启动时探一次后端（ollama → `/api/version`，openai → `/models`），不可达返回一行含「后果 + 修复方式」
  的中文警告，`start.ts:1360` 调用、`warning` 非空即 `console.error`。
  三条硬约束各有测试：绝不 reject；`withDeadline` 硬截止（不理会 signal 的 fetch 也放行）；
  超时归一化含 **2^31-1 上限**（`3e9` 会被 `setTimeout` 压成 1ms，自检就变成每天误报）。
  - **真实环境实测**（无 `PRTS_CONSOLIDATE_BACKEND`、Ollama 未起）：
    `backend=ollama url=http://127.0.0.1:11434/api/version ok=false`，warning 完整给出后果与修复方式。
  - 验证：`consolidate-probe` CP1—CP5 + boundaries/hardening + `memory-scheduler` 23 pass / 0 fail；
    `tsc -p .` 未报告错误。
  - **偏离记录**：搜索候选新建了两个测试文件（boundaries/hardening），与工单「只改 src/」不符；
    核实内容为独立边界用例、未动验收测试，予以接受并一并提交。

- [x] **遗留三条的收口（2026-11-14）**
  1. **自检接线的真实启动实证**：不带 `PRTS_CONSOLIDATE_BACKEND` 起 serve，stderr 确实打出
     「[prts] 事实抽取后端不可达（ollama @ http://127.0.0.1:11434/api/version）…」——
     `ad22675` 的最后一跳验证完毕。
  2. **`step_begin` 的 `idempotent`**：不做「按工具名/步骤名自动推断」——那会削弱
     「非幂等步骤只有 owner 可重试」这条 L4 不变量（`pwsh` 里可能包着 `Remove-Item`，系统判不准）。
     改为在工具说明里给出可判断依据（读取/核对 → true；写/删改/副作用 → false；省略 = false 的后果），
     `test/runtime/task-step-begin-guide.test.ts` 钉住这四个要素。
  3. **技能停用词 / IDF：不采纳**。依据：库只有 6 条技能，IDF 样本不足；而「任务/核对/文档」
     这类词正是 `sk-6eada982`（文档↔代码核对）的 trigger 核心词，停用它们会把真技能废掉。
     `minScore=2` + 任务上下文已能把噪声挡在单 token 之外。等库上到几十条再谈。

- [x] **时钟（§G2 ①）落地**（2026-11-10，方案 B 离屏自主）：`src\runtime\wake-clock.ts`
  + `start.ts` 接线 + K4 事件 `clock.fired`/`clock.stopped`。live 测试证明**模型真被调用**
  （不只是消息入队——`inbox.append` 不唤醒，只有 `agent.followup` 唤醒）。
  偏离计划：计划按 A 方案写的（复用活跃会话），博士选了 B（离屏自主），所以第 4 步
  「chat.ts 注册活跃 agent」整条取消，改为时钟自己 `agents.create`。

- [x] **模型后端切换**（`cc8a6b4` + 桌面端 `f654e59`）：侧栏「模型后端」磁贴 / 终端 `/model`，
  写 `<dataRoot>\model-profile.json`，`chat-serve` 启动时读并覆盖 env。
  **必须重启 serve 才生效**——provider id 硬编码 `deepseek-official`
  （`dsh-llm-deepseek-api-key\lib\index.js:47`），同进程注册两个会互相覆盖；
  上下文窗口也在启动期定（`config\prts.yml:20` + `start.ts:1027`）。
  端到端实测三种：strata → 「本地 Strata（256K）（窗口 262144）」、
  deepseek → 「官方（1M）（窗口 1000000）」、**没有 profile 文件 → 不接管**（保留手动 env）。
  **2026-11-14 更新**：窗口已按实测改为 `131072`（标签「本地 Strata（128K 工作窗口）」），
  依据是本节「接本地 Strata」条目与 `docs/strata-local-integration-2026-11-14.md`。
  ⚠️ Strata 的 256K 来自口述，`docs\v1-02-second-provider-strata-2026-11-05.md` 实测是 `32768`——
  以实测为准，profile 文件支持 `contextWindow` 覆盖，别把默认值当已知事实。

- [x] **桌面端二级页面读通道**（`e846f25` + 桌面仓 `c651b3b`）：所有者通道 `query` 协议实装
  （`owner-protocol` 词表 / `owner-query` 取数层 / `terminal-server` 旁路注入点 / `chat-serve`
  延迟绑定）。tasks / sessions / intents / memory / sandbox 五类；未知 `what` 回 `query.result`
  而不是 `error`（无 id 的 error 会让客户端永久停用查询）。回归 `test\runtime\terminal-pipe.test.ts` ⑩⑪。
- [x] **glob / grep + 写前必读**（`171824c`）：补 `dsh-tool-fs-search`（ripgrep）与
  `dsh-fs-observation-policy`。两个坑记在这里：① 只装 JS 时启动不报错、首次调用才失败，
  必须同时装 `@vscode/ripgrep-win32-x64`（optionalDependency）；② 写前必读的实际语义是「写成功
  也算已观察」，同一会话写完立刻覆盖是允许的，只有从未接触过的文件才被拒。回归
  `test\runtime\fs-tools.test.ts`（F1/F2，含 `disabled: true` 反证）。

- [x] **V1-05 接线段 live 测试**：`test/runtime/emotion-wiring.test.ts` 用真实 `startRuntime` +
  空脚本 LLM 制造 `agent/error`（`dsh-agent-loop` 的 `throwError()` emit，`:880`），断言
  EmotionStore 落盘「受挫」；E3 连续两轮失败 `revision` 仍为 1（节流是单实例，不是每轮新建）。
  反证：摘掉 `start.ts:1142` 的 `onReport` 两条即红。顺带修正此前误述——消费方是
  `ctx.events.on`（`error-report.ts:122`），不是 `emit`

- [x] **人格切换入口 `/persona`**：chat 侧此前零入口（`grep -c persona src\cli\chat.ts` = 0），库层 `switchTo` 早已存在；现加查看/切换命令，切换后显式提示重启（`renderPrefix` 只在启动装配）；V1-03 的前置由此解除

- [x] **「模型永不绑定」收紧到库层**：`MODEL_OPS` 删掉 `bindSession`（`ledger.ts:121`），model 调用抛 `FORBIDDEN`；补库层负向断言（`test/ledger/task-binding.test.ts`，先红后绿）；owner 通道不受影响

- [x] **沙箱三档 `/sandbox view|edit|full`**：confine → runner `--mode` → appcontainer 授 RX / RX,W，fs 侧守卫拒写删；`prts-chat.cmd` 切 `appcontainer`（`55339e9`）
- [x] **工具活动推送 M3**：`attachToolFeed` 把 tools/execute·result 翻成 `type:'tool'` 推给客户端（`77d1307`）；README 修正 local 后端档位语义（`109c1f9`）
- [x] 全量 **843 pass / 0 fail**（2026-11-06 实测，49.8s），`tsc -p .` exit=0
- [x] 全量 **1139 pass / 0 fail**（2026-11-14 实测，99.8s，218 文件），`tsc -p .` exit=0
      ——session-l 挂账的「全量未跑」由此核销；同时修 `scripts/eval-blind-v1.mjs` 后端 banner
      （原写死「deepseek 官方」，r3-local 本地跑也打官方；现与 `summary.backend` 共用同一判据）

- [x] V1-14 4 项 / V1-06 3 项 / V1-15 2 项 / V1-09 7 项 → `scripts/verify-v1-acceptance.mjs` **16 项全 PASS**（`51e0c72`、`2223c36`）
- [x] **V1-06 真实链路**：10 条对话 turn → `consolidateFacts` → 重启后 ≥9 可检索；含反证（stub 返回空则测试红）与解析失败不污染（`6ae72da`）
- [x] **V1-05 系统侧生产者**：轮次失败 → 自动写「受挫」（system 通道、10 分钟节流、写失败不冒泡）（`ea23bcf`）
- [x] V1-17 回归守卫 `npm run verify:memory`（`bb7e340`）
- [x] V1-02 五项（`165a862`）、V1-01 三项（`60b58b1`、`1a13e0d`）
- [x] 回合超时可配 + 空回复不静默（`90dff61`）；启动报错指名插件（`2d64782`）
- [x] V1-16 装配延迟 p95 1610→815ms（`a1ab651`）；V1-12 导出导入（`53b1e20`）
- [x] 向量重排否决（45.0%→40.0%，`26aa48a`）；S10 根因定位（`3fd8ac7`）

## I. 工具链事实（DSH 升级必读）

2026-11-06 从 `0.2.1-rc.2` 升到 `0.2.2-rc.1` 实测出的三条，下次升级会重踩：

1. **cordis 生态必须同升**：dsh 全线要求 `cordis@~4.1.0`，而旧的
   `cordis-plugin-include@1.0.10` / `cordis-plugin-timer@1.1.7` 要 `~4.0.5`。
   实测同升到 include `1.1.0` + timer `1.2.0` 才解冲突（cordis 4.1.0 与
   loader 1.1.0 随传递依赖上来）。
2. **tool executor 被拆成独立 provider**：0.2.1 里它是 `dsh-tools` 的隐式部分，
   0.2.2 缺它则**启动不报错**、跑第一个真实回合才以 `TOOL_EXECUTOR_UNAVAILABLE`
   失败（第一次全量 46 个测试全红、3 次完全一致）。`config\prts.yml` 的 `tools`
   之后必须装配 `@deepseek-ai/dsh-tool-executor-native`（PTC 走 `run_code`，PRTS 不用）。
3. **旧 lock 与已装 node_modules 会挡住解析**：npm 拿 lock 里的旧树当基线，
   `npm install` 与 `--package-lock-only` 都会报 peer 冲突。必须把旧 lock 与
   node_modules 移开，从 `package.json` 全新解析。

升级后的验证基线：全量 **848 pass / 0 fail × 3**、`tsc` exit 0、不带 `--force`
的 `npm install` 也 exit 0（新 lock 自洽）。

## J. env 数值解析守卫（附属说明，2026-11-13）

**不是验收物，是 §G2 ① 两次踩坑的补救**：:199-200 记 `PRTS_CLOCK_STALE_HOURS=0`
被 `envNum` 静默吃掉、:237 记 `PRTS_CLOCK_SILENT_LIMIT` 是「第二个同类坑」——
同一判据在文档里写了两次，一次也没拦住。判据写进文档只证明「有人知道」，
不证明「改坏会红」。所以这次落的是可执行守卫。

**落地**：`src\runtime\env-registry.ts`（登记表 + 三个纯函数
`scanEnvNumCalls` / `findViolations` / `findGhostEntries` / `findManualListViolations`）
+ `test\runtime\env-zero-registry.test.ts`（G1—G3 自证 + a—d 不变式）。

**覆盖范围（分三种形态，能扫的才扫）**：
- P1 `envNum('PRTS_X', ...)` 调用点，正则扫描；当前 `src/` 实测 13 个调用点 /
  12 个名字（复现：`grep -c "envNum(" src\runtime\start.ts`）。全部登记。
- P2 `MANUAL_NUMERIC_ENV`：手写解析点，正则无法安全识别（同名 env 可能在别处只做
  字符串比较），人工登记 + 每条带理由。当前 4 项：`PRTS_TURN_TIMEOUT_MS`、
  `PRTS_TURN_PROGRESS_MS`、`PRTS_CLOCK_SILENT_LIMIT`、`PRTS_CLOCK_STALE_HOURS`。
- P3（P2 的子类）专用解析函数：`resolveTurnTimeoutMs` / `resolveProgressHintMs` /
  `parseSilentLimit` / `resolveClockStaleMs`。`zero='means-off'` 的条目必须有
  `resolver` 且有一条断言证明解析函数真接受 0（d 项），不靠注释自称。

**盲区（写进代码注释，不假装全覆盖）**：不经 `envNum`、又不在 `MANUAL_NUMERIC_ENV`
里的数值读取点扫不到。典型漏法：`const raw = process.env.PRTS_X` 之后隔几行才
`Number(raw)`；经通用 helper 中转（名字是参数不是字面量）；名字动态拼出。
首版靠一次性人工清点 `src/` 下 80 处 `process.env.PRTS_*`（11 文件）挑名单，
之后靠 code review。扫描器是词法级的，注释/字符串里同形状也算调用点——假红而非假绿。

**同族已改判（2026-11-14）**：`PRTS_CLOCK_MIN_GAP_MS`（0＝不节流）与 `PRTS_CLOCK_DAILY_CAP`
（0＝今天不开口）已搬进专用解析函数（`parseMinGapMs` / `parseDailyCap`），登记改
`means-off`，消费端无需新分支——`at - lastFiredAtMs < 0` 恒 false（放行）、`dayCount >= 0`
恒 true（拦截）天然成立，前提只是解析层别把 0 吃掉。落地与验证见 §L。
`PRTS_CLOCK_INTERVAL_MS` 仍判 `invalid`——0 会让 `setInterval` 忙循环，要停时钟用
`PRTS_CLOCK=off`。
以下为改判前的判断，保留作背景——
~~`PRTS_CLOCK_MIN_GAP_MS`（`wake-clock-live.test.ts` 传 `'0'` 想表达「不节流」，
实际被回落成 30 分钟，只因该测只手动 tick 一次才绿）、
`PRTS_CLOCK_DAILY_CAP`（0 本该是「今天不开口」）、`PRTS_CLOCK_INTERVAL_MS`（0 语义上无意义，
是 `PRTS_CLOCK=off` 的活）。前两者若要支持「用 0 表达」，须各自搬进专用解析函数并由消费端
显式处理，在那之前它们如实登记为「0 不被接受」，不在表里写假话。~~

## K. env 数值解析登记表审计（2026-11-13，workOrder `team:env-registry-audit`）

<!-- env-registry-audit:begin -->
### env-registry-audit

**审计对象**：`src\runtime\env-registry.ts` 的 `ENV_NUMERIC_REGISTRY`，共 **16 条**
（复现：`grep -c "name: 'PRTS_" src\runtime\env-registry.ts` → 16）。其中 12 条
`source='envNum'`，解析点是 `src\runtime\start.ts:941-944` 的闭包
`Number.isFinite(raw) && raw > 0 ? raw : fallback`——**0 与非法值同样回落默认**；
4 条 `source='manual'`（`MANUAL_NUMERIC_ENV`），各有专用解析函数。3 条 `means-off`
全部落在这 4 条手写名单里，`grep envNum` 一条也触不到。

**判据（先写定再代回，只判「分类与代码实际行为是否一致」，不判实现形态）**：

- `means-off` 合格：存在可执行路径，使该 env 为 0 时它控制的功能**不生效**。三种形态
  等价——① early-return；② 比较短路（`if (x > 0)`）；③ 返回 sentinel 让下游跳过。
- `invalid` 合格：两条同时成立——(a) 值为 0 时解析结果**不是 0**（回落默认）；
  (b) reason 写明了**为什么 0 在这个参数上非法**。
- `undetermined` 合格：reason 写清「为何现在判不了」+「需要什么证据才能定」。
  只复述「还没定」→ 不合格。

**结论取值域（三档，固定；处置议事会指出的「invalid 不合判据、undetermined 才符合定义」那条缝）**：

1. `合格` — 分类与行为一致，判据两条都有证据。
2. `应改判 undetermined` — 行为上 0 确实被吃掉（回落默认、功能照旧开），但 reason 自己
   写的是「0 有确定语义，只是当前表达不出来」——这正是 `undetermined` 的类型定义
   （`env-registry.ts:44-45`），与 `invalid`（「0 非法」）矛盾。属**分类漂移**，
   不是行为描述错；处置是改标 + 等专用解析函数落地。
3. `误标` — 判据任一条拿不出证据，且不属于第 2 档；处置是改分类或改行为。

为什么必须有第 2 档：只有「合格/误标」两档时，同一条缝隙里的条目会被两头写成两种
说法，下一轮无法对账。第 2 档与第 3 档的处置不同，不能混写。

| env 名 | zero | 归属 | 消费端 file:line（解析点 → 消费模块） | 结论 |
| --- | --- | --- | --- | --- |
| PRTS_RERANK_TIMEOUT_MS | invalid | envNum | start.ts:982（reranker 构造的 timeoutMs，调用点即消费点） | 合格 |
| PRTS_CONSOLIDATE_TIMEOUT_MS | invalid | envNum | start.ts:1329 / :1335（openai / ollama 两分支） → 生成器 timeoutMs | 合格 |
| PRTS_EMBED_MAX | invalid | envNum | start.ts:1339 → memory-scheduler.ts:90 embedLimit → :153 store.embedPending({limit}) | 合格 |
| PRTS_CONSOLIDATE_IDLE_MS | invalid | envNum | start.ts:1340 → memory-scheduler.ts:86 idleMs（空闲后多久跑一轮） | 合格 |
| PRTS_CONSOLIDATE_RULES_MAX | invalid | envNum | start.ts:1341 → memory-scheduler.ts:87 rulesMaxTurns → :119 consolidateRules({maxTurns}) | 应改判 undetermined |
| PRTS_CONSOLIDATE_FACTS_MAX | invalid | envNum | start.ts:1342 → memory-scheduler.ts:88 factsLimit → :130 consolidateFacts({limit}) | 应改判 undetermined |
| PRTS_CLOCK_STALE_HOURS | means-off | manual | wake-clock.ts:157 resolveClockStaleMs → :228 `if (clockStaleMs === 0) return []` | 合格 |
| PRTS_CLOCK_FACT_IDLE_DAYS | invalid | envNum | start.ts:1437 → wake-clock.ts:287 → :291 lonelyFacts({minIdleMs}) → memory\store.ts:1891 | 合格 |
| PRTS_CLOCK_FACT_MIN_IMPORTANCE | invalid | envNum | start.ts:1438 → wake-clock.ts:288 → :291 lonelyFacts({minImportance}) → memory\store.ts:1879 | 合格 |
| PRTS_MISS_AFTER_HOURS | invalid | envNum | start.ts:1519 → emotion-absence.ts:38 `nowMs - lastOwnerTurnAtMs <= afterMs` | 合格 |
| PRTS_CLOCK_INTERVAL_MS | invalid | envNum | start.ts:1522 → wake-clock.ts:310 intervalMs → setInterval 周期 | 合格 |
| PRTS_CLOCK_MIN_GAP_MS | invalid | envNum | start.ts:1523 → wake-clock.ts:311 minGapMs → :372 节流比较 | 应改判 undetermined |
| PRTS_CLOCK_DAILY_CAP | invalid | envNum | start.ts:1524 → wake-clock.ts:312 dailyCap → :376 日计数比较 | 应改判 undetermined |
| PRTS_TURN_TIMEOUT_MS | invalid | manual | cli\chat.ts:155 resolveTurnTimeoutMs → :1621 waitIdle(agent, …) | 合格 |
| PRTS_TURN_PROGRESS_MS | means-off | manual | cli\chat.ts:173 resolveProgressHintMs → :1601-1604 `if (progressHintMs <= 0) return undefined` | 合格 |
| PRTS_CLOCK_SILENT_LIMIT | means-off | manual | wake-clock.ts:136 parseSilentLimit → :396 / :412 `silentLimit > 0` 短路 | 合格 |

**汇总：合格 12 条 / 应改判 undetermined 4 条 / 误标 0 条。本轮「不合格」共 4 条。**

议事会预期候选是 3 条（`PRTS_CLOCK_MIN_GAP_MS`、`PRTS_CLOCK_DAILY_CAP`、
`PRTS_CONSOLIDATE_RULES_MAX`）；实审多出 1 条 `PRTS_CONSOLIDATE_FACTS_MAX`
（reason 写作「同上，0 回落默认」，继承的正是同一条缝隙），说明结论没被稀释。

**本轮误标条数：0**（单独记一个数字，不并入「合格」）。为什么是 0：`误标` 的定义是
判据任一条拿不出证据、且不属于第 2 档分类漂移。16 条每条都给了 file:line 与可执行证据
（3 条 means-off 有运行时调用结果，其余有解析点 + 消费点的源码路径），4 条不合格的问题
全部出在「reason 自述 0 有确定语义，登记却是 `invalid`」同一条缝上——是**分类漂移**，
不是**证据缺失**，所以按第 2 档记而非 `误标`。反向自检：若为让审计表全绿把这 4 条写成
`合格`，就必须主张它们的 reason 已满足 `invalid` 的 (b)「为什么 0 非法」，而原文写的恰是
「0 等于关掉这一路 / 不节流 / 今天不开口」——那是伪造证据，本条目不接受。

**4 条不合格各自的证据与处置**（不写成「合格」换门槛全绿；每行同时给 file:line 与
「为什么不改源码」）：

- `PRTS_CONSOLIDATE_RULES_MAX`：reason「0 等于关掉规则巩固这一路，但语义是「不配」而非
  「关闭」，故不宣称 means-off」——它自己承认 0 有确定语义（关掉那一路），与 `invalid`
  要求 (b)「为什么 0 非法」相反。→ 改判 `undetermined`。
  file:line：`src\runtime\start.ts:1341`（envNum 解析点）→ `src\runtime\memory-scheduler.ts:87`
  `rulesMaxTurns` → `:119` `consolidateRules({maxTurns})`。
  不改源码：本条目写面只有 `docs\TODO.md`（工单 files 仅此一个），改分类属
  `env-registry.ts`、补专用解析函数属 `start.ts`/`memory-scheduler.ts`，均超出写面，
  留给下一轮计划项，避免「审计顺便重构」把证据链搅浑。
- `PRTS_CONSOLIDATE_FACTS_MAX`：reason「同上，0 回落默认」——理由靠前一条继承，前一条
  本身不成立，这条拿不出独立证据。→ 同族同一改判。
  file:line：`src\runtime\start.ts:1342` → `src\runtime\memory-scheduler.ts:88` `factsLimit`
  → `:130` `consolidateFacts({limit})`。
  不改源码：同属 `env-registry.ts` 分类与 `start.ts` 解析侧，超出本条目写面。
- `PRTS_CLOCK_MIN_GAP_MS`：reason 自述「0 语义上是「不节流」，但 envNum 吃掉了它」，并点名
  `test\runtime\wake-clock-live.test.ts:47` 传 `'0'` 被回落成 30 分钟（该测只手动 tick 一次
  所以绿）。语义已定、表达不出 → `undetermined`。
  file:line：`src\runtime\start.ts:1523` → `src\runtime\wake-clock.ts:311` `minGapMs`
  → `:372` 节流比较。
  不改源码：要让它成立得把该 env 搬出 `envNum`、加专用解析函数并改消费端，均在
  `wake-clock.ts`/`start.ts`，超出本条目写面。
- `PRTS_CLOCK_DAILY_CAP`：reason 自述「0 语义上是「今天不开口」，但 envNum 吃掉了它」。同上。
  file:line：`src\runtime\start.ts:1524` → `src\runtime\wake-clock.ts:312` `dailyCap`
  → `:376` 日计数比较。
  不改源码：同上，消费端与解析侧都在写面之外。

**本条目不改源码与测试**（边界只允许写 `docs\TODO.md`）：4 条的改标与专用解析函数是下一轮
的计划项，不在本次审计里顺手改，避免「审计顺便重构」把证据链和政治账一起搅浑。

**运行时证据**（不只读码；Node 原生类型剥离，均在 `C:\prts-system` 下实跑）：

```
$ node --disable-warning=ExperimentalWarning -e "import('./src/runtime/wake-clock.ts').then(m=>{console.log('stale(0)=',m.resolveClockStaleMs('0'),'stale(1)=',m.resolveClockStaleMs('1'));console.log('silent(0)=',m.parseSilentLimit('0'));console.log('staleReasons(0)=',JSON.stringify(m.collectStaleTaskReasons([{id:'t',phase:'blocked',updatedAt:0}],1e12,0)))})"
stale(0)= 0 stale(1)= 3600000
silent(0)= 0
staleReasons(0)= []

$ PRTS_TURN_PROGRESS_MS=0 node --disable-warning=ExperimentalWarning -e "import('./src/cli/chat.ts').then(m=>console.log('progressHint(0)=',m.resolveProgressHintMs()))"
progressHint(0)= 0

$ PRTS_TURN_TIMEOUT_MS=0 node --disable-warning=ExperimentalWarning -e "import('./src/cli/chat.ts').then(m=>console.log('turnTimeout(0)=',m.resolveTurnTimeoutMs()))"
turnTimeout(0)= 120000
```

12 条 `envNum` 条目的「0 → 默认值」证据只能是源码行（`start.ts:941-944`）：
`envNum` 是 `start.ts` 内的局部闭包，不外露，无法从外部 import 直接断言。

**星流复跑记录（starflow-rerun-trace）**

- **council 评审结论**（工单载明）：天权 + 天府已过评，提出 3 项暂缓挑战。本 worker 处置：
  ① 「判据只有合格/误标两档，`PRTS_CONSOLIDATE_RULES_MAX` 落在缝里」→ **采纳**，本表固定
  三档取值域（见上）；② 「星流复跑产出与验收门解耦，short-circuit 复现也会 passed」→
  **采纳**，`short_circuit` / `stages` 两行必须取值明确，且条目结论如实标；③ 「消费端只抄
  `start.ts` 调用点等于没定位行为」→ **采纳**，每行写「解析点 → 消费模块」两段。
- **team 波次派发**：workOrderId `team:env-registry-audit` → 天梁 worker，**派发成功**
  （本 worker 执行并交付即证据；本记录即该波次的产物）。
- **policy_short_circuit**：`unknown（worker 侧不可观测）`。本 worker 全程未见短路信号，
  但上游星流的短路发生在 worker 视野之外，**不写成 yes 也不写成 no**。按缓解承诺，
  本条目结论为**「星流复跑未确认通过；审计结论成立」**——审计表与复跑记录分开记账。
- **四阶段走到哪**：council（上游已完成，结论见上）→ plan（工单已下发，本 worker 收到）
  → **execute（本 worker 完成：读表 16 条 / 定位消费端 / 代回判据 / 运行时取证 / 写本表）**
  → verify（本 worker 跑了验收门，见下；**星流级 verify 不在视野内，未确认**）。

**验收门实跑结果（本 worker 执行）**：

- `npx tsc -p .` → `TSC_EXIT=0`，输出 0 行。
- `node --disable-warning=ExperimentalWarning --test test/runtime/env-zero-registry.test.ts`
  → `TEST_EXIT=0`（8 tests / 8 pass / 0 fail）。
- `grep -c "env-registry-audit" docs\TODO.md` → 6（≥1 即过；含标记段 begin/end 与正文引用）。
- `grep -cE '^| *PRTS_[A-Z0-9_]+ *|' docs\TODO.md` → 16（= 登记表条目数）。

<!-- env-registry-audit:end -->

## L. 已知缺陷索引：env 登记表审计判不合格项（2026-11-13，**2026-11-14 已全部处置**）

§K 审计判出 4 条「应改判 `undetermined`」，本轮均**未改源码**（本条写面只有
`docs\TODO.md`）。在此建索引，下一轮按条目处置；逐条证据与不改源码理由见 §K
「4 条不合格各自的证据与处置」。

| # | env 名 | 现分类 → 应改判 | 一句话问题 | 证据锚点（解析点 → 消费端） |
| --- | --- | --- | --- | --- |
| L1 | `PRTS_CLOCK_MIN_GAP_MS` | `invalid` → `undetermined` | reason 自述 0＝「不节流」，`envNum` 却把 0 回落成 30 分钟；`wake-clock-live.test.ts:47` 传 `'0'` 只因只 tick 一次才绿 | `start.ts:1523` → `wake-clock.ts:311` / `:372` |
| L2 | `PRTS_CLOCK_DAILY_CAP` | `invalid` → `undetermined` | reason 自述 0＝「今天不开口」，同样被 `envNum` 吃掉 | `start.ts:1524` → `wake-clock.ts:312` / `:376` |
| L3 | `PRTS_CONSOLIDATE_RULES_MAX` | `invalid` → `undetermined` | reason 自述 0＝「关掉规则巩固这一路」，与 `invalid` 要求的「0 非法」相反 | `start.ts:1341` → `memory-scheduler.ts:87` / `:119` |
| L4 | `PRTS_CONSOLIDATE_FACTS_MAX` | `invalid` → `undetermined` | reason 靠 L3 继承（「同上」），L3 不成立它也拿不出独立证据 | `start.ts:1342` → `memory-scheduler.ts:88` / `:130` |

- **命中情况**：议事会预期候选 3 条（L1 / L2 / L3）全部命中；L4 是实审多出的第 4 条。
  误标条数 **0**，理由见 §K「本轮误标条数：0」。
- **与 §J 的关系**：§J 写这三条（L1 / L2 加 `PRTS_CLOCK_INTERVAL_MS`）「如实登记为
  0 不被接受」——那描述的是当前代码行为，成立；§K 判的是**分类标签与 reason 自述语义**
  不一致。两者不矛盾：行为上 0 确实被吃掉，标签却写 `invalid`、reason 却写「0 有意义」。
  下一轮给它们加专用解析函数后，两条结论同时消解。
- **处置结果（2026-11-14 已全部落地）**：四条统一走 (b) 方案——搬出 `envNum`、
  各加专用解析函数、消费端显式处理 0；登记分类从 `invalid` 改 `means-off`，
  `undetermined` 清零（`grep -c "zero: 'undetermined'" src\runtime\env-registry.ts` → 0）。

  | # | 解析函数（file:symbol） | 消费端 0 的兑现 |
  | --- | --- | --- |
  | L1 | `src\runtime\wake-clock.ts:parseMinGapMs` | `at - lastFiredAtMs < 0` 恒 false → 不节流（无需新分支） |
  | L2 | `src\runtime\wake-clock.ts:parseDailyCap` | `dayCount >= 0` 恒 true → 每次 tick 被挡并计 `skipped` |
  | L3 | `src\runtime\memory-scheduler.ts:parseRulesMaxTurns` | `runOnce` 在 0 时**整段跳过** `consolidateRules`——不传 0（0 预算返回 `stopped:'budget'`，末尾排 500ms 下一轮，关一路变每 500ms 空转） |
  | L4 | `src\runtime\memory-scheduler.ts:parseFactsLimit` | `runOnce` 在 0 时连 `generator` 都不调用（探活也是一次 HTTP），也不记 `modelSkips` |

  - **接线**：`start.ts` 四处 `envNum(...)` 已换成 `parseX(process.env.PRTS_X)`；四条名字
    从 P1 迁到 `MANUAL_NUMERIC_ENV`，`findManualListViolations` 新增可选 `scannedNames`
    参数——「解析函数落地了、接线没迁完」会当场红，不必等部署后才发现配了 0 仍按默认开。
  - **验证**：`test\runtime\env-zero-clock-scheduler.test.ts`（P1—P4 解析 + C1—C5 消费端，
    C5 断言两路都关时 800ms 内不出现第二轮 runOnce）、
    `test\runtime\env-zero-wiring.test.ts`（W1—W3 装配层 / 登记表 / 名单不变式）、
    `test\runtime\env-zero-registry.test.ts` 的 d 项补钉四条。
  - **G2 门槛**：`envNum` 调用点实测 13 → 9（四条迁出），测试门槛随实测下移；
    防「扫描器腐化」改由三个固定锚点名字承担，不再靠一个越迁越假的数字。
- 以下为处置前的计划，保留作背景——
  每条需（a）在 `src\runtime\env-registry.ts` 改 `zero` 为 `undetermined`
  并重写 reason，或（b）搬出 `envNum`、加专用解析函数并让消费端显式处理 0。
  ~~两条都超出本轮写面，未做。~~

