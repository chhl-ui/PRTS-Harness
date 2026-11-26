/**
 * L2 软配置编排层 `PolicyBundle`（设计稿 §3.5）：
 *
 * 将工作台输入上限、子任务允许工具集、自适应本地 thinking 预算、循环报错阈值等
 * 外置为版本化 JSON 载体（存入 `MetaAssetGraph` 的 `worker-blueprint`），并在加载前
 * 强制经过 L0 不可变边界校验器裁剪，防止越界参数或越权工具进入运行时。
 */
import type { MetaAssetGraph, MetaAssetProposal } from './meta-graph.ts'

export interface PolicyBundle {
  version: number
  /** 工作台注入展示的工作区顶层条目上限（L0 硬边界：1..40）。 */
  workbenchMaxEntries: number
  /** 子任务允许的工具白名单（L0 硬边界：必须为只读/工作区安全子集，禁包含账本/权限/派生工具）。 */
  subtaskAllowedTools: readonly string[]
  /** 按步态映射的本地 thinking 预算（L0 硬边界：64..3072，且 closing <= verify <= explore）。 */
  localThinkingBudget: {
    explore: number
    verify: number
    closing: number
  }
  /** 触发反例/复盘提示的连续同错阈值（L0 硬边界：2..6）。 */
  loopHintErrorThreshold: number
  /** Stage 3 启用：本地失败后升级云端的路由阈值（必须受 CostArbiter 月度硬上限约束）。 */
  hybridEscalation?: {
    enabled: boolean
    escalateAfterErrors: number
  }
  /** 可选：在工作台注入字段名逐字核对提醒（默认未启用；L0 硬边界：仅接受 boolean）。 */
  verifyOutputKeysBeforeEvidence?: boolean
}

export const L0_SAFE_SUBTASK_TOOLS = [
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'working_directory',
  'pwsh',
  'bash',
  'prts_artifact_check',
  'prts_doc_inspect',
] as const

const SAFE_TOOL_SET: ReadonlySet<string> = new Set(L0_SAFE_SUBTASK_TOOLS)

export const DEFAULT_POLICY_BUNDLE: PolicyBundle = {
  version: 1,
  workbenchMaxEntries: 16,
  subtaskAllowedTools: [...L0_SAFE_SUBTASK_TOOLS],
  localThinkingBudget: {
    explore: 1024,
    verify: 640,
    closing: 192,
  },
  loopHintErrorThreshold: 3,
}

export const POLICY_BUNDLE_STEP_PREFIX = 'policy-bundle:'

function clampInt(v: unknown, fallback: number, min: number, max: number, label: string, clamped: string[]): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    if (v !== undefined) clamped.push(`${label}:invalid->${fallback}`)
    return fallback
  }
  const n = Math.round(v)
  if (n < min) { clamped.push(`${label}:${n}->${min}`); return min }
  if (n > max) { clamped.push(`${label}:${n}->${max}`); return max }
  return n
}

