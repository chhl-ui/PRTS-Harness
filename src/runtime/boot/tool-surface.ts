/**
 * Wave 4 · 模型工具面、工具档案与外部插件/MCP 装配（自 `src/runtime/start.ts` 抽出，零 Cordis/DSH）：
 * - `toolProfileStateFor` / `profiledTools`（adaptive / full 档位门控）；
 * - 内置 `prts_*` 工具集（守住 `toolNames` 权威回执与 45 工具契约）；
 * - 托管 L3 插件（`loadManagedL3Plugins`）与 MCP 服务（`attachManagedMcpServers`）；
 * - 离屏时钟工具白名单 `clockRegisteredTools`。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Authority } from '../../authority/index.ts'
import type { CostArbiter } from '../../cost/index.ts'
import {
  createExplorationTools,
  type ExplorationBlackboard,
  type ExplorationRunner,
  type ExplorationStore,
} from '../../exploration/index.ts'
import type { KbStore } from '../../kb/index.ts'
import type { Ledger, TaskId } from '../../ledger/index.ts'
import type { MemoryStore } from '../../memory/index.ts'
import type { MetaAssetGraph, PolicyBundle, SkillStore } from '../../skills/index.ts'
import { createAcademicTools } from '../academic-tools.ts'
import { createArtifactTools } from '../artifact-tools.ts'
import { createDocInspectTool } from '../doc-inspect-tool.ts'
import { createFanoutTools, type FanoutTools } from '../fanout-tools.ts'
import type { LocalGpuMutex } from '../gpu-mutex.ts'
import { createIntentTools } from '../intent-tools.ts'
import { createKbTools } from '../kb-tools.ts'
import type { LedgerHooks } from '../ledger-wiring.ts'
import type { MetaAssetInjection } from '../meta-asset-inject.ts'
import { createSessionTools } from '../session-tools.ts'
import { createSkillTools } from '../skill-tools.ts'
import { createSubtaskTool } from '../subtask.ts'
import { createStepAllocator, createTaskTools } from '../task-tools.ts'
import {
  createProfiledToolRegistry,
  resolveToolProfileMode,
  type SessionToolProfileState,
  type ToolProfileMode,
} from '../tool-profile.ts'
import { attachFreeWebSearch } from '../web-search-free.ts'
import { registerWebSearch } from '../web-search.ts'
import { createWebTools } from '../web-tools.ts'
import type { WorkerRouteResolver } from '../worker-routing.ts'
import type { DisposeRegistry } from './disposables.ts'
import type { RuntimeHostSeam, RuntimeToolRegistry } from './host-seam.ts'
import { loadManagedL3Plugins } from './l3-plugins.ts'
import { attachManagedMcpServers, type McpRuntimeHandle } from './mcp-wiring.ts'

export interface BaseToolSurfaceResult {
  toolProfileMode: ToolProfileMode
  toolProfileStateFor: (sid: string) => SessionToolProfileState
  profiledTools: RuntimeToolRegistry
  draftTaskForSession: (sessionId: string) => TaskId | undefined
  taskToolNames: readonly string[]
  webToolNames: readonly string[]
  academicToolNames: readonly string[]
  sessionToolNames: readonly string[]
}

export function wireBaseToolSurface(input: {
  host: RuntimeHostSeam
  dataRoot: string
  workspace: string
  ledger: Ledger
  authority: Authority
  memory?: MemoryStore
  kb?: KbStore
  skills?: SkillStore
  explorationStore?: ExplorationStore
  explorationRunner?: ExplorationRunner
  stepAllocator: ReturnType<typeof createStepAllocator>
  disposables: DisposeRegistry
}): BaseToolSurfaceResult {
  const {
    host,
    dataRoot,
    workspace,
    ledger,
    authority,
    memory,
    kb,
    skills,
    explorationStore,
    explorationRunner,
    stepAllocator,
    disposables,
  } = input

  const toolProfileMode = resolveToolProfileMode(process.env.PRTS_TOOL_PROFILE)
  const toolProfileStateFor = (sid: string): SessionToolProfileState => {
    const bound = ledger.taskForSession(sid)
    const hasBoundTask = bound !== undefined && bound.phase !== 'done' && bound.phase !== 'cancelled'
    const taskPhase = hasBoundTask ? bound.phase as SessionToolProfileState['taskPhase'] : undefined
    const hasRetryableSteps = hasBoundTask
      && ledger.steps(bound.id).some((s) => s.status === 'failed' || s.status === 'unknown')
    const isExplorationSession = explorationRunner?.isExplorationSession(sid) ?? false
    const hasExplorationRun = hasBoundTask
      && explorationStore !== undefined
      && explorationStore.listRuns({ taskId: bound.id }).length > 0
    const hasKbDocuments = kb !== undefined && kb.listDocuments().length > 0
    const hasCandidateSkills = skills !== undefined && skills.list({ phase: 'candidate' }).length > 0
    const hasActiveSkills = skills !== undefined && skills.list({ phase: 'active' }).length > 0
    const hasRetiredSkills = skills !== undefined && skills.list({ phase: 'retired' }).length > 0
    return {
      hasBoundTask,
      ...(taskPhase === undefined ? {} : { taskPhase }),
      hasRetryableSteps,
      hasExplorationRun,
      isExplorationSession,
      isSubagent: authority.isSubagentSession(sid),
      hasKbDocuments,
      hasCandidateSkills,
      hasActiveSkills,
      hasRetiredSkills,
    }
  }
  const profiledTools = createProfiledToolRegistry(host.tools as never, {
    mode: toolProfileMode,
    stateForSession: toolProfileStateFor,
  }) as RuntimeToolRegistry

  const taskTools = createTaskTools(profiledTools, {
    ledger,
    allocator: stepAllocator,
    workspace,
    authority,
  })
  disposables.add('hooks', () => taskTools.dispose(), 'taskTools')

  const firecrawlKey = (() => {
    try {
      return readFileSync(join(dataRoot, 'secrets', 'firecrawl.key'), 'utf8').trim()
    } catch {
      return ''
    }
  })()
  const webTools = firecrawlKey === '' ? undefined : createWebTools(host.tools, { apiKey: firecrawlKey })
  if (webTools !== undefined) disposables.add('hooks', () => webTools.dispose(), 'webTools')

  const academicTools = createAcademicTools(host.tools, { authority })
  disposables.add('hooks', () => academicTools.dispose(), 'academicTools')

  const webSearchRegistry = host.services.get('deepseekLlmApiExtensions') as { register(field: string, provider: unknown): unknown } | undefined
  const webSearchOff = registerWebSearch(webSearchRegistry)
  if (webSearchOff !== undefined) disposables.add('hooks', () => webSearchOff(), 'webSearchOff')

  const freeWebSearchOff = attachFreeWebSearch(host.services.get('web') as { registerSearchProvider?(p: never): () => void } | undefined)
  if (freeWebSearchOff !== undefined) disposables.add('hooks', () => freeWebSearchOff(), 'freeWebSearchOff')

  const sessionTools = createSessionTools(host.tools, memory === undefined ? {} : { store: memory })
  disposables.add('hooks', () => sessionTools.dispose(), 'sessionTools')

  return {
    toolProfileMode,
    toolProfileStateFor,
    profiledTools,
    draftTaskForSession: (sessionId: string) => taskTools.draftTaskForSession(sessionId),
    taskToolNames: taskTools.names,
    webToolNames: webTools?.names ?? [],
    academicToolNames: academicTools.names,
    sessionToolNames: sessionTools.names,
  }
}

export interface ExtendedToolSurfaceResult {
  fanoutTools: FanoutTools
  pluginToolNames: readonly string[]
  mcp: McpRuntimeHandle
  skillToolNames: readonly string[]
  kbToolNames: readonly string[]
  artifactToolNames: readonly string[]
  docInspectToolNames: readonly string[]
  subtaskToolNames: readonly string[]
  fanoutToolNames: readonly string[]
}

export async function wireExtendedToolSurface(input: {
  host: RuntimeHostSeam
  profiledTools: RuntimeToolRegistry
  dataRoot: string
  workspace: string
  ledger: Ledger
  authority: Authority
  skills?: SkillStore
  kb?: KbStore
  metaAssets?: MetaAssetGraph
  policyBundle: PolicyBundle
  arbiter: CostArbiter
  gpuMutex: LocalGpuMutex
  isLocalModel: boolean
  workerRouteResolver: WorkerRouteResolver
  onWorkerSessionRoute: (sid: string, provider: string, model: string) => void
  ledgerHooks: LedgerHooks
  disposables: DisposeRegistry
}): Promise<ExtendedToolSurfaceResult> {
  const {
    host,
    profiledTools,
    dataRoot,
    workspace,
    ledger,
    authority,
    skills,
    kb,
    metaAssets,
    policyBundle,
    arbiter,
    gpuMutex,
    isLocalModel,
    workerRouteResolver,
    onWorkerSessionRoute,
    ledgerHooks,
    disposables,
  } = input

  const skillTools = skills === undefined ? undefined : createSkillTools(profiledTools, { store: skills })
  if (skillTools !== undefined) disposables.add('hooks', () => skillTools.dispose(), 'skillTools')

  const kbTools = kb === undefined ? undefined : createKbTools(profiledTools, { store: kb, authority })
  if (kbTools !== undefined) disposables.add('hooks', () => kbTools.dispose(), 'kbTools')

  const artifactTools = createArtifactTools(host.tools, { workspace, authority })
  disposables.add('hooks', () => artifactTools.dispose(), 'artifactTools')

  const docInspectTool = createDocInspectTool(host.tools, { workspace, authority })
  disposables.add('hooks', () => docInspectTool.dispose(), 'docInspectTool')

  const subtaskTool = createSubtaskTool(host.tools, {
    ctx: host.services,
    authority,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
    resolveWorkerRoute: workerRouteResolver,
    onSessionRoute: onWorkerSessionRoute,
    gpuMutex,
    parentTurnStartedAtMs: (sid) => ledgerHooks.turnStartedAtMs(sid),
    allowedTools: policyBundle.subtaskAllowedTools,
  })
  disposables.add('hooks', () => subtaskTool.dispose(), 'subtaskTool')

  const fanoutTools = createFanoutTools(profiledTools, {
    ctx: host.services,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
    resolveWorkerRoute: workerRouteResolver,
    onSessionRoute: onWorkerSessionRoute,
    arbiter,
    gpuMutex,
    allowedTools: policyBundle.subtaskAllowedTools,
    parentTurnStartedAtMs: (sid) => ledgerHooks.turnStartedAtMs(sid),
    isLocalBackend: isLocalModel,
  })
  disposables.add('hooks', () => fanoutTools.dispose(), 'fanoutTools')

  const l3Plugins = await loadManagedL3Plugins(host.tools, {
    dataRoot,
    workspace,
    authority,
    ...(metaAssets === undefined ? {} : { metaAssets }),
    onWarning: (msg) => console.error(`[prts] ${msg}`),
  })
  disposables.add('hooks', () => l3Plugins.dispose(), 'l3Plugins')

  const mcp = await attachManagedMcpServers({
    ctx: host.rawCtx as never,
    dataRoot,
    workspace,
    authority,
    onWarning: (msg) => console.error(`[prts] ${msg}`),
  })
  disposables.add('hooks', () => mcp.dispose(), 'mcpServers')

  return {
    fanoutTools,
    pluginToolNames: l3Plugins.names,
    mcp,
    skillToolNames: skillTools?.names ?? [],
    kbToolNames: kbTools?.names ?? [],
    artifactToolNames: artifactTools.names,
    docInspectToolNames: docInspectTool.names,
    subtaskToolNames: subtaskTool.names,
    fanoutToolNames: fanoutTools.names,
  }
}

export function wireExplorationToolSet(input: {
  host: RuntimeHostSeam
  profiledTools: RuntimeToolRegistry
  dataRoot: string
  workspace: string
  ledger: Ledger
  authority: Authority
  kb?: KbStore
  explorationStore?: ExplorationStore
  explorationBlackboard?: ExplorationBlackboard
  explorationRunner?: ExplorationRunner
  workerRouteResolver: WorkerRouteResolver
  onWorkerSessionRoute: (sid: string, provider: string, model: string) => void
  metaAssetInjection?: MetaAssetInjection
  disposables: DisposeRegistry
}): readonly string[] {
  const {
    host,
    profiledTools,
    dataRoot,
    workspace,
    ledger,
    authority,
    kb,
    explorationStore,
    explorationBlackboard,
    explorationRunner,
    workerRouteResolver,
    onWorkerSessionRoute,
    metaAssetInjection,
    disposables,
  } = input
  if (
    explorationStore === undefined
    || explorationBlackboard === undefined
    || explorationRunner === undefined
  ) {
    return []
  }
  const explorationTools = createExplorationTools(profiledTools, {
    runner: explorationRunner,
    blackboard: explorationBlackboard,
    store: explorationStore,
    ledger,
    authority,
    workspace,
    ...(kb === undefined ? {} : { kb }),
    ctx: host.services,
    dataRoot,
    provider: 'deepseek-official',
    model: process.env.PRTS_LLM_MODEL ?? 'deepseek-chat',
    resolveWorkerRoute: workerRouteResolver,
    onSessionRoute: onWorkerSessionRoute,
    ...(metaAssetInjection === undefined ? {} : { metaAssetInjection }),
  })
  disposables.add('hooks', () => explorationTools.dispose(), 'explorationTools')
  return explorationTools.names
}

export function wireIntentToolSet(input: {
  host: RuntimeHostSeam
  memory?: MemoryStore
  disposables: DisposeRegistry
}): readonly string[] {
  if (input.memory === undefined) return []
  const intentTools = createIntentTools(input.host.tools, { store: input.memory })
  input.disposables.add('hooks', () => intentTools.dispose(), 'intentTools')
  return intentTools.names
}

export function collectToolSurfaceManifest(parts: {
  base: BaseToolSurfaceResult
  memoryToolNames: readonly string[]
  intentToolNames: readonly string[]
  extended: ExtendedToolSurfaceResult
  explorationToolNames: readonly string[]
}): { toolNames: readonly string[]; clockRegisteredTools: ReadonlySet<string> } {
  const toolNames = [
    ...parts.base.taskToolNames,
    ...parts.memoryToolNames,
    ...parts.intentToolNames,
    ...parts.base.sessionToolNames,
    ...parts.base.webToolNames,
    ...parts.base.academicToolNames,
    ...parts.extended.skillToolNames,
    ...parts.extended.kbToolNames,
    ...parts.extended.artifactToolNames,
    ...parts.extended.docInspectToolNames,
    ...parts.extended.subtaskToolNames,
    ...parts.extended.fanoutToolNames,
    ...parts.explorationToolNames,
  ]
  const clockRegisteredTools = new Set<string>([
    ...parts.base.taskToolNames,
    ...parts.memoryToolNames,
    ...parts.base.sessionToolNames,
    ...parts.intentToolNames,
    ...parts.extended.skillToolNames,
    ...parts.base.webToolNames,
    ...parts.base.academicToolNames,
  ])
  return { toolNames, clockRegisteredTools }
}
