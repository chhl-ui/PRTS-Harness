/**
 * 会话表（Wave 3 第一步）：把「进程内活会话」与「磁盘历史会话」合成一张表。
 *
 * 数据来源与边界（都已核实）：
 * - **live**：`AgentRegistry.list()` 只返回 live agents（`dsh-agent/lib/types/index.d.ts:353-357`
 *   注释「All live agents, in registration order」）；进程重启后它为空。
 * - **disk**：`<dataRoot>/dsh-home/sessions/<--cwd-->/<sessionId>/session.v4.jsonl`
 *   （`src/cli/chat.ts:56` 的根、`src/memory/session-purge.ts:66-67` 的目录约定）。
 *
 * 不读会话内容、不解析血缘——那属于装配层；这里只回答「有哪些会话、还在不在」。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

export interface SessionEntry {
  sessionId: string
  /** 进程内有活 agent。 */
  live: boolean
  /** 磁盘上有 session.v4.jsonl。 */
  onDisk: boolean
  /** 磁盘会话文件的 mtime（live 且无盘为 null）。 */
  lastModifiedMs: number | null
  /** `session.v4.jsonl` 的字节数（无盘为 0）。保留策略统计用。 */
  bytes: number
}

export interface SessionTableDeps {
  /** 只用到 `list()`——`ctx.get('agents')` 的公开面。缺省/无 list 表示没有 live 会话。 */
  agents?: { list?(): Array<{ session?: { id?: string } }> }
  /** `<dataRoot>/dsh-home/sessions` 的绝对路径。 */
  sessionsRoot: string
}

const SESSION_FILE = 'session.v4.jsonl'
const MAX_TRANSCRIPT_FILE_BYTES = 4 * 1024 * 1024

/**
 * 14 类系统注入 `user/message` ID 前缀（与全仓 `src/runtime/` 注入点严格对齐）。
 * 只读回放 `session.v4.jsonl` 时必须整集剔除，绝不把内部提示词裸露给用户。
 */
const INJECTED_MSG_PREFIXES: readonly string[] = [
  'tier1-',
  'recall-',
  'mem-',
  'owner-ui-',
  'intent-',
  'mood-',
  'skill-',
  'proactive-',
  'task-reminder-',
  'task-wb-',
  'loop-hint-',
  'meta-asset-',
  'ephemeral-tail-',
  'explore-board-',
]

export function isSyntheticSessionId(sessionId: string): boolean {
  return (
    sessionId.startsWith('subtask-')
    || sessionId.startsWith('prts-clock-')
    || sessionId.startsWith('probe-')
  )
}

export interface DiskTranscriptTurn {
  role: 'user' | 'assistant'
  text: string
  occurredAtMs: number | null
}

function findSessionJsonlPath(sessionsRoot: string, sessionId: string): string | null {
  if (sessionId === '' || sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('..')) {
    return null
  }
  if (!existsSync(sessionsRoot)) return null
  let workspaces: string[] = []
  try {
    workspaces = readdirSync(sessionsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
  } catch {
    return null
  }
  for (const ws of workspaces) {
    const candidate = join(sessionsRoot, ws, sessionId, SESSION_FILE)
    if (existsSync(candidate)) return candidate
  }
  return null
}

function extractBlocksText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const b of content) {
    if (b !== null && typeof b === 'object' && (b as { type?: unknown }).type === 'text') {
      const t = (b as { text?: unknown }).text
      if (typeof t === 'string' && t !== '') parts.push(t)
    }
  }
  return parts.join('')
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw !== '') {
    const n = Date.parse(raw)
    if (Number.isFinite(n)) return n
  }
  return null
}

/**
 * 只读读取指定会话的 `session/title`（若磁盘不存在或超过安全上限则返回 null）。
 */
export function readSessionTitle(sessionsRoot: string, sessionId: string): string | null {
  const filePath = findSessionJsonlPath(sessionsRoot, sessionId)
  if (filePath === null) return null
  try {
    const st = statSync(filePath)
    if (st.size > MAX_TRANSCRIPT_FILE_BYTES) return null
    const raw = readFileSync(filePath, 'utf8')
    let title: string | null = null
    for (const line of raw.split('\n')) {
      if (!line.includes('"session/title"')) continue
      try {
        const rec = JSON.parse(line) as { type?: string; data?: { title?: unknown }; title?: unknown }
        if (rec.type !== 'session/title') continue
        const t = typeof rec.data?.title === 'string'
          ? rec.data.title
          : typeof rec.title === 'string'
            ? rec.title
            : ''
        if (t.trim() !== '') title = t.trim()
      } catch { /* 跳过坏行 */ }
    }
    return title
  } catch {
    return null
  }
}

