/**
 * 记忆运行面接线（自 `src/runtime/start.ts` 抽出）：
 * - 对话 turn 采集（`agent/inbox/claimed` / `agent/assistant-stream` / `agent/turn-stopping`），跳过合成会话；
 * - 向量嵌入解析、交叉编码器精排、向量索引预热与 `prts_memory_*` 工具；
 * - 后台巩固调度器（`attachMemoryScheduler`）与巩固后端启动自检。
 */
import { fileURLToPath } from 'node:url'
import type { CostArbiter } from '../../cost/index.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import {
  MemoryStore,
  OllamaEmbedder,
  OllamaGenerator,
  OpenAiCompatibleEmbedder,
  OpenAIGenerator,
  resolveEmbedGpuLayers,
  type PersonaScope,
  type TextGenerator,
} from '../../memory/index.ts'
import { PythonReranker } from '../../memory/rerank.ts'
import type { SilenceBudget } from '../../proactive/index.ts'
import type { LocalGpuMutex } from '../gpu-mutex.ts'
import {
  attachMemoryScheduler,
  createOllamaProbe,
  parseFactsLimit,
  parseRulesMaxTurns,
  probeConsolidateBackend,
  resolveConsolidateOpenAiTarget,
  resolveSummaryOpenAiTarget,
  type MemoryScheduler,
} from '../memory-scheduler.ts'
import { createMemoryTools } from '../memory-tools.ts'
import type { DisposeRegistry } from './disposables.ts'

function envNum(name: string, fallback: number): number {
  const raw = Number(process.env[name] ?? '')
  return Number.isFinite(raw) && raw > 0 ? raw : fallback
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (
      block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        ? String((block as { text?: unknown }).text ?? '')
        : ''
    ))
    .join('')
    .trim()
}

/**
 * Phase 2C：清洗多步助手回复入库文本。
 * - 单步：原样去首尾空白返回；
 * - 多步：若最后一步含实质正文（≥ 20 字），只保存干净的最后一步（丢弃前序工具前导碎念）；
 *   若最后一步不足 20 字，则将各非空步以双换行 `\n\n` 连接，避免无分隔粘连。
 */
export function finalizeAssistantTurnText(steps: readonly string[], finalStepMinChars = 20): string {
  const nonEmpty = steps.map((s) => s.trim()).filter((s) => s !== '')
  if (nonEmpty.length === 0) return ''
  if (nonEmpty.length === 1) return nonEmpty[0]!
  const last = nonEmpty[nonEmpty.length - 1]!
  if (last.length >= finalStepMinChars) return last
  return nonEmpty.join('\n\n')
}

