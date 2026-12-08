/**
 * Wave 4 · 后端健康心跳、大输出卸载、错误/情感信号与退出蒸馏装配（自 `src/runtime/start.ts` 抽出，零 Cordis/DSH）：
 * - 冷启动延迟重探活（`attachDelayedModelReprobe`）与运行期独立心跳（`attachModelBackendHeartbeat`）；
 * - 大输出卸载（`attachSpill`）；
 * - 错误报告与情感信号接线（`createEmotionSignals` / `attachErrorReporter` / `agent/turn-stopping`）；
 * - 会话退出卡片蒸馏器（`createSessionDistiller`）。
 */
import type { Authority } from '../../authority/index.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import {
  distillSessionOnEnd,
  OpenAIGenerator,
  type MemoryStore,
  type SessionDistillRow,
} from '../../memory/index.ts'
import { attachSpill } from '../../spill/wiring.ts'
import { createEmotionSignals } from '../emotion-signals.ts'
import { attachErrorReporter } from '../error-report.ts'
import type { LocalGpuMutex } from '../gpu-mutex.ts'
import { resolveConsolidateOpenAiTarget, type MemoryScheduler } from '../memory-scheduler.ts'
import {
  attachDelayedModelReprobe,
  attachModelBackendHeartbeat,
  clampContextWindow,
  type ModelBackendHeartbeatHandle,
  type ModelBackendStatus,
} from '../model-probe.ts'
import type { DisposeRegistry } from './disposables.ts'
import type { RuntimeHostSeam } from './host-seam.ts'

export function wireBackendHealthMonitors(input: {
  deferLocalColdStartProbe: boolean
  startupProbe: ModelBackendStatus
  modelProbe: () => Promise<ModelBackendStatus>
  memorySchedulerSetup: {
    scheduler?: MemoryScheduler
    invalidateProbe(): void
    runStartupProbe(): void
  }
  disposables: DisposeRegistry
}): ModelBackendHeartbeatHandle {
  const {
    deferLocalColdStartProbe,
    startupProbe,
    modelProbe,
    memorySchedulerSetup,
    disposables,
  } = input

  if (deferLocalColdStartProbe) {
    const delayedReprobe = attachDelayedModelReprobe({
      initialStatus: startupProbe,
      probe: modelProbe,
      maxDurationMs: process.env.PRTS_LOCAL_BACKEND_STARTING === '1' ? 180_000 : 60_000,
      onReady: (st) => {
        const ctxNote = st.maxContext !== undefined ? `, n_ctx=${st.maxContext}` : ''
        console.error(`[prts] 本地模型后端延迟重探活已就绪（${st.baseUrl ?? 'local'}${ctxNote}）`)
        const windowClamp = clampContextWindow(Number(process.env.DSH_CONTEXT_WINDOW ?? '1000000'), st)
        if (windowClamp.note !== null) {
          console.error(windowClamp.note)
          process.env.DSH_CONTEXT_WINDOW = String(windowClamp.window)
        }
        memorySchedulerSetup.invalidateProbe()
        memorySchedulerSetup.runStartupProbe()
        void memorySchedulerSetup.scheduler?.runOnce()
      },
    })
    disposables.add('schedulers', () => delayedReprobe.dispose(), 'delayedModelReprobe')
  }

  // 运行期模型后端独立心跳：仅监控本地/自定义 DEEPSEEK_BASE_URL（官方端点纯 no-op）；
  // 连续失败达到阈值时发 up→down 跃迁事件，绝不在空闲期自动 spawn 抢显存。
  const modelBackendHeartbeat = attachModelBackendHeartbeat({
    initialStatus: startupProbe,
    probe: modelProbe,
  })
  const offHeartbeatSync = modelBackendHeartbeat.onTransition((ev) => {
    if (ev.from === 'down' && ev.to === 'up') {
      const windowClamp = clampContextWindow(Number(process.env.DSH_CONTEXT_WINDOW ?? '1000000'), ev.status)
      if (windowClamp.note !== null) {
        console.error(windowClamp.note)
        process.env.DSH_CONTEXT_WINDOW = String(windowClamp.window)
      }
      memorySchedulerSetup.invalidateProbe()
    }
  })
  disposables.add('schedulers', () => {
    offHeartbeatSync()
    modelBackendHeartbeat.dispose()
  }, 'modelBackendHeartbeat')

  return modelBackendHeartbeat
}

export function wireSpillAndSignals(input: {
  host: RuntimeHostSeam
  dataRoot: string
  spillRoot: string
  authority: Authority
  emotion?: EmotionStore
  disposables: DisposeRegistry
}): void {
  const { host, dataRoot, spillRoot, authority, emotion, disposables } = input

  const spillWiring = attachSpill(
    host.hooks,
    {
      dataRoot,
      root: spillRoot,
      protectedRoots: authority.protectedRootPaths(),
      workspaceRoots: authority.workspaceRootPaths(),
      warn: (message: string) => console.warn(message),
    },
  )
  disposables.add('hooks', () => spillWiring.dispose(), 'spillWiring')

  const emotionSignals = emotion === undefined ? undefined : createEmotionSignals({ store: emotion })
  const detachErrorReporter = attachErrorReporter(host.rawCtx as never, emotionSignals === undefined
    ? {}
    : { onReport: (entry) => emotionSignals.onError(entry) })
  disposables.add('hooks', detachErrorReporter, 'detachErrorReporter')

  const detachTurnStop = emotionSignals === undefined || host.events === undefined
    ? undefined
    : host.events.on('agent/turn-stopping', (payload) => {
      const p = payload as { turn?: unknown }
      emotionSignals.onTurnStopping({ turn: typeof p.turn === 'number' ? p.turn : -1 })
    })
  disposables.add('hooks', detachTurnStop, 'detachTurnStop')
}

export function createSessionDistiller(input: {
  memory?: MemoryStore
  gpuMutex: LocalGpuMutex
}): (sessionId: string) => Promise<SessionDistillRow | undefined> {
  const { memory, gpuMutex } = input
  return async function distillSessionCards(sessionId: string): Promise<SessionDistillRow | undefined> {
    if (process.env.PRTS_DISTILL_ON_EXIT === '0' || memory === undefined) return undefined
    const timeoutMs = Number(process.env.PRTS_DISTILL_TIMEOUT_MS ?? '30000')
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000
    let gpuRelease: (() => void) | undefined
    if (gpuMutex.enabled) {
      const waitCtrl = new AbortController()
      const waitTimer = setTimeout(() => waitCtrl.abort(new Error('distillSessionCards: gpu wait timeout')), effectiveTimeoutMs)
      try {
        gpuRelease = await gpuMutex.acquireBackground('session-distill', waitCtrl.signal)
      } finally {
        clearTimeout(waitTimer)
      }
    }
    try {
      const target = resolveConsolidateOpenAiTarget(process.env)
      const generator = new OpenAIGenerator({
        baseUrl: target.baseUrl,
        model: target.model ?? 'qwen4-35b-a3b',
        timeoutMs: effectiveTimeoutMs,
        maxTokens: 640,
      })
      return await distillSessionOnEnd(memory, sessionId, { generator })
    } finally {
      gpuRelease?.()
    }
  }
}
