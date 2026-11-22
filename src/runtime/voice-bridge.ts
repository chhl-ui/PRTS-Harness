/**
 * 语音插件 Barge-in 协议桥接（ADR-16 / P3-c）：
 *
 * 将语音端点发来的打断（Barge-in）与播报进度同步到受保护记忆链（`spoken_offset`）：
 * 1. 立即调用 TTS 取消与当前会话 abort 钩子停播并中止飞行中的回合；
 * 2. 将 `spokenOffset` 钳制到 `[0, fullText.length]`；
 * 3. 调用 `MemoryStore.updateSpokenOffset` 把实际听觉边界写入只追加事件链；
 * 4. 经 `onReceipt` 向流式窗口注入极简 `[owner-ui]` 听觉边界回执，防止模型误以为
 *    已经把未播报完的后半段全说出口。
 */
import type { MemoryStore } from '../memory/index.ts'
import type { VoiceState, VoiceStatePush } from './owner-protocol.ts'

export interface VoiceTtsAdapter {
  cancel(sessionId: string): void
}

export interface VoiceBridgeDeps {
  memory?: MemoryStore
  tts?: VoiceTtsAdapter
  onAbortSession?: (sessionId: string) => boolean
  onReceipt?: (sessionId: string, receipt: string) => void
  onStatePush?: (push: VoiceStatePush) => void
}

export interface VoiceSpeakingEntry {
  sessionId: string
  turnId: string
  fullText: string
  spokenOffset: number
  state: VoiceState
}

export interface VoiceBargeInInput {
  sessionId: string
  spokenOffset: number
  turnId?: string
  userUtterance?: string
}

export interface VoiceBargeInResult {
  sessionId: string
  turnId?: string
  spokenOffset: number
  heardExcerpt: string
  unheardChars: number
  persistedOffset: boolean
}

export interface VoiceBridge {
  beginSpeaking(sessionId: string, opts: { turnId: string; fullText: string }): void
  updateProgress(sessionId: string, spokenOffset: number): void
  finishSpeaking(sessionId: string): void
  bargeIn(input: VoiceBargeInInput): VoiceBargeInResult
  stateOf(sessionId: string): VoiceSpeakingEntry | undefined
}

function clampOffset(raw: number, maxLen?: number): number {
  const n = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0
  return maxLen === undefined ? n : Math.min(n, Math.max(0, maxLen))
}

function excerptTail(text: string, maxChars = 48): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  return `…${trimmed.slice(trimmed.length - maxChars)}`
}

export function createVoiceBridge(deps: VoiceBridgeDeps = {}): VoiceBridge {
  const active = new Map<string, VoiceSpeakingEntry>()

  const emitState = (sessionId: string, state: VoiceState, spokenOffset: number, turnId?: string): void => {
    try {
      deps.onStatePush?.({
        type: 'voice.state',
        sessionId,
        state,
        spokenOffset,
        ...(turnId === undefined ? {} : { turnId }),
      })
    } catch { /* 推送失败不阻断语音桥接 */ }
  }

  return {
    beginSpeaking(sessionId, opts): void {
      if (sessionId.trim() === '') return
      const entry: VoiceSpeakingEntry = {
        sessionId,
        turnId: opts.turnId,
        fullText: opts.fullText,
        spokenOffset: 0,
        state: 'speaking',
      }
      active.set(sessionId, entry)
      emitState(sessionId, 'speaking', 0, opts.turnId)
    },

    updateProgress(sessionId, spokenOffset): void {
      const entry = active.get(sessionId)
      if (entry === undefined) return
      const clamped = clampOffset(spokenOffset, entry.fullText.length)
      if (clamped > entry.spokenOffset) {
        entry.spokenOffset = clamped
      }
    },

    finishSpeaking(sessionId): void {
      const entry = active.get(sessionId)
      if (entry === undefined) return
      entry.spokenOffset = entry.fullText.length
      entry.state = 'idle'
      if (deps.memory !== undefined && entry.turnId !== '') {
        try {
          deps.memory.updateSpokenOffset({
            actor: 'system',
            turnId: entry.turnId,
            spokenOffset: entry.spokenOffset,
          })
        } catch { /* ignore */ }
      }
      emitState(sessionId, 'idle', entry.spokenOffset, entry.turnId)
    },

    bargeIn(input): VoiceBargeInResult {
      const sessionId = input.sessionId.trim()
      if (sessionId === '') {
        throw new Error('voice-bridge: bargeIn 需要非空 sessionId')
      }

      try { deps.tts?.cancel(sessionId) } catch { /* 停播失败继续中止 */ }
      try { deps.onAbortSession?.(sessionId) } catch { /* 中止失败继续落 offset */ }

      const entry = active.get(sessionId)
      let turnId = input.turnId ?? entry?.turnId
      let fullText = entry?.fullText

      if ((turnId === undefined || fullText === undefined) && deps.memory !== undefined) {
        try {
          const turns = deps.memory.turnsForSession(sessionId, { limit: 200 })
          for (let i = turns.length - 1; i >= 0; i -= 1) {
            const t = turns[i]
            if (turnId !== undefined ? t.turnId === turnId : t.speaker === 'assistant') {
              turnId = t.turnId
              fullText = t.text
              break
            }
          }
        } catch { /* ignore lookup failure */ }
      }

      const clamped = clampOffset(input.spokenOffset, fullText?.length)
      const heardText = fullText === undefined ? '' : fullText.slice(0, clamped)
      const heardExcerpt = fullText === undefined ? '' : excerptTail(heardText)
      const unheardChars = fullText === undefined ? 0 : Math.max(0, fullText.length - clamped)

      if (entry !== undefined) {
        entry.spokenOffset = clamped
        entry.state = 'interrupted'
      }

      let persistedOffset = false
      if (deps.memory !== undefined && turnId !== undefined && turnId !== '') {
        try {
          deps.memory.updateSpokenOffset({
            actor: 'system',
            turnId,
            spokenOffset: clamped,
          })
          persistedOffset = true
        } catch {
          persistedOffset = false
        }
      }

      const excerptPart = heardExcerpt === '' ? '' : `（听到「${heardExcerpt}」止）`
      const unheardPart = unheardChars > 0 ? `，剩余 ${unheardChars} 字未播报` : ''
      const utterancePart = input.userUtterance ? `；打断插话：「${input.userUtterance.trim()}」` : ''
      const receipt = `语音播报在第 ${clamped} 字符处被博士打断${excerptPart}${unheardPart}${utterancePart}`

      try { deps.onReceipt?.(sessionId, receipt) } catch { /* ignore receipt failure */ }
      emitState(sessionId, 'interrupted', clamped, turnId)

      return {
        sessionId,
        ...(turnId === undefined ? {} : { turnId }),
        spokenOffset: clamped,
        heardExcerpt,
        unheardChars,
        persistedOffset,
      }
    },

    stateOf(sessionId): VoiceSpeakingEntry | undefined {
      return active.get(sessionId)
    },
  }
}
