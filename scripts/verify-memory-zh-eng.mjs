/**
 * PRTS 中文工程记忆回归套件（M0 建立，强制 PRTS_EMBED=0 纯无向量口径）：
 * - 全程在 os.tmpdir() 独立临时目录运行，零写入 C:\prts-data；
 * - 覆盖 5 大高频工程场景（20 题）：中英混合路径/报错码、同槽状态更正、时间锚定、偏好延续、长会话后段与跨会话关联；
 * - 校验 bench/memory-zh-eng-frozen.json 的 contentSha256 防止基准漂移。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../src/memory/index.ts'

process.env.PRTS_EMBED = '0'

const frozen = JSON.parse(
  readFileSync(new URL('../bench/memory-zh-eng-frozen.json', import.meta.url), 'utf8'),
)
const actualSha = createHash('sha256').update(JSON.stringify(frozen.cases)).digest('hex')
assert.equal(actualSha, frozen.contentSha256, 'bench/memory-zh-eng-frozen.json contentSha256 mismatch')

const root = mkdtempSync(join(tmpdir(), 'prts-zh-eng-'))
const byCategory = new Map()
const failures = []
const t0 = performance.now()

try {
  for (const c of frozen.cases) {
    const dir = mkdtempSync(join(root, `${c.id}-`))
    const store = MemoryStore.open(join(dir, 'memory.sqlite'))
    let passed = false
    let detail = ''
    try {
      for (const turn of c.turns ?? []) {
        store.recordTurn({
          actor: 'owner',
          sessionId: turn.sessionId,
          turnIndex: turn.turnIndex,
          speaker: turn.speaker ?? 'user',
          text: turn.text,
          ...(turn.occurredAt ? { occurredAtMs: Date.parse(turn.occurredAt), occurredRaw: turn.occurredAt } : {}),
        })
      }
      for (const fact of c.facts ?? []) {
        store.assertFact({
          actor: fact.actor ?? 'model',
          subject: fact.subject,
          predicate: fact.predicate,
          object: fact.object,
          ...(fact.slot ? { slot: fact.slot } : {}),
          provenance: fact.provenance ?? 'inferred',
          confirmationBasis: fact.confirmationBasis ?? 'model-inferred',
          ...(fact.supersedeSlot ? { supersedeSameSlot: true } : {}),
          ...(fact.validFrom ? { validFromMs: Date.parse(fact.validFrom), validFromRaw: fact.validFrom } : {}),
          ...(fact.validTo ? { validToMs: Date.parse(fact.validTo), validToRaw: fact.validTo } : {}),
          ...(fact.confidence !== undefined ? { confidence: fact.confidence } : {}),
        })
      }

      const hits = store.search({
        text: c.query,
        limit: c.limit ?? 8,
        factQuota: c.factQuota ?? 3,
        worldStateQuota: c.worldStateQuota ?? 0,
        policyQuota: c.policyQuota ?? 0,
      })

      const joined = hits.map((h) => h.text).join('\n')
      const missing = (c.expectContains ?? []).filter((needle) => !joined.includes(needle))
      const forbidden = (c.expectNotTop1 ?? []).filter((needle) => (hits[0]?.text ?? '').includes(needle))
      if (missing.length === 0 && forbidden.length === 0) {
        passed = true
      } else {
        detail = [
          missing.length ? `missing=${JSON.stringify(missing)}` : '',
          forbidden.length ? `forbiddenTop1=${JSON.stringify(forbidden)}` : '',
        ].filter(Boolean).join('; ')
      }
    } catch (err) {
      detail = err instanceof Error ? err.message : String(err)
    } finally {
      store.close()
    }

    const stat = byCategory.get(c.category) ?? { pass: 0, total: 0 }
    stat.total += 1
    if (passed) stat.pass += 1
    else failures.push({ id: c.id, category: c.category, detail })
    byCategory.set(c.category, stat)
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

const total = frozen.cases.length
const passedCount = total - failures.length
const elapsedMs = Math.round(performance.now() - t0)

console.log(`verify-memory-zh-eng (PRTS_EMBED=0): ${passedCount}/${total} PASS (${elapsedMs}ms)`)
for (const [cat, stat] of byCategory.entries()) {
  console.log(`  - ${cat}: ${stat.pass}/${stat.total}`)
}
if (failures.length > 0) {
  console.error('Failures:')
  for (const f of failures) {
    console.error(`  [${f.id}] (${f.category}) ${f.detail}`)
  }
  process.exit(1)
}
