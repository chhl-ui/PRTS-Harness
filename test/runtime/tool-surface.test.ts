/**
 * 工具面清单自证：`startRuntime().toolNames` 是测试用来断言「模型能看到什么」的
 * 唯一回执（见 start.ts 里 toolNames 的注释：漏一个工具集，相关断言会静默变绿）。
 * 2026-11-14 审计实测它漏了 `prts_subtask`：注册了但没进清单。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'
const prtsYml = fileURLToPath(new URL('../../config/prts.yml', import.meta.url))

test('TS1 toolNames 覆盖全部模型可见的 prts_* 工具（含 prts_subtask）', { skip: !WIN, timeout: 180000 }, async () => {
  const t = makeTmp('prts-tools-')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(join(t.dir, 'ws'), { recursive: true })
  // 联网工具按 firecrawl key 是否存在挂载（start.ts 的 webTools）：给一个假 key，
  // 让这条断言覆盖的是「生产配置下」的 30 个工具，而不是开发环境里的 28 个。
  writeFileSync(join(dataRoot, 'secrets', 'firecrawl.key'), 'test-key', 'utf8')
  const app = await startRuntime({
    configPath: prtsYml,
    dataRoot,
    workspace: join(t.dir, 'ws'),
    mode: 'normal',
    patches: [{ id: 'llm-deepseek', disabled: true }],
  })
  try {
    const names = app.toolNames.filter((n) => n.startsWith('prts_'))
    assert.ok(names.includes('prts_subtask'), `toolNames 漏了 prts_subtask：${names.join(', ')}`)
    assert.ok(names.includes('prts_web_search'), 'firecrawl key 在场时联网工具应挂载')
    assert.ok(names.includes('prts_academic_search'), '免 Key 学术检索工具应挂载')
    assert.ok(names.includes('prts_kb_search'), 'T2-a：知识库检索工具应挂载')
    assert.ok(names.includes('prts_kb_read_chunk'), 'T2-a：知识库读块工具应挂载')
    assert.ok(!names.some((n) => /kb_ingest|kb_remove/i.test(n)), 'KB 写入/导入只归所有者通道，不得进入模型工具面')
    assert.ok(names.includes('prts_artifact_check'), '交付物自检工具应挂载')
    assert.ok(names.includes('prts_doc_inspect'), '只读文档结构探针工具应挂载')
    assert.ok(names.includes('prts_explore_start'), '探索启动工具应挂载')
    assert.ok(names.includes('prts_explore_adjudicate'), '交叉盲验工具应挂载')
    assert.ok(names.includes('prts_explore_steer'), '探索中段引导工具应挂载')
    assert.ok(names.includes('prts_board_post'), '探索黑板写入工具应挂载')
    assert.ok(names.includes('prts_fanout'), '轻量并行专才扇出工具应挂载')
    // 14 任务 + 7 技能 + 2 记忆 + 2 会话 + 2 意图 + 2 联网 + 1 学术检索 + 2 知识库 + 1 产物自检 + 1 文档探针 + 1 子任务 + 1 扇出 + 9 探索
    assert.equal(names.length, 45, `模型可见 prts_* 工具应为 45 个，实得 ${names.length}：${names.join(', ')}`)
  } finally {
    await app.dispose()
    t.cleanup()
  }
})
