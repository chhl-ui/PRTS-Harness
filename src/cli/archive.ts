/**
 * V1-12 导出/导入（归档）。
 *
 * 验收原文：「导出后导入全新安装，记忆、人格设定和任务历史逐项核对一致。」
 *
 * 三个设计决定：
 *
 * 1. **`VACUUM INTO` 而不是复制文件**。SQLite 在 WAL 模式下，`-wal` 里可能还有未合并
 *    的页，直接 `copyFile` 会得到一个落后于真实状态的库——症状是「导入后少了几条最近的
 *    记忆」，而且不报错。`VACUUM INTO` 由 SQLite 自己保证副本一致。
 * 2. **sha256 钉住内容**。manifest 里记每个库副本的哈希，导入前逐个核对；
 *    归档在传输/存放期间被动过（哪怕是尾部追加一个字节）就拒绝，不拿坏数据覆盖真实记忆。
 * 3. **拒绝覆盖**。导出到非空目录、导入到已有库的位置，默认都拒绝——
 *    这两个方向都不可逆，宁可让调用方显式清场。
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AuditLog } from '../audit/index.ts'
import { EmotionStore } from '../emotion/index.ts'
import { Ledger } from '../ledger/index.ts'
import { MemoryStore } from '../memory/index.ts'
import { PersonaStore } from '../persona/index.ts'
import { MetaAssetGraph, SkillStore } from '../skills/index.ts'

/** 归档格式版本。将来改结构时靠它拒绝旧归档，而不是让它在半懂不懂的状态下导进来。 */
const ARCHIVE_FORMAT = 1

/** 需要核对条数的表。缺表时不报错（不同版本装的库表不完全一样），记为 -1。 */
const MEMORY_TABLES = [
  'mem_turns',
  'mem_facts',
  'mem_intents',
  'mem_profiles',
  'mem_summaries',
  'mem_vectors',
  'mem_policy_rules',
  'mem_timeline_events',
  'mem_world_states',
]
const CORE_TABLES = ['ledger_events', 'audit_events', 'tasks', 'evidence']
/**
 * 人格库的表。为什么必须进归档：运行时的人格前缀取的是
 * `PersonaStore.renderPrefix()`（`src/runtime/start.ts` 用它覆盖 DSH 的
 * personaPrefix），不是 profile 里的 `cordis.patch.yml`——后者只是快照。
 * 不搬这个库，博士一旦定义过预设，「导出→全新安装」就会丢人格，
 * 而归档自己的核对完全看不出来（它只核对它搬了的东西）。
 */
const PERSONA_TABLES = ['persona_presets', 'persona_events', 'persona_active']
const SKILLS_TABLES = ['skill_events', 'skills']
/** T2-a 外部文献库：无哈希链，导出按一致性副本 + sha，导入只核对条数。 */
const KB_TABLES = ['kb_documents', 'kb_chunks']
const EMOTION_TABLES = ['emotion_events', 'emotion_state']
const META_ASSETS_TABLES = ['meta_asset_events', 'meta_assets']
/** RSI 黑匣子（无链）：导出按一致性副本 + sha，导入只核对条数。 */
const EPISODES_TABLES = ['episodes']
const EXPLORATION_TABLES = [
  'bg_jobs',
  'exploration_runs',
  'exploration_branches',
  'blackboard_entries',
  'exploration_episode_links',
]

/**
 * 人格设定的快照。
 *
 * 为什么是整份 profile 文件而不是只抽 persona.prefix：人设嵌在 DSH profile 的
 * `agent-preset` 插件配置里（一段多行 YAML 块），抽出来需要 YAML 解析 + 回写，
 * 而回写一旦格式漂移就会让人设失效。整份复制 + 哈希比对，把「有没有变」变成可判定的，
 * 再由人决定要不要采用。
 */
export interface PersonaSnapshot {
  /** 归档内的相对路径，固定为 `persona/cordis.patch.yml`。 */
  file: string
  sha256: string
  bytes: number
  /** 导出时的来源路径，导入时作为默认落点。 */
  sourcePath: string
}

