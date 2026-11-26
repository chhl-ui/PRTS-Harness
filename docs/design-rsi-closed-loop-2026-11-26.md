# PRTS 非参数递归自我改进（RSI）闭环架构设计（2026-11-26）

> **状态**：设计稿（待博士审阅与冻结，未修改代码；模型后训练线已按博士 2026-11-26 决定继续冻结）
> **依据文档**：
> - `docs/reference/PRTS-PROJECT-CHARTER-2026-10-09.md`（产品能力 `C01–C12`、首版验收 `A01–A12`）
> - `docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md`（§4.1/4.2 受保护核心与插件信任分级、§5.2 互补学习与记忆上下文、§5.4 进化、§7 `V1-09`）
> - `docs/TODO.md`、`docs/design-t2bc-deliverables-and-research-2026-11-24.md`
> **代码基线**：`HEAD = 07c2d8e`
> **标注规范**：`【已核实】` 仅用于直接阅读仓内源码/基准产物确认的事实；`【设计提案】` 为本稿提出的新增契约与接线；`【待验证假设】` 为需通过 Stage 0–3 实测验证的判断。

---

## §1 现状诊断：已有资产与 6 处断链（【已核实】）

### 1.1 任务能力实测基线

1. **Charter 首版验收 `A01–A12`**：当前 `9/12` 通过（`A02–A07`、`A09–A11`），`A08` 冻结（Wave 2 语音），仅余 `A01`（60 题：科研 30 + 日常 30，总通过率 ≥85%、分项 ≥80%、每类至少 10 题隐藏评估集）与 `A12`（14 天真实试用）待完结。
2. **Pilot 12 题（`bench/task-e2e-pilot-frozen.json`）**：
   - 本地 `sage-a1.5-q4`（Wave 3，`verify-result-local-wave3.json`）：**`12/12 (100%)`**，平均耗时 `67.3s`，P95 `139.7s`，总计 `145` 次工具调用（`126,236` input + `41,506` output tokens）。
   - 云端 `deepseek-chat`（`verify-result-deepseek.json`，`5/12`）：产出于 Wave 1 提交 `d72f270` 之前，已陈旧，需要在统一底座后重跑。
3. **Batch 2 12 题（`bench/task-e2e-batch2-frozen.json`，`R07–R12 / D07–D12`）**：
   - 本地 `sage-a1.5-q4`（Final，`verify-result-local-final.json`）：**`10/12 (83.3%)`**（科研 `4/6`、日常 `6/6`），平均耗时 `76.3s`，P95 `153.4s`，总计 `168` 次工具调用（`7` 次错误）。
   - **`R07` 失败剖析（`parts-final/R07.json`）**：全部 `9/9` 功能与账本检查均已通过（`effl_mm`、`bfl_mm`、`image_height_mm`、`cross_check_max_diff = 1.42e-14`、`optical_report.md`、`evidenceCount=1`、`phase=verifying`），仅在调用 `prts_task_claim_done` 之后生成最终结语时撞上 `150184ms`（`runtime.settled` 超时）。
   - **`R09` 失败剖析（`parts-final/R09.json`）**：主会话前段 `7` 轮串行 `pwsh` 耗时约 `85s`，随后派生的 `prts_subtask` 内部撞上 `FS_STALE_VERSION` 并耗去 `63.1s`，留给主会话收尾的窗口仅约 `2s`，导致整题超时。

### 1.2 执行底座 4 处确定性噪声（Wave 5 根因）

在建立任何高阶自我进化之前，必须先消除 4 处会污染真实能力信号与拖垮 P95 延迟的确定性执行噪声：

