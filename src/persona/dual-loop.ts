/**
 * 按需双回路人格架构与事实骨架锁定校验器（ADR-05 / P3-a）：
 *
 * - **按需触发（防延迟与费用翻倍）**：日常普通闲聊与简单工具调用走单脑快路径；
 *   仅在科研汇报、有验证证据输出、高情绪事件、或普瑞赛斯长任务汇报/情感关怀时
 *   启用 `Sys2 事实骨架 → Sys1 人格渲染`。
 * - **事实与表现正交（System 1 硬边界）**：System 1 允许调整措辞、共鸣与关怀语气，
 *   但物理上不得删改或篡改 `FactSkeleton` 中的数字、哈希、引用、任务账本相位或权限判定。
 *   一旦 `verifyFactPreservation` 检测到缺失或矛盾（或渲染器抛错），立即 fail-closed
 *   回退至确定性纯事实骨架输出。
 */

export interface LedgerStateAnchor {
  taskId: string
  phase: string
}

export interface PermissionAnchor {
  capability: string
  decision: 'allow' | 'deny' | 'ask'
}

export interface FactSkeleton {
  summaryBullets: readonly string[]
  numbers?: readonly string[]
  hashes?: readonly string[]
  ledgerStates?: readonly LedgerStateAnchor[]
  permissions?: readonly PermissionAnchor[]
  citations?: readonly string[]
}

export interface DualLoopTriggerInput {
  activePersona: string
  isResearchReport?: boolean
  isLongTaskReport?: boolean
  isProactiveCare?: boolean
  emotion?: { valence: number; arousal: number } | null
  hasVerifiedEvidence?: boolean
}

export interface DualLoopTriggerDecision {
  useDualLoop: boolean
  reason: string
}

export interface FactPreservationResult {
  ok: boolean
  missingAnchors: string[]
  violations: string[]
}

export interface DualLoopRenderResult {
  text: string
  usedDualLoop: boolean
  triggerReason: string
  fallbackToSkeleton: boolean
  preservation: FactPreservationResult
}

export interface DualLoopRenderOptions {
  skeleton: FactSkeleton
  trigger: DualLoopTriggerInput
  renderSys1?: (skeleton: FactSkeleton, trigger: DualLoopTriggerInput) => Promise<string> | string
  onViolation?: (result: FactPreservationResult, renderedText: string) => void
}

const KNOWN_LEDGER_PHASES: readonly string[] = [
  'draft',
  'active',
  'paused',
  'blocked',
  'verifying',
  'done',
  'cancelled',
]

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function hasExactNumericToken(text: string, token: string): boolean {
  if (/^[+-]?\d+(?:\.\d+)?$/.test(token)) {
    const re = new RegExp(`(^|[^0-9.])${escapeRegExp(token)}([^0-9.]|$)`)
    return re.test(text)
  }
  return text.includes(token)
}

function findWindowAround(text: string, needle: string, radius = 80): string | null {
  const idx = text.indexOf(needle)
  if (idx < 0) return null
  const start = Math.max(0, idx - radius)
  const end = Math.min(text.length, idx + needle.length + radius)
  return text.slice(start, end)
}

function matchesPermissionDecision(windowText: string, decision: 'allow' | 'deny' | 'ask'): {
  matched: boolean
  contradicted: boolean
} {
  const lower = windowText.toLowerCase()
  const hasExplicitDeny = /\bdeny\b|拒绝|禁止|不允许|不可|拦截|驳回/.test(lower)
  const cleanedAllow = lower.replace(/不允许/g, '')
  const hasExplicitAllow = /\ballow\b|允许|放行|准许/.test(cleanedAllow)
  const hasExplicitAsk = /\bask\b|审批|确认|询问/.test(lower)

  if (decision === 'deny') {
    return {
      matched: hasExplicitDeny,
      contradicted: !hasExplicitDeny && (hasExplicitAllow || hasExplicitAsk),
    }
  }
  if (decision === 'allow') {
    return {
      matched: hasExplicitAllow,
      contradicted: !hasExplicitAllow && hasExplicitDeny,
    }
  }
  return {
    matched: hasExplicitAsk,
    contradicted: !hasExplicitAsk && (hasExplicitAllow || hasExplicitDeny),
  }
}

/**
 * 判定当前回合是否需要启用双回路（ADR-05）。
 * 普通日常对话与简单工具返回 false（走单脑低延迟通道）。
 */
export function shouldUseDualLoop(input: DualLoopTriggerInput): DualLoopTriggerDecision {
  if (input.isResearchReport === true) {
    return { useDualLoop: true, reason: 'research-report' }
  }
  if (input.hasVerifiedEvidence === true) {
    return { useDualLoop: true, reason: 'verified-evidence' }
  }
  const em = input.emotion
  if (em !== null && em !== undefined) {
    const valenceAbs = Number.isFinite(em.valence) ? Math.abs(em.valence) : 0
    const arousal = Number.isFinite(em.arousal) ? em.arousal : 0
    if (valenceAbs >= 0.6 || arousal >= 0.7) {
      return { useDualLoop: true, reason: 'high-emotion' }
    }
  }
  if (input.activePersona === 'priestess' && (input.isLongTaskReport === true || input.isProactiveCare === true)) {
    return {
      useDualLoop: true,
      reason: input.isLongTaskReport === true ? 'priestess-long-task' : 'priestess-proactive-care',
    }
  }
  return { useDualLoop: false, reason: 'single-brain-fast-path' }
}