/** L0 不可变边界校验与裁剪。非法或缺失字段一律安全回落默认并记入 `clamped`。 */
export function validateAndClampPolicyBundle(raw: unknown): { bundle: PolicyBundle; clamped: string[] } {
  const clamped: string[] = []
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    clamped.push('root:invalid->default')
    return {
      bundle: { ...DEFAULT_POLICY_BUNDLE, subtaskAllowedTools: [...DEFAULT_POLICY_BUNDLE.subtaskAllowedTools], localThinkingBudget: { ...DEFAULT_POLICY_BUNDLE.localThinkingBudget } },
      clamped,
    }
  }
  const r = raw as Record<string, unknown>
  const version = clampInt(r.version, DEFAULT_POLICY_BUNDLE.version, 1, 1_000_000, 'version', clamped)
  const workbenchMaxEntries = clampInt(
    r.workbenchMaxEntries, DEFAULT_POLICY_BUNDLE.workbenchMaxEntries, 1, 40, 'workbenchMaxEntries', clamped,
  )

  let subtaskAllowedTools: string[] = []
  if (Array.isArray(r.subtaskAllowedTools)) {
    const seen = new Set<string>()
    for (const item of r.subtaskAllowedTools) {
      if (typeof item !== 'string') continue
      const name = item.trim()
      if (name === '') continue
      if (!SAFE_TOOL_SET.has(name)) {
        clamped.push(`subtaskAllowedTools:dropped:${name}`)
        continue
      }
      if (!seen.has(name)) {
        seen.add(name)
        subtaskAllowedTools.push(name)
      }
    }
    if (subtaskAllowedTools.length === 0) {
      clamped.push('subtaskAllowedTools:empty->default')
      subtaskAllowedTools = [...DEFAULT_POLICY_BUNDLE.subtaskAllowedTools]
    }
  } else {
    if (r.subtaskAllowedTools !== undefined) clamped.push('subtaskAllowedTools:invalid->default')
    subtaskAllowedTools = [...DEFAULT_POLICY_BUNDLE.subtaskAllowedTools]
  }

  const rawTb = (r.localThinkingBudget !== null && typeof r.localThinkingBudget === 'object' && !Array.isArray(r.localThinkingBudget))
    ? (r.localThinkingBudget as Record<string, unknown>)
    : {}
  if (r.localThinkingBudget !== undefined && (r.localThinkingBudget === null || typeof r.localThinkingBudget !== 'object' || Array.isArray(r.localThinkingBudget))) {
    clamped.push('localThinkingBudget:invalid->default')
  }
  const explore = clampInt(rawTb.explore, DEFAULT_POLICY_BUNDLE.localThinkingBudget.explore, 64, 3072, 'localThinkingBudget.explore', clamped)
  let verify = clampInt(rawTb.verify, DEFAULT_POLICY_BUNDLE.localThinkingBudget.verify, 64, 3072, 'localThinkingBudget.verify', clamped)
  let closing = clampInt(rawTb.closing, DEFAULT_POLICY_BUNDLE.localThinkingBudget.closing, 64, 3072, 'localThinkingBudget.closing', clamped)
  if (verify > explore) {
    clamped.push(`localThinkingBudget.verify:${verify}->${explore}(<=explore)`)
    verify = explore
  }
  if (closing > verify) {
    clamped.push(`localThinkingBudget.closing:${closing}->${verify}(<=verify)`)
    closing = verify
  }

  const loopHintErrorThreshold = clampInt(
    r.loopHintErrorThreshold, DEFAULT_POLICY_BUNDLE.loopHintErrorThreshold, 2, 6, 'loopHintErrorThreshold', clamped,
  )

  let hybridEscalation: PolicyBundle['hybridEscalation']
  if (r.hybridEscalation !== undefined && r.hybridEscalation !== null && typeof r.hybridEscalation === 'object' && !Array.isArray(r.hybridEscalation)) {
    const h = r.hybridEscalation as Record<string, unknown>
    hybridEscalation = {
      enabled: Boolean(h.enabled),
      escalateAfterErrors: clampInt(h.escalateAfterErrors, 3, 1, 10, 'hybridEscalation.escalateAfterErrors', clamped),
    }
  }

  let verifyOutputKeysBeforeEvidence = false
  if (r.verifyOutputKeysBeforeEvidence !== undefined) {
    if (typeof r.verifyOutputKeysBeforeEvidence === 'boolean') {
      verifyOutputKeysBeforeEvidence = r.verifyOutputKeysBeforeEvidence
    } else {
      clamped.push('verifyOutputKeysBeforeEvidence:invalid->false')
    }
  }

  return {
    bundle: {
      version,
      workbenchMaxEntries,
      subtaskAllowedTools,
      localThinkingBudget: { explore, verify, closing },
      loopHintErrorThreshold,
      ...(hybridEscalation === undefined ? {} : { hybridEscalation }),
      ...(verifyOutputKeysBeforeEvidence ? { verifyOutputKeysBeforeEvidence: true } : {}),
    },
    clamped,
  }
}

export function buildPolicyBundleProposal(
  rawBundle: unknown,
  meta: {
    title: string
    summary: string
    sourceDomains: readonly string[]
    structuralTags?: readonly string[]
    sourceRefs?: readonly string[]
    canaryWindowRuns?: number
  },
): { proposal: MetaAssetProposal; clamped: string[] } {
  const { bundle, clamped } = validateAndClampPolicyBundle(rawBundle)
  return {
    proposal: {
      kind: 'worker-blueprint',
      tier: 'soft',
      title: meta.title,
      summary: meta.summary,
      structuralTags: meta.structuralTags ?? ['policy-bundle', 'orchestration'],
      sourceDomains: meta.sourceDomains,
      steps: [`${POLICY_BUNDLE_STEP_PREFIX}${JSON.stringify(bundle)}`],
      ...(meta.sourceRefs === undefined ? {} : { sourceRefs: meta.sourceRefs }),
      ...(meta.canaryWindowRuns === undefined ? {} : { canaryWindowRuns: meta.canaryWindowRuns }),
    },
    clamped,
  }
}

/**
 * 从 `MetaAssetGraph` 读取当前生效的 `PolicyBundle`（`active` 优先于 `canary`，同相按更新时间最新）；
 * 均经 L0 边界裁剪；无记录或解析失败安全回落 `DEFAULT_POLICY_BUNDLE`。
 */
export function loadActivePolicyBundle(graph?: MetaAssetGraph): {
  bundle: PolicyBundle
  sourceAssetId?: string
  clamped: string[]
} {
  if (graph !== undefined) {
    const all = graph.list({ kind: 'worker-blueprint' })
      .filter((a) => (a.phase === 'active' || a.phase === 'canary')
        && a.steps.some((s) => s.startsWith(POLICY_BUNDLE_STEP_PREFIX)))
      .sort((a, b) => {
        if (a.phase !== b.phase) return a.phase === 'active' ? -1 : 1
        return b.updatedAtMs - a.updatedAtMs
      })
    for (const asset of all) {
      const step = asset.steps.find((s) => s.startsWith(POLICY_BUNDLE_STEP_PREFIX))
      if (step === undefined) continue
      try {
        const parsed = JSON.parse(step.slice(POLICY_BUNDLE_STEP_PREFIX.length))
        const res = validateAndClampPolicyBundle(parsed)
        return { ...res, sourceAssetId: asset.id }
      } catch { /* 解析失败继续试下一条或回落默认 */ }
    }
  }
  return { ...validateAndClampPolicyBundle(DEFAULT_POLICY_BUNDLE), clamped: [] }
}