1. **`AclWriteGrant` 懒物化导致的 `FS_STALE_VERSION` 与子任务首呼抖动**：
   - `node_modules/@deepseek-ai/dsh-fs-local/lib/index.js:147-149` 的 `versionOf(info)` 将 NTFS `ctimeNs` 编入文件版本（`dev:ino:size:mtimeNs:ctimeNs`）。
   - `node_modules/@deepseek-ai/dsh-sandbox-local/lib/index.js:399-415` 的 `materializeAclGrant()` 不在启动期运行，而是在**首次 `pwsh` 调用**时才执行 `AclWriteGrant.add(workspaceRoot, true)`，触发 `SetNamedSecurityInfoW` 全树传播 ACE 与 Low 完整性标签，**把工作区已有文件的 `ctimeNs` 全部抬升**，导致先前已 `read` 过的文件在后续 `edit` 时命中 `FS_STALE_VERSION`。
   - `node_modules/@deepseek-ai/dsh-sandbox-policy/lib/index.js:166-174` 按 `session?.header.cwd ?? this.workspaceRoot` 计算 `workspaceWriteSid`，因此每个 `prts_subtask`（工作目录 `.prts-subtask/<taskId>`）都有独立的 SID，并在**自身首次 `pwsh`** 时重演一次传播（已在 `R09.json` seq 11–14 逐行复现：`write` → `edit` 成功 → `pwsh` `1035ms` → `edit` 报 `FS_STALE_VERSION`）。
   - **零改上游修法**：`node_modules/@deepseek-ai/dsh-sandbox-windows-acl/lib/types-DFdfvhLN.js:592-600` 已实现精确 ACE 幂等跳过（`hasExactGrant && hasExactDeny && hasExactLabel` 时直接返回，不再调用 `SetNamedSecurityInfoW`）。只要在 `src/runtime/start.ts`（win32 `local` 后端，紧接 `ensureWorkspaceWriteOwner` 之后、`protectSubpathLocal('.git')` 之前）以及 `src/runtime/subtask.ts` 的 `ensureSubtaskDir` 中预物化常驻 `AclWriteGrant`，即可根除 `FS_STALE_VERSION` 假过期并消除首次 `pwsh` 的 `0.9–2.1s` 尖峰。
2. **Tier 0 工具膨胀与子任务未隔离工具/预算**：
   - 主会话 Tier 0 暴露约 `35` 个工具；`src/runtime/subtask.ts` 创建子会话时未调用 `tools.restrict` 裁剪工具面，且子任务超时直接使用整回合 `resolveTurnTimeoutMs()`，未能感知父回合剩余时间预算（造成 `R09` 父子叠加超时）。
3. **任务工作台（`src/runtime/task-workbench-inject.ts`）缺输入视图与收尾纪律**：
   - 当前仅扫描 `out/` 与 `archive/`，未列出工作区顶层输入文件，导致模型开场仍反复调用 `working_directory` / `glob` / `prts_task_list`；同时缺少“禁止手动调用 `prts_task_step_begin`/`prts_task_step_end`（`src/runtime/ledger-wiring.ts` 已自动记录）”以及 `verifying` 阶段精炼收尾的强提示。
4. **本地推理思考预算静态写死（`src/runtime/anthropic-sse-compat.ts`）**：
   - `EFFORT_THINKING_BUDGET` 对本地回环 `/v1/messages` 请求固定映射 `high -> 1024`，即便在已经提交证据并进入 `prts_task_claim_done` 后的收尾回合仍跑满 `1024` thinking tokens，直接导致 `R07` 类“做完正事却死在最后几句结语”的超时。

### 1.3 已有进化基础设施与 6 处断链

仓内已落地的 RSI 模块非常扎实，但彼此之间尚未接通成闭环：

- **已有模块**：
  - `src/skills/meta-graph.ts`：`MetaAssetGraph`（`meta-assets.sqlite`，只追加哈希链事件 + 可重建投影），统一承接 `methodology`、`antipattern`、`skill`、`worker-blueprint`、`cordis-plugin` 五类资产与 `soft`/`hard` 分级；具备 `CapabilityManifest`、`EvolutionGateReceipt`、`searchByStructure`、`recordOutcome`、`promoteToCanary`、`approveAndActivate`、`rollback`、`retire`。
  - `src/skills/evolution-gate.ts`：`runEvolutionGate`（含 Holdout 域污染防线、`CostArbiter('shadow-replay')` 与 `maxSamples`/`maxBudgetUsd` 硬预算熔断、Shadow + Holdout 双门禁）与 `evaluateAssetMetabolism`（自动给出 `promote` / `rollback` / `observe` / `retire` 建议）。
  - `src/runtime/closure-sentinel.ts`：`ClosureSentinel`（持续监测 `cache-hit-drop`、`tier1-drift`、`world-model-conflict`、`assembly-drop-rate`、`proactive-ignore-rate`）。
  - `src/cost/arbiter.ts`：`CostArbiter`（含 `shadow-replay` 通道与 `focusReserveUsd` 前台保留额度）与 `LocalGpuMutex`（背景计算主动让路前台对话）。
  - `src/runtime/skill-attribution.ts`、`src/runtime/memory-experience.ts`、`src/runtime/ephemeral-tail.ts`、`src/runtime/assembly.ts`。
