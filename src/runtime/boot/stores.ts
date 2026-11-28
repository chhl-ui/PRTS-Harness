/**
 * 运行时全量 SQLite 存储开闭、链校验、策略加载与销毁登记（自 `src/runtime/start.ts` 抽出）。
 *
 * 每个打开的存储句柄在创建处立即登记到 `DisposeRegistry` 对应阶段：
 *   - `core`：`coreDb` / `authority` / `ledger`（LIFO → 先 ledger、再 authority、最后 coreDb）
 *   - `cost`：`cost`
 *   - `memory`：`memory`
 *   - `aux-stores`：`kb` / `skills` / `emotion` / `proactiveMentions` / `priestessNotes` / `reminders` / `metaAssets` / `explorationStore` / `episodes`
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { AuditLog } from '../../audit/index.ts'
import { Authority } from '../../authority/index.ts'
import { openCoreDb } from '../../core/init.ts'
import { assertStartupSafe } from '../../core/startup-check.ts'
import {
  consolidationPriceFromEnv,
  openCostStore,
  withGenerationCost,
  type CostStore,
} from '../../cost/index.ts'
import { resolveCostCap, type CostCapConfig } from '../../cost/gate.ts'
import { createDeviceTwinRegistry, type DeviceTwinRegistry } from '../../devices/index.ts'
import { EmotionStore } from '../../emotion/index.ts'
import { ExplorationStore } from '../../exploration/index.ts'
import { KbStore } from '../../kb/index.ts'
import { Ledger } from '../../ledger/index.ts'
import { MemoryStore, type TextGenerator } from '../../memory/index.ts'
import {
  openPriestessNoteStore,
  openProactiveStore,
  type PriestessNoteStore,
  type ProactiveStore,
} from '../../proactive/index.ts'
import { openReminderStore, type ReminderStore } from '../../reminders/index.ts'
import {
  loadActivePolicyBundle,
  MetaAssetGraph,
  resolveExplorationPolicy,
  SkillStore,
  type PolicyBundle,
} from '../../skills/index.ts'
import { resolveSpillRoot } from '../../spill/wiring.ts'
import type { LocalThinkingPolicy } from '../anthropic-sse-compat.ts'
import { EpisodeStore } from '../episode-recorder.ts'
import type { DisposeRegistry } from './disposables.ts'

export interface OpenRuntimeStoresInput {
  dataRoot: string
  workspace: string
  dbPath?: string
  memoryDbPath?: string
  disposables: DisposeRegistry
  setThinkingPolicy?: (p: LocalThinkingPolicy) => void
}

export interface RuntimeStores {
  dbPath: string
  ledger: Ledger
  authority: Authority
  memory?: MemoryStore
  kb?: KbStore
  skills?: SkillStore
  emotion?: EmotionStore
  proactiveMentions?: ProactiveStore
  priestessNotes?: PriestessNoteStore
  reminders?: ReminderStore
  cost?: CostStore
  costGateConfig: CostCapConfig
  meterGeneration: (g: TextGenerator) => TextGenerator
  spillRoot: string
  metaAssets?: MetaAssetGraph
  loadedPolicy: ReturnType<typeof loadActivePolicyBundle>
  policyBundle: PolicyBundle
  explorationPolicy: ReturnType<typeof resolveExplorationPolicy>
  devices: DeviceTwinRegistry
  explorationStore?: ExplorationStore
  episodes?: EpisodeStore
}

export function openRuntimeStores(input: OpenRuntimeStoresInput): RuntimeStores {
  const { dataRoot, workspace, disposables } = input

  const dbPath = input.dbPath ?? process.env.PRTS_DB ?? join(dataRoot, 'core.sqlite')
  assertStartupSafe(dbPath)
  const coreDb = openCoreDb(dbPath)
  const ledger = Ledger.fromDb(coreDb)
  try {
    const recovered = ledger.recoverOnStartup()
    if (recovered.length > 0) {
      console.error(
        `[prts] 启动恢复：${recovered.length} 个中断的步骤已标记 unknown`
        + '（任务仍 active，用 /task-bind <taskId> 接回本会话）',
      )
    }
  } catch (error) {
    console.error(`[prts] 启动恢复失败：${error instanceof Error ? error.message : String(error)}`)
  }

  let memory: MemoryStore | undefined
  try {
    mkdirSync(dataRoot, { recursive: true })
    memory = MemoryStore.open(input.memoryDbPath ?? process.env.PRTS_MEMORY_DB ?? join(dataRoot, 'memory.sqlite'))
    const chain = memory.verifyChain()
    if (!chain.ok) {
      console.error(`[prts] memory chain broken at seq ${chain.brokenAtSeq} — memory disabled for this run`)
      memory.close()
      memory = undefined
    }
  } catch (error) {
    console.error(`[prts] memory store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (memory !== undefined) disposables.add('memory', () => memory!.close(), 'memory')

  let kb: KbStore | undefined
  try {
    kb = KbStore.open(process.env.PRTS_KB_DB ?? join(dataRoot, 'kb.sqlite'))
  } catch (error) {
    console.error(`[prts] kb store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (kb !== undefined) disposables.add('aux-stores', () => kb!.close(), 'kb')

  let skills: SkillStore | undefined
  try {
    skills = SkillStore.open(process.env.PRTS_SKILLS_DB ?? join(dataRoot, 'skills.sqlite'))
    const chain = skills.verifyChain()
    if (!chain.ok) {
      console.error(`[prts] skills chain broken at seq ${chain.brokenAtSeq} — skills disabled for this run`)
      skills.close()
      skills = undefined
    }
  } catch (error) {
    console.error(`[prts] skills store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (skills !== undefined) disposables.add('aux-stores', () => skills!.close(), 'skills')

  let emotion: EmotionStore | undefined
  try {
    emotion = EmotionStore.open(process.env.PRTS_EMOTION_DB ?? join(dataRoot, 'emotion.sqlite'))
    const chain = emotion.verifyChain()
    if (!chain.ok) {
      console.error(`[prts] emotion chain broken at seq ${chain.brokenAtSeq} — 情感面停用`)
      emotion.close()
      emotion = undefined
    }
  } catch (error) {
    console.error(`[prts] emotion store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (emotion !== undefined) disposables.add('aux-stores', () => emotion!.close(), 'emotion')

  let proactiveMentions: ProactiveStore | undefined
  try {
    proactiveMentions = openProactiveStore(process.env.PRTS_PROACTIVE_DB ?? join(dataRoot, 'proactive.sqlite'))
  } catch (error) {
    console.error(`[prts] proactive store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (proactiveMentions !== undefined) {
    disposables.add('aux-stores', () => proactiveMentions!.close(), 'proactiveMentions')
  }

  let priestessNotes: PriestessNoteStore | undefined
  try {
    priestessNotes = openPriestessNoteStore(process.env.PRTS_PROACTIVE_DB ?? join(dataRoot, 'proactive.sqlite'))
  } catch (error) {
    console.error(`[prts] priestess notes unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (priestessNotes !== undefined) {
    disposables.add('aux-stores', () => priestessNotes!.close(), 'priestessNotes')
  }

  let reminders: ReminderStore | undefined
  try {
    reminders = openReminderStore(process.env.PRTS_REMINDER_DB ?? join(dataRoot, 'reminders.sqlite'))
  } catch (error) {
    console.error(`[prts] reminder store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (reminders !== undefined) disposables.add('aux-stores', () => reminders!.close(), 'reminders')

  let cost: CostStore | undefined
  try {
    cost = openCostStore(process.env.PRTS_COST_DB ?? join(dataRoot, 'cost.sqlite'))
  } catch (error) {
    console.error(`[prts] cost store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (cost !== undefined) disposables.add('cost', () => cost!.close(), 'cost')

  const costCap = resolveCostCap()
  for (const problem of costCap.problems) console.error(`[prts] ${problem}`)
  const costGateConfig: CostCapConfig = {
    ...(costCap.capUsd === undefined ? {} : { capUsd: costCap.capUsd }),
    ...(costCap.sinceMs === undefined ? {} : { sinceMs: costCap.sinceMs }),
  }
  if (costCap.capUsd !== undefined) {
    console.error(`[prts] 费用闸门已启用：上限 $${costCap.capUsd.toFixed(4)}`
      + `（${costCap.sinceMs === undefined ? '全部历史' : `自 ${new Date(costCap.sinceMs).toISOString()} 起算`}）`)
  }
  const consolidationPrice = consolidationPriceFromEnv()
  const meterGeneration = (g: TextGenerator): TextGenerator =>
    cost === undefined ? g : withGenerationCost(g, { cost, price: consolidationPrice })

  const spillRoot = resolveSpillRoot(dataRoot)
  const netAllowHosts = (process.env.PRTS_NET_ALLOW ?? '')
    .split(',').map((h) => h.trim()).filter((h) => h !== '')

  const authority = Authority.fromAudit(AuditLog.fromDb(coreDb), {
    workspaceRoots: [workspace],
    protectedRoots: [dataRoot],
    spillRoots: [spillRoot],
    ...(netAllowHosts.length === 0 ? {} : { netAllowHosts }),
  })
  // core 阶段内 LIFO：先关 ledger、再关 authority、最后关 coreDb。
  disposables.add('core', () => coreDb.close(), 'coreDb')
  disposables.add('core', () => authority.close(), 'authority')
  disposables.add('core', () => ledger.close(), 'ledger')

  let metaAssets: MetaAssetGraph | undefined
  try {
    metaAssets = MetaAssetGraph.open(
      process.env.PRTS_META_ASSETS_DB ?? join(dataRoot, 'meta-assets.sqlite'),
      { auditLog: authority.auditLog },
    )
    const chain = metaAssets.verifyChain()
    if (!chain.ok) {
      console.error(`[prts] meta-assets chain broken at seq ${chain.brokenAtSeq} — meta-assets disabled for this run`)
      metaAssets.close()
      metaAssets = undefined
    }
  } catch (error) {
    console.error(`[prts] meta-assets store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (metaAssets !== undefined) disposables.add('aux-stores', () => metaAssets!.close(), 'metaAssets')

  const loadedPolicy = loadActivePolicyBundle(metaAssets)
  const policyBundle = loadedPolicy.bundle
  const explorationPolicy = resolveExplorationPolicy(policyBundle)
  input.setThinkingPolicy?.(policyBundle.localThinkingBudget)
  const devices: DeviceTwinRegistry = createDeviceTwinRegistry({ auditLog: authority.auditLog })
  if (netAllowHosts.length > 0) {
    console.error(`[prts] net 白名单已启用（${netAllowHosts.length} 项）：这些域名下的联网动作不再逐次审批`)
  }

  let explorationStore: ExplorationStore | undefined
  try {
    explorationStore = ExplorationStore.open(join(dataRoot, 'exploration.sqlite'))
  } catch (error) {
    console.error(`[prts] exploration store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (explorationStore !== undefined) {
    disposables.add('aux-stores', () => explorationStore!.close(), 'explorationStore')
  }

  let episodes: EpisodeStore | undefined
  try {
    episodes = EpisodeStore.open(process.env.PRTS_EPISODES_DB ?? join(dataRoot, 'episodes.sqlite'))
  } catch (error) {
    console.error(`[prts] episodes store unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (episodes !== undefined) disposables.add('aux-stores', () => episodes!.close(), 'episodes')

  return {
    dbPath,
    ledger,
    authority,
    memory,
    kb,
    skills,
    emotion,
    proactiveMentions,
    priestessNotes,
    reminders,
    cost,
    costGateConfig,
    meterGeneration,
    spillRoot,
    metaAssets,
    loadedPolicy,
    policyBundle,
    explorationPolicy,
    devices,
    explorationStore,
    episodes,
  }
}