/**
 * 从磁盘 `session.v4.jsonl` 只读回退解析干净对话记录（仅在 `memory.sqlite` 无记录时使用）。
 * 严格剔除 `runtime-context` 与全部 14 类系统注入消息 ID 前缀。
 */
export function readSessionTranscriptFromDisk(
  sessionsRoot: string,
  sessionId: string,
  limit = 80,
): { title: string | null; turns: DiskTranscriptTurn[] } {
  const filePath = findSessionJsonlPath(sessionsRoot, sessionId)
  if (filePath === null) return { title: null, turns: [] }
  try {
    const st = statSync(filePath)
    if (st.size > MAX_TRANSCRIPT_FILE_BYTES) return { title: null, turns: [] }
    const raw = readFileSync(filePath, 'utf8')
    let title: string | null = null
    const turns: DiskTranscriptTurn[] = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      let rec: {
        type?: string
        ts?: unknown
        timestamp?: unknown
        data?: {
          title?: unknown
          message?: {
            id?: unknown
            content?: unknown
            source?: { kind?: unknown }
          }
        }
      }
      try { rec = JSON.parse(trimmed) } catch { continue }
      if (rec.type === 'session/title') {
        const t = typeof rec.data?.title === 'string' ? rec.data.title.trim() : ''
        if (t !== '') title = t
        continue
      }
      if (rec.type === 'user/message') {
        const msg = rec.data?.message
        if (msg?.source?.kind === 'runtime-context') continue
        const id = typeof msg?.id === 'string' ? msg.id : ''
        if (id !== '' && INJECTED_MSG_PREFIXES.some((p) => id.startsWith(p))) continue
        const text = extractBlocksText(msg?.content).trim()
        if (text === '') continue
        turns.push({ role: 'user', text, occurredAtMs: parseTimestampMs(rec.ts ?? rec.timestamp) })
        continue
      }
      if (rec.type === 'assistant/message') {
        const text = extractBlocksText(rec.data?.message?.content).trim()
        if (text === '') continue
        turns.push({ role: 'assistant', text, occurredAtMs: parseTimestampMs(rec.ts ?? rec.timestamp) })
      }
    }
    const maxN = Math.min(200, Math.max(1, Math.floor(limit)))
    return { title, turns: turns.length > maxN ? turns.slice(-maxN) : turns }
  } catch {
    return { title: null, turns: [] }
  }
}

/**
 * 合并 live 与 disk。排序：最近修改的在前；同类按 sessionId 字典序（稳定，不依赖引擎排序）。
 *
 * 子会话（`subtask-*`）也会出现在这里——是否过滤由调用方决定（`/sessions` 默认全列，
 * 但会把子会话标注出来），本函数不做语义裁剪。
 */
export function listSessions(deps: SessionTableDeps): SessionEntry[] {
  const map = new Map<string, SessionEntry>()

  for (const agent of deps.agents?.list?.() ?? []) {
    const id = agent?.session?.id
    if (typeof id !== 'string' || id === '') continue
    map.set(id, { sessionId: id, live: true, onDisk: false, lastModifiedMs: null, bytes: 0 })
  }

  if (existsSync(deps.sessionsRoot)) {
    let workspaces: string[] = []
    try {
      workspaces = readdirSync(deps.sessionsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
    } catch { /* 目录不可读：只返回 live 部分 */ }
    for (const ws of workspaces) {
      const wsDir = join(deps.sessionsRoot, ws)
      let sessions: string[] = []
      try {
        sessions = readdirSync(wsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
      } catch { continue }
      for (const sid of sessions) {
        let mtime: number
        let bytes: number
        try {
          const st = statSync(join(wsDir, sid, SESSION_FILE))
          mtime = st.mtimeMs
          bytes = st.size
        } catch { continue } // 没有 session.v4.jsonl 的目录不是会话
        const existing = map.get(sid)
        if (existing === undefined) {
          map.set(sid, { sessionId: sid, live: false, onDisk: true, lastModifiedMs: mtime, bytes })
        } else {
          existing.onDisk = true
          existing.lastModifiedMs = mtime
          existing.bytes = bytes
        }
      }
    }
  }

  return [...map.values()].sort((a, b) => (
    (b.lastModifiedMs ?? 0) - (a.lastModifiedMs ?? 0) || a.sessionId.localeCompare(b.sessionId)
  ))
}

/** `/sessions` 的一行文本：`<id>  <live|disk>  <子会话标记>  <最近修改>。 */
export function renderSessionLine(e: SessionEntry): string {
  const where = e.live ? (e.onDisk ? 'live+disk' : 'live') : 'disk'
  const sub = e.sessionId.startsWith('subtask-') ? '  [subagent]' : ''
  const when = e.lastModifiedMs === null ? '' : `  ${new Date(e.lastModifiedMs).toISOString()}`
  return `${e.sessionId}  ${where}${sub}${when}`
}
