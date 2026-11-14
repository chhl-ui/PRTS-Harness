# PRTS 接本地 Strata：问题定位与处置（2026-11-14）

> 触发：博士「在 prts 接本地的 strata 上遇到了一些问题；原本的架构或验收要求可能有问题，注意不要被其误导」。
> 口径：只写可复现的证据。**【已核实】** 附来源（文件:行 / 日志行 / 系统事件），**【推算】** 给依据，**【未知】** 单列。
> 范围：本地 Strata（`qwen3.8-flash-next-iq3_xxs`、RTX 5080 16 GB、Windows 11 26200）与 PRTS 的接线；不涉及 PRTS 产品目标的调整。

## 一、结论

1. **262144 是引擎容量，不是本机可用的工作窗口。** 引擎按 `--max-context 262144` 起，`/health` 与 `/v1/models` 同报 `max_context/n_ctx = 262144`；但多轮在 66K 级 prompt 上就停滞并触发 0x116（三次）。容量成立，稳定性不成立。
2. **单次 257K prompt 成功推不出多轮稳定。** 同一引擎单次读完 257,073 token 用时 86 s 正常返回；连续多轮在第 7 轮 66,838 token 处卡在 46,616 不动。
3. **PRTS 侧有两处真实接线缺陷**（本轮已修）：
   - 装配窗口只认配置数 `DSH_CONTEXT_WINDOW`，从不与后端上报的 `n_ctx` 对照；
   - 嵌入（Ollama bge-m3）默认交给 Ollama 自行决定是否上显卡。
4. **架构要求本身没错，错在实现里把「配置值」当成了「模型窗口」。** §5.3 原文：「输入预算 = min(配置上限, 模型窗口 − 输出预留 − 安全余量)」，「未知窗口不按无限处理」（`docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md:252`）。本轮把「模型窗口」改为后端实报值，读不到才退回配置值。
5. **V1-08 的「3 倍窗口」判据此前用错了量**（拿当前 `totalTokens` 判，压缩后必然回落），已在 `94a609b` 修订。**API 档 PASS ≠ Strata 档 PASS**，两者不能混写。

## 二、现场证据

### 2.1 系统与引擎

| 事实 | 证据 | 类型 |
|---|---|---|
| 三次蓝屏 `0x116`，第三参数恒 `0xffffffffc000009a` | 系统日志 BugCheck 1001：13:24:55 / 13:42:27 / 14:02:24；dump `111426-11703-01/11171-01/11609-01.dmp` | 已核实 |
| 崩溃前正在读一个 66,838 token 的 prompt，卡在 46,616 | `C:\local-llm\logs\strata-serve.log:1063-1068`（10 s / 20 s / 30 s 三次重复，之后日志中断，全文件 1068 行——没有正常退出行） | 已核实 |
| 显存只剩 989 MiB，低于引擎自定的 1024 MiB 下限 | `AppData\Local\Strata\install\strata-iq3_xxs.log:3889`：「only 989 MiB of VRAM free at the start of this request (below 1024 MiB)…」并建议 `--vram-reserve-mib 1408` | 已核实 |
| KV 常驻只有 32,768/262,144 cells，其余走 pinned RAM 流式 | 引擎日志 `KV streaming: …% of … block reads hit VRAM`；配置 `--kv int8 --kv-resident 32768` | 已核实 |
| 单次长 prompt 能跑通 | 引擎日志 `reading the prompt: 257,068 of 257,073 tokens, 86 s` → `done: 8 tokens in 86 s` | 已核实 |
| 有效注意力是否覆盖 257K 未验 | 引擎没有截断日志，但「读了 257K」不等于「对 257K 都做了注意力」；需 needle-in-haystack | 未知 |

**已排除的单一根因**（每次只改一个变量仍崩）：换驱动 621.14→621.24、把 `--vram-reserve-mib` 提到 1344、窗口缩到 8000 或 131072——三种解释都不足以单独解释 0x116。结论只能是「多因素：显存余量 + KV streaming + commit 上限 + 引擎数值稳定性」，**不能写成某一次调参就能解决**。

### 2.2 后端接口形状（用于判断「后端窗口」从哪读）

