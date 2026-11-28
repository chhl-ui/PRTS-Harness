/**
 * 加密增量灾备快照与一键完整复活演练（ADR-17 / P3-d）：
 *
 * - **AES-256-GCM + scrypt**：零外部依赖加密封装；口令错误或密文任意字节篡改
 *   在 `decipher.final()` 立刻 fail-closed 报错；
 * - **VACUUM INTO 一致快照**：热备不丢 WAL 未合并页，先验证全部事件链完整性再加密入档；
 * - **真正增量去重**：与 `baseSnapshotId` 逐库对比 `sha256`，未变化库复用基线加密块
 *   （记 `reusedFrom`），避免多日全量重复落盘；
 * - **`runDisasterRecoveryDrill`**：自动化执行「加密备份 → 全新隔离目录还原 → 逐库核对行数
 *   与全部哈希链 → 核验 RTO」。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
} from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AuditLog } from '../audit/index.ts'
import { EmotionStore } from '../emotion/index.ts'
import { Ledger } from '../ledger/index.ts'
import { MemoryStore } from '../memory/index.ts'
import { PersonaStore } from '../persona/index.ts'
import { MetaAssetGraph, SkillStore } from '../skills/index.ts'

const MAGIC = Buffer.from('PRTSBK01', 'ascii')
const SALT_LEN = 16
const IV_LEN = 12
const TAG_LEN = 16
const BACKUP_FORMAT = 1

export const ALL_BACKUP_DBS: readonly string[] = [
  'memory.sqlite',
  'core.sqlite',
  'persona.sqlite',
  'skills.sqlite',
  'emotion.sqlite',
  'kb.sqlite',
  'proactive.sqlite',
  'reminders.sqlite',
  'cost.sqlite',
  'meta-assets.sqlite',
  'exploration.sqlite',
  'episodes.sqlite',
]

const TABLE_GROUPS: Record<string, readonly string[]> = {
  'memory.sqlite': [
    'mem_turns',
    'mem_facts',
    'mem_intents',
    'mem_profiles',
    'mem_summaries',
    'mem_vectors',
    'mem_policy_rules',
    'mem_timeline_events',
    'mem_world_states',
  ],
  'core.sqlite': ['ledger_events', 'audit_events', 'tasks', 'evidence'],
  'persona.sqlite': ['persona_presets', 'persona_events', 'persona_active'],
  'skills.sqlite': ['skill_events', 'skills'],
  'emotion.sqlite': ['emotion_events', 'emotion_state'],
  'meta-assets.sqlite': ['meta_asset_events', 'meta_assets'],
  'episodes.sqlite': ['episodes'],
  'exploration.sqlite': [
    'bg_jobs',
    'exploration_runs',
    'exploration_branches',
    'blackboard_entries',
    'exploration_episode_links',
  ],
}

export interface BackupFileEntry {
  dbName: string
  encFile: string
  sha256: string
  bytes: number
  reusedFrom?: string
}

export interface BackupChainStatus {
  ok: boolean
  brokenAtSeq?: number
}

export interface BackupManifest {
  format: number
  snapshotId: string
  baseSnapshotId?: string
  createdAtMs: number
  files: Record<string, BackupFileEntry>
  counts: Record<string, number>
  chains: Record<string, BackupChainStatus>
}

export interface BackupCreateResult {
  snapshotId: string
  snapshotDir: string
  manifest: BackupManifest
  writtenFiles: string[]
  reusedFiles: string[]
}

export interface BackupRestoreResult {
  snapshotId: string
  targetDataRoot: string
  restoredFiles: string[]
  counts: Record<string, number>
  chains: Record<string, BackupChainStatus>
}

export interface DisasterRecoveryDrillResult {
  ok: boolean
  snapshotId: string
  elapsedMs: number
  rtoLimitMs: number
  withinRto: boolean
  restoredFiles: string[]
  counts: Record<string, number>
  chains: Record<string, BackupChainStatus>
}

function sha256Bytes(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex')
}

function requirePassphrase(passphrase: string): string {
  if (typeof passphrase !== 'string' || passphrase.length < 4) {
    throw new Error('backup: 加密口令长度至少 4 个字符')
  }
  return passphrase
}

export function encryptBytes(plain: Uint8Array, passphrase: string): Buffer {
  const pass = requirePassphrase(passphrase)
  const salt = randomBytes(SALT_LEN)
  const iv = randomBytes(IV_LEN)
  const key = scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1 })
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(plain), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([MAGIC, salt, iv, tag, enc])
}

export function decryptBytes(blob: Uint8Array, passphrase: string): Buffer {
  const pass = requirePassphrase(passphrase)
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob)
  const headerLen = MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN
  if (buf.length < headerLen) {
    throw new Error('backup: 密文帧长度非法')
  }
  if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('backup: 密文魔数不匹配（非 PRTSBK01 格式）')
  }
  let pos = MAGIC.length
  const salt = buf.subarray(pos, pos + SALT_LEN); pos += SALT_LEN
  const iv = buf.subarray(pos, pos + IV_LEN); pos += IV_LEN
  const tag = buf.subarray(pos, pos + TAG_LEN); pos += TAG_LEN
  const ciphertext = buf.subarray(pos)

  const key = scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1 })
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

function vacuumInto(srcPath: string, destPath: string): void {
  const db = new DatabaseSync(srcPath)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`)
  } finally {
    db.close()
  }
}

function countIn(dbPath: string, table: string): number {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 5000')
    return (db.prepare(`SELECT COUNT(*) c FROM ${table}`).get() as { c: number }).c
  } catch {
    return -1
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

function verifyChainForDb(dbName: string, dbPath: string): BackupChainStatus | undefined {
  if (dbName === 'memory.sqlite') {
    const m = MemoryStore.open(dbPath)
    try {
      const v = m.verifyChain()
      return v.ok ? { ok: true } : { ok: false, brokenAtSeq: v.brokenAtSeq }
    } finally { m.close() }
  }
  if (dbName === 'core.sqlite') {
    if (countIn(dbPath, 'ledger_events') >= 0) {
      const ledger = Ledger.open(dbPath, { readOnly: true })
      try {
        const v = ledger.verifyChain()
        if (!v.ok) return { ok: false, brokenAtSeq: v.brokenAtSeq }
      } finally { ledger.close() }
    }
    if (countIn(dbPath, 'audit_events') >= 0) {
      const audit = AuditLog.open(dbPath, { readOnly: true })
      try {
        const v = audit.verifyChain()
        if (!v.ok) return { ok: false, brokenAtSeq: v.brokenAtSeq }
      } finally { audit.close() }
    }
    return { ok: true }
  }
  if (dbName === 'persona.sqlite') {
    const s = PersonaStore.open(dbPath)
    try {
      const v = s.verifyChain()
      return v.ok ? { ok: true } : { ok: false, brokenAtSeq: v.brokenAtSeq }
    } finally { s.close() }
  }
  if (dbName === 'skills.sqlite') {
    const s = SkillStore.open(dbPath)
    try {
      const v = s.verifyChain()
      return v.ok ? { ok: true } : { ok: false, brokenAtSeq: v.brokenAtSeq }
    } finally { s.close() }
  }
  if (dbName === 'emotion.sqlite') {
    const s = EmotionStore.open(dbPath)
    try {
      const v = s.verifyChain()
      return v.ok ? { ok: true } : { ok: false, brokenAtSeq: v.brokenAtSeq }
    } finally { s.close() }
  }
  if (dbName === 'meta-assets.sqlite') {
    const s = MetaAssetGraph.open(dbPath)
    try {
      const v = s.verifyChain()
      return v.ok ? { ok: true } : { ok: false, brokenAtSeq: v.brokenAtSeq }
    } finally { s.close() }
  }
  return undefined
}

export function createEncryptedBackup(input: {
  dataRoot: string
  backupRoot: string
  passphrase: string
  baseSnapshotId?: string
  snapshotId?: string
  nowMs?: number
}): BackupCreateResult {
  const dataRoot = resolve(input.dataRoot)
  const backupRoot = resolve(input.backupRoot)
  const passphrase = requirePassphrase(input.passphrase)
  const createdAtMs = input.nowMs ?? Date.now()
  const snapshotId = input.snapshotId ?? `snap-${createdAtMs}-${randomUUID().slice(0, 8)}`
  const snapshotDir = join(backupRoot, snapshotId)

  if (existsSync(snapshotDir)) {
    throw new Error(`backup: 快照目录已存在 ${snapshotDir}`)
  }

  let baseManifest: BackupManifest | undefined
  if (input.baseSnapshotId !== undefined) {
    const basePath = join(backupRoot, input.baseSnapshotId, 'backup.manifest.json')
    if (!existsSync(basePath)) {
      throw new Error(`backup: 基线快照不存在 ${basePath}`)
    }
    baseManifest = JSON.parse(readFileSync(basePath, 'utf8')) as BackupManifest
  }

  mkdirSync(backupRoot, { recursive: true })
  const stageDir = mkdtempSync(join(backupRoot, '.stage-'))
  const files: Record<string, BackupFileEntry> = {}
  const counts: Record<string, number> = {}
  const chains: Record<string, BackupChainStatus> = {}
  const writtenFiles: string[] = []
  const reusedFiles: string[] = []

  try {
    mkdirSync(snapshotDir, { recursive: true })
    let foundAny = false

    for (const dbName of ALL_BACKUP_DBS) {
      const srcPath = join(dataRoot, dbName)
      if (!existsSync(srcPath)) continue
      foundAny = true

      const cleanCopy = join(stageDir, dbName)
      vacuumInto(srcPath, cleanCopy)

      const chain = verifyChainForDb(dbName, cleanCopy)
      if (chain !== undefined) {
        chains[dbName] = chain
        if (!chain.ok) {
          throw new Error(`backup: 拒绝打包已断裂的事件链 ${dbName} (seq=${String(chain.brokenAtSeq)})`)
        }
      }

      const tables = TABLE_GROUPS[dbName] ?? []
      for (const t of tables) counts[t] = countIn(cleanCopy, t)

      const rawBytes = readFileSync(cleanCopy)
      const sha256 = sha256Bytes(rawBytes)
      const encFile = `${dbName}.enc`

      const baseEntry = baseManifest?.files[dbName]
      const originSnap = baseEntry?.reusedFrom ?? input.baseSnapshotId
      const baseEncExists = originSnap !== undefined
        && baseEntry?.sha256 === sha256
        && existsSync(join(backupRoot, originSnap, baseEntry.encFile))

      if (baseEncExists && originSnap !== undefined && baseEntry !== undefined) {
        files[dbName] = {
          dbName,
          encFile: baseEntry.encFile,
          sha256,
          bytes: rawBytes.length,
          reusedFrom: originSnap,
        }
        reusedFiles.push(dbName)
      } else {
        const encrypted = encryptBytes(rawBytes, passphrase)
        const destEnc = join(snapshotDir, encFile)
        const tmpEnc = `${destEnc}.tmp`
        writeFileSync(tmpEnc, encrypted)
        renameSync(tmpEnc, destEnc)
        files[dbName] = {
          dbName,
          encFile,
          sha256,
          bytes: rawBytes.length,
        }
        writtenFiles.push(dbName)
      }
    }

    if (!foundAny) {
      throw new Error(`backup: ${dataRoot} 下未找到任何可备份数据库`)
    }

    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      snapshotId,
      ...(input.baseSnapshotId === undefined ? {} : { baseSnapshotId: input.baseSnapshotId }),
      createdAtMs,
      files,
      counts,
      chains,
    }
    const manifestPath = join(snapshotDir, 'backup.manifest.json')
    const tmpManifest = `${manifestPath}.tmp`
    writeFileSync(tmpManifest, JSON.stringify(manifest, null, 2), 'utf8')
    renameSync(tmpManifest, manifestPath)

    return { snapshotId, snapshotDir, manifest, writtenFiles, reusedFiles }
  } catch (error) {
    rmSync(snapshotDir, { recursive: true, force: true })
    throw error
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

export function restoreEncryptedBackup(input: {
  backupRoot: string
  snapshotId: string
  targetDataRoot: string
  passphrase: string
  force?: boolean
}): BackupRestoreResult {
  const backupRoot = resolve(input.backupRoot)
  const targetDataRoot = resolve(input.targetDataRoot)
  const passphrase = requirePassphrase(input.passphrase)

  const manifestPath = join(backupRoot, input.snapshotId, 'backup.manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`backup: 快照 manifest 不存在 ${manifestPath}`)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest
  if (manifest.format !== BACKUP_FORMAT) {
    throw new Error(`backup: 不兼容的备份格式 ${String(manifest.format)}`)
  }

  if (existsSync(targetDataRoot) && readdirSync(targetDataRoot).length > 0 && input.force !== true) {
    throw new Error(`backup: 目标目录非空 ${targetDataRoot}（传 force=true 允许覆盖）`)
  }
  mkdirSync(targetDataRoot, { recursive: true })

  // 先全部解密并核对哈希到 staging 目录，避免坏密文/错口令污染 targetDataRoot。
  const stageDir = mkdtempSync(join(targetDataRoot, '.restore-stage-'))
  const restoredFiles: string[] = []
  const counts: Record<string, number> = {}
  const chains: Record<string, BackupChainStatus> = {}

  try {
    for (const [dbName, entry] of Object.entries(manifest.files)) {
      const sourceSnapshot = entry.reusedFrom ?? manifest.snapshotId
      const encPath = join(backupRoot, sourceSnapshot, entry.encFile)
      if (!existsSync(encPath)) {
        throw new Error(`backup: 缺少密文块 ${encPath}`)
      }
      const plain = decryptBytes(readFileSync(encPath), passphrase)
      const actualSha = sha256Bytes(plain)
      if (actualSha !== entry.sha256 || plain.length !== entry.bytes) {
        throw new Error(`backup: 还原核验失败 ${dbName}（sha256 或字节数不匹配）`)
      }
      writeFileSync(join(stageDir, dbName), plain)
    }

    for (const dbName of Object.keys(manifest.files)) {
      const staged = join(stageDir, dbName)
      const dest = join(targetDataRoot, dbName)
      renameSync(staged, dest)
      restoredFiles.push(dbName)

      const tables = TABLE_GROUPS[dbName] ?? []
      for (const t of tables) {
        const got = countIn(dest, t)
        counts[t] = got
        const want = manifest.counts[t]
        if (want !== undefined && want >= 0 && got !== want) {
          throw new Error(`backup: 还原行数核对失败 ${t}（期望 ${want}，实际 ${got}）`)
        }
      }

      const chain = verifyChainForDb(dbName, dest)
      if (chain !== undefined) {
        chains[dbName] = chain
        if (!chain.ok) {
          throw new Error(`backup: 还原后链校验失败 ${dbName} (seq=${String(chain.brokenAtSeq)})`)
        }
      }
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }

  return {
    snapshotId: manifest.snapshotId,
    targetDataRoot,
    restoredFiles,
    counts,
    chains,
  }
}

export function runDisasterRecoveryDrill(input: {
  dataRoot: string
  workDir: string
  passphrase: string
  rtoLimitMs?: number
}): DisasterRecoveryDrillResult {
  const startMs = Date.now()
  const rtoLimitMs = input.rtoLimitMs ?? 600_000
  const workDir = resolve(input.workDir)
  mkdirSync(workDir, { recursive: true })
  const backupRoot = join(workDir, 'backup-vault')
  const restoreRoot = join(workDir, `restore-${startMs}-${randomUUID().slice(0, 6)}`)

  const created = createEncryptedBackup({
    dataRoot: input.dataRoot,
    backupRoot,
    passphrase: input.passphrase,
  })
  const restored = restoreEncryptedBackup({
    backupRoot,
    snapshotId: created.snapshotId,
    targetDataRoot: restoreRoot,
    passphrase: input.passphrase,
  })

  const elapsedMs = Math.max(0, Date.now() - startMs)
  const chainsOk = Object.values(restored.chains).every((c) => c.ok)
  const withinRto = elapsedMs <= rtoLimitMs

  return {
    ok: chainsOk && withinRto,
    snapshotId: created.snapshotId,
    elapsedMs,
    rtoLimitMs,
    withinRto,
    restoredFiles: restored.restoredFiles,
    counts: restored.counts,
    chains: restored.chains,
  }
}
