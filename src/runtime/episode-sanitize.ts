/**
 * RSI 私有修复链脱敏采收（owner 显式触发）：
 *
 * 把真实对话产生的 `privacyTier = 'private'` episode（尤其是 `/reject → 返工 → /accept`
 * 的 `supersedesEpisodeId` 修复链）通过严格白名单投影与确定性哈希匿名化，转为可供离线
 * RSI 诊断使用的 `'synthetic'` 结构化记录。
 *
 * 硬边界：
 * - 零对话正文、零文件路径、零工具入参、零原始 UUID；
 * - 仅允许通过白名单的结构标签（小写 `[a-z0-9-]+`）与大写错误码（`[A-Z0-9_]+`）；
 * - 拒绝 Pool C 封印域；
 * - 绝不修改源 `EpisodeStore` 中的任何记录。
 */
import { createHash } from 'node:crypto'
import type {
  EpisodeRecord,
  EpisodeRecordInput,
  EpisodeStore,
  EpisodeToolTrace,
} from './episode-recorder.ts'
import { isSealedPoolCRef } from './rsi-diagnosis.ts'

const SAFE_DOMAIN_RE = /^[a-z0-9][a-z0-9-]{1,48}$/
const SAFE_TAG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/
const SAFE_TOOL_NAME_RE = /^[a-zA-Z0-9_.:-]{1,64}$/
const SAFE_ASSET_ID_RE = /^[a-zA-Z0-9_:-]{1,80}$/
const SAFE_ERROR_SUMMARY_RE = /^[A-Za-z0-9_.:,;!?@#%^&*()\-+=/<>[\]{}\s]{1,120}$/
const TERMINAL_VERDICTS = new Set(['pass', 'fail', 'cancelled'])

export const DEFAULT_CAPTURED_DOMAIN = 'owner-captured'
export const SANITIZED_TRANSCRIPT_REF = 'sanitized:structural-only'

function shortHash(salt: string, raw: string, hexLen: number): string {
  return createHash('sha256').update(`${salt}\u0000${raw}`).digest('hex').slice(0, hexLen)
}

export function sanitizedEpisodeIdOf(rawEpisodeId: string): string {
  return `ep-san-${shortHash('prts-ep-id', rawEpisodeId, 16)}`
}

function assertSafeDomain(domain: string): string {
  const trimmed = domain.trim().toLowerCase()
  if (!SAFE_DOMAIN_RE.test(trimmed)) {
    throw new Error(`sanitize domain must match ${SAFE_DOMAIN_RE.source}, got: ${domain}`)
  }
  if (isSealedPoolCRef(trimmed)) {
    throw new Error(`refusing to capture sanitized episodes into sealed Pool C domain: ${domain}`)
  }
  return trimmed
}

function sanitizeTags(tags: readonly string[]): string[] {
  const out = new Set<string>()
  for (const raw of tags) {
    if (typeof raw !== 'string') continue
    const t = raw.trim()
    if (t.length >= 2 && t.length <= 48 && SAFE_TAG_RE.test(t)) out.add(t)
  }
  return [...out]
}

function sanitizeErrorCodes(sigs: readonly string[]): string[] {
  const out = new Set<string>()
  for (const raw of sigs) {
    if (typeof raw !== 'string') continue
    const s = raw.trim()
    if (s.length >= 3 && s.length <= 64 && SAFE_ERROR_CODE_RE.test(s)) out.add(s)
  }
  return [...out]
}

function sanitizeToolTraces(traces: readonly EpisodeToolTrace[]): EpisodeToolTrace[] {
  return traces.map((t, idx) => {
    const toolName = typeof t.toolName === 'string' && SAFE_TOOL_NAME_RE.test(t.toolName)
      ? t.toolName
      : 'unknown'
    const errorCode = typeof t.errorCode === 'string' && SAFE_ERROR_CODE_RE.test(t.errorCode.trim())
      ? t.errorCode.trim()
      : undefined
    const rawSum = typeof t.errorSummary === 'string' ? t.errorSummary.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120) : ''
    const errorSummary = rawSum !== '' && SAFE_ERROR_SUMMARY_RE.test(rawSum) ? rawSum : undefined
    return {
      seq: Number.isFinite(t.seq) && t.seq > 0 ? Math.floor(t.seq) : idx + 1,
      toolName,
      ok: Boolean(t.ok),
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(errorSummary === undefined ? {} : { errorSummary }),
      durationMs: Number.isFinite(t.durationMs) && t.durationMs >= 0 ? Math.round(t.durationMs) : 0,
      ...(t.isSubtask === true ? { isSubtask: true } : {}),
    }
  })
}

export interface SanitizeEpisodeOptions {
  /** 目标安全域名（默认 `'owner-captured'`）。 */
  domain?: string
  /** 若父 episode 同时被采收，传入原始→脱敏 ID 映射以保留因果链。 */
  idMap?: ReadonlyMap<string, string>
}

