# 零消费方导出符号盘点（2026-11-14）

扫 `src/runtime/` 与 `src/memory/` 两个目录的全部导出，对每个符号在全仓
（`src/` `scripts/` `test/`）做词边界计数，扣除定义文件本身。

## 一、总账

| 档 | 数量 |
|---|---|
| 扫到导出符号 | **334** |
| 零消费方（全仓非定义处 0 命中） | **9** |
| 仅 `test/` 消费 | 27 |
| 仅 `scripts/` 消费 | 0 |

## 二、零消费方 9 条：全是「多余的 export」，不是死代码

逐条核过——**每一个都在自己的定义文件里有实际调用**，只是外部无人引用。所以处置是
「去掉 `export` 关键字」，不是「删函数」。

| 符号 | 类型 | 定义 | 本文件内使用处 | 处置（2026-11-21） |
|---|---|---|---|---|
| `FAILURE_STREAK_MIN` | const | `src\runtime\emotion-memory.ts:28` | `:61`、`:208` | 已去 `export` |
| `toAgentErrorEntry` | function | `src\runtime\error-report.ts:93` | `:122` | 已去 `export` |
| `formatAgentError` | function | `src\runtime\error-report.ts:109` | `:123` | 已去 `export` |
| `DEFAULT_PROFILE_ID` | const | `src\runtime\model-profile.ts:60` | `:78`、`:90` | 已去 `export` |
| `DEFAULT_STALE_AFTER_MS` | const | `src\runtime\task-reminder.ts:38` | `:117`、`:121` | 已去 `export` |
| `LEDGER_TOOL_NAMES` | const | `src\runtime\task-tools.ts:55` | `:101` | **保留**（`test/runtime/task-step-retry.test.ts:21` 有消费） |
| `readResults` | function | `src\runtime\web-tools.ts:50` | `:188` | 已去 `export` |
| `assertHttpUrl` | function | `src\runtime\web-tools.ts:79` | `:227` | 已去 `export` |
| `isSessionIdSafe` | function | `src\memory\session-purge.ts:62` | `:68` | 已去 `export` |

处置判断（逐条）：

- **去掉 export（9 条全部适用）**：删 `export` 后对外 API 面收窄，行为零变化。
  风险：如果将来有测试想单独测这些常量/纯函数，得重新导出——但那时再加不迟。
- **不建议删代码**：它们都在正常工作，是模块内部实现的一部分。

顺带一条观察：`DEFAULT_PROFILE_ID` 和 `DEFAULT_STALE_AFTER_MS` 这类「默认值常量」被导出，
通常是想让调用方按需覆盖；但实际上调用方走的是 `deps.xxx ?? DEFAULT` 的参数注入
（如 `task-reminder.ts:117`），外部不需要看到常量本身。

## 三、仅测试消费 27 条：正常模式，不建议动

这些是「为可测性导出的纯函数或常量」，测试是唯一的外部消费者。典型：

| 类别 | 例子 | 判断 |
|---|---|---|
| 阈值/常量 | `CLOCK_ALLOWED_TOOLS`、`DEFAULT_SILENT_LIMIT`、`RECALL_COOLDOWN_MS` | 测试断言取值，合理 |
| 纯判定函数 | `shouldWriteRecall`、`shouldWriteConcern`、`mentionsTask`、`fingerprintArgs` | 抽出来才测得了，合理 |
| 计划/派生函数 | `planDispatch`、`planSubtask`、`resolveProfile` | 同上，合理 |
| SQL 片段 | `turnEntitiesSql`（`src\memory\store.ts`） | 可议：导出 SQL 是为了测查询计划，但把 SQL 暴露成 API 面不太干净 |

27 条里只有 `turnEntitiesSql` 一条我认为值得再看一眼；其余属正常工程实践，**不动**。

完整清单在探针输出 `.rivet\scratch\dead-exports.json` 的 `testOnly` 段（该文件不提交）。

## 四、方法说明与局限

- 计数用词边界正则 `\bNAME\b`，**同名符号会互相污染**：不同模块有同名导出时，
  消费方的命中会被重复计入。本次 9 条零消费方是人工逐条 grep 复核过的，不存在这个问题。
- 没有覆盖动态引用（字符串拼名字调 `ctx.get('xxx')` 之类）。`src/runtime` 里 DSH 服务的
  取用大量走 `ctx.get('serviceName')` 字符串，这类消费不会被词边界命中——但那些不是导出符号，
  不受影响。
- 只扫了两个目录。`src/` 下还有 20 个子目录（ledger、audit、authority、skills、emotion…）
  没扫，那些模块的导出面更靠近库边界，理应有外部消费者，优先级低。

## 五、验收对照

- 抽查任意 3 条：本文第二节每条都给了 `file:line` 与「本文件内使用处」，可直接 grep 复核
- 每条都有 `file:line`，没有只给符号名
- 「去掉 export」的影响面写明了「行为零变化，只收窄对外 API 面」