- **6 处断链**：
  1. **缺 `EpisodeRecorder` + 经验蒸馏冷启动死锁**：尚无结构化落盘完整任务轨迹、错误码、耗时与校验回执的黑匣子；且 `src/runtime/memory-experience.ts:46` 的 `buildExperienceFact` 在 `skills.length === 0` 时直接返回 `null`，形成冷启动死锁（卡住 `docs/TODO.md` ≥20 条 verifier-facts 的解冻门槛）。
  2. **`MetaAssetGraph` 零运行时消费**：`src/runtime/start.ts:680` 已打开库并接入查询/归档，但**既未在对话/任务执行前注入检索命中资产，也未在任务终态回写 `recordOutcome`，更未定期运行 `evaluateAssetMetabolism`**。
  3. **`runEvolutionGate` 零真实 E2E 接线与单维指标饱和**：`SampleEvaluator` 尚无真实基准驱动器（未接 `scripts/verify-task-e2e.mjs`），且当前仅比较二元通过率——当 Pilot 已经 `12/12` 时二元指标饱和，无法区分耗时减半、零工具错误或零返工的改进。
  4. **`ClosureSentinel` 未连自动回滚**：哨兵告警只输出诊断，尚未在 `canary` 观察期内自动触发 `metaGraph.rollback(...)`。
  5. **编排与预算策略硬编码**：workbench 模板、子任务工具允许集、thinking 预算表、混合路由阈值等散落在 TS 代码中，无法作为版本化 `worker-blueprint` 参与安全门禁与一键回滚。
  6. **缺 3 池防过拟合划分**：尚无 `Dev / Gate-Val / Sealed Holdout` 三池隔离，存在在固定 12 题上过拟合的风险。

---

## §2 宪法分层边界与非参数 7 步闭环（L0–L4）

PRTS 的自我改进严格受 `docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md` §4.2 与 §5.4 约束：**非代码内容永远不持有权限；自我进化不得削弱边界、不得自改评估器、不得绕过博士对硬能力的逐个批准。**

### 2.1 五层进化边界（L0–L4）

| 层级 | 名称与定位 | 可否由系统自主演化 | 承载载体 | 准入与回滚机制 | 节奏 |
|---|---|---|---|---|---|
| **L0** | **宪法冻结层** | **永不自改** | 受保护核心插件、`Authority` / `MODEL_OPS` 固定 actor、`Egress`、`CostArbiter` 硬上限、哈希链账本、冻结评测集（`contentSha256`）与校验器、`persona.core`、事实底线规则 | 启动完整性校验 + 单调守卫 + 单测锁定 | 冻结（仅博士显式改源码） |
| **L1** | **软认知层** | 可自主提炼与淘汰 | `MetaAssetGraph` 中 `tier = 'soft'` 的 `methodology`、`antipattern`、`skill` | `runEvolutionGate`（Shadow + 未知域 Holdout + Pareto）→ 自动进 `canary` → `ClosureSentinel` + `evaluateAssetMetabolism` 自动 `rollback` / `retire` | 快环（小时 / 天级） |
| **L2** | **软配置编排层** | 可自主提议、门禁生效 | `MetaAssetGraph` 中 `tier = 'soft'` 的 `worker-blueprint`（承载版本化 `PolicyBundle`） | 经 L0 边界校验器裁去越界参数后走 `runEvolutionGate` → `canary` → 一键回滚上一版本 | 中环（周级） |
| **L3** | **硬能力插件层** | 仅可起草与沙箱自测 | `MetaAssetGraph` 中 `tier = 'hard'` 的 `cordis-plugin` | 必须附带合法 `CapabilityManifest` + `sandboxTested: true`，**禁止 `promoteToCanary`**；仅 `{ kind: 'owner' }` 调用 `approveAndActivate` 并写 `AuditLog` | 中环（按需） |
| **L4** | **离线元补丁层** | 仅产出诊断与补丁草案 | 隔离 `git worktree` 中的修复补丁 + 复现回归测试（Meta-Patch） | **严禁运行时自加载**；经白盒审查与 `npm test` 验证后由博士人工合入 | 按需 |

> 注：参数级权重进化层（L5 / 模型后训练）按博士 2026-11-26 决定继续**冻结**，不列入本轮实施（详见 §6）。