/**
 * 把单条 `EpisodeRecord` 按白名单投影为 `'synthetic'` 结构化记录。
 * 绝不保留任何原始对话文本、文件路径、工具参数或原始会话/任务 ID。
 */
export function sanitizePrivateEpisode(
  ep: EpisodeRecord,
  opts: SanitizeEpisodeOptions = {},
): EpisodeRecordInput {
  const domain = assertSafeDomain(opts.domain ?? DEFAULT_CAPTURED_DOMAIN)
  const episodeId = opts.idMap?.get(ep.episodeId) ?? sanitizedEpisodeIdOf(ep.episodeId)
  const sessionId = `san-sess-${shortHash('prts-sess-id', ep.sessionId, 12)}`
  const taskId = ep.taskId === undefined
    ? undefined
    : `san-task-${shortHash('prts-task-id', ep.taskId, 12)}`
  const mappedParent = ep.supersedesEpisodeId === undefined
    ? undefined
    : opts.idMap?.get(ep.supersedesEpisodeId)

  const injectedAssetIds = [...new Set(
    ep.injectedAssetIds.filter((id) => typeof id === 'string' && SAFE_ASSET_ID_RE.test(id)),
  )]

  return {
    episodeId,
    sessionId,
    ...(taskId === undefined ? {} : { taskId }),
    domain,
    structuralTags: sanitizeTags(ep.structuralTags),
    privacyTier: 'synthetic',
    ...(mappedParent === undefined ? {} : { supersedesEpisodeId: mappedParent }),
    modelProfileId: SAFE_TOOL_NAME_RE.test(ep.modelProfileId) ? ep.modelProfileId : 'unknown',
    outcomeVerdict: ep.outcomeVerdict,
    failureSignatures: sanitizeErrorCodes(ep.failureSignatures),
    wallMs: ep.wallMs,
    promptTokens: ep.promptTokens,
    completionTokens: ep.completionTokens,
    cacheReadTokens: ep.cacheReadTokens,
    costUsd: ep.costUsd,
    toolCalls: ep.toolCalls,
    toolErrors: ep.toolErrors,
    reworkCount: ep.reworkCount,
    injectedAssetIds,
    toolTraces: sanitizeToolTraces(ep.toolTraces),
    transcriptRef: SANITIZED_TRANSCRIPT_REF,
    createdAtMs: ep.createdAtMs,
  }
}

export interface CapturePrivateOptions {
  source: Pick<EpisodeStore, 'list'>
  target?: Pick<EpisodeStore, 'get' | 'record'>
  /** 目标安全域名（默认 `'owner-captured'`）。 */
  domain?: string
  /** 默认 `true`：仅采收存在 `supersedesEpisodeId` 且以终态收口的修复链。 */
  onlyRepairChains?: boolean
  /** 设 `true`（且 `onlyRepairChains: false`）时采收全部终态私有 episode。 */
  allTerminal?: boolean
  /** 显式指定要采收的原始 episodeId 列表（自动补齐其祖先链）。 */
  episodeIds?: readonly string[]
  /** 仅预览，不写入 `target`。 */
  dryRun?: boolean
  /** 扫描上限（默认 2000）。 */
  limit?: number
}

export interface CapturePrivateResult {
  domain: string
  scannedPrivate: number
  selectedCount: number
  repairChainCount: number
  writtenCount: number
  skippedExisting: number
  dryRun: boolean
  captured: EpisodeRecordInput[]
}

/**
 * 从源 `EpisodeStore` 挑选私有记录（默认仅终态修复链）并确定性脱敏，
 * 在 `dryRun !== true` 时幂等写入 `target`。
 */
