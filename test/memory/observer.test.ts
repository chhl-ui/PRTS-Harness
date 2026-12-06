import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MemoryStore } from '../../src/memory/index.ts'
import { buildObserverPrompt, parseObserverOutput } from '../../src/memory/observer.ts'

describe('observer (M1 统一写入编译器与双时态)', () => {
  it('buildObserverPrompt 渲染绝对日期头、语言锁定规则与 existingSlots', () => {
    const prompt = buildObserverPrompt(
      [
        {
          index: 0,
          speaker: 'user',
          text: '上周三我把主力镜头换成 50mm f/1.2',
          occurredAtMs: Date.parse('2026-12-01T08:00:00Z'),
        },
      ],
      ['主力镜头', '光学设计软件'],
      ['[2026-11-20] 完成库克物镜初版'],
    )
    assert.match(prompt, /\[0\] \(2026-12-01 Tue, user\)/)
    assert.match(prompt, /主力镜头/)
    assert.match(prompt, /跟随用户对话主语言/)
    assert.match(prompt, /数值与明细保真/)
    assert.match(prompt, /完成库克物镜初版/)
  })

  it('parseObserverOutput 解析 facts/preferences/observations 并守卫非法日期与错槽', () => {
    const raw = JSON.stringify({
      facts: [
        {
          subject: '博士',
          predicate: '使用',
          object: '50mm f/1.2',
          slot: '主力镜头',
          mode: 'replace',
          validFrom: '2026-11-25',
          validTo: null,
          priority: 'P0',
          confidence: 0.92,
          source_index: 0,
        },
        {
          subject: '博士',
          predicate: '阅读',
          object: '应用光学（第三版）张以谟.pdf',
          slot: '光学设计软件',
          mode: 'replace',
          validFrom: 'not-a-date',
          source_index: 0,
        },
      ],
      preferences: [
        {
          statement: '光学报告必须同时提供 RMS 与 MTF',
          appliesWhen: '汇报光学设计结果时',
          domain: '光学报告格式',
          confidence: 0.88,
          source_index: 0,
        },
      ],
      observations: [
        {
          eventDate: '2026-11-25',
          priority: 'P1',
          entity: '主力镜头',
          summary: '博士将主力镜头更换为 50mm f/1.2',
          source_index: 0,
        },
      ],
    })
    const parsed = parseObserverOutput(raw)
    assert.equal(parsed.facts.length, 2)
    assert.equal(parsed.facts[0]?.mode, 'replace')
    assert.equal(parsed.facts[0]?.priority, 'P0')
    assert.equal(parsed.facts[0]?.validFromMs, Date.parse('2026-11-25T00:00:00Z'))
    // 文档 *.pdf 不得落入「光学设计软件」槽，非法日期回退 null
    assert.equal(parsed.facts[1]?.slot, '')
    assert.equal(parsed.facts[1]?.validFromMs, null)
    assert.equal(parsed.preferences.length, 1)
    assert.equal(parsed.preferences[0]?.domain, '光学报告格式')
    assert.equal(parsed.observations.length, 1)
    assert.equal(parsed.observations[0]?.eventDateMs, Date.parse('2026-11-25T00:00:00Z'))
  })

  it('parseObserverOutput 向后兼容旧 JSON 数组格式', () => {
    const legacy = JSON.stringify([
      { subject: '博士', predicate: '喝', object: '拿铁', slot: '咖啡', source_index: 0 },
    ])
    const parsed = parseObserverOutput(legacy)
    assert.equal(parsed.facts.length, 1)
    assert.equal(parsed.facts[0]?.object, '拿铁')
    assert.equal(parsed.preferences.length, 0)
    assert.equal(parsed.observations.length, 0)
  })

  it('parseObserverOutput 剥离 <think> 思考段、免疫 [1] 干扰并提取代码块 JSON', () => {
    const raw = [
      '<think>Step [1]: checking turn {0} and user preference [2].</think>',
      'Here is the extracted JSON:',
      '```json',
      JSON.stringify({
        facts: [{ subject: 'user', predicate: 'quit', object: 'book club', slot: 'reading_group', mode: 'replace', source_index: 1 }],
        preferences: [{ statement: 'Prefers self-paced reading', domain: 'reading', confidence: 0.9, source_index: 1 }],
        observations: [{ eventDate: '2025-01-01', priority: 'P1', entity: 'book_club', summary: 'User quit structured book club', source_index: 1 }],
      }),
      '```',
    ].join('\n')
    const parsed = parseObserverOutput(raw)
    assert.equal(parsed.facts.length, 1)
    assert.equal(parsed.facts[0]?.object, 'book club')
    assert.equal(parsed.preferences.length, 1)
    assert.equal(parsed.observations.length, 1)
  })

  it('parseObserverOutput 对 max_tokens 截断的半截 JSON 逐条抢救完整条目', () => {
    const truncated = `{
  "facts": [
    {"subject": "user", "predicate": "uses", "object": "Ableton Live", "slot": "daw", "mode": "replace", "source_index": 0},
    {"subject": "user", "predicate": "likes", "object": "Pacific fusion", "slot": "music_style", "mode": "additive", "source_index": 1}
  ],
  "preferences": [
    {"statement": "Prefers personal music production over public reviews", "domain": "music", "confidence": 0.9, "source_index": 2}
  ],
  "observations": [
    {"eventDate": "2025-01-01", "priority": "P1", "entity": "music_review", "summary": "Stopped writing public album reviews", "source_index": 2},
    {"eventDate": "2025-01-02", "priority": "P1", "entity": "broken_entry", "summary": "truncated mid-str`
    const parsed = parseObserverOutput(truncated)
    assert.equal(parsed.facts.length, 2)
    assert.equal(parsed.preferences.length, 1)
    assert.equal(parsed.observations.length, 1)
    assert.equal(parsed.observations[0]?.entity, 'music_review')
    assert.ok(parsed.skipped >= 1)
  })

  it('buildObserverPrompt 对英文对话自动切换英文模板，避免中文槽位污染', () => {
    const enPrompt = buildObserverPrompt([
      {
        index: 0,
        speaker: 'User',
        text: 'I decided to quit my structured book club because rigid schedules ruined reading for me.',
        occurredAtMs: Date.parse('2025-01-01T09:00:00Z'),
      },
    ])
    assert.match(enPrompt, /You are PRTS's memory compiler/)
    assert.match(enPrompt, /Preference evolution fidelity/)
    assert.doesNotMatch(enPrompt, /博士|领域槽名/)
  })

  it('consolidateFacts 支持 mode=replace 双时态退役（含 valid_to_ms 与 rebuild 一致）及 P0 importance 上浮', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prts-m1-obs-'))
    const dbPath = join(dir, 'memory.sqlite')
    const store = MemoryStore.open(dbPath)
    try {
      const oldId = store.assertFact({
        actor: 'model',
        subject: '博士',
        predicate: '使用',
        object: '35mm f/1.4',
        slot: '主力镜头',
        provenance: 'inferred',
        confirmationBasis: 'model-inferred',
        validFromMs: Date.parse('2026-10-01T00:00:00Z'),
      })
      // 保护组：owner-stated 不允许被 model-inferred replace 覆盖
      const ownerId = store.assertFact({
        actor: 'owner',
        subject: '博士',
        predicate: '工作目录',
        object: 'C:\\prts-workspace',
        slot: '主工作目录',
        provenance: 'stated',
        confirmationBasis: 'owner-stated',
      })

      store.recordTurn({
        actor: 'owner',
        sessionId: 's-m1-1',
        turnIndex: 0,
        speaker: 'user',
        occurredAtMs: Date.parse('2026-12-01T10:00:00Z'),
        text: '最近镜头换成 50mm f/1.2，报告要给 RMS 和 MTF',
      })

      const res = await store.consolidateFacts({
        generator: {
          model: 'mock-observer',
          async generate() {
            return JSON.stringify({
              facts: [
                {
                  subject: '博士',
                  predicate: '使用',
                  object: '50mm f/1.2',
                  slot: '主力镜头',
                  mode: 'replace',
                  validFrom: '2026-11-25',
                  priority: 'P0',
                  source_index: 0,
                },
                {
                  subject: '博士',
                  predicate: '工作目录',
                  object: 'D:\\wrong',
                  slot: '主工作目录',
                  mode: 'replace',
                  source_index: 0,
                },
              ],
              preferences: [
                {
                  statement: '光学报告同时提供 RMS 与 MTF',
                  appliesWhen: '汇报光学设计时',
                  domain: '光学报告格式',
                  confidence: 0.9,
                  source_index: 0,
                },
              ],
              observations: [],
            })
          },
        },
      })
      assert.ok(res.added >= 2)

      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const oldRow = db.prepare(
          'SELECT retired_at_ms, valid_to_ms, superseded_by FROM mem_facts WHERE fact_id = ?',
        ).get(oldId) as { retired_at_ms: number | null; valid_to_ms: number | null; superseded_by: string | null }
        assert.ok(oldRow.retired_at_ms !== null, '旧事实应被 mode=replace 退役')
        assert.equal(oldRow.valid_to_ms, Date.parse('2026-11-25T00:00:00Z'), '旧事实 valid_to_ms 应等于新事实 valid_from_ms')
        assert.ok(oldRow.superseded_by !== null)

        const newRow = db.prepare(
          'SELECT importance FROM mem_facts WHERE fact_id = ?',
        ).get(oldRow.superseded_by!) as { importance: number }
        assert.ok(newRow.importance >= 0.62, `P0 事实 importance 应 >= 0.62，实得 ${newRow.importance}`)

        const ownerRow = db.prepare(
          'SELECT retired_at_ms FROM mem_facts WHERE fact_id = ?',
        ).get(ownerId) as { retired_at_ms: number | null }
        assert.equal(ownerRow.retired_at_ms, null, 'owner-stated 事实不可被 model-inferred 取代')
      } finally {
        db.close()
      }

      // 重放 rebuildProjections 后 valid_to_ms 必须保持一致
      store.rebuildProjections()
      const db2 = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const replayed = db2.prepare(
          'SELECT valid_to_ms FROM mem_facts WHERE fact_id = ?',
        ).get(oldId) as { valid_to_ms: number | null }
        assert.equal(replayed.valid_to_ms, Date.parse('2026-11-25T00:00:00Z'))
      } finally {
        db2.close()
      }
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
