/**
 * 技能匹配必须看**任务上下文**，不能只看最后一条用户消息。
 *
 * ## 为什么（2026-11-14 实测）
 *
 * 加了 `minScore=2` 之后，核对 README 的任务（objective 明写「文档与代码一致性核对」）
 * 执行期间 **0 条 offer**——因为注入的 query 只有用户那句「任务已批准，请执行。」，
 * 它与技能共享的词不足 2 个。而真正相关的事实（任务标题与 objective）躺在账本里，
 * 注入逻辑根本没读。
 *
 * 结果：相关技能进不来，`/skill show` 的任务归因永远是「成功 0 · 失败 0」，
 * DESIGN-04/05 的两条耦合边（任务结局 → 归因 / 结局 → 情绪）在真实任务上不成立。
 *
 * 判据：query = 最后一条用户消息 + 绑定任务的 title/objective；
 * 未绑定任务时保持原行为（只有用户消息，minScore 仍然生效）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { SkillStore } from '../../src/skills/index.ts'
import type { SkillId } from '../../src/skills/index.ts'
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
const payloadOf = (text: string, sessionId = 'sess-1') => ({
  agent: { session: { id: sessionId } },
  messages: [msg(text)],
  turn: 1,
  step: 1,
})
const textOf = (messages: unknown[]): string => messages
  .map((m) => {
    const mm = m as { content?: Array<{ type?: string; text?: string }> }
    return (mm.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('')
  })
  .join('\n')

const owner = { kind: 'owner' as const }

/** 与「文档↔代码一致性核对」类任务强相关的技能。 */
const DOC_SKILL = {
  title: '文档↔代码一致性核对：双向集合比对',
  trigger: '核对 README 里的表格与 src 下实现是否一致时',
  steps: ['抽两侧集合并做双向差集', '对每个 token 再全文搜一遍'],
  pitfalls: [],
}

function activated(store: SkillStore): SkillId {
  const id = store.propose(owner, DOC_SKILL)
  const e = store.evaluate(owner, { id, revision: 1 }, { verdict: 'adopt', basis: '实测' })
  store.adopt(owner, { id, revision: e.revision })
  return id
}

test('SI-CT1 绑定任务时：短促发句 + 任务 objective 一起参与匹配 → 相关技能注入', async () => {
  const tmp = makeTmp('prts-skill-ctx-')
  const store = SkillStore.open(join(tmp.dir, 'skills.sqlite'))
  try {
    const skillId = activated(store)
    const h = fakeHookCtx()
    const inj = attachSkillInjection(h.ctx, {
      store,
      // 账本里绑定的任务：objective 才是真上下文
      taskForSession: (sid) => (sid === 'sess-1'
        ? { id: 'task-x', title: '核对 README 命令表', objective: '核对 README.md 与 src/cli/chat.ts 实现是否一致' }
        : undefined),
    })
    try {
      const d = await h.fire(payloadOf('任务已批准，请执行。'), async () => enter([])) as { messages: unknown[] }
      assert.equal(d.messages.length, 1, '任务上下文没参与匹配——相关技能被挡在门外')
      assert.ok(textOf([d.messages[0]]).includes(DOC_SKILL.title), '注入内容里没有该技能')
      assert.equal(store.hasOffered(skillId, 'sess-1', 'task-x'), true,
        'offer 必须带 taskId——它是 DESIGN-04 归因的连接键')
    } finally { inj.dispose() }
  } finally { tmp.cleanup(store) }
})

test('SI-CT2 未绑定任务时：保持原口径（短句不注入，minScore 仍生效）', async () => {
  const tmp = makeTmp('prts-skill-ctx-')
  const store = SkillStore.open(join(tmp.dir, 'skills.sqlite'))
  try {
    activated(store)
    const h = fakeHookCtx()
    const inj = attachSkillInjection(h.ctx, { store })
    try {
      const d = await h.fire(payloadOf('任务已批准，请执行。'), async () => enter([])) as { messages: unknown[] }
      assert.equal(d.messages.length, 0, '没有任务上下文时，短句不该触发注入')
    } finally { inj.dispose() }
  } finally { tmp.cleanup(store) }
})