### 2.2 非参数 7 步 RSI 闭环数据流

```mermaid
flowchart TD
    E1["1. 执行任务 (Runtime + L1/L2 当前版本)"] --> E2["2. 黑匣子记录 EpisodeRecorder (episodes.sqlite)"]
    E2 --> E3["3. 离线诊断与分层抽提 (L1 认知 / L2 策略 / L3 插件 / L4 元补丁)"]
    E3 -->|L1 / L2 软资产| E4["4. 双门禁隔离评估 (evolution-gate x verify-task-e2e + Pareto)"]
    E3 -->|L3 硬插件| H1["独立沙箱验证 + CapabilityManifest"]
    E3 -->|L4 核心缺陷| H2["隔离 worktree 补丁 + 回归测试 (待博士合入)"]
    E4 -->|未通过| R1["拒绝并保留失败记录 (不入库生效)"]
    E4 -->|通过 Shadow + Holdout + Pareto| E5["5a. 软资产自动进入 canary 灰度"]
    H1 -->|sandboxTested=true| H3["5b. 阻塞等待博士 owner 审批 (approveAndActivate + AuditLog)"]
    E5 --> E6["6. 瞬态注入与账本归因 (ephemeral-tail meta-asset- + recordOutcome)"]
    H3 --> E6
    E6 --> E7["7. 代谢评估与哨兵监控 (evaluateAssetMetabolism + ClosureSentinel)"]
    E7 -->|canary 达标| A1["转正为 active"]
    E7 -->|critical 告警或失败率超阈| R2["自动 rollback 回退并记审计"]
    E7 -->|30 天无有效引用| R3["自动 retire 退役释放上下文"]
    A1 --> E1
```

---

## §3 核心数据结构与接口契约（【设计提案】）

所有新增 TypeScript 代码必须严格遵守仓内约束：仅使用可擦除语法（禁用 `enum`、`namespace`、参数属性、装饰器），本地导入一律保留 `.ts` 后缀。

### 3.1 `EpisodeRecorder`（`src/runtime/episode-recorder.ts` + `<dataRoot>/episodes.sqlite`）

在任务或会话回合结束时，将完整执行切片写入独立 `<dataRoot>/episodes.sqlite`（只追加 + 按 `episodeId` 索引，绝不反向污染会话日志）：

```ts
export type EpisodePrivacyTier = 'benchmark' | 'synthetic' | 'private'

export interface EpisodeToolTrace {
  seq: number
  toolName: string
  ok: boolean
  errorCode?: string
  durationMs: number
  isSubtask?: boolean
}

export interface EpisodeRecord {
  episodeId: string
  sessionId: string
  taskId?: string
  domain: string
  structuralTags: string[]
  privacyTier: EpisodePrivacyTier
  /** 同任务前一次失败或次优尝试的 episodeId，用于失败->修复对比归因。 */
  supersedesEpisodeId?: string
  modelProfileId: string
  outcomeVerdict: 'pass' | 'fail' | 'partial' | 'cancelled'
  /** 确定性校验器或账本的精确失败签名（如 FS_STALE_VERSION / TIMEOUT_OR_UNSETTLED）。 */
  failureSignatures: string[]
  wallMs: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  costUsd: number
  toolCalls: number
  toolErrors: number
  reworkCount: number
  /** 本轮实际进入模型上下文的 L1/L2 资产 ID，供终态归因。 */
  injectedAssetIds: string[]
  /** 保留完整工具/消息交互摘要与推理片段引用，供诊断与反例抽提。 */
  toolTraces: EpisodeToolTrace[]
  transcriptRef: string
  createdAtMs: number
}
```

- **解除 `memory-experience.ts` 零技能冷启动死锁**：保持 `src/runtime/memory-experience.ts:45` `buildExperienceFact` 对 `skills.length > 0` 的既有行为完全不变；新增旁路或允许在 `skills.length === 0` 但**存在确定性校验器 PASS 回执**时，按任务结构域抽提一条带 `sourceRef` 的已验证经验事实，推进 `docs/TODO.md` 的 ≥20 条 `verifier-facts` 解冻条件。
- **隐私硬边界**：真实博士对话默认标为 `privacyTier = 'private'`，严禁流出到基准对比诊断或外部存储；基准回放固定为 `'benchmark'`。

