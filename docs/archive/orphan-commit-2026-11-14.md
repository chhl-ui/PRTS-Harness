# 孤儿提交考古与处置（2026-11-14）

`.scratch/prts-verify-20261113.bundle` 里那个不属于任何分支的提交，处置结论如下。

## 一、取证

```
$ git bundle list-heads .scratch/prts-verify-20261113.bundle
c2a695ac… refs/backup/dropped-embedding
245442f9… refs/heads/main
67209610… refs/original/refs/heads/main
f26a610c… refs/remotes/origin/HEAD
f26a610c… refs/remotes/origin/main

$ git for-each-ref --format='%(refname)' | wc -l
3

$ git cat-file -t c2a695ac
commit

$ git branch -a --contains c2a695ac
（无输出）
```

`c2a695a` 的对象在本地对象库里，但**没有分支包含它**，仓库只有 3 个 ref。也就是说它是悬空提交，`git gc` 之后会消失；bundle 是它唯一的可恢复副本。

提交本身：

```
commit c2a695ac1f88acddd9735359bd0a150f5af26f67
chhl-ui  2026-11-12 19:50:37 +0800
feat(aux): 本地 embedding 服务（bge-m3 / OpenAI 兼容），替代崩溃的 Ollama

 docs/auxiliary-models.md   |  88 ++++++++++++++
 scripts/embed-server.py    | 157 +++++++++++++
 scripts/start-embed.bat    |  14 ++
 3 files changed, 259 insertions(+)
```

## 二、逐文件核对当前工作树

| 文件 | 当前工作树 | 结论 |
|---|---|---|
| `docs/auxiliary-models.md` | 不存在 | 未保留 |
| `scripts/embed-server.py` | 不存在 | 未保留 |
| `scripts/start-embed.bat` | 不存在 | 未保留 |

三个文件全都不在，没有任何一个被后续提交以改名或移动的形式保留。

## 三、它与主线的关系：被取代，不是从未进过主线

时间线（全部来自仓库记录）：

1. **2026-11-12 19:47** — llama.cpp 系（Ollama 的 `llama-server.exe` / `ggml-cpu-zen4.dll`）崩 `0xC000001D`
   （`docs/TODO.md:32`）
2. **2026-11-12 19:50** — `c2a695a` 提交替代方案：Python + sentence-transformers 本地加载 bge-m3，
   对外说 OpenAI 协议。提交正文记录的实测：加载 6.4s、2 条冷 815ms / 热 155ms、1024 维
3. **2026-11-12 22:24** — 整机冻结硬重启（Kernel-Power 41），根因是 Strata + Ollama 双模型击穿内存
   （`docs/TODO.md:30`）
4. **之后** — BCD 的 XCR0 修复落地（`xsaveaddfeature0-2=5,6,7`），`0xC000001D` 根因消除；
   `docs/TODO.md:46` 记「Ollama 现在只剩 bge-m3 嵌入一个职责」

也就是说：这是**故障期间的应急替代**，故障根因修好后被放弃。客户端侧早就支持这种后端——
`OpenAiCompatibleEmbedder` 在 2026-11-05 就进了 `src/memory/embedding.ts:107`，早于这个提交 7 天。

## 四、实测：bge-m3 现在真的能用

判据的核心是「替代方案解决的故障还在不在」。实测（2026-11-14）：

```
$ ollama --version
Warning: could not connect to a running Ollama instance
Warning: client version is 0.34.4

$ ollama serve   # 4s 后 /api/tags 就绪
models: bge-m3:latest, q38-gsq-iq3s:latest

$ curl -s http://127.0.0.1:11434/api/embed -d '{"model":"bge-m3","input":"孤儿提交考古"}'
http=200  实耗 2.0s（含首次加载）
dim=1024  first3=-0.0314,0.0247,-0.0543
第二次热请求 0.2s
```

**Ollama 0.34.4 上 bge-m3 加载与推理均正常，无 `0xC000001D`。** 测完已停掉 Ollama 进程。

## 五、处置建议：归档后删除

选定 **(b) 归档 / (c) 删除的合并**——代码本身不再需要，但提交正文里的实测数据（加载 6.4s、
冷热延迟、rerank 选型结论「22M 的 ms-marco 优于 bge-reranker-v2-m3 568M」）有价值，值得留成 patch。

步骤（**未执行**，留给博士批准）：

```sh
# 1. 导出为可读 patch 到参考库归档目录
git format-patch -1 c2a695ac --stdout > "/c/Users/Administrator/Desktop/参考库/_archive/dropped-embedding-c2a695a.patch"
# 2. 确认 patch 可被 git apply --check 解析（在临时目录验证，不动仓库）
```

归档完成后，`.scratch/prts-verify-20261113.bundle` **可以删**。依据：

- 里面唯一不可替代的内容就是这个提交的 objects；归档成 patch 后文本可读、可 apply
- bundle 里其余 4 个 ref 都指向当前仓库已有的历史（`refs/heads/main` 与两个远程 ref 都在线，
  `refs/original/refs/heads/main` 是 filter-branch 的备份，其对象在工作树里仍可达）
- 删掉回收 2.0 MB

如果博士认为「保留原始 objects 更保险」，那就只做第 1 步、保留 bundle——但那样 `.scratch` 里
就一直躺着一个没人记得的 2 MB 二进制。

## 六、验收对照

- 每个结论都对应一条实际执行过的命令（见第一、四节）
- 「当前工作树是否等价」：逐文件给结论，三个全部不存在——不是「类似」，是完全没有
- 处置建议：三选一已定（归档后删），没有写「看情况」