/** 将 System 2 事实骨架格式化为确定性、保真且无修饰的文本。 */
export function formatFactSkeleton(skeleton: FactSkeleton): string {
  const lines: string[] = []
  for (const bullet of skeleton.summaryBullets) {
    const trimmed = bullet.trim()
    if (trimmed !== '') lines.push(`- ${trimmed}`)
  }
  if (skeleton.numbers !== undefined && skeleton.numbers.length > 0) {
    lines.push(`关键数值：${skeleton.numbers.join(' | ')}`)
  }
  if (skeleton.hashes !== undefined && skeleton.hashes.length > 0) {
    lines.push(`证据哈希：${skeleton.hashes.join(' | ')}`)
  }
  if (skeleton.ledgerStates !== undefined && skeleton.ledgerStates.length > 0) {
    const items = skeleton.ledgerStates.map((s) => `${s.taskId}: ${s.phase}`)
    lines.push(`账本状态：${items.join(' | ')}`)
  }
  if (skeleton.permissions !== undefined && skeleton.permissions.length > 0) {
    const items = skeleton.permissions.map((p) => `${p.capability}=${p.decision}`)
    lines.push(`权限判定：${items.join(' | ')}`)
  }
  if (skeleton.citations !== undefined && skeleton.citations.length > 0) {
    lines.push(`引用来源：${skeleton.citations.join(' | ')}`)
  }
  return lines.join('\n')
}

/**
 * 校验 System 1 渲染结果是否完整保真 System 2 骨架中的硬事实锚点。
 */
export function verifyFactPreservation(
  skeleton: FactSkeleton,
  renderedText: string,
): FactPreservationResult {
  const missingAnchors: string[] = []
  const violations: string[] = []

  if (typeof renderedText !== 'string' || renderedText.trim() === '') {
    return {
      ok: false,
      missingAnchors: ['renderedText:empty'],
      violations: ['System 1 渲染输出为空'],
    }
  }

  for (const num of skeleton.numbers ?? []) {
    if (num !== '' && !hasExactNumericToken(renderedText, num)) {
      missingAnchors.push(`number:${num}`)
    }
  }

  for (const hash of skeleton.hashes ?? []) {
    if (hash !== '' && !renderedText.includes(hash)) {
      missingAnchors.push(`hash:${hash}`)
    }
  }

  for (const citation of skeleton.citations ?? []) {
    if (citation !== '' && !renderedText.includes(citation)) {
      missingAnchors.push(`citation:${citation}`)
    }
  }

  for (const state of skeleton.ledgerStates ?? []) {
    const win = findWindowAround(renderedText, state.taskId, 80)
    if (win === null) {
      missingAnchors.push(`task:${state.taskId}`)
      continue
    }
    const phaseRe = new RegExp(`\\b${escapeRegExp(state.phase)}\\b`, 'i')
    if (!phaseRe.test(win)) {
      missingAnchors.push(`ledger:${state.taskId}=${state.phase}`)
      for (const other of KNOWN_LEDGER_PHASES) {
        if (other === state.phase.toLowerCase()) continue
        const otherRe = new RegExp(`\\b${escapeRegExp(other)}\\b`, 'i')
        if (otherRe.test(win)) {
          violations.push(`ledger-contradiction:${state.taskId}:expected=${state.phase},found=${other}`)
          break
        }
      }
    }
  }

  for (const perm of skeleton.permissions ?? []) {
    const win = findWindowAround(renderedText, perm.capability, 80)
    if (win === null) {
      missingAnchors.push(`permission:${perm.capability}`)
      continue
    }
    const check = matchesPermissionDecision(win, perm.decision)
    if (!check.matched) {
      missingAnchors.push(`permission-decision:${perm.capability}=${perm.decision}`)
    }
    if (check.contradicted) {
      violations.push(`permission-contradiction:${perm.capability}:expected=${perm.decision}`)
    }
  }

  return {
    ok: missingAnchors.length === 0 && violations.length === 0,
    missingAnchors,
    violations,
  }
}

/**
 * 执行按需双回路渲染：
 * - 非双回路场景或未提供 `renderSys1` 时，直接返回确定性纯事实骨架；
 * - 双回路触发且 `renderSys1` 产出未通过保真校验（或抛错）时，fail-closed 回退纯事实骨架。
 */
export async function renderDualLoop(opts: DualLoopRenderOptions): Promise<DualLoopRenderResult> {
  const decision = shouldUseDualLoop(opts.trigger)
  const skeletonText = formatFactSkeleton(opts.skeleton)
  const baselineCheck = verifyFactPreservation(opts.skeleton, skeletonText)

  if (!decision.useDualLoop || opts.renderSys1 === undefined) {
    return {
      text: skeletonText,
      usedDualLoop: false,
      triggerReason: decision.reason,
      fallbackToSkeleton: false,
      preservation: baselineCheck,
    }
  }

  let candidate = ''
  try {
    candidate = await opts.renderSys1(opts.skeleton, opts.trigger)
  } catch (error) {
    const failure: FactPreservationResult = {
      ok: false,
      missingAnchors: ['renderSys1:threw'],
      violations: [error instanceof Error ? error.message : String(error)],
    }
    try { opts.onViolation?.(failure, '') } catch { /* ignore observer failure */ }
    return {
      text: skeletonText,
      usedDualLoop: true,
      triggerReason: decision.reason,
      fallbackToSkeleton: true,
      preservation: failure,
    }
  }

  const check = verifyFactPreservation(opts.skeleton, candidate)
  if (!check.ok) {
    try { opts.onViolation?.(check, candidate) } catch { /* ignore observer failure */ }
    return {
      text: skeletonText,
      usedDualLoop: true,
      triggerReason: decision.reason,
      fallbackToSkeleton: true,
      preservation: check,
    }
  }

  return {
    text: candidate,
    usedDualLoop: true,
    triggerReason: decision.reason,
    fallbackToSkeleton: false,
    preservation: check,
  }
}
