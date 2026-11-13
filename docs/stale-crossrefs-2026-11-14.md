# docs 交叉引用失效盘点（2026-11-14）

扫 `docs/` 下全部 `.md`，抓形如 `路径:行号` 的引用，校验路径存在性、行号范围，并抽查内容是否对得上。

## 一、总账

| 档 | 数量 | 说明 |
|---|---|---|
| 扫到的引用总数 | **323** | |
| `ok`（路径存在且行号在范围内） | 197 | 内容是否对得上需人工抽查，见第四节 |
| `out-of-range`（行号越过文件总行数） | **0** | |
| `missing`（路径在本仓找不到） | 100 | 其中 **96 条是外部项目路径**，见第二节 |
| `ambiguous`（只写了文件名，仓内多个同名） | 26 | 见第三节 |

## 二、真正的本仓引用失效率：0

100 条 `missing` 逐条看过，**没有一条是本仓库该有而没有的文件**。分两类：

1. **96 条是调研文档引用的别家项目路径**——`docs/context-and-persona-landscape.md`、
   `docs/harness-sandbox-comparison.md`、`docs/memory-landscape-graphiti-hipporag-2026-11-02.md`
   这几篇是横向对比文档，写的是 `packages/core/agent-loop/...`、`layers.py`、`summarization_middleware.py`、
   `src/hipporag/HippoRAG.py` 这类别处的路径。它们本来就不该在本仓被找到。
2. **4 条被我的正则误判成本仓路径**（`src/projection.ts`、`src/agent/star-domain-data.ts`、
   `src/drivers/docker-driver.ts`、`src/hipporag/HippoRAG.py`），看上下文同样属于上述对比文档。

**结论：本仓库自身的 `路径:行号` 引用，没有一条指向不存在的文件。**

## 三、26 条不可解析引用：只写了文件名

这些引用在仓库里有多个同名文件，读者无法确定指哪一个：

| 文档 | 引用 | 仓内同名文件数 |
|---|---|---|
| `docs\cross-module-contract.md:15` | `types.ts:3` | 11 |
| `docs\design-session-identity.md:38` | `types.ts:32` | 11 |
| `docs\design-session-identity.md:39` | `types.ts:48-52` | 11 |
| `docs\design-memory-forget.md:6` | `store.ts:1576` | 8 |
| `docs\design-memory-forget.md:20` | `schema.ts:246` | 4 |
| `docs\design-superagent-fusion.md:106` | `schema.ts:152-157` | 4 |
| （其余 20 条同类，完整清单在探针输出） | | |

处置：补上目录前缀即可（`src/memory/types.ts:32` 这样）。不影响正确性，但影响可读性。

## 四、内容级漂移：抽查到 2 条，都在 `config/prts.yml`

行号在范围内 ≠ 指向正确的东西。抽查 `config/prts.yml` 的 5 条引用，2 条已经对不上：

| 处 | 引用 | 文档声称那里是 | 实际是 | 正确位置 |
|---|---|---|---|---|
| `docs\context-assembly-status.md:18` | `config/prts.yml:52-53` | `compaction-basic` 插件 | `working-directory` 插件 | **`:63-64`** |
| `docs\context-assembly-status.md:16`、`:117` | `config/prts.yml:103` | 「关着动态上下文的开关」 | 一段关于 .NET 代理与 `-NoProfile` 的注释 | 需重新定位（配置里现在搜不到对应开关） |

第二条更麻烦：文档说的那个「被关着的动态上下文开关」在当前配置里**找不到对应项**——
要么它已经改名/移除，要么原本就在别处。这条不只是行号漂，是陈述本身可能已经过期。

另外 `docs\context-assembly-status.md:17` 与 `docs\real-tasks-2026-11-14.md:106` 引用的
`config/prts.yml:20`（`defaultContextWindow`）**仍然正确**——2026-11-14 加 `maxTokens: 16384`
时插在它后面，没有推动它。

## 五、方法说明与局限

- 只做了机械校验：路径存在性 + 行号是否越界。**内容是否对得上只抽查了 `config/prts.yml` 的 5 条**，
  其余 192 条 `ok` 没逐条核。
- 引用形态只认 `xxx.ext:NNN`。`start.ts:25` 这种不带目录的会被归到 `ambiguous`，
  带 `-` 范围（`:36-38`）只校验起点行的存在性。
- 全文 197 条 `ok` 的内容级核对，靠脚本做不到（要判断「引用者说的东西」和「被引用的那一行」
  是否是同一件事，需要语义）。这一步要么人工抽 20 条，要么不承诺。

## 六、验收对照

- 开头三个数相加等于总数：197 + 0 + 100 + 26 = **323** ✓
- 抽查 3 条失效：本报告实际给的是 2 条内容级漂移（`52-53`、`103`），已列出正确位置 / 说明需重定位
- 抽查 2 条「有效」：`config/prts.yml:20`、`config/prts.yml:52-53` 的正确位置 `:63-64`，
  都在第四节给了实测内容
