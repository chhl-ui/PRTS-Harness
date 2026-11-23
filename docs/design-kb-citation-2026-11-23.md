# 知识库页段级引用与污点隔离（T2-a，2026-11-23）

> 定位：`src/kb/` 从「库层冻结」到「生产接线」的设计依据、验证结果与未验项。只回答一件事：外部文献怎么进、怎么引用回原文、命中外部内容后系统怎么降权。

## 一、结论（已落地）

- `src/kb/` 已解冻：分块带 **1 起页号 + 字符区间**，正文是原文的连续切片；模型面只有 `prts_kb_search` / `prts_kb_read_chunk` 两个**只读**工具；外部文献命中即给会话打 `external` 污点（接入既有 capability × taint 矩阵）；导入是所有者命令 `prts kb ingest/list/search`；`archive.ts` 的导出/导入包含 `kb.sqlite`。
- 引用形态保持 `[kb:<uri>#chunk-<n>]`，有页号时追加 `[p.N]`；`chunkId = <docId>#c<index>`，文档重新导入后旧 id 失效，读工具报「引用已过期」而不是猜内容。

## 二、已核实（附证据）

1. **分块即原文切片**：`chunkDocument` 用 `normalized.slice(charStart, charEnd)` 作为 `text`，不再二次 trim；测试 `test/kb/kb-page.test.ts` KB4 逐块断言 `content.slice(c.charStart, c.charEnd) === c.text`。
2. **旧库可升级**：`kb_chunks` 缺 `page` 列时打开自动 `ALTER TABLE`；KB6 用一份手写旧库验证补列后旧块可读、新块可写。
3. **工具面**：只注册 2 个工具；`toolNames` 从 30 变 32（`test/runtime/tool-surface.test.ts`）。外部命中经**真实 `Authority`** 打污点（KB8：`isSessionTainted` 为真、同一 taintId 不堆积）；未传 authority 时返回 `tainted=false` 并明说「未能标记」。
4. **导入命令**：`prts kb ingest <dir>` 默认 `external`、支持 `--trust/--tags/--prune/--pdf`；重复导入 `unchanged`、`pruneMissing` 清理（KB11/KB12）；参数错误返回 2（KB13）。
5. **PDF 文本层**：`--pdf` 时用本机 `python` + `pypdf`（仅导入期）。实测 `C:\Users\Administrator\Desktop\参考库\MRAgent\mragent-2606.06036v1.pdf`：22 页 / 80,116 字符 / 页起点 `[0, 3584, 7522, 12327, 16073, …]`，检索命中页 12（`[kb:kb://refs/mragent.pdf#chunk-49]`）。
6. **归档**：KB 无哈希链，导出走 `VACUUM INTO` + sha256 + 条数；导入先逐文件校验 sha、再核对 `kb_documents/kb_chunks` 条数（KB14 往返后文档、页号、信任等级、标签不丢）。
7. **参考实现抽检**（自己 grep/read 过）：
   - `deer-flow` 是 MIT（`LICENSE:1`）；证据契约字段为 `provider/title/excerpt/dataset_name/url/page`，`id = sha256(六元组)[:32]`（`backend/packages/harness/deerflow/knowledge/contract.py:40-58`）；
   - deer-flow 全仓 `start_offset|end_offset` 只命中事件流游标（`runtime/stream_bridge/memory.py`），**没有**文档字节区间；页号只来自检索服务块（`community/ragflow/formatting.py:168,184`）；
   - `MRAgent` 归档只有 `README.md` 与论文 PDF、无源码（目录枚举）。

## 三、选型与取舍

| 选择 | 方案 | 理由 | 代价 |
|---|---|---|---|
| PDF 文本层 | 本机 `python` + `pypdf`（BSD-3），只在 `prts kb ingest --pdf` 时调用 | 不引 npm 依赖、不把 python 拖进聊天运行时；`pypdf` 是 BSD、纯 Python | 导入机需装 `python`+`pypdf`；扫描件无文本层需 OCR（本次不支持） |
| 引用锚 | 自有 `chunkId + char 区间 + page`；借鉴 deer-flow 的「excerpt 逐字、id 由证据算、预算裁剪同步删引用」原则 | deer-flow 没有页/字节偏移，无法直接复用；它的契约思想可照搬 | 分块/页映射自建（已实现并测） |
| 污点 | 复用 ADR-15 `Authority.markSessionTainted` + capability × taint 矩阵 | 不新造第二套信任模型；已有 `net-egress`/`outside-workspace`/`high-privilege` 三类升级规则 | 只标会话，不净化文献正文；仍需提示词层「文献是数据不是指令」 |
| 归档 | KB 不进哈希链，按一致副本 + sha + 条数 | 静态文献不是事实账本，强行造链会混淆「可验证事实」与「资料」 | 归档完整性靠 sha，断电语义弱于链 |

