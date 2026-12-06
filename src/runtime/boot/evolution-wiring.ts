/**
 * 运行时 RSI 空闲进化调度器与按需异步反思装配（`src/runtime/boot/evolution-wiring.ts`）：
 *
 * - 默认启用 `evolutionScheduler`（`PRTS_EVOLVE_SCHEDULER=off` 可关闭）；
 * - 空闲反思严格只读取非私有（`excludePrivate: true`）样本，优先云端 DeepSeek（若有效 Key 且未超月顶），
 *   否则回落本机 `$0`（`resolveConsolidateOpenAiTarget`），并受 `LocalGpuMutex` + `CostArbiter` 双闸保护；
 * - 暴露 `runManualEvolutionReflect` 供所有者通道 `evolution.reflect` 异步非阻塞调用。
 */
import type { CostArbiter } from '../../cost/arbiter.ts'
import type { CostStore } from '../../cost/types.ts'
import type { ExplorationStore } from '../../exploration/store.ts'
import type { ExplorationEpisodeLink } from '../../exploration/types.ts'
import { OpenAIGenerator } from '../../memory/generate.ts'
import { resolveConsolidateOpenAiTarget } from '../memory-scheduler.ts'
import type { MetaAssetGraph, MetaAssetSnapshot } from '../../skills/meta-graph.ts'
import type { EpisodeRecord, EpisodeStore } from '../episode-recorder.ts'
import {
  attachEvolutionScheduler,
  DEFAULT_EVOLUTION_MONTHLY_CAP_USD,
  type EvolutionScheduler,
} from '../evolution-scheduler.ts'
import type { LocalGpuMutex } from '../gpu-mutex.ts'
import { startOfLocalMonth } from '../hybrid-router.ts'
import { resolvePriceForProvider, type RouteEndpoints } from '../route-providers.ts'
import { proposeDiagnosisAssets } from '../rsi-diagnosis.ts'
import {
  createOpenAiL3CodeGenerator,
  runL3PluginFactory,
  type L3DraftRequest,
  type L3FactoryResult,
} from '../l3-plugin-factory.ts'
import { reflectEpisodesWithLlm, type LlmReflectResult } from '../rsi-reflector.ts'

export interface SetupEvolutionRuntimeDeps {
  dataRoot?: string
  metaAssets?: MetaAssetGraph
  episodes?: EpisodeStore
  explorationStore?: ExplorationStore
  events?: { on(name: string, fn: (payload: unknown) => void): () => void }
  gpuMutex: LocalGpuMutex
  arbiter: CostArbiter
  cost?: Pick<CostStore, 'summary'>
  endpoints: RouteEndpoints
  getCloudApiKey: () => string | undefined
  hasActiveBackgroundWork: () => boolean
  disposables: { add(phase: 'schedulers', fn: () => void | Promise<void>, label?: string): void }
  env?: NodeJS.ProcessEnv
}

export interface EvolutionRuntimeResult {
  evolutionScheduler?: EvolutionScheduler
  runEvolutionReflect?: (opts?: { maxProposals?: number; maxBudgetUsd?: number }) => Promise<{
    llmCalled: boolean
    analyzedEpisodes: number
    proposalsCreated: number
    critiqueDroppedCount: number
    spentUsd: number
    model: string
    abortedByBudget: boolean
    abortReason?: string
  }>
  runL3Draft?: (req: L3DraftRequest) => Promise<L3FactoryResult>
}

function listRecentExplorationLinks(store: ExplorationStore | undefined, episodes: readonly EpisodeRecord[]): ExplorationEpisodeLink[] {
  if (store === undefined || episodes.length === 0) return []
  const links: ExplorationEpisodeLink[] = []
  const seenRuns = new Set<string>()
  for (const r of store.listRuns().slice(-6)) {
    if (seenRuns.has(r.runId)) continue
    seenRuns.add(r.runId)
    try {
      links.push(...store.listEpisodeLinks(r.runId))
    } catch { /* ignore */ }
  }
  return links
}

