# 上下文/压缩机制只读核验（2026-11-14）

> 触发：博士提出四个疑问——Strata 是否真支持 256K、「3 倍窗口」验收标准是否从最开始就错、上下文与记忆的耦合、上下文与压缩机制是否底层就错。
> 方法：**只读**核验，不启动 Strata、不改运行时数据。证据来源：`C:\local-llm\logs\strata-serve.log`、`~/AppData/Local/Strata/install/strata-iq3_xxs.log`、`config/prts.yml`、`src/runtime/compaction-policy*.ts`、`token-budget.ts`、`memory-inject.ts`、`start.ts`、`node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js`、两轮 API 验收日志与 cost 库。

信息分三类标注：**【已核实】**（附来源）／**【推算】**（给算式）／**【未知】**。

---

## 一、Strata 是否支持 256K 上下文

**结论：单次请求支持到 257K，多轮长会话不稳定——「容量」成立，「稳定性」不成立。**

| 判据 | 证据 | 类型 |
|---|---|---|
| 配置容量 | `strata-iq3_xxs.json`：`--max-context 262144`、`--kv int8`、`--kv-resident 32768`；health 返回 `max_context: 262144` | 已核实 |
| 单次实测 | 引擎日志 `strata-serve.log:358`：`reading the prompt: 257,068 of 257,073 tokens, 86 s` → `done: 8 tokens in 86 s` | 已核实 |
| 多轮崩点 | 第 7 轮填充 prompt 66,838 token，日志停在 `reading the prompt: 46,616 of 66,838` 反复刷秒数，随后 0x116（三次） | 已核实 |
| 有效注意力覆盖 | 引擎没有截断日志，但「读了 257K」不等于「模型对全部 257K 做了注意力」；需 needle-in-haystack 才能证明 | 未知 |

KV 常驻只有 32,768 cells/layer，其余 3.09 GiB 走 pinned RAM 流式（引擎日志原话），崩点正落在这条路径上。

---

## 二、「3 倍窗口」验收标准是否从一开始就错

**结论：方向对（压力测试），但原口径在算术上不可能通过，而且它验的是 DSH 而不是 PRTS。**

1. **【已核实】原 A1 用错了量。** 旧脚本拿 `totalTokens`（当前上下文）判「超 3 倍窗口」。压缩的职责就是把上下文压回预算——131072 档 27 轮实测上下文恒在 66,660 附近，永远到不了 3×。这条判据从写法上自相矛盾，本轮已改为「净灌入估算 + 模型输出实测」。
2. **【已核实】修订后仍有估算成分。** A1 的中文按 2 字符/token 估；API 的 `usage` 能给出精确 prompt token（如最后一次请求 i=60,511 / cr=6,144 = 66,655），下次应改用实测。
3. **【已核实】它测的是 DSH 的 compaction。** `attachCompactionPolicy` 文件头与代码都写明「只观测与记录，不改压缩行为」；真正压缩由 `dsh-compaction-basic` 执行。所以 `V1-08 PASS` 只能记成「DSH 压缩 + 摘要保真已验」，不能记成「PRTS 上下文机制通过」。
4. **【推算】成本口径**：262144 档 3 倍 = 786,432 token 注入；按每轮 30k 需 27 轮，成本量级与 131072 档同阶（缓存效率更好），但仍是「一次几十分钟、几块钱」的测试。

---

## 三、上下文 ↔ 记忆的耦合：一处死连接

**结论：设计要求「压缩后允许记忆注入带回本会话早期 turn」，实际从未启用。**

| 环节 | 事实 | 类型 |
|---|---|---|
| 设计意图 | `start.ts:1263-1266`：压缩线到达时打开 `includeOwnSession`，否则早期内容只剩模型主动 recall | 已核实 |
| 开关置位 | 只在 PRTS 策略判定 `compact` 时置位（`start.ts` 的 `record`） | 已核实 |
| 实测决策 | 两轮验收日志各只有一行 `压缩决策 undetermined/capacity-unknown 已用 0`，此后所有决策被 `skip` 静默（`record` 对 skip 不打印）——**一次 compact 都没有** | 已核实 |
| 后果 | 回填通道从未启用；`memory-inject.ts:269` 继续丢弃同会话 turn | 已核实 |

**根因：两套预算模型。** PRTS 策略用 `DEFAULT_OUTPUT_RESERVE`（8192）+ `DEFAULT_SAFETY_MARGIN`（2048），DSH 用 `reservedCompletionTokens`（= maxTokens 16384）+ `headroomTokens`（默认 65536）：

| 窗口 | PRTS 旧阈值 | DSH 阈值 | 分叉 |
|---|---|---|---|
| 1,048,576 | 800,000 | 800,000 | 一致（所以生产 1M 时从未暴露） |
| 262,144 | 209,715 | 180,224 | 16% |
| 131,072 | 104,857 | 49,152 | **2.1 倍** |

即：131072 档同一时刻 PRTS 判「没超」、DSH 已压缩 19 次。

---

## 四、上下文/压缩机制是否底层就错

**结论：意图与分工没错，错在参数管线；而且这个错只在窗口变小时显形。**