export function captureSanitizedPrivateEpisodes(opts: CapturePrivateOptions): CapturePrivateResult {
  const domain = assertSafeDomain(opts.domain ?? DEFAULT_CAPTURED_DOMAIN)
  const dryRun = opts.dryRun === true
  const onlyRepairChains = opts.onlyRepairChains ?? (opts.allTerminal !== true && (opts.episodeIds?.length ?? 0) === 0)
  const allPrivate = opts.source.list({
    privacyTiers: ['private'],
    limit: opts.limit ?? 2000,
  })
  const byId = new Map(allPrivate.map((e) => [e.episodeId, e]))

  const collectChain = (head: EpisodeRecord): EpisodeRecord[] => {
    const chain: EpisodeRecord[] = []
    const visited = new Set<string>()
    let cur: EpisodeRecord | undefined = head
    while (cur !== undefined && !visited.has(cur.episodeId)) {
      visited.add(cur.episodeId)
      chain.push(cur)
      cur = cur.supersedesEpisodeId === undefined ? undefined : byId.get(cur.supersedesEpisodeId)
    }
    return chain.reverse()
  }

  const selectedMap = new Map<string, EpisodeRecord>()
  let repairChainCount = 0

  if (opts.episodeIds !== undefined && opts.episodeIds.length > 0) {
    for (const id of opts.episodeIds) {
      const head = byId.get(id)
      if (head === undefined) continue
      const chain = collectChain(head)
      if (chain.length > 1) repairChainCount += 1
      for (const e of chain) selectedMap.set(e.episodeId, e)
    }
  } else if (onlyRepairChains) {
    // 找出所有作为链尾（无子节点指向它）或终态且带 supersedesEpisodeId 的记录
    const hasChild = new Set<string>()
    for (const e of allPrivate) {
      if (e.supersedesEpisodeId !== undefined) hasChild.add(e.supersedesEpisodeId)
    }
    for (const e of allPrivate) {
      if (hasChild.has(e.episodeId)) continue
      if (e.supersedesEpisodeId === undefined) continue
      if (!TERMINAL_VERDICTS.has(e.outcomeVerdict)) continue
      const chain = collectChain(e)
      if (chain.length < 2) continue
      repairChainCount += 1
      for (const node of chain) selectedMap.set(node.episodeId, node)
    }
  } else if (opts.allTerminal === true) {
    const hasChild = new Set<string>()
    for (const e of allPrivate) {
      if (e.supersedesEpisodeId !== undefined) hasChild.add(e.supersedesEpisodeId)
    }
    for (const e of allPrivate) {
      if (!TERMINAL_VERDICTS.has(e.outcomeVerdict)) continue
      const chain = collectChain(e)
      if (chain.length > 1 && !hasChild.has(e.episodeId)) repairChainCount += 1
      for (const node of chain) selectedMap.set(node.episodeId, node)
    }
  }

  // 按时间正序输出，确保父节点先落库
  const selected = [...selectedMap.values()].sort(
    (a, b) => a.createdAtMs - b.createdAtMs || a.episodeId.localeCompare(b.episodeId),
  )
  const idMap = new Map<string, string>()
  for (const e of selected) idMap.set(e.episodeId, sanitizedEpisodeIdOf(e.episodeId))

  const captured = selected.map((e) => sanitizePrivateEpisode(e, { domain, idMap }))
  let writtenCount = 0
  let skippedExisting = 0

  if (!dryRun && opts.target !== undefined) {
    for (const item of captured) {
      const id = item.episodeId!
      if (opts.target.get(id) !== undefined) {
        skippedExisting += 1
        continue
      }
      opts.target.record(item)
      writtenCount += 1
    }
  }

  return {
    domain,
    scannedPrivate: allPrivate.length,
    selectedCount: captured.length,
    repairChainCount,
    writtenCount,
    skippedExisting,
    dryRun,
    captured,
  }
}

export interface PrivateCapturePreviewItem {
  rawEpisodeId: string
  sanitizedId: string
  domain: string
  outcomeVerdict: string
  structuralTags: string[]
  failureSignatures: string[]
  toolCalls: number
  toolErrors: number
  reworkCount: number
  wallMs: number
  compactTrace: string
  isRepairChain: boolean
  alreadyCaptured: boolean
  createdAtMs: number
}

/**
 * 面向桌面玻璃盒的严格白名单脱敏预览：仅筛选有诊断价值的私有轨迹
 * （修复链 / >=3 工具步 / 有工具报错），绝不返回任何对话正文、路径或参数。
 */
export function listPrivateCaptureCandidates(opts: {
  source: Pick<EpisodeStore, 'list'>
  target?: Pick<EpisodeStore, 'get'>
  limit?: number
}): PrivateCapturePreviewItem[] {
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 30)))
  const rawList = opts.source.list({ privacyTiers: ['private'], limit: Math.max(limit * 4, 120) })
  const out: PrivateCapturePreviewItem[] = []
  for (const ep of rawList) {
    const isRepairChain = ep.supersedesEpisodeId !== undefined
    const isSignificant = isRepairChain || ep.toolCalls >= 3 || ep.toolErrors > 0
    if (!isSignificant) continue
    const san = sanitizePrivateEpisode(ep)
    const traces = (san.toolTraces ?? []).slice(0, 8).map((t) => `${t.toolName}(${t.ok ? 'ok' : (t.errorCode ?? 'err')})`)
    const compactTrace = traces.length === 0 ? '(no tools)' : traces.join(' -> ')
    const alreadyCaptured = opts.target?.get(san.episodeId!) !== undefined
    out.push({
      rawEpisodeId: ep.episodeId,
      sanitizedId: san.episodeId!,
      domain: san.domain,
      outcomeVerdict: san.outcomeVerdict,
      structuralTags: [...(san.structuralTags ?? [])],
      failureSignatures: [...(san.failureSignatures ?? [])],
      toolCalls: san.toolCalls,
      toolErrors: san.toolErrors,
      reworkCount: san.reworkCount,
      wallMs: san.wallMs,
      compactTrace,
      isRepairChain,
      alreadyCaptured,
      createdAtMs: ep.createdAtMs,
    })
    if (out.length >= limit) break
  }
  return out
}
