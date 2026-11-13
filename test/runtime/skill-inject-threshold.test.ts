/**
 * 技能注入的相关度门槛（`minScore`）。
 *
 * ## 为什么需要（2026-11-14 实测）
 *
 * `score` 是「技能文本与查询共享的 token 数」，门槛只有 `> 0`。中文按二元切词，
 * 于是一个常见词就能过门。用生产技能库实测：
 *
 * | 查询 | 命中 |
 * | --- | --- |
 * | 「任务已批准，请执行。」（写 README 任务的开场） | `sk-9a4d0782`（先列未结任务）、
 *   `sk-660a94b8`（统计报告不动点口径）各 **score=1**，唯一共享 token 是「任务」 |
 * | 「统计报告落在被统计的目录里，怎么保证自洽？」 | `sk-660a94b8` **score=9**、
 *   `sk-9af1f787` score=5，另有两条 score=1 的噪声 |
 * | 「博士说继续」 | `sk-9a4d0782` score=2（真命中） |
 *
 * 即：**score=1 是噪声，score>=2 才是信号**。写 README 的任务被塞进两条无关技能，
 * 占掉 `limit=3` 里的两个名额——技能库再长一点，真正相关的就会被挤出去。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { SkillStore } from '../../src/skills/index.ts'
import { attachSkillInjection } from '../../src/runtime/skill-inject.ts'
import { makeTmp } from '../support/tmp.ts'

type Handler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

function fakeHookCtx(): { ctx: { on(name: string, fn: Handler): () => void }; fire: Handler } {
  let handler: Handler | undefined
  return {
    ctx: {
      on(name: string, fn: Handler): () => void {
        if (name === 'agent/pre-step') handler = fn
        return () => { handler = undefined }
      },
    },
    fire: (payload, next) => {
      if (handler === undefined) throw new Error('未注册 agent/pre-step')
      return handler(payload, next)
    },
  }
}

const enter = (messages: unknown[]): { kind: 'enter'; messages: unknown[] } => ({ kind: 'enter', messages })
const msg = (text: string) => ({ id: 'm1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const payloadOf = (text: string, sessionId = 'sess-1', turn = 1, step = 1) => ({
  agent: { session: { id: sessionId } },
  messages: [msg(text)],
  turn,
  step,
})
const textOf = (messages: unknown[]): string => messages
  .map((m) => {
    const mm = m as { content?: Array<{ type?: string; text?: string }> }
    return (mm.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('')
  })
  .join('\n')

const owner = { kind: 'owner' as const }

/** 与查询只共享「任务」一个 token（score=1，噪声）。 */
const NOISE = { title: '处理任务', trigger: '处理一件任务时', steps: ['按顺序做'], pitfalls: [] }
/** 与查询共享「任务」「批准」两个 token（score=2，真命中）。 */
const SIGNAL = { title: '任务批准后先复核', trigger: '批准任务之后', steps: ['先复核'], pitfalls: [] }

function activated(store: SkillStore, lesson: typeof NOISE): string {
  const id = store.propose(owner, lesson)
  const e = store.evaluate(owner, { id, revision: 1 }, { verdict: 'adopt', basis: '实测' })
  store.adopt(owner, { id, revision: e.revision })
  return id
}

test('SI-T1 默认门槛：score=1 的噪声技能不注入，score=2 的真命中注入', async () => {
  const tmp = makeTmp('prts-skill-thr-')
  const store = SkillStore.open(join(tmp.dir, 'skills.sqlite'))
  try {
    activated(store, NOISE)
    activated(store, SIGNAL)
    const h = fakeHookCtx()
    const inj = attachSkillInjection(h.ctx, { store })
    try {
      const d = await h.fire(payloadOf('任务已批准，请执行。'), async () => enter([])) as { messages: unknown[] }
      assert.equal(d.messages.length, 1, `应有且只有一条注入消息：${JSON.stringify(d.messages)}`)
      const text = textOf([d.messages[0]])
      assert.ok(text.includes(SIGNAL.title), `真命中被漏掉：\n${text}`)
      assert.ok(!text.includes(NOISE.title), `score=1 的噪声技能被注入了：\n${text}`)
    } finally { inj.dispose() }
  } finally { tmp.cleanup(store) }
})

test('SI-T2 minScore=1 可恢复旧行为（只共享一个词也注入）', async () => {
  const tmp = makeTmp('prts-skill-thr-')
  const store = SkillStore.open(join(tmp.dir, 'skills.sqlite'))
  try {
    activated(store, NOISE)
    const h = fakeHookCtx()
    const inj = attachSkillInjection(h.ctx, { store, minScore: 1 })
    try {
      const d = await h.fire(payloadOf('任务已批准，请执行。'), async () => enter([])) as { messages: unknown[] }
      const text = d.messages.length === 0 ? '' : textOf([d.messages[0]])
      assert.ok(text.includes(NOISE.title), `minScore=1 时应注入：\n${text}`)
    } finally { inj.dispose() }
  } finally { tmp.cleanup(store) }
})