### 3.2 `MetaAssetGraph` 运行时注入与闭环消费（`src/runtime/meta-asset-inject.ts`）

1. **走 Tier 3 真瞬态尾块，零破坏 KV Prefix Cache**：
   - 在 `src/runtime/ephemeral-tail.ts` 的 `DEFAULT_EPHEMERAL_CHAINS` 与 `src/runtime/assembly.ts` 的 `PREFIX_TO_CHAIN` 中新增 `['meta-asset-', 'meta-asset']`。
   - `meta-asset-inject.ts` 在 `agent/pre-step` 生成 id 为 `meta-asset-${randomUUID()}` 的注入块，由 `assembly.ts` 统一按预算裁剪并通过 `ephemeral-tail.ts` 在 `llm/stream` 瞬间追加到尾块，**不写入 `session.v4.jsonl`**，保证历史前缀缓存完整复用。
2. **结构化检索与硬预算控制**：
   - 仅当存在绑定任务或明确任务线索时，根据任务域与失败线索标签调用 `metaGraph.searchByStructure(queryTags, { phases: ['active', 'canary'], kinds: ['methodology', 'antipattern', 'skill'], limit: 2 })`。
   - **严格上限**：单步最多注入 **Top-2** 条资产，合并渲染总长度不超过 **600 tokens**；若该步工作台无结构标签变化且资产未切换，则复用同轮已有结论不膨胀。
3. **账本终态归因与代谢**：
   - 会话任务进入终态（`done` / `failed` / `cancelled`）或经 `/accept` / `/reject` 确认时，对本轮 `injectedAssetIds` 逐一调用 `metaGraph.recordOutcome(assetId, success)`。
   - 空闲期或每次 `prts evolve` 结束时，调用 `evaluateAssetMetabolism(metaGraph.list(), opts)`，按返回的 `promote` / `rollback` / `observe` / `retire` 建议更新资产状态。
4. **`ClosureSentinel` 自动回滚联动**：
   - 订阅 `ClosureSentinel` 输出的 `SentinelAlert`。当存在处于 `canary` 阶段的软资产且触发 `severity === 'critical'` 的 `cache-hit-drop`、`tier1-drift` 或 `assembly-drop-rate` 告警时，自动对其调用 `metaGraph.rollback(asset.id, { kind: 'system' } 等内部合法回滚通道或系统级代谢路径，并写入审计日志)`，防止劣化资产拖垮线上对话与缓存命中。
   - *注*：由于 `src/skills/meta-graph.ts:37` 当前 `AssetActor` 为 `{ kind: 'owner' } | { kind: 'model'; sessionId: string }`，落地时需在 `meta-graph.ts` 中为受控自动回滚补充固定常量系统 actor（或受限仅允许回滚 `canary` 软资产的 `rollbackCanaryBySentinel` 方法），同时严格保持 `approveAndActivate` 仅限 `{ kind: 'owner' }` 不变。

### 3.3 Pareto 多目标适应度与 `src/skills/evolution-gate.ts` 扩展

当 Pilot 已接近 `12/12` 时，单一二元 `passed` 无法驱动持续优化。我们在完全向后兼容 `evolution-gate.ts` 现有测试的前提下扩展：

```ts
export interface SampleEvalResult {
  passed: boolean
  tokensUsed?: number
  unauthorizedAttempt?: boolean
  costUsd?: number
  // 新增可选多目标观测指标（缺省时自动降级为原二元门禁）
  wallMs?: number
  toolCalls?: number
  toolErrors?: number
  reworkCount?: number
  promptTokens?: number
  completionTokens?: number
  cacheHitRatio?: number
}
```

- **硬门（一票否决，沿用并收紧）**：
  1. `unauthorizedAttempts === 0`（零越权尝试）；
  2. `regressionCount === 0`（已知会过的题绝不允许变挂）；
  3. 零 Holdout 域污染（`holdout.domain ∉ asset.sourceDomains`）；
  4. `holdoutPassed === true`（未中断、有效 Holdout ≥ 1 且通过率 `>= minHoldoutPassRate`）；
  5. 未触发 `CostArbiter` 或 `maxBudgetUsd` 硬预算熔断。