- **`/v1/models` 与 `/models` 带 `meta.n_ctx`**：`AppData\Local\Strata\terminal\current\serve\server.py:7770-7787`，`"meta": {"n_ctx": svc.reported_ctx()}`，`reported_ctx()` 取引擎的 `max_context`（重启失败时用 `known_ctx` 兜底，`server.py:4819-4822`）。别名条目是同一份 `meta` 的浅拷贝。
- **`data` 在模型未加载时为空数组**（`server.py:7783`），所以「读不到 n_ctx」是合法状态，不能当成 0 或报错。
- **Strata 没有 `/v1/embeddings`**：serve 目录里只有图片路径的内部 embedding 字样，无该端点。向量路必须走 Ollama（bge-m3）或独立的 OpenAI 兼容端点——两者职责不能混。

### 2.3 嵌入与显存

- **【已核实】** Ollama 在报 `free="14.4 GiB"` / `"14.6 GiB"` 之后把 bge-m3 **25/25 层全部放上显卡**（`C:\local-llm\ollama-serve.log:230`（free）与 `:691`（25/25）；`ollama-serve2.log:17` 与 `:152`）。
- **【推算】** WDDM 下 CUDA 的显存可见性按进程统计，Ollama 看不到 Strata 已占的约 15 GiB；两者叠加在 16 GB 卡上会超额，驱动把显存换进内存，表现为 decode 掉速、请求停滞，最坏是 TDR。**这条没有被单独隔离验证**：`ollama-serve.log` 里同一个 Ollama 进程还载过第二个生成模型（`:411` 的 `offloaded 65/65`），显存账目混在一起，不能把 2026-11-12 的整机冻结直接归因给「bge-m3 抢卡」。
- 结论（保守、与归因无关）：**bge-m3 在 CPU 上约 20 ms/条，本就不需要显卡**，默认不占卡是零代价的降风险。

## 三、被「架构 / 验收」误导的三处

| 处 | 原来的写法 | 问题 | 处置 |
|---|---|---|---|
| V1-08 A1 | 用 `totalTokens`（当前上下文）判「超过 3 倍窗口」 | 压缩的职责就是把上下文压回预算，这条判据在算术上不可能通过 | 已改为「净灌入估算 + 模型输出实测」（`94a609b`） |
| 模型 profile | `contextWindow: 262144`，标签「本地 Strata（256K 上下文）」 | 把引擎容量当成工作窗口；引擎按 64K 起时，超出的请求只在后端被拒 | 本轮实现 clamp（后端上限优先）；**同日按博士决定取 128K 并做了一次真机试用，已改为 131072**，见 §七 |
| 压缩余量 | `headroomTokens` 固定 65,536 | 这是按 1M 窗口定的常数，131072 档压力预算只剩 49,152（37.5%），每 1–2 轮压缩一次，前缀缓存命中率从 77% 掉到 9% | 已改为 `窗口 × 1/16`（`8bfdcd0`）；1M 下与上游默认完全一致 |

另外一条口径：`attachCompactionPolicy` 只观测不动作，真正压缩由 `dsh-compaction-basic` 执行。所以 V1-08 验的是 DSH 的压缩与摘要保真；要验 PRTS 自己的策略得先把它接成实际决策（见 `docs/context-compaction-audit-2026-11-14.md`）。

## 四、本轮改动

### 4.1 探针读后端上限，启动前收紧装配窗口

| 位置 | 内容 |
|---|---|
| `src/runtime/model-probe.ts:141` | `parseBackendMaxContext(body, modelId?)`：认 Strata 的 `data[].meta.n_ctx` 与 NInfer 的 `data[].context_length`；坏 JSON、空数组、非正数、非数字一律返回 `undefined`，**不抛、不编数**。多条目时按 `PRTS_LLM_MODEL` 取，取不到退第一条 |
| `src/runtime/model-probe.ts:232` | `clampContextWindow(configured, status)`：只在「配置 > 后端上限」时收紧并返回一行说明；后端更大/相等、没报上限、不可达时一律原样返回 |
| `src/runtime/start.ts:393` | 在 `boot()` **之前**把结果写回 `DSH_CONTEXT_WINDOW`——`config/prts.yml:20` 的 `defaultContextWindow` 与 `:72` 的 `headroomTokens` 都从这一个变量求值，只改一处就又是两套预算 |
| `test/runtime/model-probe.test.ts` | MP8（三种响应形状 + 七种读不出）、MP9（收紧/不动的边界 + 说明文案）、MP10（源码守卫：必须在 boot 之前） |

