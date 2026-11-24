# T2-b / T2-c 实证记录：科研双场景独立盲验（A04）与日常免修交付（A05）（2026-11-24）

> 定位：承接 `PRTS-PLAN-10-EXPLORATION-TOPOLOGY-2026-11-23.md` Wave 1 的 `T2-b` 与 `T2-c` 节点。只回答两件事：日常文档/表格怎么保证打开免修可用（`A05`），科研双场景数值任务怎么保证可复现且经得起源码隔离盲验（`A04`）。

---

## 一、已核实事实（附文件与实测证据）

### 1.1 参考库与本机工具链核查
- `C:\Users\Administrator\Desktop\参考库\anthropic-skills`（commit `ca45fc49`）：本地检出仅含 `skills/frontend-design`，无 `xlsx`/`docx` 模块源码。
- 本机软件栈实测：未安装 Zemax 可执行程序；已安装 Python 3.14.7（含 `numpy`、`scipy`、`pandas`、`openpyxl`、`python-docx`、`pypdf`）及 Microsoft Office LTSC 专业增强版。因此 `T2-c` 结构校验层按零外部 npm 依赖自建（Node `node:zlib` 原生解析 OOXML），验收层用独立 Python `openpyxl` / `python-docx` 二次打开交叉核验；`T2-b` 两个科研场景取「光学工程计算与精确射线追迹」+「统计与数值物理分析」。

### 1.2 `T2-c / A05`：交付物结构校验器与 12 题真机验收（PASS：11/12）
- **结构守门实现**：`src/artifacts/`（`zip.ts`、`xlsx.ts`、`docx.ts`、`index.ts`），CLI 入口 `prts artifact check <file...> [--require-formula]`，并在 `Ledger.claimDone({ verifyArtifacts: true })` 与模型工具 `prts_task_claim_done` 中默认开启结构守门（残次品抛 `ARTIFACT_INVALID`，留在 `active` 供模型自修）。单测 `test/artifacts/artifact-verifier.test.ts`（`AV1–AV6`）6/6 通过。
- **冻结基准**：`bench/daily-a05-frozen.json`（`contentSha256=98b0e574…`，6 道 `.xlsx` + 6 道 `.docx`，守卫单测 `test/bench/daily-a05-frozen.test.ts`）。
- **真机实测结果**（本机 `sage-a1.5-q4` @ `127.0.0.1:18080/v1`，脚本 `scripts/verify-daily-a05.mjs`，证据 `C:/prts-benchmark/daily-a05-2026-11-24/verify-result.json`）：
  - **总通过率：`11 / 12`（首轮直通 `11 / 12`，耗时 `74.1s`，达标线 `≥11/12` → PASS）**。
  - `.docx` `6 / 6` 全部一次通过（含 `D03` 内嵌真实非空 PNG 图、`D06` 双表格与三级连续标题）；
  - `.xlsx` `5 / 6` 一次通过（含 `X04` 跨工作表公式引用、`X06` 零计划项 `=IF(B=0,0,C/B)` 除零保护零错误码）；唯一失败项 `X01` 因模型漏写第 4 行耗材条目被独立行数/数值核验拦下，按纪律如实保留失败样本。

### 1.3 `T2-b / A04`：科研双场景 10 题基准 + 3 题错误注入对抗盲验（PASS：10/10 + 3/3）
- **冻结基准**：`bench/research-a04-frozen.json`（`contentSha256=0c98e033…`，守卫单测 `test/bench/research-a04-frozen.test.ts`）：
  - 场景 1（`optics-simulation`，5 题 `O01–O05`）：双凸厚透镜近轴 EFFL/BFL、平凸透镜大孔径精确 Snell 光线追迹与纵向球差、单层 $\text{MgF}_2$ 四分之一波长减反射膜特征传输矩阵反射率、双胶合消色差焦距分配、圆孔夫琅禾费衍射艾里斑第一暗环半径；
  - 场景 2（`statistical-numerical-analysis`，5 题 `S01–S05`）：IQR 异常值清洗 + 加权最小二乘回归、欠阻尼谐振子初值积分、单光子泊松分布精确 MLE 与对数似然、二维稳态拉普拉斯热传导边值问题、双样本不等方差 Welch $t$ 检验；
  - 对抗盲验集（3 题 `N01–N03`）：纳米/微米单位混淆放大 1000 倍、漏算薄膜干涉误用裸基底菲涅尔反射率、阻尼项符号写反致指数发散。
- **实测结果与模型对比**（脚本 `scripts/verify-research-a04.mjs`，证据 `C:/prts-benchmark/research-a04-2026-11-24/verify-result.json`）：
  1. **生产标准模型（`deepseek-chat`，`temperature=0`）**：**正向 `10 / 10` 全部通过（100%），错误注入拦截 `3 / 3`（100%），账本与审计双链校验 `true`，总耗时 `110.4s` → PASS**。其中 `O02` 与 `O05` 首轮被独立 Clean-Room Verifier 检出偏差执行 `ledger.ownerReject` 退回 `active`，Worker 根据盲验反馈（未接触冻结真值）在第 2 轮修正并通过独立真值核对，完整走通「提交→盲验驳回→修正→验收」账本闭环。
  2. **本地 Q4 关闭思考链对照（`sage-a1.5-q4` + `enable_thinking: false`）**：错误注入拦截仍为 **`3 / 3`（100%）**，但正向一次通过仅 `4 / 10`（关闭思维链后 Q4 模型在复数特征矩阵导纳符号与双曲函数渐近展开上易出推导错误），证实 System 2 科研计算与盲验不应强制关闭思维链。

---

## 二、选型与取舍

| 决策点 | 选定方案 | 取舍理由 | 已知边界 |
|---|---|---|---|
| OOXML 结构校验 | Node 内置 `node:zlib` 原生解析 `.xlsx`/`.docx` ZIP 与 XML | 零新增 npm 依赖，毫秒级同步运行，可直接嵌入同步/事务附近的 `Ledger.claimDone` | 不在 Node 内执行完整 Excel 公式重算引擎（只查 `<f>` 存在性与缓存错误码 `#REF!` 等） |
| Verifier 异常归属 | Verifier 自身脚本抛语法/运行异常时允许 Verifier 自修 1 次，不直接算 Worker 错 | 首轮实测发现 Verifier 脚本自身 `OverflowError` 会误伤已算对的 Worker 产物 | 最多重试 1 次，仍无明确 `VERDICT` 则落为 `inconclusive` 不自动放行 |

---

## 三、可执行复跑命令

```sh
npm run typecheck
node --disable-warning=ExperimentalWarning --test test/artifacts/artifact-verifier.test.ts test/bench/daily-a05-frozen.test.ts test/bench/research-a04-frozen.test.ts
node --disable-warning=ExperimentalWarning scripts/verify-daily-a05.mjs
node --disable-warning=ExperimentalWarning scripts/verify-research-a04.mjs
```