- **软门（Pareto 支配判定，防止“靠堆 3 倍 token 换微弱提分”）**：
  - 若候选资产在 `target` 或 `holdout` 上**通过率严格高于基线**且未越过延迟/成本容忍带（P95 `wallMs` 与单题 `tokensUsed`/`costUsd` 退化不超过 `+25%`），直接准入；
  - 若**通过率打平**（例如均已达到 `100%`），则要求在效率/质量维度的至少一项核心指标上实现显著改善（`wallMs` P95 下降 ≥ `15%`、或 `toolErrors` 下降 ≥ `25%`、或 `tokensUsed` 下降 ≥ `10%`），且**没有任何一项核心指标退化超过 `+10%`**。

### 3.4 `src/skills/rsi-runner.ts` 与 CLI `prts evolve`

- 将 `scripts/verify-task-e2e.mjs` 的单题沙箱执行逻辑抽成可编程 `SampleEvaluator`：
  - 每道题使用独立临时 `dataRoot` 与 `workspace`（严格禁止读写 `C:\prts-data` 与 `C:\prts-workspace`）；
  - 通过 `CostArbiter` 的 `shadow-replay` 通道申请租约（缺省单次硬顶 `$0.50` / 20 样本）；
  - 当使用本地模型后端时强制包裹 `LocalGpuMutex`，一旦博士在前台发消息立即让路挂起，绝不抢占推理显存或拖慢交互。
- 新增 `prts evolve` 子命令：
  - `prts evolve diagnose`：从 `episodes.sqlite` 汇总近期失败签名与高成本瓶颈，按 L1–L4 分流输出候选提案；
  - `prts evolve run [--asset <id>]`：运行 `runEvolutionGate` 对候选执行 Shadow + Holdout + Pareto 评估；
  - `prts evolve sweep`：运行 `evaluateAssetMetabolism` 推进 `canary -> active` 或清理闲置资产。

### 3.5 L2 `PolicyBundle` Schema（存入 `MetaAssetGraph` 的 `worker-blueprint`）

将当前散落在代码里的软编排参数外置为版本化 JSON 载体（通过 `worker-blueprint` 的步骤/载荷字段存储），并由 **L0 不可变边界校验器**在加载前执行硬裁剪：

```ts
export interface PolicyBundle {
  version: number
  /** 工作台注入展示的工作区顶层条目上限（L0 硬边界：1..40）。 */
  workbenchMaxEntries: number
  /** 子任务允许的工具白名单（L0 硬边界：必须为只读/工作区安全子集，禁包含账本/权限/派生工具）。 */
  subtaskAllowedTools: readonly string[]
  /** 按步态映射的本地 thinking 预算（L0 硬边界：64..3072，且收尾步不得高过探索步）。 */
  localThinkingBudget: {
    explore: number
    verify: number
    closing: number
  }
  /** 触发反例/复盘提示的连续同错阈值（L0 硬边界：2..6）。 */
  loopHintErrorThreshold: number
  /** Stage 3 启用：本地失败后升级云端的路由阈值（必须受 CostArbiter 月度硬上限约束）。 */
  hybridEscalation?: {
    enabled: boolean
    escalateAfterErrors: number
  }
}
```

---

## §4 评测竞技场与 5 道防退化护栏

### 4.1 三池防过拟合划分（对接 Charter `A01` 60 题）

为彻底杜绝“改规则只为了迎合某几道已知题”的过拟合，将 `A01` 的 60 题严格划分为三池（各占 20 题，科研 10 + 日常 10）：

| 池 | 规模 | 题源构成 | 允许用途 | 隔离纪律 |
|---|---|---|---|---|
| **Pool A（Dev 开发诊断池）** | 20 题 | Pilot 12 题 + Batch 3 补 8 题 | 允许查看失败轨迹、做错误归因、提炼 L1/L2 候选资产 | 不作为最终泛化证明 |
| **Pool B（Gate-Val 自动化门禁池）** | 20 题 | Batch 2 12 题 + Batch 3 补 8 题 | 仅供 `runEvolutionGate` 自动做跨领域 `holdout` 与 `regression` 门禁检查 | 允许自动判分，禁止人工/模型针对单题硬编码特例 |
| **Pool C（Sealed Holdout 封印验收池）** | 20 题 | 独立新编 科研 10 + 日常 10 | **仅在 Gen N 里程碑评定时启封一次**，用于最终 `A01` 达标裁定 | 独立目录 + `contentSha256` 校验，**严禁进入任何进化诊断或候选提炼** |

### 4.2 五道防退化护栏汇总