**为什么读正文不改变「可达」结论**：可达与否只看响应头（2xx）。正文读超时或读不出只影响 `maxContext`，不能把一个活着的端点判成没起来（`probeOnce` 里 `reachable` 标记的作用）。

### 4.2 嵌入默认只用 CPU

| 位置 | 内容 |
|---|---|
| `src/memory/embedding.ts:50` | `resolveEmbedGpuLayers(raw)`：只认十进制数字与 `'auto'`，其余（含 `0x10`、`1.5`、负数）一律按 0 |
| `src/memory/embedding.ts:80,98` | `numGpu` 默认 0，请求体带 `options.num_gpu`；`'auto'` 时不带 `options`，交给 Ollama |
| `src/runtime/start.ts:1092`、`src/cli/memory.ts:324` | 运行时与 `prts memory embed` 共用 `PRTS_EMBED_GPU_LAYERS` |
| `src/runtime/env-registry.ts` | 登记为 `manual` / `zero: 'means-off'`（0 是合法默认值，不是「非法回落」） |
| `test/memory/embedding-ollama.test.ts` | OE1（默认带 `num_gpu: 0`）、OE2（显式层数 / `auto` / 非法值）、OE3（形状与 HTTP 错误）、OE4（环境解析） |

### 4.3 复验

```sh
node --disable-warning=ExperimentalWarning --test test/runtime/model-probe.test.ts test/memory/embedding-ollama.test.ts test/runtime/env-zero-registry.test.ts
npm run typecheck
```

## 五、未决（按依赖顺序）

1. ~~**工作窗口取多少**~~ → **已定 128K（2026-11-14 博士决定），一次性真机试用通过**，见 §七。32K/64K 不再试。
2. **profile 语义拆分**：`maxContextWindow`（引擎容量）/ `workingContextWindow`（本机稳定值）。取值依赖第 1 项，暂不动默认值；当前靠 clamp 兜底。
3. **桌面磁贴文案**：`C:\prts-desktop` 有一组未提交的 UI/主题改动，本轮不碰；等第 1 项定了再同步「工作窗口」措辞。
4. **页面文件 3.9 GB → 32 GB**（需重启）；这是 commit 上限过低的直接来源，不是理论建议。
5. **WinDbg 层面的 0x116 根因**：未做，所以「底层唯一原因」仍是【未知】。
6. **256K 的有效注意力覆盖**：需 needle-in-haystack，未做。
7. **后端后起时不会重新收紧**：clamp 只在启动探针拿到 `n_ctx` 时生效。若 PRTS 先起、Strata 后起（或先以 64K 起、之后换成更大窗口），装配窗口仍是启动时的值。回合停滞时的那次探活只用于诊断，不改窗口——要不要在回合边界重新判一次，属未做项。

## 六、不要得出的结论

- 不要把 131072 档 API 的 V1-08 PASS 记成 Strata PASS。
- 不要把「单次 257K 成功」记成「256K 多轮稳定」。
- 不要把 0x116 归因于某一个设置：换驱动、补显存余量、缩窗口三种单变量试验都仍崩。
- 不要把「机制存在」当成「验收通过」；本文 §四 的改动只有单测与源码守卫，**没有真机长跑证据**。

---

## 七、追加：128K 工作窗口一次性真机试用（2026-11-14 17:05–17:12）

博士决定：**工作窗口取 128K，仅试一次，失败就停下**。

**配置与启动**：`C:\local-llm\strata-iq3_xxs-128k.json` 是 safe 副本，只把 `--max-context` 从 262144 改成 131072，其余（kv int8、kv-resident 32768、expert-cache auto、vram-reserve 1344、CPU vision）全部不动。`C:\local-llm\start-strata.cmd` 增加两个可选参数（配置路径、日志路径）；**默认配置同时改为这个 128K 文件**——原来默认是 262144 的 safe 副本，而那正是三次 0x116 时用的配置。要回到 256K：`start-strata.cmd C:\local-llm\strata-iq3_xxs-safe.json`（不带第二个参数时日志仍写 `strata-serve.log`）。本次试用日志 `C:\local-llm\logs\strata-serve-128k.log`，试用脚本与输出 `C:\prts-ops\strata-128k-trial.mjs` / `strata-128k-trial-1705.log`。