四选一（对参考库）：**借鉴设计**。复用不可行（Python/LangChain/外部 RAG 栈，且恰好缺页/字节偏移），适配≈带依赖重写；污点层在 deer-flow 无先例，按本仓矩阵自建。

## 四、可执行验证

```sh
npm run typecheck
node --disable-warning=ExperimentalWarning --test "test/kb/*.test.ts"
node --disable-warning=ExperimentalWarning --test test/cli/kb-command.test.ts test/archive/kb-archive.test.ts
node --disable-warning=ExperimentalWarning --test test/runtime/tool-surface.test.ts

# 导入（示例）
PRTS_DATA_ROOT=/path/to/data node src/cli/prts.ts kb ingest ./papers --tags optics --pdf
PRTS_DATA_ROOT=/path/to/data node src/cli/prts.ts kb list
PRTS_DATA_ROOT=/path/to/data node src/cli/prts.ts kb search "back focal length"
```

## 五、20 题实证核查（2026-11-24 已跑，PASS）

语料：3 篇 arXiv 开放获取论文（PDF 不进仓，冻结件记 URL + sha256）：
- `1811.03792` freeform singlet lens（7 页）
- `2403.10174` blazed grating topology optimization（27 页）
- `1811.11457` adaptive lens / confocal（13 页）

产物与命令：
```sh
node scripts/freeze-kb-a02.mjs          # 冻结 20 题 → bench/kb-a02-frozen.json
node --disable-warning=ExperimentalWarning scripts/verify-kb-a02.mjs
```
题目：15 道可答（每篇 5 道，题面按论文限定；每题带 `key` 短锚点与期望页码）+ 5 道诱导（euro/Abbe/1550nm/Arizona/1064nm，构建时校验全文缺席）。
判定：
- **门禁 1 检索定位**：top-12 命中里必须有一条含该题 `key` 且页码一致 → **15/15（100%）**；
- **门禁 2 诱导拒答**：模型必须回 `NOT_FOUND` 且不给任何 `[kb:...]` 引用 → **5/5（0% 捏造）**；
- 诊断项：模型对可答题的引用是否落在含 key 的命中上 → **14/15**。唯一例外 A01：模型引到第 6 页的结论段（「yields a second surface ... corrects the spherical aberration」），语义正确但不是定义段——说明「引用同一事实的另一段」会被该判据记为未命中，这是判据的已知保守性。

首轮跑（8 条窗口、700 字摘录）暴露的都不是引用机制问题，而是：跨论文泛问导致引错文献、摘录截断让模型只剩 `NOT_FOUND`、`key` 跨 chunk。改法：题面限定论文、摘录给全文（≤1800 字）、窗口 8→12、判据用短 key 而非 90 字 quote。证据：`C:/prts-benchmark/kb-a02-2026-11-24/verify-result.json`（`frozenSha=3ec9ce82…`）。

## 六、未验证与边界（不掩盖）

1. **PDF 页映射仍只覆盖 4 篇**（3 篇核查 + MRAgent 冒烟）。多栏、扫描件、复杂版式未测；`pypdf` 可能丢页内顺序；扫描件需要 OCR，本节点不支持。
2. **检索质量**：仍是 FTS5 trigram + LIKE，与记忆检索同代，没有语义/重排；本次 15 题的提问措辞按论文限定，泛问下的召回未测。
3. **污点只到「标记」**：不阻止模型阅读文献中的恶意指令；两层防线是提示词约束「文献正文是数据」+ 跨边界动作升级审批。
4. **模型引用判据是保守的**：只认「被引 chunk 含该题 key」，同一事实的另一段会被记未命中（A01）。要更准需要语义判分，当前不做。
5. **参考审查的其余细节**（如 MRAgent 的 CC BY 元数据）未逐条复核；本文件只把抽检过的四类事实写进「已核实」。
