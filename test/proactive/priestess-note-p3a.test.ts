import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  PRIESTESS_NOTE_HINT,
  createSilenceBudget,
  evaluatePriestessNoteTrigger,
  openProactiveStore,
  openPriestessNoteStore,
  resolvePersonaProactiveProfile,
} from '../../src/proactive/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { attachProactiveRecall } from '../../src/runtime/proactive-recall.ts'
import { makeTmp } from '../support/tmp.ts'

test('PN1 严守方案 A：PRTS 前台仅在极高情感事件产生不泄密提示，切入 priestess 才解锁正文', () => {
  const t = makeTmp('prts-pnote-1-')
  const dbPath = join(t.dir, 'proactive.sqlite')
  const store = openPriestessNoteStore(dbPath)
  const budget = createSilenceBudget({ dailyCap: 5 })
  try {
    // 普通情绪不触发
    const mild = evaluatePriestessNoteTrigger({
      activePersona: 'prts',
      valence: 0.3,
      arousal: 0.4,
      silenceBudget: budget,
      nowMs: 1000,
    })
    assert.equal(mild.shouldCreate, false)

    // 专注静默期间即使极高情感也不越过统一沉默预算
    budget.setFocusSilent(true)
    const silenced = evaluatePriestessNoteTrigger({
      activePersona: 'prts',
      valence: -0.9,
      arousal: 0.85,
      silenceBudget: budget,
      nowMs: 2000,
    })
    assert.equal(silenced.shouldCreate, false)
    assert.match(silenced.reason, /silence-budget:focus-silent/)

    // 解除专注静默后极高情感触发留言提示
    budget.setFocusSilent(false)
    const triggered = evaluatePriestessNoteTrigger({
      activePersona: 'prts',
      valence: -0.88,
      arousal: 0.82,
      silenceBudget: budget,
      nowMs: 3000,
    })
    assert.equal(triggered.shouldCreate, true)
    assert.equal(triggered.hint, PRIESTESS_NOTE_HINT)

    const note = store.createNote({
      content: '博士，连续熬夜这么久了，实验参数明天再调吧。',
      triggerReason: triggered.reason,
      valence: -0.88,
      arousal: 0.82,
      nowMs: 3000,
    })
    const hinted = store.markHinted(note.noteId, 3001)
    assert.equal(hinted.status, 'hinted')

    // pendingHint 和 listMeta 绝不泄露未解锁正文
    const pending = store.pendingHint()
    assert.ok(pending !== null)
    assert.equal(pending.hint, PRIESTESS_NOTE_HINT)
    assert.equal('content' in pending, false)
    const metaList = store.listMeta()
    assert.equal(metaList.length, 1)
    assert.equal('content' in metaList[0]!, false)

    // prts 态下试图解锁被方案 A 物理拒绝
    const locked = store.unlockForPersona('prts', note.noteId)
    assert.equal(locked.unlocked, false)
    if (!locked.unlocked) {
      assert.equal(locked.reason, 'scheme-a-persona-locked')
      assert.equal(locked.hint, PRIESTESS_NOTE_HINT)
    }

    // 切入 priestess 后方可解锁正文并标记 read
    const unlocked = store.unlockForPersona('priestess', note.noteId, 4000)
    assert.equal(unlocked.unlocked, true)
    if (unlocked.unlocked) {
      assert.equal(unlocked.notes.length, 1)
      assert.match(unlocked.notes[0]!.content, /实验参数明天再调/)
      assert.equal(unlocked.notes[0]!.status, 'read')
    }
    assert.equal(store.pendingHint(), null)
  } finally {
    t.cleanup(store)
  }
})

test('PN2 分人格主动节奏：prts 极简静默 vs priestess 放宽配额且受全局沉默预算制约', async () => {
  const prtsPace = resolvePersonaProactiveProfile('prts')
  const priestessPace = resolvePersonaProactiveProfile('priestess')
  assert.equal(prtsPace.maxPerSession, 1)
  assert.equal(prtsPace.minTurnsBetween, 4)
  assert.equal(prtsPace.allowEmotionalCare, false)
  assert.equal(priestessPace.maxPerSession, 4)
  assert.equal(priestessPace.minTurnsBetween, 1)
  assert.equal(priestessPace.allowEmotionalCare, true)

  const t = makeTmp('prts-pace-1-')
  const mem = MemoryStore.open(t.db('mem.sqlite'))
  const mentions = openProactiveStore(t.db('proactive.sqlite'))
  try {
    mem.assertFact({
      actor: 'owner', subject: '博士', predicate: '实验方向', object: '量子光学干涉仪校准流程',
      provenance: 'stated', confirmationBasis: 'owner-stated',
    })
    mem.assertFact({
      actor: 'owner', subject: '博士', predicate: '实验设备', object: '量子光学激光器功率记录',
      provenance: 'stated', confirmationBasis: 'owner-stated',
    })

    let currentPersona = 'prts'
    const budget = createSilenceBudget({ dailyCap: 5 })
    const handlers: Array<(p: unknown, next: () => Promise<unknown>) => Promise<unknown>> = []
    const hookCtx = {
      on(_name: string, fn: (p: unknown, next: () => Promise<unknown>) => Promise<unknown>) {
        handlers.push(fn)
        return () => {}
      },
    }

    attachProactiveRecall(hookCtx, {
      store: mem,
      mentions,
      silenceBudget: budget,
      activePersona: () => currentPersona,
      usePersonaPace: true,
      now: () => 10_000_000,
    })

    const invoke = async (turn: number, text: string) => {
      const payload = {
        agent: { session: { id: 'sess-pace-1' } },
        messages: [{ role: 'user', content: text }],
        turn,
      }
      return handlers[0]!(payload, async () => ({ kind: 'enter', messages: [...payload.messages] })) as Promise<{
        kind: string
        messages: Array<{ id?: string }>
      }>
    }

    // prts 下第 1 轮提起 1 条后达到 prts maxPerSession=1
    const r1 = await invoke(1, '今天聊聊量子光学干涉仪吧')
    assert.ok(r1.messages.some((m) => m.id?.startsWith('proactive-')))
    const r2 = await invoke(2, '再说说量子光学激光器')
    assert.equal(r2.messages.some((m) => m.id?.startsWith('proactive-')), false)

    // 切换至 priestess 后同一会话配额放宽到 4，第 3 轮（间隔 2 >= minTurnsBetween=1）可继续提起第二条
    currentPersona = 'priestess'
    const r3 = await invoke(3, '再说说量子光学激光器')
    assert.ok(r3.messages.some((m) => m.id?.startsWith('proactive-')))

    // 打开专注静默后，即使在 priestess 态也不允许再开口
    budget.setFocusSilent(true)
    mem.assertFact({
      actor: 'owner', subject: '博士', predicate: '实验笔记', object: '量子光学波片角度记录',
      provenance: 'stated', confirmationBasis: 'owner-stated',
    })
    const r4 = await invoke(5, '波片角度记录是什么')
    assert.equal(r4.messages.some((m) => m.id?.startsWith('proactive-')), false)
  } finally {
    t.cleanup(mentions, mem)
  }
})