**判据**：每轮都要答对开头 `Line 00001` 的编号（长程注意力），任一轮答错、引擎停滞 ≥45s、出现 `engine stopped unexpectedly` / `non-finite logits`、显存余量 <512 MiB 或 commit <1 GiB 即判定失败并主动 kill（不等蓝屏）。

| 轮次 | prompt token | 耗时 | 答对 | GPU 余量 | commit 余量 |
|---|---|---|---|---|---|
| T1 短请求 | 55 | 0.58s | ✅ | 1013 MiB | 0.62 GiB |
| T2 中等（冷预填） | 44,856 | 11.7s | ✅ | 960 MiB | 1.07 GiB |
| T3-1 | 44,905 | 0.32s | ✅ | 960 MiB | 0.95 GiB |
| T3-2 | 56,924 | 3.5s | ✅ | 960 MiB | 0.86 GiB |
| T3-3 | 68,965 | 3.5s | ✅ | 961 MiB | 0.76 GiB |
| T3-4 | 81,011 | 3.6s | ✅ | 962 MiB | 0.72 GiB |
| T3-5 | 93,053 | 3.6s | ✅ | 962 MiB | 0.72 GiB |
| T3-6 | 105,095 | 3.7s | ✅ | 963 MiB | 0.71 GiB |
| T3-7 | 117,125 | 3.7s | ✅ | 964 MiB | 0.74 GiB |
| T3-8 | 127,188 | 3.4s | ✅ | 964 MiB | 0.70 GiB |

**结果**：10 次请求全部通过；引擎日志无 WARNING / error / restart，无 `non-finite logits`；系统事件无新增 1001 / 41 / 153，无新 minidump。

**PRTS 侧冒烟**：临时数据根 + `model-profile.json` 选 strata（应用后窗口 131072）→ `node src/cli/chat-main.ts` 一问一答成功，启动行显示「模型：本地 Strata（128K 工作窗口）（窗口 131072）」，模型回「已收到，博士——128K 工作窗口的验证请求确认到位。」

**边界（不要过度外推）**：

- 多轮阶段每轮只新增约 12k token，其余前缀命中缓存；**冷启动 120k 一次性预填没有单独测**（T2 的冷预填是 44,856 token / 11.7s）。
- 全程约 7 分钟、共 10 次请求，不是长跑；不能据此断言 128K 下跑 V1-08 那种 27 轮压力也稳。
- commit 余量全程只有 0.7–1.07 GiB。**当晚已解决**：先试「自动管理所有驱动器」（17:15 重启后复测仍是 3968 MB / commit 65.5 GiB——系统管理是按需增长、不预分配），17:25 改为**自定义 32768 / 65536 MB** 并二次重启，实测 `AllocatedBaseSize = 32768 MB`、**commit 上限 93.6 GiB（空闲 85.1 GiB）**、C 盘空闲 146.2 GB。按同一负载（峰值约 64 GiB）反推，长跑时余量从 ~1 GiB 变成 ~29 GiB。这条不是引擎本身的结论。

---

## 八、追加：页面文件改 32768/65536 后的 8 轮 + 冷预填 124k 探针（17:30–17:32）

目的：验证「commit 余量」这条长跑前提，并补上 §七 没测的**冷启动 124k 一次性预填**。

配置：默认启动器（128K 配置）→ 日志 `C:\local-llm\logs\strata-serve-128k-probe.log`；脚本 `C:\prts-ops\strata-128k-probe.mjs`，输出 `C:\prts-ops\strata-128k-probe-1730.log`。看门狗：停滞 >45s、日志出现 engine stopped / non-finite、采样 commit <3 GiB、显存 <512 MiB 任一命中即 kill。

| 轮次 | prompt token | 耗时 | 答对 | commit 余量 | GPU 余量 |
|---|---|---|---|---|---|
| R1 ~24k（冷） | 43,047 | 17.6s | ✅ | 24.14 GiB | 1358 MiB |
| R2 | 43,095 | 0.34s | ✅ | 24.00 GiB | 1346 MiB |
| R3 | 59,119 | 4.0s | ✅ | 23.91 GiB | 1346 MiB |
| R4 | 75,169 | 4.1s | ✅ | 23.72 GiB | 1346 MiB |
| R5 | 91,218 | 4.2s | ✅ | 23.80 GiB | 1346 MiB |
| R6 | 107,260 | 4.2s | ✅ | 23.81 GiB | 1346 MiB |
| R7 | 119,295 | 3.4s | ✅ | 23.77 GiB | 1346 MiB |
| R8 | 127,332 | 2.4s | ✅ | 23.79 GiB | 1346 MiB |
| 冷预填 | 124,413 | 31s | ✅ | **21.34 GiB** | 1346 MiB |