export function attachMemoryTurnCapture(input: {
  memory?: MemoryStore
  events?: { on(name: string, fn: (...args: unknown[]) => void): () => void }
  silenceBudget: SilenceBudget
  isSyntheticMemorySession: (sid: string) => boolean
  disposables: DisposeRegistry
}): void {
  const { memory, events, silenceBudget, isSyntheticMemorySession, disposables } = input
  if (memory === undefined || events === undefined) return

  const offMemoryTurn = events.on('agent/inbox/claimed', ((payload: unknown) => {
    try {
      const p = payload as {
        agent?: { session?: { id?: string } }
        message?: { content?: unknown }
        turn?: number
      }
      const sessionId = p.agent?.session?.id
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (isSyntheticMemorySession(sessionId)) return
      const text = extractText(p.message?.content)
      if (text === '') return
      const nowMs = Date.now()
      silenceBudget.recordOwnerActivity(nowMs)
      memory.recordTurn({
        actor: 'system',
        sessionId,
        turnIndex: typeof p.turn === 'number' ? p.turn : 0,
        speaker: 'user',
        text,
        occurredAtMs: nowMs,
      })
    } catch (error) {
      console.error(`[prts] memory recordTurn failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }) as never)

  const assistantSteps = new Map<string, string[]>()

  const offMemoryAssistantStream = events.on('agent/assistant-stream', ((payload: unknown) => {
    try {
      const p = payload as {
        agent?: { session?: { id?: string } }
        frame?: { type?: string; chunk?: { type?: string; text?: string } }
      }
      const sid = p.agent?.session?.id
      if (typeof sid !== 'string' || sid === '') return
      if (isSyntheticMemorySession(sid)) return
      const frame = p.frame
      if (frame?.type === 'start') {
        const steps = assistantSteps.get(sid)
        if (steps === undefined) {
          assistantSteps.set(sid, [''])
        } else if (steps.length === 0 || steps[steps.length - 1] !== '') {
          steps.push('')
        }
        return
      }
      if (frame?.type !== 'chunk') return
      if (frame.chunk?.type === 'tool-call-delta') {
        const steps = assistantSteps.get(sid)
        if (steps !== undefined && steps.length > 0 && steps[steps.length - 1] !== '') {
          steps.push('')
        }
        return
      }
      if (frame.chunk?.type !== 'text-delta') return
      const text = frame.chunk.text
      if (typeof text !== 'string' || text === '') return
      let steps = assistantSteps.get(sid)
      if (steps === undefined || steps.length === 0) {
        steps = ['']
        assistantSteps.set(sid, steps)
      }
      steps[steps.length - 1] = `${steps[steps.length - 1]!}${text}`
    } catch (error) {
      console.error(`[prts] memory stream buffer failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }) as never)

  const offMemoryTurnStop = events.on('agent/turn-stopping', ((payload: unknown) => {
    try {
      const p = payload as { agent?: { session?: { id?: string } }; turn?: number }
      const sid = p.agent?.session?.id
      if (typeof sid !== 'string' || sid === '') return
      const steps = assistantSteps.get(sid) ?? []
      assistantSteps.delete(sid)
      const text = finalizeAssistantTurnText(steps)
      if (isSyntheticMemorySession(sid)) return
      if (text === '') return
      memory.recordTurn({
        actor: 'system',
        sessionId: sid,
        turnIndex: typeof p.turn === 'number' ? p.turn : 0,
        speaker: 'assistant',
        text,
        occurredAtMs: Date.now(),
      })
    } catch (error) {
      console.error(`[prts] memory recordTurn(assistant) failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }) as never)

  disposables.add('hooks', offMemoryTurnStop, 'offMemoryTurnStop')
  disposables.add('hooks', offMemoryAssistantStream, 'offMemoryAssistantStream')
  disposables.add('hooks', offMemoryTurn, 'offMemoryTurn')
}

export interface MemoryRetrievalSetup {
  ollamaUrl: string
  ollamaProbe: ReturnType<typeof createOllamaProbe>
  embedderResolver?: () => Promise<OllamaEmbedder | OpenAiCompatibleEmbedder | undefined>
  reranker?: PythonReranker
  cognitiveCompile: boolean
  cognitiveRecall: boolean
  cognitiveRecallOpts: Record<string, unknown>
  memoryTools?: ReturnType<typeof createMemoryTools>
}

export function setupMemoryRetrieval(input: {
  tools: { register(definition: unknown): () => void }
  memory?: MemoryStore
  meterGeneration: (g: TextGenerator) => TextGenerator
  disposables: DisposeRegistry
  personaScopeForSession?: (sessionId: string) => PersonaScope | undefined
}): MemoryRetrievalSetup {
  const { tools, memory, meterGeneration, disposables, personaScopeForSession } = input
  const ollamaUrl = process.env.PRTS_OLLAMA_URL ?? 'http://127.0.0.1:11434'
  const ollamaProbe = createOllamaProbe({ baseUrl: ollamaUrl })
  const embedBackend = process.env.PRTS_EMBED_BACKEND ?? 'ollama'
  const embedModel = process.env.PRTS_EMBED_MODEL ?? 'bge-m3'
  const embedUrl = process.env.PRTS_EMBED_URL
    ?? (embedBackend === 'openai' ? 'http://127.0.0.1:11435' : ollamaUrl)
  const embedderResolver = (process.env.PRTS_EMBED !== '1')
    ? undefined
    : async () => {
      if (embedBackend === 'openai') {
        return new OpenAiCompatibleEmbedder({ baseUrl: embedUrl, model: embedModel })
      }
      return (await ollamaProbe())
        ? new OllamaEmbedder({
          baseUrl: ollamaUrl,
          model: embedModel,
          gpuLayers: resolveEmbedGpuLayers(process.env.PRTS_EMBED_GPU_LAYERS),
        })
        : undefined
    }

  const reranker = process.env.PRTS_RERANK === '1'
    ? new PythonReranker({
      script: process.env.PRTS_RERANK_SCRIPT
        ?? fileURLToPath(new URL('../../../scripts/rerank-server.py', import.meta.url)),
      ...(process.env.PRTS_RERANK_PYTHON === undefined ? {} : { python: process.env.PRTS_RERANK_PYTHON }),
      ...(process.env.PRTS_RERANK_MODEL === undefined ? {} : { model: process.env.PRTS_RERANK_MODEL }),
      timeoutMs: envNum('PRTS_RERANK_TIMEOUT_MS', 10_000),
    })
    : undefined
  if (reranker !== undefined) disposables.add('aux-stores', () => reranker.close(), 'reranker')

  if (memory !== undefined && embedderResolver !== undefined) {
    try {
      const startedAt = Date.now()
      const warmed = memory.warmVectorIndex()
      const status = memory.vectorIndexStatus()
      const skipped = status.skipped > 0 ? `，跳过 ${status.skipped} 条（损坏或维度不符）` : ''
      console.error(`[prts] memory vector index warmed: ${warmed} rows / dim ${status.dimension} / ${Date.now() - startedAt} ms${skipped}`)
    } catch (error) {
      console.error(`[prts] memory vector index warm failed — 语义检索降级为 cap 50k 路径: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const cognitiveCompile = process.env.PRTS_COGNITIVE_COMPILE !== 'off'
  const cognitiveRecall = process.env.PRTS_COGNITIVE_RECALL !== 'off'
  const cognitiveRecallOpts = cognitiveRecall
    ? {
        policyQuota: 4,
        timelineQuota: 4,
        worldStateQuota: 4,
        policyMinSim: 0.50,
        worldStateMinSim: 0.52,
      }
    : {}

  const memoryTools = memory === undefined ? undefined : createMemoryTools(tools, {
    store: memory,
    ...(embedderResolver === undefined ? {} : { embedder: embedderResolver }),
    ...(reranker === undefined ? {} : { reranker }),
    ...(personaScopeForSession === undefined ? {} : { personaScopeForSession }),
    ...cognitiveRecallOpts,
    generator: async () => {
      const summaryTarget = resolveSummaryOpenAiTarget(process.env)
      return meterGeneration(new OpenAIGenerator({
        baseUrl: summaryTarget.baseUrl,
        model: summaryTarget.model,
      }))
    },
  })
  if (memoryTools !== undefined) disposables.add('hooks', () => memoryTools.dispose(), 'memoryTools')

  return {
    ollamaUrl,
    ollamaProbe,
    embedderResolver,
    reranker,
    cognitiveCompile,
    cognitiveRecall,
    cognitiveRecallOpts,
    memoryTools,
  }
}

export interface MemorySchedulerSetupResult {
  scheduler: MemoryScheduler | undefined
  invalidateProbe(): void
  runStartupProbe(): void
}

export function setupMemoryScheduler(input: {
  memory?: MemoryStore
  emotion?: EmotionStore
  gpuMutex: LocalGpuMutex
  arbiter: CostArbiter
  events?: { on(name: string, fn: (...args: unknown[]) => void): () => void }
  retrieval: MemoryRetrievalSetup
  meterGeneration: (g: TextGenerator) => TextGenerator
  disposables: DisposeRegistry
  /** 本地主模型正处于冷启动延迟重探活期时推迟事实抽取首探，避免启动瞬间误报不可达。 */
  deferStartupProbe?: boolean
  resolveSessionPersonaScope?: (sessionId: string) => PersonaScope
}): MemorySchedulerSetupResult {
  const { memory, emotion, gpuMutex, arbiter, events, retrieval, meterGeneration, disposables, resolveSessionPersonaScope } = input
  const consolidateModel = process.env.PRTS_CONSOLIDATE_MODEL
  const consolidateBackend = process.env.PRTS_CONSOLIDATE_BACKEND ?? 'ollama'
  const consolidateOpenAi = resolveConsolidateOpenAiTarget(process.env)
  if (consolidateBackend === 'openai' && consolidateOpenAi.migratedFromStrata) {
    console.error(
      `[prts] 巩固模型已从已退役的 qwen3.8-flash-next-iq3_xxs 自动迁移至 ${consolidateOpenAi.model}（${consolidateOpenAi.baseUrl}）`,
    )
  }
  const consolidateProbe = consolidateBackend === 'openai'
    ? createOllamaProbe({ baseUrl: consolidateOpenAi.baseUrl, path: '/models' })
    : retrieval.ollamaProbe

  const memoryScheduler = (memory === undefined || process.env.PRTS_CONSOLIDATE === 'off') ? undefined : attachMemoryScheduler({
    store: memory,
    gpuMutex,
    arbiter,
    events: events as { on(name: string, fn: (payload: unknown) => void): () => void } | undefined,
    ...(consolidateModel === undefined ? {} : {
      generator: async () => (await consolidateProbe())
        ? meterGeneration(consolidateBackend === 'openai'
          ? new OpenAIGenerator({
            baseUrl: consolidateOpenAi.baseUrl,
            model: consolidateOpenAi.model ?? 'qwen4-35b-a3b',
            timeoutMs: envNum('PRTS_CONSOLIDATE_TIMEOUT_MS', 60_000),
          })
          : new OllamaGenerator({
            baseUrl: retrieval.ollamaUrl,
            model: consolidateModel === '' ? 'q38-gsq-iq3s' : consolidateModel,
            timeoutMs: envNum('PRTS_CONSOLIDATE_TIMEOUT_MS', 60_000),
          }))
        : undefined,
    }),
    ...(retrieval.embedderResolver === undefined
      ? {}
      : { embedder: retrieval.embedderResolver, embedLimit: envNum('PRTS_EMBED_MAX', 200) }),
    idleMs: envNum('PRTS_CONSOLIDATE_IDLE_MS', 3000),
    rulesMaxTurns: parseRulesMaxTurns(process.env.PRTS_CONSOLIDATE_RULES_MAX),
    factsLimit: parseFactsLimit(process.env.PRTS_CONSOLIDATE_FACTS_MAX),
    compileCognitive: retrieval.cognitiveCompile,
    ...(resolveSessionPersonaScope === undefined ? {} : { resolveSessionPersonaScope }),
    ...(emotion === undefined ? {} : {
      currentValence: (atMs?: number) => {
        const windowMs = envNum('PRTS_EMOTION_PEAK_WINDOW_MS', 6 * 3_600_000)
        const hasTurnTime = typeof atMs === 'number' && Number.isFinite(atMs)
        const anchorMs = hasTurnTime ? atMs : Date.now()
        const untilMs = hasTurnTime ? atMs + 60_000 : undefined
        const peak = emotion.peakValenceSince(anchorMs - windowMs, untilMs)
        return peak ?? (hasTurnTime ? undefined : emotion.get()?.valence)
      },
    }),
  })
  if (memoryScheduler !== undefined) {
    disposables.add('schedulers', () => memoryScheduler.dispose(), 'memoryScheduler')
  }

  const runStartupProbe = (): void => {
    void probeConsolidateBackend()
      .then((probe) => { if (probe.warning !== null) console.error(probe.warning) })
      .catch(() => { /* 自检失败不改变启动结论 */ })
  }

  if (!input.deferStartupProbe) {
    runStartupProbe()
  }

  return {
    scheduler: memoryScheduler,
    invalidateProbe() {
      consolidateProbe.invalidate()
      retrieval.ollamaProbe.invalidate()
    },
    runStartupProbe,
  }
}