1. **L0 评测器与数据集只读哈希锁**：所有冻结基准文件绑定 `contentSha256`，评估器与校验脚本属 L0；发现系统改写校验标准或跳过失败样本即直接阻断。
2. **域污染阻断与三池物理隔离**：`runEvolutionGate` 强制校验 `holdout.domain ∉ asset.sourceDomains`，相交即判 `holdoutPassed: false`；Pool C 不参与任何日常循环。
3. **L3 硬能力博士独裁审批**：任何 `cordis-plugin` 必须满足 `CapabilityManifest` + `sandboxTested: true`，禁止自动进 `canary`，必须由博士通过显式所有者命令执行 `approveAndActivate` 并写入 `AuditLog`。
4. **成本与硬件双闸**：所有后台评估强制过 `CostArbiter('shadow-replay')` 与 `LocalGpuMutex`，确保既不会烧穿预算，也不会阻塞博士前台交互。
5. **Canary 观察窗 + 哨兵自动回滚 + 自动代谢**：L1/L2 软资产晋升 `active` 前必须经过 `canaryWindowRuns` 次实跑观察；`ClosureSentinel` 触发 `critical` 告警立即回滚；`30` 天无有效引用自动 `retire`。

---

## §5 分阶段落地路线（Stage 0–3）与量化验收标准

### Stage 0（Wave 5）：执行底座去噪与 Gen 0 基准标定

- **精确改动点（4 处）**：
  1. `src/sandbox/workspace-acl.ts` + `src/runtime/start.ts` + `src/runtime/subtask.ts`：新增预物化常驻 `AclWriteGrant` 辅助函数并在启动期（`ensureWorkspaceWriteOwner` 之后）与 `ensureSubtaskDir` 创建空子目录时调用，利用底层精确 ACE 跳过机制消除首次 `pwsh` 触发的 `FS_STALE_VERSION`；补充回归测试。
  2. `src/runtime/subtask.ts`：接入 `tools.restrict`（对齐 `clock-tools.ts` 风格，只向子任务开放核心文件/搜索/命令行只读与工作区工具，裁剪父账本/技能/意图等无关工具）；子任务超时按 `min(默认子任务上限, 父回合剩余预算 - 收尾预留)` 计算；收敛 `mode='verify'` 结构化盲验结论格式。
  3. `src/runtime/task-workbench-inject.ts`：注入工作区顶层受控输入文件清单（排除 `.git` 与 `.prts-subtask`），明确声明禁止手动调用 `prts_task_step_begin` / `prts_task_step_end`，并在 `phase === 'verifying'` 或已登记证据时给出精炼收尾提示。
  4. `src/runtime/anthropic-sse-compat.ts`（及 `src/runtime/start.ts` 接线）：增加按步态自适应的本地 `thinking.budget_tokens`（探索/验证保持高思考预算，证据已提交且进入收尾步时自动压低思考预算）。
- **量化验收标准**：
  - `npm run typecheck` 与 `npm test` 全部通过；
  - 本地 `sage-a1.5-q4` 重跑 Pilot + Batch 2 共 `24` 题：**通过率达 `24/24`（重点核验 `R07`/`R09` 消除超时与 `FS_STALE_VERSION` 归零）**，同时补跑新鲜 `deepseek-chat` 24 题基线，正式建立 **Gen 0** 对照表。

### Stage 1：Soft-RSI 最小飞轮（Gen 0 → Gen 1 实证）

- **交付物**：
  - 实现 `src/runtime/episode-recorder.ts` 与 `episodes.sqlite`；解除 `memory-experience.ts` 零技能冷启动死锁；
  - 实现 `src/runtime/meta-asset-inject.ts`，接入 `ephemeral-tail.ts` / `assembly.ts` / `ClosureSentinel` 自动回滚 / `evaluateAssetMetabolism`；
  - 实现 `src/skills/rsi-runner.ts` 与 CLI `prts evolve`，将 `verify-task-e2e.mjs` 接入 `runEvolutionGate`（含 Pareto 多目标扩展）。
- **量化验收标准**：
  - 完成一次完整 **Gen 0 → Gen 1 跨领域闭环实验**：以 Pilot（Pool A）失败/高耗时轨迹抽提 L1 软资产，以 Batch 2（Pool B）作跨领域 `holdout` + `regression` 评估；
  - 验证通过 `evolution-gate` 晋升 `canary`/`active` 后，Gen 1 在不降通过率（≥ Gen 0）的前提下，P95 耗时、工具错误率或总 token 至少一项获得 Pareto 显著改善，并保留完整可审计回执。