**结果**：全程 commit 最低 21.34 GiB、GPU 最低 1,346 MiB；引擎日志无 WARNING / no non-finite / 无重启；系统无新增 1001/41，无新 minidump。收工后 Strata 已停，GPU 回到 15,341 MiB 空闲、commit 回到 84.9 GiB。

**对照**：上一轮同规模（43k→127k）是在 65.5 GiB 上限下跑的，当时 commit 余量 0.7–1.07 GiB；这轮 32 GB 页文件把余量抬到 21–24 GiB——**量级变化，不是几个百分点**。

**边界**：8 轮里只有 R1（43k）与最后冷预填是大段冷读，其余靠前缀缓存（每轮只预填新增的 ~16k）；总时长约 2 分钟。这验证了「commit 不再是瓶颈、冷预填 124k 可完成」，**不等于** 27 轮 V1-08 长跑已验证，也不覆盖三次 0x116 的多轮 KV 复用路径的极限。

---

## 九、追加：256K 复赌（17:33–17:36，页面文件 32 GB 后）

博士决定「赌一把」：在 32 GB 页文件下重跑 262144 配置——三次 0x116 都发生在这个配置上，且崩前引擎日志显示 commit 只剩 0.3–1.8 GiB。

配置：`strata-iq3_xxs-safe.json`（`--max-context 262144`、kv int8、kv-resident 32768、vram-reserve 1344、expert-cache auto），日志 `C:\local-llm\logs\strata-serve-262k-retry.log`，脚本 `C:\prts-ops\strata-262k-retry.mjs`、输出 `C:\prts-ops\strata-262k-retry-1745.log`。看门狗阈值同 §八（停滞 >45s、commit <3 GiB、显存 <512 MiB、engine stopped / non-finite 任一命中即 kill）。

| 轮次 | prompt token | 耗时 | 答对 | commit 余量 | GPU 余量 |
|---|---|---|---|---|---|
| R1 ~40k（冷） | 40,362 | 11.2s | ✅ | 22.27 GiB | 1327 MiB |
| R2 ~65k | 65,047 | 6.9s | ✅ | 21.99 GiB | 1302 MiB |
| R3 ~90k | 90,068 | 7.2s | ✅ | 21.92 GiB | 1318 MiB |
| R4 ~115k | 115,105 | 7.5s | ✅ | 21.95 GiB | 1318 MiB |
| R5 ~140k | 140,126 | 7.6s | ✅ | 21.95 GiB | 1318 MiB |
| R6 ~165k | 165,164 | 7.8s | ✅ | 21.92 GiB | 1318 MiB |
| R7 ~190k | 190,185 | 8.1s | ✅ | 21.91 GiB | 1318 MiB |
| R8 ~215k | 215,223 | 8.4s | ✅ | 21.89 GiB | 1318 MiB |
| 冷预填 | **259,154** | **72.1s** | ✅ | 21.93 GiB | 1321 MiB |

**结果**：全部通过。R2 之后每轮只预填新增的 ~25k（6.9–8.4s），最后那次 259k 是真正的冷读——引擎日志一路走到 `245,760 / 253,952 / 259,147 of 259,154`，72 秒读完。全程 commit 最低 21.89 GiB、GPU 最低 1,302 MiB；引擎无 WARNING、无 non-finite、无重启；系统无新增 1001/41，无新 minidump。

**这条改写了什么**：`docs/TODO.md` 里「262144 档本机跑不住」的结论是在 3968 MB 页文件下得到的；换成 32 GB 后，同一个 262144 配置扛住了 215k 多轮与 259k 冷预填。所以三次 0x116 与 commit 见底强相关，至少「commit 只是无关的旁观指标」这个说法可以排除。

**还没证明什么**：三次崩发生在 V1-08 式的 27 轮长跑里——这一轮只有 8 轮、约 2.5 分钟，且 R2 之后大量依赖前缀缓存；**262144 档的 27 轮长跑仍是未验收**。默认启动器与 `model-profile` 的工作窗口仍保持 128K，256K 是显式可选项（`start-strata.cmd C:\local-llm\strata-iq3_xxs-safe.json`）。
