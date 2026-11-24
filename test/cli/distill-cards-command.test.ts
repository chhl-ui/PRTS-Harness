/**
 * `prts memory distill-cards` 命令接线（T1-a 生产入口）。
 *
 * 只测干跑路径：`--apply` 会真调模型，属运维动作，不在单测里跑
 * （`distillSessions` 的写卡行为已由 D1–D5 用假生成器覆盖）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { memoryDistillCards } from '../../src/cli/memory.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

test('DC1 干跑：列出会话数、不调模型、返回 0', async () => {
  const t = makeTmp('prts-distill-cli-')
  const db = t.db('memory.sqlite')
  const store = MemoryStore.open(db)
  try {
    for (const [sessionId, text] of [['s1', '我喝咖啡不加糖'], ['s2', '我搬去上海了']] as const) {
      store.recordTurn({
        actor: 'system', sessionId, turnIndex: 0, speaker: 'user', text, occurredAtMs: 1_700_000_000_000,
      })
    }
  } finally {
    store.close()
  }

  const lines: string[] = []
  const orig = console.log
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')) }
  try {
    const code = await memoryDistillCards(['--db', db])
    assert.equal(code, 0)
    const out = lines.join('\n')
    assert.match(out, /会话 2 段/)
    assert.match(out, /干跑/)
  } finally {
    console.log = orig
    t.cleanup()
  }
})

test('DC2 没有 turn 的库：干跑输出「没有可蒸馏的会话」并返回 0', async () => {
  const t = makeTmp('prts-distill-cli-empty-')
  const db = t.db('memory.sqlite')
  MemoryStore.open(db).close()

  const lines: string[] = []
  const orig = console.log
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')) }
  try {
    const code = await memoryDistillCards(['--db', db])
    assert.equal(code, 0)
    assert.match(lines.join('\n'), /没有可蒸馏的会话/)
  } finally {
    console.log = orig
    t.cleanup()
  }
})
