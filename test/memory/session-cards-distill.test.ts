/**
 * T1-a 会话卡蒸馏（先红后绿）：
 *
 * - D1: 严格解析——代码围栏可剥、上限（偏好 1 / 状态 5）、非法条目计入 dropped、
 *       confidence 截断、validFrom ISO 转 ms；
 * - D2: 非 JSON / 空对象 → 空结果，不抛错；
 * - D3: distillSessions 端到端——写卡、重跑幂等（第二次 0 新增）、缺 turn 的会话失败隔离；
 * - D4: 状态卡同槽更新：第二次蒸馏的新值取代旧值，旧值默认不可检索。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryStore, distillSessionOnEnd, distillSessions, parseSessionCards } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'
import type { TextGenerator } from '../../src/memory/index.ts'

function fakeGenerator(outputs: string[]): TextGenerator & { calls: number } {
  const gen = {
    model: 'fake-card-model',
    calls: 0,
    async generate(): Promise<string> {
      const out = outputs[Math.min(gen.calls, outputs.length - 1)] ?? ''
      gen.calls += 1
      return out
    },
  }
  return gen
}

test('D1 解析：围栏/上限/dropped/置信度截断/日期解析', () => {
  const text = [
    '```json',
    JSON.stringify({
      preferences: [
        { statement: '偏好把 RMS 与 MTF 一起看', when: '镜头设计报告', confidence: 1.7 },
        { statement: '第二条应被上限丢掉', when: null, confidence: 0.9 },
        { statement: '', confidence: 0.9 },
      ],
      states: [
        { subject: '博士', predicate: '居住城市', value: '杭州', slot: 'home-city', validFrom: '2024-05-01', confidence: 0.9 },
        { subject: '博士', predicate: '居住城市', value: '杭州', slot: 'home-city', validFrom: null, confidence: 0.9 },
        { subject: '博士', predicate: '主相机', value: 'A7M4', slot: 'main-camera', validFrom: null, confidence: 0.8 },
        { subject: '博士', predicate: '项目', value: 'PRTS', slot: 'main-project', validFrom: null, confidence: 0.8 },
        { subject: '博士', predicate: '语言', value: '中文', slot: 'language', validFrom: null, confidence: 0.8 },
        { subject: '博士', predicate: '第六', value: '超限', slot: 'overflow', validFrom: null, confidence: 0.8 },
        { subject: '', value: '缺谓词', slot: 'bad' },
      ],
    }),
    '```',
  ].join('\n')

  const cards = parseSessionCards(text)
  assert.equal(cards.preferences.length, 1)
  assert.equal(cards.preferences[0]?.confidence, 1) // 截断到 1
  assert.equal(cards.preferences[0]?.when, '镜头设计报告')
  assert.equal(cards.states.length, 5)
  const city = cards.states.find((s) => s.slot === 'home-city')
  assert.ok(city !== undefined)
  assert.equal(city.validFromMs, Date.parse('2024-05-01'))
  // 重复 slot+value 被去重
  assert.equal(cards.states.filter((s) => s.slot === 'home-city').length, 1)
  assert.ok(cards.dropped >= 3)
})

test('D2 非 JSON / 空对象不抛错', () => {
  assert.deepEqual(parseSessionCards('抱歉，我无法输出 JSON'), { preferences: [], states: [], dropped: 0 })
  assert.deepEqual(parseSessionCards('{"preferences": [], "states": []}'), { preferences: [], states: [], dropped: 0 })
})

test('D3 distillSessions：写卡、重跑幂等、失败隔离', async () => {
  const t = makeTmp('prts-t1a-d3-')
  const m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    for (let i = 0; i < 3; i += 1) {
      m.recordTurn({
        actor: 'system', sessionId: 's1', turnIndex: i, speaker: i % 2 === 0 ? 'user' : 'assistant',
        text: i === 0 ? '我喝咖啡从来不加糖' : '收到，记下了', occurredAtMs: 1_700_000_000_000 + i,
      })
    }
    const output = JSON.stringify({
      preferences: [
        { statement: '咖啡不加糖', when: '推荐饮品时', confidence: 0.9 },
        { statement: '低置信偏好不写', when: null, confidence: 0.3 },
      ],
      states: [
        { subject: '博士', predicate: '居住城市', value: '杭州', slot: 'home-city', validFrom: '2024-05-01', confidence: 0.9 },
      ],
    })
    const gen = fakeGenerator([output])
    const progress: string[] = []
    const first = await distillSessions(m, {
      generator: gen, sessionIds: ['s1', 'missing'], onProgress: (r) => progress.push(r.sessionId),
    })
    assert.deepEqual(progress, ['s1', 'missing'])
    assert.equal(first.rows[0]?.preferencesAdded, 1)
    assert.equal(first.rows[0]?.statesAdded, 1)
    assert.equal(first.rows[0]?.dropped, 1) // 低置信偏好在上限截断时已丢弃
    assert.equal(first.rows[0]?.skipped, 0)
    assert.equal(first.rows[1]?.error, 'too-few-turns')
    assert.equal(first.totals.errors, 1)

    const pref = m.search({ text: '咖啡' }).filter((h) => h.kind === 'fact')
    assert.equal(pref.length, 1)
    const meta = m.factMeta([pref[0].id]).get(pref[0].id)
    assert.equal(meta?.confidence, 0.9)
    assert.equal(meta?.applicableWhen, '推荐饮品时')
    assert.equal(m.search({ text: '居住城市' }).filter((h) => h.kind === 'fact').length, 1)

    // 重跑：同 identity 已在役 → 0 新增、2 跳过（偏好 + 状态）
    const second = await distillSessions(m, { generator: gen, sessionIds: ['s1'] })
    assert.equal(second.rows[0]?.preferencesAdded, 0)
    assert.equal(second.rows[0]?.statesAdded, 0)
    assert.equal(second.rows[0]?.skipped, 2)
  } finally {
    m.close()
    t.cleanup()
  }
})

test('D5 slotPrefix：不同题目同 slot 不互相退役，同题仍取代旧值', async () => {
  const t = makeTmp('prts-t1a-d5-')
  const m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    for (const sid of ['qA/answer_1', 'qB/answer_1', 'qA/answer_2']) {
      for (let i = 0; i < 2; i += 1) {
        m.recordTurn({
          actor: 'system', sessionId: sid, turnIndex: i, speaker: 'user',
          text: i === 0 ? '我搬家了' : '嗯', occurredAtMs: 1_700_000_000_000 + i,
        })
      }
    }
    const out = (city: string) => JSON.stringify({
      states: [{ subject: '博士', predicate: '居住城市', value: city, slot: 'home-city', validFrom: null, confidence: 0.9 }],
    })
    const gen = fakeGenerator([out('杭州'), out('上海'), out('北京')])
    const slotPrefixOfSession = (sid: string) => sid.split('/')[0]

    // 两个不同题号各写一次 home-city：都应在役
    await distillSessions(m, {
      generator: gen, sessionIds: ['qA/answer_1', 'qB/answer_1'], slotPrefixOfSession,
    })
    assert.equal(m.search({ text: '居住城市' }).filter((h) => h.kind === 'fact').length, 2)

    // 同题号再写新值：只取代同题号的杭州，上海的仍存活
    await distillSessions(m, { generator: gen, sessionIds: ['qA/answer_2'], slotPrefixOfSession })
    const live = m.search({ text: '居住城市' }).filter((h) => h.kind === 'fact')
    assert.equal(live.length, 2)
    assert.ok(live.some((h) => h.text.includes('北京')))
    assert.ok(live.some((h) => h.text.includes('上海')))
    const all = m.search({ text: '居住城市', includeRetired: true }).filter((h) => h.kind === 'fact')
    assert.equal(all.length, 3)
  } finally {
    m.close()
    t.cleanup()
  }
})

test('D4 状态卡同槽更新：新值取代旧值，旧值默认不可检索', async () => {
  const t = makeTmp('prts-t1a-d4-')
  const m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    for (let i = 0; i < 3; i += 1) {
      m.recordTurn({
        actor: 'system', sessionId: 's2', turnIndex: i, speaker: 'user',
        text: i === 0 ? '我搬去上海了' : '嗯', occurredAtMs: 1_700_000_000_000 + i,
      })
    }
    const oldOut = JSON.stringify({
      states: [{ subject: '博士', predicate: '居住城市', value: '杭州', slot: 'home-city', validFrom: '2024-05-01', confidence: 0.9 }],
    })
    const newOut = JSON.stringify({
      states: [{ subject: '博士', predicate: '居住城市', value: '上海', slot: 'home-city', validFrom: '2025-03-01', confidence: 0.95 }],
    })
    const gen = fakeGenerator([oldOut, newOut])
    await distillSessions(m, { generator: gen, sessionIds: ['s2'] })
    await distillSessions(m, { generator: gen, sessionIds: ['s2'] })

    const live = m.search({ text: '居住城市' }).filter((h) => h.kind === 'fact')
    assert.equal(live.length, 1)
    assert.match(live[0]?.text ?? '', /上海/)
    const retired = m.search({ text: '居住城市', includeRetired: true }).filter((h) => h.kind === 'fact')
    assert.equal(retired.length, 2)
    assert.ok(retired.some((h) => h.text.includes('杭州')))
  } finally {
    m.close()
    t.cleanup()
  }
})

test('E1 distillSessionOnEnd：两轮以上写卡并返回统计', async () => {
  const t = makeTmp('prts-t1a-e1-')
  const m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    for (let i = 0; i < 3; i += 1) {
      m.recordTurn({
        actor: 'system', sessionId: 'sE1', turnIndex: i, speaker: 'user',
        text: i === 0 ? '我喝咖啡不加糖' : '嗯', occurredAtMs: 1_700_000_000_000 + i,
      })
    }
    const gen = fakeGenerator([JSON.stringify({
      preferences: [{ statement: '咖啡不加糖', when: null, confidence: 0.9 }],
      states: [{ subject: '博士', predicate: '居住城市', value: '杭州', slot: 'home-city', validFrom: null, confidence: 0.9 }],
    })])
    const row = await distillSessionOnEnd(m, 'sE1', { generator: gen })
    assert.equal(row?.error, undefined)
    assert.equal(row?.preferencesAdded, 1)
    assert.equal(row?.statesAdded, 1)
  } finally {
    m.close()
    t.cleanup()
  }
})

test('E2 distillSessionOnEnd：enabled=false 不调模型', async () => {
  const t = makeTmp('prts-t1a-e2-')
  const m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    const gen = fakeGenerator(['{}'])
    const row = await distillSessionOnEnd(m, 'sE2', { generator: gen, enabled: false })
    assert.equal(row, undefined)
    assert.equal((gen as { calls: number }).calls, 0)
  } finally {
    m.close()
    t.cleanup()
  }
})

test('E3 distillSessionOnEnd：turn 太少返回 too-few-turns，不调模型', async () => {
  const t = makeTmp('prts-t1a-e3-')
  const m = MemoryStore.open(t.db('memory.sqlite'))
  try {
    m.recordTurn({ actor: 'system', sessionId: 'sE3', turnIndex: 0, speaker: 'user', text: '只一句', occurredAtMs: 1_700_000_000_000 })
    const gen = fakeGenerator(['{}'])
    const row = await distillSessionOnEnd(m, 'sE3', { generator: gen })
    assert.equal(row?.error, 'too-few-turns')
    assert.equal((gen as { calls: number }).calls, 0)
  } finally {
    m.close()
    t.cleanup()
  }
})
