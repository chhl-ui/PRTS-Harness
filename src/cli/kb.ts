/**
 * `prts kb`：所有者通道的外部文献库维护命令（导入 / 列表 / 检索）。
 *
 * 分工：
 * - 导入是**所有者动作**，只在 CLI；模型面只有 `prts_kb_search` / `prts_kb_read_chunk` 两个只读工具。
 * - 默认把导入材料标成 `external`（命中即给会话打外部污点）。明确信任的本地手册可传 `--trust local|owner`。
 * - `.md` / `.txt` 零依赖；PDF 走 `--pdf` + 本机 python + pypdf（只在导入时用，运行时不依赖 python）。
 *
 * 库路径优先级：`--db` > `PRTS_KB_DB` > `<PRTS_DATA_ROOT>/kb.sqlite`。
 *
 * 用法：
 *   prts kb ingest <目录或文件> [--db 路径] [--trust external|local|owner] [--tags a,b] [--prune] [--pdf]
 *   prts kb list   [--db 路径]
 *   prts kb search <查询> [--db 路径] [--limit 8]
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { KbStore, type KbSourceTrust } from '../kb/index.ts'
import { extractPdfText } from '../kb/pdf.ts'

interface Flags {
  db?: string
  trust?: KbSourceTrust
  tags: string[]
  prune: boolean
  pdf: boolean
  limit: number
}

function parseTrust(value: unknown): KbSourceTrust {
  const v = String(value ?? '').trim()
  if (v === 'owner' || v === 'local' || v === 'external') return v
  throw new Error(`--trust 只能是 owner / local / external（收到 ${v || '空'}）`)
}

function splitTags(value: unknown): string[] {
  return String(value ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '')
}

function parseArgs(argv: string[]): { rest: string[]; flags: Flags } {
  const rest: string[] = []
  const flags: Flags = { tags: [], prune: false, pdf: false, limit: 8 }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!
    if (a === '--db') { flags.db = argv[++i]; continue }
    if (a.startsWith('--db=')) { flags.db = a.slice(5); continue }
    if (a === '--prune') { flags.prune = true; continue }
    if (a === '--pdf') { flags.pdf = true; continue }
    if (a === '--trust') { flags.trust = parseTrust(argv[++i]); continue }
    if (a.startsWith('--trust=')) { flags.trust = parseTrust(a.slice(8)); continue }
    if (a === '--tags') { flags.tags.push(...splitTags(argv[++i])); continue }
    if (a.startsWith('--tags=')) { flags.tags.push(...splitTags(a.slice(7))); continue }
    if (a === '--limit') { flags.limit = Number(argv[++i]); continue }
    if (a.startsWith('--limit=')) { flags.limit = Number(a.slice(8)); continue }
    rest.push(a)
  }
  return { rest, flags }
}

function resolveDbPath(explicit?: string): string {
  if (explicit !== undefined && explicit !== '') return resolve(explicit)
  const env = process.env.PRTS_KB_DB
  if (env !== undefined && env !== '') return resolve(env)
  const root = process.env.PRTS_DATA_ROOT
  if (root === undefined || root === '') {
    throw new Error('prts kb: 无法确定知识库路径——传 --db，或设置 PRTS_KB_DB / PRTS_DATA_ROOT')
  }
  return join(resolve(root), 'kb.sqlite')
}

function ingestCommand(rest: string[], flags: Flags): number {
  const target = rest[0]
  if (target === undefined || target === '') {
    console.error('用法：prts kb ingest <目录或文件> [--db 路径] [--trust external|local|owner] [--tags a,b] [--prune] [--pdf]')
    return 2
  }
  const root = resolve(target)
  if (!existsSync(root)) {
    console.error(`prts kb ingest: 路径不存在 ${root}`)
    return 2
  }
  const st = statSync(root)
  const dbPath = resolveDbPath(flags.db)
  const trust = flags.trust ?? 'external'

  if (st.isFile()) {
    const ext = extname(root).toLowerCase()
    const allowed = ['.md', '.txt', '.pdf']
    if (!allowed.includes(ext)) {
      console.error(`prts kb ingest: 不支持的文件类型 ${ext || '(无扩展名)'}（仅支持 .md / .txt / .pdf）`)
      return 2
    }
    const kb = KbStore.open(dbPath)
    try {
      const dirPosix = resolve(dirname(root)).replace(/\\/g, '/').replace(/\/+$/, '')
      const name = basename(root)
      const uri = `kb-dir://${dirPosix}/${name}`
      let content: string
      let pageStarts: number[] | undefined
      if (ext === '.pdf') {
        const pdf = extractPdfText(root)
        content = pdf.text
        pageStarts = pdf.pageStarts
      } else {
        content = readFileSync(root, 'utf8')
      }
      if (flags.prune) {
        console.log('提示：单文件导入模式不执行 --prune，不会清理同目录其他已入库文档。')
      }
      const out = kb.ingest({
        uri,
        title: name,
        content,
        ...(pageStarts === undefined ? {} : { pageStarts }),
        sourceTrust: trust,
        tags: flags.tags,
      })
      const statusLabel = out.status === 'inserted' ? '新增' : out.status === 'updated' ? '更新' : '未变'
      console.log(`导入完成（单文件 · ${statusLabel}，trust=${trust}）：${out.doc.chunkCount} 块 → ${dbPath}`)
      if (ext === '.pdf') console.log('PDF 文本层由本机 python + pypdf 提取（页号已写入分块）。')
      return 0
    } finally {
      kb.close()
    }
  }

  if (!st.isDirectory()) {
    console.error(`prts kb ingest: 不是文件或目录 ${root}`)
    return 2
  }

  const kb = KbStore.open(dbPath)
  try {
    const extensions = flags.pdf ? ['.md', '.txt', '.pdf'] : ['.md', '.txt']
    const result = kb.ingestDirectory(root, {
      extensions,
      sourceTrust: trust,
      tags: flags.tags,
      pruneMissing: flags.prune,
      ...(flags.pdf
        ? {
          readFile: (fullPath: string, relPosix: string) => {
            if (extname(relPosix).toLowerCase() === '.pdf') {
              const pdf = extractPdfText(fullPath)
              return { content: pdf.text, pageStarts: pdf.pageStarts }
            }
            return { content: readFileSync(fullPath, 'utf8') }
          },
        }
        : {}),
    })
    console.log(
      `导入完成（trust=${trust}）：新增 ${result.inserted}、更新 ${result.updated}、`
      + `未变 ${result.unchanged}、清理 ${result.removed} → ${dbPath}`,
    )
    if (flags.pdf) console.log('PDF 文本层由本机 python + pypdf 提取（页号已写入分块）。')
    return 0
  } finally {
    kb.close()
  }
}

function listCommand(flags: Flags): number {
  const dbPath = resolveDbPath(flags.db)
  if (!existsSync(dbPath)) {
    console.error(`prts kb list: 知识库不存在 ${dbPath}（先运行 prts kb ingest <目录>）`)
    return 2
  }
  const kb = KbStore.open(dbPath)
  try {
    const docs = kb.listDocuments()
    if (docs.length === 0) {
      console.log('知识库为空。用 prts kb ingest <目录> 导入。')
      return 0
    }
    for (const d of docs) {
      console.log(`${d.sourceTrust.padEnd(8)} ${String(d.chunkCount).padStart(5)} 块  ${d.uri}`)
    }
    console.log(`共 ${docs.length} 篇文档 → ${dbPath}`)
    return 0
  } finally {
    kb.close()
  }
}

function searchCommand(rest: string[], flags: Flags): number {
  const query = rest.join(' ').trim()
  if (query === '') {
    console.error('用法：prts kb search <查询> [--db 路径] [--limit 8]')
    return 2
  }
  const dbPath = resolveDbPath(flags.db)
  if (!existsSync(dbPath)) {
    console.error(`prts kb search: 知识库不存在 ${dbPath}`)
    return 2
  }
  const kb = KbStore.open(dbPath)
  try {
    const hits = kb.search({ query, limit: Number.isFinite(flags.limit) ? flags.limit : 8 })
    if (hits.length === 0) {
      console.log(`没有命中「${query}」。`)
      return 0
    }
    for (const h of hits) {
      const page = h.page === null ? '' : ` [p.${h.page}]`
      const head = h.heading === null ? '' : ` > ${h.heading}`
      console.log(`${h.citation}${page} [source_trust=${h.sourceTrust}] ${h.title}${head}`)
      console.log(`  ${h.snippet}`)
    }
    return 0
  } finally {
    kb.close()
  }
}

export function kbCommand(argv: string[]): number {
  const sub = argv[0]
  const { rest, flags } = parseArgs(argv.slice(1))
  if (sub === 'ingest') return ingestCommand(rest, flags)
  if (sub === 'list') return listCommand(flags)
  if (sub === 'search') return searchCommand(rest, flags)
  console.error('usage: prts kb <ingest <dir-or-file>|list|search <query>> [--db 路径] [--trust ...] [--tags a,b] [--prune] [--pdf]')
  return 2
}