export function setupEvolutionRuntime(deps: SetupEvolutionRuntimeDeps): EvolutionRuntimeResult {
  const env = deps.env ?? process.env
  if (deps.metaAssets === undefined || deps.episodes === undefined) {
    return {}
  }
  const metaAssets = deps.metaAssets
  const episodes = deps.episodes

  const createReflectGenerator = () => {
    const cloudKey = deps.getCloudApiKey()
    let monthlySpent = 0
    if (deps.cost !== undefined) {
      try {
        monthlySpent = deps.cost.summary({
          sinceMs: startOfLocalMonth(Date.now()),
          capUsd: DEFAULT_EVOLUTION_MONTHLY_CAP_USD,
        }).totalUsd
      } catch { monthlySpent = 0 }
    }
    if (cloudKey !== undefined && monthlySpent < DEFAULT_EVOLUTION_MONTHLY_CAP_USD) {
      return {
        isLocal: false,
        price: resolvePriceForProvider(deps.endpoints.cloudProvider, deps.endpoints.primaryIsLocal, env),
        generator: new OpenAIGenerator({
          baseUrl: deps.endpoints.cloudBaseUrl,
          apiKey: cloudKey,
          model: deps.endpoints.cloudModel,
          timeoutMs: 45_000,
          maxTokens: 1200,
          disableThinking: false,
        }),
      }
    }
    const localTarget = resolveConsolidateOpenAiTarget(env)
    return {
      isLocal: true,
      price: resolvePriceForProvider(deps.endpoints.localProvider, deps.endpoints.primaryIsLocal, env),
      generator: new OpenAIGenerator({
        baseUrl: localTarget.baseUrl,
        model: localTarget.model ?? deps.endpoints.localModel,
        timeoutMs: 45_000,
        maxTokens: 1200,
        disableThinking: true,
      }),
    }
  }

  const runReflect = async (
    eps: readonly EpisodeRecord[],
    existingAssets: readonly MetaAssetSnapshot[],
    opts?: { maxProposals?: number; maxBudgetUsd?: number },
  ): Promise<LlmReflectResult> => {
    const { generator, price } = createReflectGenerator()
    const links = listRecentExplorationLinks(deps.explorationStore, eps)
    return reflectEpisodesWithLlm({
      episodes: eps,
      generator,
      existingAssets,
      explorationLinks: links,
      attemptLedgers: metaAssets.listAttemptLedgers({ limit: 8 }),
      enableCritique: true,
      arbiter: deps.arbiter,
      price,
      maxBudgetUsd: opts?.maxBudgetUsd ?? 0.1,
      maxProposals: opts?.maxProposals ?? 3,
    })
  }

  const schedulerEnabled = (env.PRTS_EVOLVE_SCHEDULER ?? 'on').trim().toLowerCase() !== 'off'
  const evolutionScheduler = schedulerEnabled
    ? attachEvolutionScheduler({
        metaAssets,
        episodes,
        ...(deps.events === undefined ? {} : { events: deps.events }),
        gpuMutex: deps.gpuMutex,
        hasActiveBackgroundWork: deps.hasActiveBackgroundWork,
        arbiter: deps.arbiter,
        ...(deps.cost === undefined ? {} : { cost: deps.cost }),
        proposeOnIdle: true,
        llmReflect: async (eps, existingAssets, signal) => {
          if (signal.aborted) return { proposals: [], spentUsd: 0 }
          const res = await runReflect(eps, existingAssets, { maxProposals: 2, maxBudgetUsd: 0.08 })
          return { proposals: res.proposals, spentUsd: res.spentUsd }
        },
      })
    : undefined
  if (evolutionScheduler !== undefined) {
    deps.disposables.add('schedulers', () => evolutionScheduler.dispose(), 'evolutionScheduler')
  }

  const runEvolutionReflect = async (opts?: { maxProposals?: number; maxBudgetUsd?: number }) => {
    const eps = episodes.list({ excludePrivate: true, limit: 200 })
    const res = await runReflect(eps, metaAssets.list(), opts)
    const softOnly = res.proposals.filter((p) => p.tier === undefined || p.tier === 'soft')
    const created = softOnly.length > 0 ? proposeDiagnosisAssets(metaAssets, softOnly) : []
    return {
      llmCalled: res.llmCalled,
      analyzedEpisodes: res.analyzedEpisodes,
      proposalsCreated: created.length,
      critiqueDroppedCount: res.critiqueDroppedCount ?? 0,
      spentUsd: res.spentUsd,
      model: res.model,
      abortedByBudget: res.abortedByBudget,
      ...(res.abortReason === undefined ? {} : { abortReason: res.abortReason }),
    }
  }

  const runL3Draft = deps.dataRoot === undefined
    ? undefined
    : async (req: L3DraftRequest): Promise<L3FactoryResult> => {
        const { generator } = createReflectGenerator()
        return runL3PluginFactory({
          dataRoot: deps.dataRoot!,
          metaAssets,
          generator: createOpenAiL3CodeGenerator(generator),
          request: req,
        })
      }

  return {
    ...(evolutionScheduler === undefined ? {} : { evolutionScheduler }),
    runEvolutionReflect,
    ...(runL3Draft === undefined ? {} : { runL3Draft }),
  }
}