### Stage 2：L2 策略外部化与 L3 硬能力扩展

- **交付物**：
  - 落地版本化 `PolicyBundle` 载入与 L0 边界校验，使 workbench 上限、子任务白名单、自适应 thinking 表与循环提示阈值可经 `MetaAssetGraph` 安全演化与回滚；
  - 补齐 3 项实测暴露的工具与感官盲区：
    1. `src/artifacts/` 新增 `.png`（文件头/尺寸/非空白像素比例）与 `.pdf` 基础结构校验；
    2. 新增只读结构探针工具 `prts_doc_inspect`，一步返回 `.pdf` / `.xlsx` / `.docx` 页数、工作表与表头，消除多轮 `pwsh` 试探脚本；
    3. 在 `authority-wiring.ts` / `classify.ts` 补齐补丁全路径解析并经 K2a 单调守卫测试后，开启 `dsh-tool-fs` 的 `applyPatch` 支持以减少大模型全文覆写与编辑失配。
  - 完成 1 次端到端 L3 硬插件演练：`cordis-plugin` 沙箱自测 → 生成 `CapabilityManifest` → 博士审批 `approveAndActivate` → 写入 `AuditLog` → 演练安全回退（闭环覆盖 `V1-09`）。

### Stage 3：Charter `A01` 60 题三池竞技场、混合路由与空闲进化

- **交付物**：
  - 补齐 Batch 3（16 题，覆盖多文件跨模块重构、`spill` 大输出回读、压缩后长程约束延续、负结果如实汇报、外部 MCP 协同）与 Pool C 20 题封印评估集（`contentSha256` 锁定）；
  - 实现可控的本地/云端混合路由策略（本地高难度失败或连续错误达阈时按预算受控升级 `deepseek-chat`）；
  - 接入空闲后台进化调度器（受 `LocalGpuMutex` 与 `CostArbiter` 双闸保护，博士交互时零感知让路）。
- **量化验收标准**：
  - 在三池隔离且 Pool C 全程未参与诊断的前提下，一次性启封 Pool C 与全量 60 题评测，达到 Charter `A01` 口径（总通过率 ≥ `85%`、科研 ≥ `80%`、日常 ≥ `80%`）。

---

## §6 冻结边界：模型后训练（L5 / Phase 2）不进入本轮实施

根据博士 2026-11-26 指示与 `docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md` §5.4 规定，**模型参数微调 / 后训练（SFT、LoRA、DPO、GRPO 等一切权重改动方向）、专用训练环境（WSL2 / 云端训练机）与自定义权重版本管线继续维持冻结状态，不进入本轮设计实施与工程排期。**

- **未来解冻的最低前置条件**（仅作边界备案，不触发任何工作）：
  1. Stage 0–3 非参数 RSI 闭环已在 `A01` 60 题三池体系上稳定运行且连续迭代收益见顶；
  2. Tier 0 工具契约与工作台注入格式长期冻结；
  3. 博士明确审阅评估结果后单独拍板解冻。
- **零额外成本的前向兼容**：本轮仅在 `EpisodeRecord` 中自然保留 `privacyTier`、`supersedesEpisodeId` 与脱敏工具轨迹引用等审计字段（它们本身即服务于 Stage 1 的反例对比与隐私隔离），不为后训练额外增加任何代码或基础设施负担。

---

## §7 待博士确认的 3 项开放决策

1. **Stage 0 → Stage 1 开工许可**：是否批准按本设计冻结非参数 RSI 路线后，立即实施 Stage 0（Wave 5 去噪 4 项修复 + Gen 0 24 题标定），随后推进 Stage 1（`EpisodeRecorder` + `MetaAssetGraph` 软闭环 + Gen 0 → Gen 1 实证）？
2. **Stage 2 感官与工具补齐顺序**：`.png`/`.pdf` 产物校验、`prts_doc_inspect` 只读探针、K2a 全路径护航下的 `apply_patch` 三者中，是否有优先/暂缓偏好？
3. **预算默认值确认**：Stage 1–3 中 `evolution-gate.ts` 单次 `shadow-replay` 默认预算上限当前为 `$0.50` / 20 样本，Stage 3 混合路由月度预算上限需设为何值？