- 【已核实】三处窗口/预算来源互不一致：注入预算用 `DSH_CONTEXT_WINDOW`（默认 1,000,000）− 8192 − 2048；压缩策略用 `resolveModelInfo` 的窗口 − 8192 − 2048；DSH 实际压缩用 maxTokens 16384 + headroom 65536。
- 【已核实】131072 档真实压力预算只有窗口的 37.5%（49,152 / 131,072），每轮注入 15k → 压缩约每 1–2 轮一次（27 轮 19 次）→ 会话前缀被摘要反复重写 → API 前缀缓存命中率 19%（前 5 次 48%→77%，第 6 次起恒 9%）。
- 【推算】262144 档压力预算 180,224（68.8%），每轮 30k → 压缩约每 6 轮一次，缓存与成本都会好得多（未实测）。
- 所以不是「一直错上加错」，而是**一个按 1M 窗口设计的常数（headroom 65536）被带到了小窗口**；1M 下两套预算恰好重合，掩盖了分叉。

---

## 五、本次动到的代码（不重跑验收）

| 文件 | 改动 |
|---|---|
| `src/runtime/compaction-budget.ts`（新） | 压缩预算与 DSH 同源：`maxTokens` 16384、`headroomTokens` 65536，可用 `PRTS_COMPACT_MAX_TOKENS` / `PRTS_COMPACT_HEADROOM_TOKENS` 覆盖，非法值回落并报出；提供压力预算、占比与告警 |
| `src/runtime/start.ts` | 压缩策略改用同一预算；skip 决策改为「每会话变化时打一次」不再全静默；首次拿到窗口时按占比打告警；`compactPressure` 全局布尔改为**按会话 Set** |
| `src/runtime/memory-inject.ts` | `includeOwnSession` 签名改为 `(sessionId: string) => boolean`，回填按会话生效 |
| `src/runtime/env-registry.ts` | 登记两个新 env（zero=invalid，理由与 resolver 指向 `resolveCompactionBudget`） |
| `test/runtime/compaction-budget.test.ts`（新） | CB1—CB6：默认值与 `config/prts.yml` / DSH 源文件一致（源文件守卫）、env 覆盖与非法值、131072 下 66,660 判 compact（旧算法对照判 skip）、262144 边界、告警判据 |
| `test/runtime/memory-inject-own-session.test.ts` | 新增 MI-OS5：别的会话压缩过不得放开本会话 |

**没有做的**（按博士指示）：不重跑 V1-08、不启动 Strata、不改运行时数据。

---

## 七、追加：压缩余量改为按窗口比例（同日第二次，博士指令）

第一版修的是「两套预算模型不同源」，但 `headroomTokens` 仍被当成固定 65536。它在 1M 窗口下
只占 6.25%，一到小窗口就成大件：131072 档压力预算只剩 49,152（37.5%），压缩每 1–2 轮触发，
前缀缓存命中率实测从 77% 掉到 9%。

**改法：把「按 1M 窗口订的默认值」写成可缩放的比例。**

| 项 | 改前 | 改后 |
|---|---|---|
| headroom | 固定 65,536 | `窗口 × 1/16`（`DEFAULT_COMPACT_HEADROOM_RATIO`） |
| 1M 窗口 | 65,536（压力 966,656 / 92.2%） | 65,536（**完全一致**） |
| 262,144 | 65,536（压力 180,224 / 68.8%） | 16,384（压力 229,376 / 87.5%） |
| 131,072 | 65,536（压力 49,152 / 37.5%） | 8,192（压力 106,496 / 81.3%） |
| 131072 档阈值 | 49,152 | **104,857.6**（`0.8×窗口` 成为约束项） |
| config 侧 | 未设置，吃 DSH 默认 65,536 | `headroomTokens: !!js …DSH_CONTEXT_WINDOW / 16` |

覆盖入口保留三个：`PRTS_COMPACT_MAX_TOKENS`、`PRTS_COMPACT_HEADROOM_RATIO`、
`PRTS_COMPACT_HEADROOM_TOKENS`（显式固定值优先于比例）。非法值一律回落并报出。

**验证（未重跑验收）**：
- `test/runtime/compaction-budget.test.ts` CB1—CB6 重写：1M 下比例结果必须等于上游默认值（源文件守卫）、
  三档窗口的余量与压力预算、阈值边界（131072 为 104,857.6，262144 为 209,715.2）、
  告警判据（32K 小窗口 43.8% 告警；1M/262K/131K 不告警）、显式固定 65,536 的旧病理可复现。
- 全量 `npm test` + `tsc -p .` 双绿；未跑 V1-08、未启动 Strata。

**推算（明确不是实测）**：131072 档同一份 27 轮填充里，压缩次数应从 19 次降到 4–6 次量级，
前缀缓存命中率与总 token 成本随之改善。这一条只有重跑一轮才能升级为实测。


---

## 六、仍未解决／未知

1. 【未知】headroom 该按什么比例随窗口缩放。当前只是告警，没有改动默认值；建议下一步做「按窗口比例」的策略决定（例如 `min(65536, 窗口/4)`），但那需要一次产品决定，不是补丁。
2. 【未知】把 8192/2048 换成 16384/65536 后，PRTS 策略与 DSH 是否在**每一个回合**都同判定——单测覆盖了关键点，但未在真实运行时对照过（按要求不重跑）。可考虑加一条 live 用例：同一时刻打印两者阈值。
3. 【未知】`resolveModelInfo` 返回的窗口是否就是 DSH compaction 用的窗口（adapter `defaultContextWindow`）。两者同源于 `DSH_CONTEXT_WINDOW`（`config/prts.yml:20`）算是强证据，但未在运行时打印对照。
4. 【未知】262144 档真实压缩次数（推算 4–6 次）与缓存命中率，均未实测。