export interface ChainStatus {
  ok: boolean
  brokenAtSeq?: number
}

export interface ArchiveManifest {
  format: number
  exportedAtMs: number
  counts: Record<string, number>
  sha256: Record<string, string>
  chain: {
    memory: ChainStatus
    core: ChainStatus
    persona?: ChainStatus
    skills?: ChainStatus
    emotion?: ChainStatus
    metaAssets?: ChainStatus
  }
  persona: PersonaSnapshot | null
}

export interface ExportResult {
  outDir: string
  counts: Record<string, number>
  sha256: Record<string, string>
  persona: PersonaSnapshot | null
}

export interface ImportResult {
  dataRoot: string
  counts: Record<string, number>
  persona: { written: boolean; path: string } | null
}

const sha256File = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex')

const countIn = (dbPath: string, table: string): number => {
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

/**
 * 用 SQLite 自己的 `VACUUM INTO` 生成一致副本。
 * 源库必须以读写方式打开——只读连接上 VACUUM 会被拒绝。
 */
const vacuumInto = (srcPath: string, destPath: string): void => {
  const db = new DatabaseSync(srcPath)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    // 路径里的单引号要翻倍转义，否则 Windows 用户名带引号时会语法错误。
    db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`)
  } finally { db.close() }
}

const isDirEmpty = (p: string): boolean => !existsSync(p) || readdirSync(p).length === 0

function verifyCoreChain(dbPath: string): ChainStatus {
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

function verifySingleChain(
  dbPath: string,
  openStore: (p: string) => { verifyChain(): { ok: boolean; brokenAtSeq?: number }; close(): void },
): ChainStatus {
  const store = openStore(dbPath)
  try {
    const v = store.verifyChain()
    return v.ok ? { ok: true } : { ok: false, brokenAtSeq: v.brokenAtSeq }
  } finally { store.close() }
}

function exportChainedStore(
  srcPath: string,
  destPath: string,
  key: string,
  tables: readonly string[],
  openStore: (p: string) => { verifyChain(): { ok: boolean; brokenAtSeq?: number }; close(): void },
  counts: Record<string, number>,
  sha256: Record<string, string>,
): ChainStatus {
  vacuumInto(srcPath, destPath)
  for (const t of tables) counts[t] = countIn(destPath, t)
  // 链状态必须一起入档：导出时链就断了的话，导进去的是一份「投影可信、历史不可信」的数据。
  const chain = verifySingleChain(destPath, openStore)
  // 哈希必须取**最终**状态：上面的 open 是可写连接，SQLite 会在这时把 WAL
  // checkpoint 回主库，早算一步就会得到一个和落地文件对不上的哈希
  // （症状是导出自检通过、导入时 sha 校验失败）。
  sha256[key] = sha256File(destPath)
  return chain
}

function verifyImportedStore(
  destPath: string,
  tables: readonly string[],
  expectedCounts: Record<string, number>,
  outCounts: Record<string, number>,
  verify: (p: string) => ChainStatus,
  brokenPrefix: string,
): void {
  if (!existsSync(destPath)) return
  for (const t of tables) {
    const got = countIn(destPath, t)
    outCounts[t] = got
    const want = expectedCounts[t]
    // `-1` = 导出时源库里没有这张表（旧版本装的库）。这种情况跳过核对：
    // 新库会把表建出来、计数为 0，与 -1 比会把一次正常迁移判成失败。
    if (want !== undefined && want >= 0 && want !== got) {
      throw new Error(`导入后核对失败：${t} 期望 ${want} 条，实际 ${got} 条`)
    }
  }
  const v = verify(destPath)
  if (!v.ok) {
    throw new Error(`${brokenPrefix}第 ${String(v.brokenAtSeq)} 条断裂`)
  }
}

export function exportArchive(input: {
  dataRoot: string
  outDir: string
  force?: boolean
  /** 人格设定来源（DSH profile 的 cordis.patch.yml）。不传或文件不存在则不导出人格。 */
  personaPath?: string
}): ExportResult {
  const memorySrc = join(input.dataRoot, 'memory.sqlite')
  const coreSrc = join(input.dataRoot, 'core.sqlite')
  if (!existsSync(memorySrc) && !existsSync(coreSrc)) {
    throw new Error(`导出失败：${input.dataRoot} 下既没有 memory.sqlite 也没有 core.sqlite`)
  }
  if (!isDirEmpty(input.outDir)) {
    if (input.force !== true) {
      throw new Error(`导出失败：目标目录已存在且非空 ${input.outDir}（用 --force 覆盖其中的同名文件）`)
    }
  } else {
    mkdirSync(input.outDir, { recursive: true })
  }

  const counts: Record<string, number> = {}
  const sha256: Record<string, string> = {}
  let memoryChain: ChainStatus = { ok: true }
  let coreChain: ChainStatus = { ok: true }
  let personaChain: ChainStatus | undefined
  let skillsChain: ChainStatus | undefined
  let emotionChain: ChainStatus | undefined
  let metaAssetsChain: ChainStatus | undefined

  if (existsSync(memorySrc)) {
    memoryChain = exportChainedStore(
      memorySrc, join(input.outDir, 'memory.sqlite'), 'memory.sqlite',
      MEMORY_TABLES, (p) => MemoryStore.open(p), counts, sha256,
    )
  }

  if (existsSync(coreSrc)) {
    const dest = join(input.outDir, 'core.sqlite')
    vacuumInto(coreSrc, dest)
    coreChain = verifyCoreChain(dest)
    sha256['core.sqlite'] = sha256File(dest)
    for (const t of CORE_TABLES) counts[t] = countIn(dest, t)
  }

  const personaDbSrc = join(input.dataRoot, 'persona.sqlite')
  if (existsSync(personaDbSrc)) {
    personaChain = exportChainedStore(
      personaDbSrc, join(input.outDir, 'persona.sqlite'), 'persona.sqlite',
      PERSONA_TABLES, (p) => PersonaStore.open(p), counts, sha256,
    )
  }

  const skillsDbSrc = join(input.dataRoot, 'skills.sqlite')
  if (existsSync(skillsDbSrc)) {
    skillsChain = exportChainedStore(
      skillsDbSrc, join(input.outDir, 'skills.sqlite'), 'skills.sqlite',
      SKILLS_TABLES, (p) => SkillStore.open(p), counts, sha256,
    )
  }

  const emotionDbSrc = join(input.dataRoot, 'emotion.sqlite')
  if (existsSync(emotionDbSrc)) {
    emotionChain = exportChainedStore(
      emotionDbSrc, join(input.outDir, 'emotion.sqlite'), 'emotion.sqlite',
      EMOTION_TABLES, (p) => EmotionStore.open(p), counts, sha256,
    )
  }

  const metaAssetsDbSrc = join(input.dataRoot, 'meta-assets.sqlite')
  if (existsSync(metaAssetsDbSrc)) {
    metaAssetsChain = exportChainedStore(
      metaAssetsDbSrc, join(input.outDir, 'meta-assets.sqlite'), 'meta-assets.sqlite',
      META_ASSETS_TABLES, (p) => MetaAssetGraph.open(p), counts, sha256,
    )
  }

  // T2-a 外部文献库：静态文献不是事实账本、没有哈希链，所以不参与 chain 校验；
  // 但它是「博士的资料」而不是缓存——同样要能导走。用 VACUUM INTO 出一致副本 + sha256。
  const kbDbSrc = join(input.dataRoot, 'kb.sqlite')
  if (existsSync(kbDbSrc)) {
    const dest = join(input.outDir, 'kb.sqlite')
    vacuumInto(kbDbSrc, dest)
    sha256['kb.sqlite'] = sha256File(dest)
    for (const t of KB_TABLES) counts[t] = countIn(dest, t)
  }

  const explorationDbSrc = join(input.dataRoot, 'exploration.sqlite')
  if (existsSync(explorationDbSrc)) {
    const dest = join(input.outDir, 'exploration.sqlite')
    vacuumInto(explorationDbSrc, dest)
    sha256['exploration.sqlite'] = sha256File(dest)
    for (const t of EXPLORATION_TABLES) counts[t] = countIn(dest, t)
  }

  const episodesDbSrc = join(input.dataRoot, 'episodes.sqlite')
  if (existsSync(episodesDbSrc)) {
    const dest = join(input.outDir, 'episodes.sqlite')
    vacuumInto(episodesDbSrc, dest)
    sha256['episodes.sqlite'] = sha256File(dest)
    for (const t of EPISODES_TABLES) counts[t] = countIn(dest, t)
  }

  // 人格快照：整份 profile 文件复制进归档。人设嵌在其中的 agent-preset.persona 里，
  // 单独抽出来需要 YAML 解析 + 回写，格式一漂移人设就失效；整份存 + 哈希比对更稳。
  let persona: PersonaSnapshot | null = null
  if (input.personaPath !== undefined && existsSync(input.personaPath)) {
    const destDir = join(input.outDir, 'persona')
    mkdirSync(destDir, { recursive: true })
    const dest = join(destDir, 'cordis.patch.yml')
    copyFileSync(input.personaPath, dest)
    persona = {
      file: 'persona/cordis.patch.yml',
      sha256: sha256File(dest),
      bytes: readFileSync(dest).length,
      sourcePath: input.personaPath,
    }
  }

  const manifest: ArchiveManifest = {
    format: ARCHIVE_FORMAT,
    exportedAtMs: Date.now(),
    counts,
    sha256,
    chain: {
      memory: memoryChain,
      core: coreChain,
      ...(personaChain === undefined ? {} : { persona: personaChain }),
      ...(skillsChain === undefined ? {} : { skills: skillsChain }),
      ...(emotionChain === undefined ? {} : { emotion: emotionChain }),
      ...(metaAssetsChain === undefined ? {} : { metaAssets: metaAssetsChain }),
    },
    persona,
  }
  writeFileSync(join(input.outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  return { outDir: input.outDir, counts, sha256, persona }
}

export function importArchive(input: {
  archiveDir: string
  dataRoot: string
  force?: boolean
  /** 人格落点；不传则用 manifest 记录的 sourcePath。 */
  personaPath?: string
  /** 目标人格已存在且内容不同时，是否允许覆盖。默认拒绝。 */
  forcePersona?: boolean
}): ImportResult {
  const manifestPath = join(input.archiveDir, 'manifest.json')
  if (!existsSync(manifestPath)) throw new Error(`导入失败：${manifestPath} 不存在`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ArchiveManifest
  if (manifest.format !== ARCHIVE_FORMAT) {
    throw new Error(`导入失败：归档格式 ${String(manifest.format)} 与本版 ${ARCHIVE_FORMAT} 不兼容`)
  }

  // 先核对再落地：哈希不符时一个字节都不写，避免留下半份归档。
  for (const [name, expect] of Object.entries(manifest.sha256)) {
    const p = join(input.archiveDir, name)
    if (!existsSync(p)) throw new Error(`导入失败：归档缺少 ${name}`)
    const actual = sha256File(p)
    if (actual !== expect) {
      throw new Error(`导入失败：${name} 的 sha256 校验不通过（归档已损坏或被改动）`)
    }
  }

  // 目标库已存在就拒绝——覆盖真实记忆不可逆。
  for (const name of Object.keys(manifest.sha256)) {
    const dest = join(input.dataRoot, name)
    if (existsSync(dest) && input.force !== true) {
      throw new Error(`导入失败：${dest} 已存在（用 --force 覆盖，或换一个空的 dataRoot）`)
    }
  }

  mkdirSync(input.dataRoot, { recursive: true })
  for (const name of Object.keys(manifest.sha256)) {
    copyFileSync(join(input.archiveDir, name), join(input.dataRoot, name))
  }

  // 导入后逐项核对：条数对不上就是失败，不返回「大概成功」。
  const counts: Record<string, number> = {}
  verifyImportedStore(
    join(input.dataRoot, 'memory.sqlite'), MEMORY_TABLES, manifest.counts, counts,
    (p) => verifySingleChain(p, (x) => MemoryStore.open(x)), '导入后核对失败：事件链在',
  )
  verifyImportedStore(
    join(input.dataRoot, 'core.sqlite'), CORE_TABLES, manifest.counts, counts,
    verifyCoreChain, '导入后核对失败：core.sqlite 事件链在',
  )
  verifyImportedStore(
    join(input.dataRoot, 'persona.sqlite'), PERSONA_TABLES, manifest.counts, counts,
    (p) => verifySingleChain(p, (x) => PersonaStore.open(x)), '导入后核对失败：persona.sqlite 事件链在',
  )
  verifyImportedStore(
    join(input.dataRoot, 'skills.sqlite'), SKILLS_TABLES, manifest.counts, counts,
    (p) => verifySingleChain(p, (x) => SkillStore.open(x)), '导入后核对失败：skills.sqlite 事件链在',
  )
  verifyImportedStore(
    join(input.dataRoot, 'emotion.sqlite'), EMOTION_TABLES, manifest.counts, counts,
    (p) => verifySingleChain(p, (x) => EmotionStore.open(x)), '导入后核对失败：emotion.sqlite 事件链在',
  )
  verifyImportedStore(
    join(input.dataRoot, 'meta-assets.sqlite'), META_ASSETS_TABLES, manifest.counts, counts,
    (p) => verifySingleChain(p, (x) => MetaAssetGraph.open(x)), '导入后核对失败：meta-assets.sqlite 事件链在',
  )
  // KB / Exploration 无链：sha 已在落地前逐文件核对，这里只核对条数（文件不存在则跳过）。
  verifyImportedStore(
    join(input.dataRoot, 'kb.sqlite'), KB_TABLES, manifest.counts, counts,
    () => ({ ok: true }), '',
  )
  verifyImportedStore(
    join(input.dataRoot, 'exploration.sqlite'), EXPLORATION_TABLES, manifest.counts, counts,
    () => ({ ok: true }), '',
  )

  verifyImportedStore(
    join(input.dataRoot, 'episodes.sqlite'), EPISODES_TABLES, manifest.counts, counts,
    () => ({ ok: true }), '',
  )

  // 人格：全新安装（目标不存在）才写；已存在且内容不同则拒绝，除非显式 forcePersona。
  // 这里刻意不做「合并」——YAML 合并的语义复杂，改错了人设会静默变形。
  let personaResult: { written: boolean; path: string } | null = null
  const snap = manifest.persona
  if (snap !== null) {
    const src = join(input.archiveDir, snap.file)
    if (!existsSync(src)) throw new Error(`导入失败：归档缺少人格文件 ${snap.file}`)
    if (sha256File(src) !== snap.sha256) {
      throw new Error('导入失败：人格文件的 sha256 校验不通过（归档已损坏或被改动）')
    }
    const target = input.personaPath ?? snap.sourcePath
    if (existsSync(target)) {
      if (sha256File(target) === snap.sha256) {
        personaResult = { written: false, path: target }
      } else if (input.forcePersona === true) {
        copyFileSync(src, target)
        personaResult = { written: true, path: target }
      } else {
        throw new Error(`导入失败：人格文件已存在且内容不同 ${target}（用 --force-persona 覆盖）`)
      }
    } else {
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(src, target)
      personaResult = { written: true, path: target }
    }
  }

  return { dataRoot: input.dataRoot, counts, persona: personaResult }
}
