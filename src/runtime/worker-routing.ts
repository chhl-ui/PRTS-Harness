/**
 * 异构多模型 Worker 路由解析器：
 *
 * 按角色蓝图、并发度、PolicyBundle 配置、云端 Key 可用性与月度预算硬顶，
 * 确定性地为单个 Worker 选择 `local ($0)` 或 `cloud (DeepSeek API)` 端点。
 * 任何云端不可用/超额情形均确定性回落本地（绝不静默丢任务）。
 */
import type { CostStore } from '../cost/types.ts'
import type { ExplorationPolicyConfig } from '../skills/policy-bundle.ts'
import { DEFAULT_HYBRID_MONTHLY_CAP_USD, startOfLocalMonth } from './hybrid-router.ts'
import { isLocalProviderRoute, type RouteEndpoints } from './route-providers.ts'
import { resolveWorkerProfile, type WorkerProfileId } from './worker-profiles.ts'

export type WorkerRouteRequest = 'auto' | 'local' | 'cloud'

export interface ResolveWorkerRouteInput {
  profile?: WorkerProfileId | undefined
  role?: 'general' | 'verify' | 'background' | 'scout' | 'deep' | undefined
  requestedRoute?: WorkerRouteRequest | undefined
  concurrencyHint?: number | undefined
  reasoningEffort?: string | undefined
}

export interface ResolvedWorkerRoute {
  target: 'local' | 'cloud'
  provider: string
  model: string
  reasoningEffort?: string
  isLocal: boolean
  reason: string
}

export type WorkerRouteResolver = (req: ResolveWorkerRouteInput) => ResolvedWorkerRoute

export interface WorkerRouteResolverDeps {
  endpoints: RouteEndpoints
  hasCloudKey: () => boolean
  cost?: Pick<CostStore, 'summary'>
  monthlyCapUsd?: number
  policy?: ExplorationPolicyConfig['workerRouting']
  now?: () => number
}

function policyRouteForRole(
  role: ResolveWorkerRouteInput['role'],
  profileId: WorkerProfileId,
  policy?: ExplorationPolicyConfig['workerRouting'],
): WorkerRouteRequest {
  if (policy === undefined) return 'auto'
  if (role === 'scout' || profileId === 'researcher') return policy.scout
  if (role === 'verify' || profileId === 'verifier') return policy.verifier
  return policy.deep
}

export function createWorkerRouteResolver(deps: WorkerRouteResolverDeps): WorkerRouteResolver {
  const now = deps.now ?? Date.now
  const monthlyCapUsd = deps.monthlyCapUsd ?? DEFAULT_HYBRID_MONTHLY_CAP_USD

  return (req: ResolveWorkerRouteInput): ResolvedWorkerRoute => {
    const profile = resolveWorkerProfile({ profile: req.profile, role: req.role })
    const effectivePref: WorkerRouteRequest =
      req.requestedRoute !== undefined
        ? req.requestedRoute
        : policyRouteForRole(req.role, profile.id, deps.policy)

    let wantCloud: boolean
    let baseReason: string
    if (effectivePref === 'local') {
      wantCloud = false
      baseReason = 'explicit-local'
    } else if (effectivePref === 'cloud') {
      wantCloud = true
      baseReason = 'explicit-cloud'
    } else if (profile.id === 'researcher' && (req.concurrencyHint ?? 1) <= 1) {
      wantCloud = false
      baseReason = 'auto-local-researcher'
    } else {
      wantCloud = true
      baseReason = (req.concurrencyHint ?? 1) >= 2 ? 'auto-cloud-parallel' : `auto-cloud-${profile.id}`
    }

    const localAvailable = deps.endpoints.localBaseUrl.trim() !== ''
    const cloudAvailable = deps.endpoints.cloudBaseUrl.trim() !== '' && deps.hasCloudKey()

    const localRoute = (reason: string): ResolvedWorkerRoute => {
      const effort = req.reasoningEffort
        ?? (profile.id === 'researcher' || req.role === 'scout' ? 'low' : undefined)
      return {
        target: 'local',
        provider: deps.endpoints.localProvider,
        model: deps.endpoints.localModel,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
        isLocal: isLocalProviderRoute(deps.endpoints.localProvider, deps.endpoints.primaryIsLocal),
        reason,
      }
    }

    const cloudRoute = (reason: string): ResolvedWorkerRoute => {
      const effort = req.reasoningEffort ?? (profile.id === 'researcher' ? 'low' : undefined)
      return {
        target: 'cloud',
        provider: deps.endpoints.cloudProvider,
        model: deps.endpoints.cloudModel,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
        isLocal: isLocalProviderRoute(deps.endpoints.cloudProvider, deps.endpoints.primaryIsLocal),
        reason,
      }
    }

    if (!wantCloud) {
      return localAvailable ? localRoute(baseReason) : cloudRoute(`fallback-cloud:local-unavailable(${baseReason})`)
    }

    if (!cloudAvailable) {
      return localAvailable
        ? localRoute(`fallback-local:cloud-key-missing(${baseReason})`)
        : cloudRoute(baseReason)
    }

    if (deps.cost !== undefined) {
      let monthlySpent = 0
      try {
        monthlySpent = deps.cost.summary({
          sinceMs: startOfLocalMonth(now()),
          capUsd: monthlyCapUsd,
        }).totalUsd
      } catch {
        monthlySpent = 0
      }
      if (monthlyCapUsd <= 0 || monthlySpent >= monthlyCapUsd) {
        return localAvailable
          ? localRoute(`fallback-local:monthly-cap-reached(${monthlySpent.toFixed(2)}/${monthlyCapUsd.toFixed(2)})`)
          : cloudRoute(baseReason)
      }
    }

    return cloudRoute(baseReason)
  }
}
