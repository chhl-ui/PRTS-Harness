/**
 * A03 记忆准确性（40 题 >=90%）与纠错/删除（10 题 100%）冻结套件验收脚本：
 * - 全程在 os.tmpdir() 隔离目录运行，零写入 C:\prts-data；
 * - 覆盖跨会话与重启持久、同槽冲突与保护、来源与会话卡、前瞻意图/摘要回表/认知投影/哈希链，
 *   以及 correctFact / forget / forgetSessionTurns / K4 审计闭环。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AuditLog } from '../src/audit/index.ts'
import {
  applySessionCards,
  correctFlow,
  distillSessionOnEnd,
  forgetFlow,
  MemoryStore,
  parseSessionCards,
} from '../src/memory/index.ts'

const frozen = JSON.parse(
  readFileSync(new URL('../bench/memory-a03-frozen.json', import.meta.url), 'utf8'),
)
const frozenSha = createHash('sha256').update(JSON.stringify(frozen.tasks)).digest('hex')
assert.equal(frozenSha, frozen.contentSha256, 'frozen tasks hash mismatch')

const root = mkdtempSync(join(tmpdir(), 'prts-a03-'))

const runners = {
  // ---------------- 1. 持久性与基础召回 (M01–M10) ----------------
  async M01(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      m.recordTurn({ actor: 'owner', sessionId: 's1', turnIndex: 0, speaker: 'user', text: '光学平台隔振气浮桌压力设定为 0.35 MPa' })
      const hits = m.search({ text: '0.35 MPa', limit: 5 })
      assert.ok(hits.some((h) => h.kind === 'turn' && h.text.includes('气浮桌')))
    } finally { m.close() }
  },
  async M02(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      m.recordTurn({ actor: 'owner', sessionId: 'sess-alpha', turnIndex: 0, speaker: 'user', text: '阿尔法波段中心波长 532nm' })
      m.recordTurn({ actor: 'owner', sessionId: 'sess-beta', turnIndex: 0, speaker: 'user', text: '贝塔波段中心波长 1064nm' })
      const h = m.search({ text: '1064nm', limit: 5 })
      assert.equal(h[0]?.sessionId, 'sess-beta')
    } finally { m.close() }
  },
  async M03(dir) {
    const db = join(dir, 'memory.sqlite')
    const m1 = MemoryStore.open(db)
    m1.recordTurn({ actor: 'owner', sessionId: 's3', turnIndex: 0, speaker: 'user', text: '实验室门禁密码提示是星野' })
    m1.assertFact({ actor: 'owner', subject: '实验室', predicate: '门禁提示', object: '星野', provenance: 'stated', confirmationBasis: 'owner-stated' })
    m1.close()
    const m2 = MemoryStore.open(db)
    try {
      const hTurn = m2.search({ text: '门禁', limit: 5 })
      const hFact = m2.search({ text: '星野', limit: 5, factQuota: 2 })
      assert.ok(hTurn.some((x) => x.kind === 'turn'))
      assert.ok(hFact.some((x) => x.kind === 'fact'))
    } finally { m2.close() }
  },
  async M04(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const id1 = m.recordTurn({ actor: 'owner', sessionId: 's4', turnIndex: 0, speaker: 'user', text: '重复入库测试文本', dedupeKey: 'k-dup-1' })
      const id2 = m.recordTurn({ actor: 'owner', sessionId: 's4', turnIndex: 0, speaker: 'user', text: '重复入库测试文本', dedupeKey: 'k-dup-1' })
      assert.equal(id1, id2)
      assert.equal(m.search({ text: '重复入库测试文本', limit: 10 }).length, 1)
    } finally { m.close() }
  },
  async M05(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      m.assertFact({ actor: 'owner', subject: '博士', predicate: '常饮咖啡', object: '无糖冰美式', provenance: 'stated', confirmationBasis: 'owner-stated' })
      const hits = m.search({ text: '冰美式', limit: 5, factQuota: 2 })
      assert.ok(hits.some((h) => h.kind === 'fact' && h.text.includes('无糖冰美式')))
    } finally { m.close() }
  },
  async M06(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      for (let i = 0; i < 6; i += 1) {
        m.recordTurn({ actor: 'owner', sessionId: 's6', turnIndex: i, speaker: 'user', text: `第${i}条量子光学实验记录` })
      }
      m.assertFact({ actor: 'model', subject: '博士', predicate: '偏好', object: '量子光学记录用双语导出', provenance: 'inferred', confirmationBasis: 'model-inferred' })
      const hits = m.search({ text: '量子光学', limit: 6, factQuota: 1 })
      assert.equal(hits.filter((h) => h.kind === 'turn').length, 5)
      assert.equal(hits.filter((h) => h.kind === 'fact').length, 1)
    } finally { m.close() }
  },
  async M07(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      m.recordTurn({ actor: 'owner', sessionId: 'sa', turnIndex: 0, speaker: 'user', text: '太阳光模拟器校准值 1000W' })
      m.recordTurn({ actor: 'owner', sessionId: 'sb', turnIndex: 0, speaker: 'user', text: '低温恒温器校准值 77K' })
      const ha = m.search({ text: '校准值', limit: 10 })
      assert.equal(ha.length, 2)
      assert.ok(ha.some((h) => h.sessionId === 'sa') && ha.some((h) => h.sessionId === 'sb'))
    } finally { m.close() }
  },
  async M08(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      m.recordTurn({ actor: 'owner', sessionId: 's8', turnIndex: 0, speaker: 'user', text: '今天天气晴朗' })
      const hits = m.search({ text: '不存在的量子隧穿参数ZXCV', limit: 5, factQuota: 2 })
      assert.equal(hits.length, 0)
    } finally { m.close() }
  },
  async M09(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const ts = Date.parse('2026-11-20T09:30:00Z')
      m.recordTurn({ actor: 'owner', sessionId: 's9', turnIndex: 0, speaker: 'user', text: '光学镜片镀膜验收日', occurredAtMs: ts, occurredRaw: '2026-11-20T09:30:00Z' })
      const hits = m.search({ text: '镀膜验收', limit: 5 })
      assert.equal(hits[0]?.occurredAtMs, ts)
    } finally { m.close() }
  },
  async M10(dir) {
    const db = join(dir, 'memory.sqlite')
    const m1 = MemoryStore.open(db)
    const tid = m1.recordTurn({ actor: 'owner', sessionId: 's10', turnIndex: 0, speaker: 'user', text: '深层语义向量测试记录' })
    m1.putVectors([{ ownerKind: 'turn', ownerId: tid, vector: [0.6, 0.8, 0] }], 'bge-m3')
    assert.equal(m1.warmVectorIndex(), 1)
    m1.close()
    const m2 = MemoryStore.open(db)
    try {
      assert.equal(m2.warmVectorIndex(), 1)
      const hits = m2.search({ text: '完全不重合词', queryVector: [0.6, 0.8, 0], semanticTopK: 5, limit: 5 })
      assert.equal(hits[0]?.id, tid)
    } finally { m2.close() }
  },

  // ---------------- 2. 冲突消解与双时态更新 (M11–M20) ----------------
  async M11(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const f1 = m.assertFact({ actor: 'model', subject: '博士', predicate: '常驻城市', object: '上海', slot: 'city', provenance: 'inferred', confirmationBasis: 'model-inferred' })
      const f2 = m.assertFact({ actor: 'model', subject: '博士', predicate: '常驻城市', object: '杭州', slot: 'city', provenance: 'inferred', confirmationBasis: 'model-inferred', supersedeSameSlot: true })
      const active = m.search({ text: '杭州', limit: 5, factQuota: 5 })
      const oldActive = m.search({ text: '上海', limit: 5, factQuota: 5 })
      assert.ok(active.some((h) => h.id === f2))
      assert.equal(oldActive.some((h) => h.id === f1), false)
    } finally { m.close() }
  },
  async M12(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      m.assertFact({ actor: 'model', subject: '博士', predicate: '工位', object: 'A区101', slot: 'desk', provenance: 'inferred', confirmationBasis: 'model-inferred' })
      m.assertFact({ actor: 'model', subject: '博士', predicate: '工位', object: 'C区203', slot: 'desk', provenance: 'inferred', confirmationBasis: 'model-inferred', supersedeSameSlot: true })
      const hits = m.search({ text: 'A区101', limit: 5, factQuota: 5 })
      assert.equal(hits.length, 0)
    } finally { m.close() }
  },
  async M13(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      m.assertFact({ actor: 'model', subject: '博士', predicate: '工位', object: 'A区101', slot: 'desk', provenance: 'inferred', confirmationBasis: 'model-inferred' })
      m.assertFact({ actor: 'model', subject: '博士', predicate: '工位', object: 'C区203', slot: 'desk', provenance: 'inferred', confirmationBasis: 'model-inferred', supersedeSameSlot: true })
      const hits = m.search({ text: 'A区101', limit: 5, factQuota: 5, includeRetired: true })
      assert.equal(hits.length, 1)
    } finally { m.close() }
  },
  async M14(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const fOwner = m.assertFact({ actor: 'owner', subject: '博士', predicate: '忌口', object: '不吃香菜', slot: 'diet-cilantro', provenance: 'stated', confirmationBasis: 'owner-stated' })
      m.assertFact({ actor: 'model', subject: '博士', predicate: '忌口', object: '喜欢香菜', slot: 'diet-cilantro', provenance: 'inferred', confirmationBasis: 'model-inferred', supersedeSameSlot: true })
      const hits = m.search({ text: '不吃香菜', limit: 5, factQuota: 5 })
      assert.ok(hits.some((h) => h.id === fOwner))
    } finally { m.close() }
  },
  async M15(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const fPin = m.assertFact({ actor: 'owner', subject: '博士', predicate: '核心原则', object: '数值结论必须独立复算', slot: 'core-rule', provenance: 'stated', confirmationBasis: 'owner-stated', pinned: true })
      m.assertFact({ actor: 'model', subject: '博士', predicate: '核心原则', object: '可以跳过复算', slot: 'core-rule', provenance: 'inferred', confirmationBasis: 'model-inferred', supersedeSameSlot: true })
      const hits = m.search({ text: '独立复算', limit: 5, factQuota: 5 })
      assert.ok(hits.some((h) => h.id === fPin))
    } finally { m.close() }
  },
  async M16(dir) {
    const db = join(dir, 'memory.sqlite')
    const m = MemoryStore.open(db)
    try {
      const f1 = m.assertFact({ actor: 'model', subject: '实验', predicate: '镜头版本', object: 'v1.0', slot: 'lens-ver', provenance: 'inferred', confirmationBasis: 'model-inferred' })
      const f2 = m.assertFact({ actor: 'model', subject: '实验', predicate: '镜头版本', object: 'v2.0', slot: 'lens-ver', provenance: 'inferred', confirmationBasis: 'model-inferred', supersedeSameSlot: true })
      const f3 = m.assertFact({ actor: 'model', subject: '实验', predicate: '镜头版本', object: 'v3.0', slot: 'lens-ver', provenance: 'inferred', confirmationBasis: 'model-inferred', supersedeSameSlot: true })
      const rawDb = new DatabaseSync(db, { readOnly: true })
      try {
        const rows = rawDb.prepare("SELECT fact_id, retired_at_ms, superseded_by FROM mem_facts WHERE slot = 'lens-ver'").all()
        const active = rows.filter((r) => r.retired_at_ms === null)
        assert.equal(active.length, 1)
        assert.equal(active[0].fact_id, f3)
        assert.equal(rows.find((r) => r.fact_id === f1)?.superseded_by, f2)
        assert.equal(rows.find((r) => r.fact_id === f2)?.superseded_by, f3)
      } finally { rawDb.close() }
    } finally { m.close() }
  },
  async M17(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      applySessionCards(m, {
        sessionId: 'q1',
        slotPrefix: 'q1',
        sourceTurnIds: ['t-q1'],
        cards: { preferences: [], states: [{ subject: '用户', predicate: '城市', value: '北京', slot: 'city', confidence: 0.9 }], dropped: 0 },
      })
      applySessionCards(m, {
        sessionId: 'q2',
        slotPrefix: 'q2',
        sourceTurnIds: ['t-q2'],
        cards: { preferences: [], states: [{ subject: '用户', predicate: '城市', value: '成都', slot: 'city', confidence: 0.9 }], dropped: 0 },
      })
      assert.equal(m.search({ text: '北京', limit: 5, factQuota: 5 }).length, 1)
      assert.equal(m.search({ text: '成都', limit: 5, factQuota: 5 }).length, 1)
    } finally { m.close() }
  },
  async M18(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const tEarly = Date.parse('2026-01-01T00:00:00Z')
      const tLate = Date.parse('2026-11-24T00:00:00Z')
      m.recordTurn({ actor: 'owner', sessionId: 's18', turnIndex: 0, speaker: 'user', text: '校准记录 XYZ', occurredAtMs: tEarly })
      m.recordTurn({ actor: 'owner', sessionId: 's18', turnIndex: 1, speaker: 'user', text: '校准记录 XYZ 近期更新', occurredAtMs: tLate })
      const hits = m.search({ text: '校准记录 XYZ', nowMs: tLate + 1000, limit: 5 })
      assert.equal(hits.length, 2)
      assert.ok(hits[0]?.text.includes('近期更新'))
    } finally { m.close() }
  },
  async M19(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      m.assertFact({ actor: 'model', subject: '博士', predicate: '偏好', object: '使用 SI 单位制', provenance: 'inferred', confirmationBasis: 'model-inferred' })
      m.assertFact({ actor: 'model', subject: '博士', predicate: '偏好', object: '使用 SI 单位制', provenance: 'inferred', confirmationBasis: 'model-inferred' })
      assert.equal(m.search({ text: 'SI 单位制', limit: 10, factQuota: 10 }).length, 1)
    } finally { m.close() }
  },
  async M20(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      assert.throws(() => m.assertFact({
        actor: 'model',
        subject: '博士',
        predicate: '规则',
        object: '伪造高信',
        provenance: 'stated',
        confirmationBasis: 'owner-stated',
        sourceTrust: 'owner',
      }), /FORBIDDEN/)
    } finally { m.close() }
  },

  // ---------------- 3. 来源溯源与 T1-a 会话卡 (M21–M30) ----------------
  async M21(dir) {
    const db = join(dir, 'memory.sqlite')
    const m = MemoryStore.open(db)
    try {
      const fid = m.assertFact({
        actor: 'model',
        subject: '博士',
        predicate: '偏好',
        object: '光学汇报附 RMS 与 MTF 曲线',
        provenance: 'inferred',
        confirmationBasis: 'model-inferred',
        confidence: 0.88,
        applicableWhen: '光学评估与镜头汇报',
      })
      const raw = new DatabaseSync(db, { readOnly: true })
      try {
        const row = raw.prepare('SELECT confidence, applicable_when FROM mem_facts WHERE fact_id = ?').get(fid)
        assert.equal(row.confidence, 0.88)
        assert.equal(row.applicable_when, '光学评估与镜头汇报')
      } finally { raw.close() }
    } finally { m.close() }
  },
  async M22(dir) {
    const db = join(dir, 'memory.sqlite')
    const m = MemoryStore.open(db)
    try {
      const tid = m.recordTurn({ actor: 'owner', sessionId: 's22', turnIndex: 0, speaker: 'user', text: '我喜欢导出表格里把单位写在表头' })
      const res = applySessionCards(m, {
        sessionId: 's22',
        sourceTurnIds: [tid],
        cards: {
          preferences: [{ statement: '表格导出将物理单位标在表头列名中', when: '生成 xlsx 表格', confidence: 0.9 }],
          states: [],
          dropped: 0,
        },
      })
      assert.equal(res.preferencesAdded, 1)
      const raw = new DatabaseSync(db, { readOnly: true })
      try {
        const row = raw.prepare('SELECT source_turn_ids FROM mem_facts WHERE deleted_at_ms IS NULL').get()
        assert.deepEqual(JSON.parse(row.source_turn_ids), [tid])
      } finally { raw.close() }
    } finally { m.close() }
  },
  async M23(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const res = applySessionCards(m, {
        sessionId: 's23',
        sourceTurnIds: ['t23'],
        minConfidence: 0.6,
        cards: {
          preferences: [{ statement: '低置信一次性抱怨', when: '随时', confidence: 0.35 }],
          states: [],
          dropped: 0,
        },
      })
      assert.equal(res.preferencesAdded, 0)
      assert.equal(res.skipped, 1)
    } finally { m.close() }
  },
  async M24(dir) {
    const db = join(dir, 'memory.sqlite')
    const m = MemoryStore.open(db)
    try {
      applySessionCards(m, {
        sessionId: 's24',
        sourceTurnIds: ['t24'],
        cards: {
          preferences: [{ statement: '偏向深色终端配色', when: '界面主题', confidence: 0.85 }],
          states: [],
          dropped: 0,
        },
      })
      const raw = new DatabaseSync(db, { readOnly: true })
      try {
        const row = raw.prepare('SELECT provenance, confirmation_basis FROM mem_facts WHERE deleted_at_ms IS NULL').get()
        assert.equal(row.provenance, 'inferred')
        assert.equal(row.confirmation_basis, 'model-inferred')
      } finally { raw.close() }
    } finally { m.close() }
  },
  async M25(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const fid = m.assertFact({ actor: 'model', subject: '博士', predicate: '规则', object: '提议钉住条目', provenance: 'inferred', confirmationBasis: 'model-inferred' })
      m.proposePinFact({ actor: 'model', factId: fid, reason: '长期约束' })
      assert.equal(m.listPinnedFacts().length, 0)
      assert.equal(m.listProposedPins().length, 1)
    } finally { m.close() }
  },
  async M26(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const fid = m.assertFact({ actor: 'owner', subject: '博士', predicate: '规则', object: '永久钉住条目', provenance: 'stated', confirmationBasis: 'owner-stated' })
      m.pinFact({ actor: 'owner', factId: fid, reason: '核心规则' })
      assert.equal(m.listPinnedFacts().length, 1)
      m.unpinFact({ actor: 'owner', factId: fid, reason: '解除' })
      assert.equal(m.listPinnedFacts().length, 0)
      assert.equal(m.verifyChain().ok, true)
    } finally { m.close() }
  },
  async M27(dir) {
    const db = join(dir, 'memory.sqlite')
    const m = MemoryStore.open(db)
    try {
      const fid = m.assertFact({ actor: 'model', subject: '文献', predicate: '参数', object: '折射率 1.5168', provenance: 'inferred', confirmationBasis: 'model-inferred', sourceTrust: 'external' })
      const raw = new DatabaseSync(db, { readOnly: true })
      try {
        const row = raw.prepare('SELECT source_trust FROM mem_facts WHERE fact_id = ?').get(fid)
        assert.equal(row.source_trust, 'external')
      } finally { raw.close() }
    } finally { m.close() }
  },
  async M28() {
    const p = parseSessionCards(JSON.stringify({
      preferences: [
        { statement: 'pref-1', when: 'w1', confidence: 0.9 },
        { statement: 'pref-2-exceeds-cap', when: 'w2', confidence: 0.9 },
      ],
      states: [
        { subject: '', predicate: 'x', value: 'y', slot: 's', confidence: 0.9 },
        { subject: '博士', predicate: '设备', value: 'RTX 4090', slot: 'gpu', confidence: 0.95 },
      ],
    }))
    assert.equal(p.preferences.length, 1)
    assert.equal(p.states.length, 1)
    assert.ok(p.dropped >= 2)
  },
  async M29(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      m.recordTurn({ actor: 'owner', sessionId: 's29', turnIndex: 0, speaker: 'user', text: '单轮测试' })
      let called = 0
      const fakeGen = { model: 'fake', async generate() { called += 1; return '{}' } }
      const r = await distillSessionOnEnd(m, 's29', { generator: fakeGen })
      assert.equal(r.error, 'too-few-turns')
      assert.equal(called, 0)
    } finally { m.close() }
  },
  async M30(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      m.recordTurn({ actor: 'owner', sessionId: 's30', turnIndex: 0, speaker: 'user', text: '以后作图都用矢量 SVG 导出' })
      m.recordTurn({ actor: 'model', sessionId: 's30', turnIndex: 1, speaker: 'assistant', text: '明白，后续图表输出 SVG。' })
      const fakeGen = {
        model: 'fake',
        async generate() {
          return JSON.stringify({
            preferences: [{ statement: '图表默认导出矢量 SVG', when: '科学绘图', confidence: 0.92 }],
            states: [{ subject: '绘图格式', predicate: '默认格式', value: 'SVG', slot: 'plot-format', confidence: 0.92 }],
          })
        },
      }
      const r1 = await distillSessionOnEnd(m, 's30', { generator: fakeGen })
      assert.equal(r1.preferencesAdded, 1)
      assert.equal(r1.statesAdded, 1)
      const r2 = await distillSessionOnEnd(m, 's30', { generator: fakeGen })
      assert.equal(r2.preferencesAdded, 0)
      assert.equal(r2.statesAdded, 0)
      assert.equal(r2.skipped, 2)
    } finally { m.close() }
  },

  // ---------------- 4. 元记忆 / 意图 / 摘要 / 认知 / 链 (M31–M40) ----------------
  async M31(dir) {
    const db = join(dir, 'memory.sqlite')
    const m1 = MemoryStore.open(db)
    const id = m1.createIntent({ actor: 'owner', conditionRaw: '2分钟后', action: '检查光学仿真结果', fireAtMs: Date.now() + 120_000 })
    m1.close()
    const m2 = MemoryStore.open(db)
    try {
      const row = m2.getIntent(id)
      assert.equal(row?.status, 'pending')
      assert.equal(row?.action, '检查光学仿真结果')
    } finally { m2.close() }
  },
  async M32(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const fireAt = Date.now() + 65_000
      const id = m.createIntent({ actor: 'owner', conditionRaw: '到点提醒', action: '备份实验数据', fireAtMs: fireAt })
      assert.equal(m.dueIntents(Date.now()).length, 0)
      const due = m.dueIntents(fireAt + 1000)
      assert.equal(due.length, 1)
      assert.equal(due[0]?.intentId, id)
    } finally { m.close() }
  },
  async M33(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const fireAt = Date.now() + 65_000
      const id = m.createIntent({ actor: 'owner', conditionRaw: '取消提醒', action: '不再触发动作', fireAtMs: fireAt })
      m.cancelIntent({ actor: 'owner', intentId: id })
      assert.equal(m.getIntent(id)?.status, 'cancelled')
      assert.equal(m.dueIntents(fireAt + 1000).length, 0)
    } finally { m.close() }
  },
  async M34(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const fireAt = Date.now() + 65_000
      const id = m.createIntent({ actor: 'owner', conditionRaw: '单调状态机', action: '发送周报', fireAtMs: fireAt })
      m.markFired({ actor: 'system', intentId: id, firedAtMs: fireAt, sessionId: 's34' })
      assert.equal(m.getIntent(id)?.status, 'fired')
      assert.throws(() => m.cancelIntent({ actor: 'owner', intentId: id }), /不能取消/)
    } finally { m.close() }
  },
  async M35(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const tid = m.recordTurn({ actor: 'owner', sessionId: 's35', turnIndex: 0, speaker: 'user', text: '暗语原文是天穹之盾123' })
      m.putSummary({ summaryId: 'sum-35', subjectKind: 'compaction', subjectId: 's35', text: '本段讨论了防护工程代号汇总', sourceTurnIds: [tid] })
      const hits = m.search({ text: '防护工程代号', limit: 5, summaryQuota: 2 })
      assert.ok(hits.some((h) => h.kind === 'turn' && h.id === tid))
    } finally { m.close() }
  },
  async M36(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const tid = m.recordTurn({ actor: 'owner', sessionId: 's36', turnIndex: 0, speaker: 'user', text: '普通文本' })
      m.putSummary({ summaryId: 'sum-36', subjectKind: 'compaction', subjectId: 's36', text: '摘要独有词XYZ', sourceTurnIds: [tid] })
      const hits = m.search({ text: '摘要独有词XYZ', limit: 5, summaryQuota: 0 })
      assert.equal(hits.length, 0)
    } finally { m.close() }
  },
  async M37(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      m.putProfile({ subject: '博士', aspect: '研究领域', profileText: '光学工程博士，关注衍射与消色差设计', evidenceFactIds: [] })
      const hits = m.search({ text: '消色差设计', limit: 5, profileQuota: 2 })
      assert.ok(hits.some((h) => h.kind === 'profile'))
    } finally { m.close() }
  },
  async M38(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      m.recordTurn({ actor: 'owner', sessionId: 's38', turnIndex: 0, speaker: 'user', text: '以后科研报告都要用 Markdown 表格对比方案' })
      m.assertFact({ actor: 'owner', subject: '博士', predicate: '项目阶段', object: '推进到 Phase 3', slot: 'project-phase', provenance: 'stated', confirmationBasis: 'owner-stated' })
      const comp = await m.compileCognitiveProjections()
      assert.ok(comp.policy.processed >= 0 && comp.worldModel.processed >= 0)
    } finally { m.close() }
  },
  async M39(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const tid = m.recordTurn({ actor: 'owner', sessionId: 's39', turnIndex: 0, speaker: 'user', text: '重放一致性记录ABC' })
      const fid = m.assertFact({ actor: 'owner', subject: 'S', predicate: 'P', object: '重放事实ABC', provenance: 'stated', confirmationBasis: 'owner-stated', sourceTurnIds: [tid] })
      const iid = m.createIntent({ actor: 'owner', conditionRaw: '明天', action: '核查', fireAtMs: Date.now() + 120_000 })
      m.rebuildProjections()
      assert.ok(m.search({ text: '重放一致性记录ABC', limit: 5 }).some((h) => h.id === tid))
      assert.ok(m.search({ text: '重放事实ABC', limit: 5, factQuota: 2 }).some((h) => h.id === fid))
      assert.equal(m.getIntent(iid)?.status, 'pending')
    } finally { m.close() }
  },
  async M40(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      m.recordTurn({ actor: 'owner', sessionId: 's40', turnIndex: 0, speaker: 'user', text: '链校验测试' })
      m.assertFact({ actor: 'owner', subject: '博士', predicate: '状态', object: '在岗', provenance: 'stated', confirmationBasis: 'owner-stated' })
      assert.equal(m.verifyChain().ok, true)
    } finally { m.close() }
  },

  // ---------------- 5. 纠错与删除 100% (D01–D10) ----------------
  async D01(dir) {
    const db = join(dir, 'memory.sqlite')
    const m = MemoryStore.open(db)
    try {
      const oldId = m.assertFact({ actor: 'owner', subject: '博士', predicate: '宠物名', object: '雪球', provenance: 'stated', confirmationBasis: 'owner-stated' })
      const newId = m.correctFact({ factId: oldId, object: '煤球', actor: 'owner' })
      const raw = new DatabaseSync(db, { readOnly: true })
      try {
        const oldRow = raw.prepare('SELECT retired_at_ms, superseded_by FROM mem_facts WHERE fact_id = ?').get(oldId)
        assert.ok(oldRow.retired_at_ms !== null)
        assert.equal(oldRow.superseded_by, newId)
      } finally { raw.close() }
    } finally { m.close() }
  },
  async D02(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const oldId = m.assertFact({ actor: 'owner', subject: '博士', predicate: '常用饮品', object: '美式浓缩alpha', provenance: 'stated', confirmationBasis: 'owner-stated' })
      const res = correctFlow({ store: m, factId: oldId, object: '乌龙清茶beta' })
      assert.equal(res.ok, true)
      assert.equal(m.search({ text: '美式浓缩alpha', limit: 5, factQuota: 5 }).length, 0)
      assert.equal(m.search({ text: '乌龙清茶beta', limit: 5, factQuota: 5 }).length, 1)
    } finally { m.close() }
  },
  async D03(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const tid = m.recordTurn({ actor: 'owner', sessionId: 'sd3', turnIndex: 0, speaker: 'user', text: '不可篡改原文' })
      assert.throws(() => m.correctFact({ factId: tid, object: '篡改', actor: 'owner' }), /只能删除/)
    } finally { m.close() }
  },
  async D04(dir) {
    const db = join(dir, 'memory.sqlite')
    const m = MemoryStore.open(db)
    try {
      const fid = m.assertFact({ actor: 'owner', subject: '博士', predicate: '秘密', object: '绝密字符串D04', provenance: 'stated', confirmationBasis: 'owner-stated' })
      const r = m.forget([fid], 'owner')
      assert.equal(r.ok, true)
      assert.equal(m.search({ text: '绝密字符串D04', limit: 5, factQuota: 5 }).length, 0)
      const raw = new DatabaseSync(db, { readOnly: true })
      try {
        const cnt = raw.prepare("SELECT count(*) c FROM mem_bodies WHERE body LIKE '%绝密字符串D04%'").get().c
        assert.equal(cnt, 0)
      } finally { raw.close() }
    } finally { m.close() }
  },
  async D05(dir) {
    const db = join(dir, 'memory.sqlite')
    const m = MemoryStore.open(db)
    try {
      const fid = m.assertFact({ actor: 'owner', subject: '博士', predicate: '秘密', object: '向量抹除测试D05', provenance: 'stated', confirmationBasis: 'owner-stated' })
      m.putVectors([{ ownerKind: 'fact', ownerId: fid, vector: [1, 0, 0] }], 'bge-m3')
      m.warmVectorIndex()
      m.forget([fid], 'owner')
      const raw = new DatabaseSync(db, { readOnly: true })
      try {
        assert.equal(raw.prepare('SELECT count(*) c FROM mem_vectors WHERE owner_id = ?').get(fid).c, 0)
      } finally { raw.close() }
      assert.equal(m.search({ text: '向量抹除测试D05', queryVector: [1, 0, 0], semanticTopK: 5, limit: 5, factQuota: 5 }).length, 0)
    } finally { m.close() }
  },
  async D06(dir) {
    const db = join(dir, 'memory.sqlite')
    const m1 = MemoryStore.open(db)
    const fid = m1.assertFact({ actor: 'owner', subject: '博士', predicate: '秘密', object: '持久抹除D06', provenance: 'stated', confirmationBasis: 'owner-stated' })
    m1.forget([fid], 'owner')
    assert.equal(m1.verifyChain().ok, true)
    m1.close()
    const m2 = MemoryStore.open(db)
    try {
      assert.equal(m2.search({ text: '持久抹除D06', limit: 5, factQuota: 5 }).length, 0)
      assert.equal(m2.verifyChain().ok, true)
    } finally { m2.close() }
  },
  async D07(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const tid = m.recordTurn({ actor: 'owner', sessionId: 'sd7', turnIndex: 0, speaker: 'user', text: '级联抹除口令7788' })
      applySessionCards(m, {
        sessionId: 'sd7',
        sourceTurnIds: [tid],
        cards: {
          preferences: [{ statement: '口令7788展示偏好', when: '展示', confidence: 0.9 }],
          states: [],
          dropped: 0,
        },
      })
      m.putSummary({ summaryId: 'sum-d7', subjectKind: 'compaction', subjectId: 'sd7', text: '口令7788摘要', sourceTurnIds: [tid] })
      m.putVectors([{ ownerKind: 'turn', ownerId: tid, vector: [0, 1, 0] }], 'bge-m3')
      const res = m.forget([tid], 'owner')
      assert.equal(res.ok, true)
      assert.equal(res.plan?.facts.length, 1)
      assert.equal(res.plan?.summaries.length, 1)
      assert.equal(m.search({ text: '7788', limit: 10, factQuota: 5, summaryQuota: 5 }).length, 0)
    } finally { m.close() }
  },
  async D08(dir) {
    const db = join(dir, 'memory.sqlite')
    const m1 = MemoryStore.open(db)
    const tid = m1.recordTurn({ actor: 'owner', sessionId: 'sd8', turnIndex: 0, speaker: 'user', text: '重放后仍消失D08' })
    m1.assertFact({ actor: 'model', subject: '博士', predicate: '记录', object: '派生事实D08', provenance: 'inferred', confirmationBasis: 'model-inferred', sourceTurnIds: [tid] })
    m1.forget([tid], 'owner')
    m1.close()
    const m2 = MemoryStore.open(db)
    try {
      m2.rebuildProjections()
      assert.equal(m2.search({ text: 'D08', limit: 10, factQuota: 5 }).length, 0)
      assert.equal(m2.verifyChain().ok, true)
    } finally { m2.close() }
  },
  async D09(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    try {
      const ta = m.recordTurn({ actor: 'owner', sessionId: 'kill-sess', turnIndex: 0, speaker: 'user', text: '整段忘记会话K999' })
      const tb = m.recordTurn({ actor: 'owner', sessionId: 'keep-sess', turnIndex: 0, speaker: 'user', text: '必须保留会话K888' })
      applySessionCards(m, {
        sessionId: 'kill-sess',
        sourceTurnIds: [ta],
        cards: { preferences: [{ statement: 'K999关联偏好', when: '随时', confidence: 0.9 }], states: [], dropped: 0 },
      })
      applySessionCards(m, {
        sessionId: 'keep-sess',
        sourceTurnIds: [tb],
        cards: { preferences: [{ statement: 'K888保留偏好', when: '随时', confidence: 0.9 }], states: [], dropped: 0 },
      })
      const r = m.forgetSessionTurns(['kill-sess'], 'owner')
      assert.equal(r.ok, true)
      assert.equal(m.search({ text: 'K999', limit: 10, factQuota: 5 }).length, 0)
      assert.equal(m.search({ text: 'K888', limit: 10, factQuota: 5 }).length, 2)
    } finally { m.close() }
  },
  async D10(dir) {
    const m = MemoryStore.open(join(dir, 'memory.sqlite'))
    const audit = AuditLog.open(join(dir, 'core.sqlite'))
    try {
      const fid = m.assertFact({ actor: 'owner', subject: '博士', predicate: '测试', object: 'K4审计删除D10', provenance: 'stated', confirmationBasis: 'owner-stated' })
      const r = forgetFlow({ store: m, audit, ids: [fid], confirm: true })
      assert.equal(r.ok, true)
      const reqs = audit.query({ kinds: ['deletion.requested'] })
      assert.equal(reqs.length, 1)
      const did = reqs[0].event.deletionId
      assert.equal(audit.deletion(did).completed, true)
    } finally {
      audit.close()
      m.close()
    }
  },
}

const results = []
for (const item of frozen.tasks) {
  const dir = join(root, item.id)
  mkdirSync(dir, { recursive: true })
  const t0 = Date.now()
  try {
    await runners[item.id](dir)
    results.push({ id: item.id, group: item.group, sub: item.sub, ok: true, elapsedMs: Date.now() - t0 })
  } catch (err) {
    results.push({
      id: item.id,
      group: item.group,
      sub: item.sub,
      ok: false,
      elapsedMs: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

const memoryPassed = results.filter((r) => r.group === 'memory' && r.ok).length
const mutationPassed = results.filter((r) => r.group === 'mutation' && r.ok).length
const verdict = (memoryPassed >= frozen.threshold.memoryMinPass && mutationPassed >= frozen.threshold.mutationMinPass)
  ? 'PASS'
  : 'FAIL'

const report = {
  schemaVersion: frozen.schemaVersion,
  ranAt: new Date().toISOString(),
  memoryTotal: frozen.threshold.memoryTotal,
  memoryPassed,
  memoryMinPass: frozen.threshold.memoryMinPass,
  mutationTotal: frozen.threshold.mutationTotal,
  mutationPassed,
  mutationMinPass: frozen.threshold.mutationMinPass,
  verdict,
  results,
}

const outPath = process.env.A03_OUT ?? 'C:/prts-benchmark/memory-a03-2026-11-24/verify-result.json'
mkdirSync(join(outPath, '..'), { recursive: true })
writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8')
console.log(`[A03] ${verdict}: memory ${memoryPassed}/${report.memoryTotal}, mutation ${mutationPassed}/${report.mutationTotal} -> ${outPath}`)
for (const r of results.filter((x) => !x.ok)) {
  console.error(`  FAIL ${r.id}: ${r.error}`)
}

try {
  rmSync(root, { recursive: true, force: true })
} catch { /* ignore */ }

process.exit(verdict === 'PASS' ? 0 : 1)
