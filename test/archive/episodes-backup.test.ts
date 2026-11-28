/**
 * episodes.sqlite（RSI 黑匣子）纳入归档导出/导入与加密备份/恢复。
 * 回归：此前 12 个库里只有它被备份清单漏掉，迁机会静默丢轨迹。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createEncryptedBackup, restoreEncryptedBackup, ALL_BACKUP_DBS } from '../../src/archive/backup.ts'
import { exportArchive, importArchive } from '../../src/cli/archive.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { EpisodeStore } from '../../src/runtime/episode-recorder.ts'
import { makeTmp } from '../support/tmp.ts'

function seed(dataRoot: string): void {
  mkdirSync(dataRoot, { recursive: true })
  const memory = MemoryStore.open(join(dataRoot, 'memory.sqlite'))
  try {
    memory.recordTurn({ actor: 'system', sessionId: 's1', turnIndex: 0, speaker: 'user', text: '占位' })
  } finally { memory.close() }
  const ep = EpisodeStore.open(join(dataRoot, 'episodes.sqlite'))
  try {
    ep.record({
      sessionId: 's1', domain: 'research', structuralTags: ['t'], privacyTier: 'private',
      modelProfileId: 'local', outcomeVerdict: 'pass', failureSignatures: [], wallMs: 1,
      promptTokens: 1, completionTokens: 1, cacheReadTokens: 0, costUsd: 0, toolCalls: 0,
      toolErrors: 0, reworkCount: 0, injectedAssetIds: [], toolTraces: [], transcriptRef: 'x',
    })
  } finally { ep.close() }
}

test('EB0 ALL_BACKUP_DBS 含 episodes.sqlite', () => {
  assert.ok(ALL_BACKUP_DBS.includes('episodes.sqlite'))
})

test('EB1 exportArchive → importArchive 保留 episodes 条数', () => {
  const t = makeTmp('prts-ep-arch-')
  try {
    const src = join(t.dir, 'src')
    seed(src)
    const outDir = join(t.dir, 'out')
    const r = exportArchive({ dataRoot: src, outDir })
    assert.ok(existsSync(join(outDir, 'episodes.sqlite')))
    assert.match(r.sha256['episodes.sqlite'] ?? '', /^[0-9a-f]{64}$/)
    assert.equal(r.counts.episodes, 1)
    const imp = importArchive({ archiveDir: outDir, dataRoot: join(t.dir, 'dst') })
    assert.equal(imp.counts.episodes, 1)
  } finally { t.cleanup() }
})

test('EB2 createEncryptedBackup → restoreEncryptedBackup 保留 episodes 条数', () => {
  const t = makeTmp('prts-ep-bak-')
  try {
    const src = join(t.dir, 'src')
    seed(src)
    const created = createEncryptedBackup({ dataRoot: src, backupRoot: join(t.dir, 'vault'), passphrase: 'pass1234' })
    assert.ok(created.manifest.files['episodes.sqlite'])
    assert.equal(created.manifest.counts.episodes, 1)
    const restored = restoreEncryptedBackup({
      backupRoot: join(t.dir, 'vault'), snapshotId: created.snapshotId,
      targetDataRoot: join(t.dir, 'restore'), passphrase: 'pass1234',
    })
    assert.ok(restored.restoredFiles.includes('episodes.sqlite'))
    assert.equal(restored.counts.episodes, 1)
  } finally { t.cleanup() }
})
