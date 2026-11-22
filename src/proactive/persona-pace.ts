/**
 * 分人格主动节奏配置（ADR-09 / P3-a）：
 *
 * - `prts`：极简静默（每会话最多 1 次主动回忆、间隔 >= 4 轮、14 天冷却、不发纯情感关切）；
 * - `priestess`：放宽主动回忆与情感关切配额（每会话最多 4 次、间隔 >= 1 轮、3 天冷却、允许情感关切）；
 * - 其余/未知预设：沿用历史默认参数（每会话 2 次、间隔 >= 2 轮、7 天冷却）。
 *
 * 注意：人格差异化节奏始终受全局 `SilenceBudget` 统一沉默预算与专注静默硬闸门约束。
 */

export interface PersonaProactiveProfile {
  persona: string
  maxPerSession: number
  minTurnsBetween: number
  cooldownMs: number
  allowEmotionalCare: boolean
}

const DAY_MS = 86_400_000

const PRTS_PACE: PersonaProactiveProfile = {
  persona: 'prts',
  maxPerSession: 1,
  minTurnsBetween: 4,
  cooldownMs: 14 * DAY_MS,
  allowEmotionalCare: false,
}

const PRIESTESS_PACE: PersonaProactiveProfile = {
  persona: 'priestess',
  maxPerSession: 4,
  minTurnsBetween: 1,
  cooldownMs: 3 * DAY_MS,
  allowEmotionalCare: true,
}

const DEFAULT_PACE: PersonaProactiveProfile = {
  persona: 'default',
  maxPerSession: 2,
  minTurnsBetween: 2,
  cooldownMs: 7 * DAY_MS,
  allowEmotionalCare: false,
}

export function resolvePersonaProactiveProfile(
  activePersona: string | undefined,
  overrides: Partial<Omit<PersonaProactiveProfile, 'persona'>> = {},
): PersonaProactiveProfile {
  const key = (activePersona ?? '').trim().toLowerCase()
  const base = key === 'prts'
    ? PRTS_PACE
    : key === 'priestess'
      ? PRIESTESS_PACE
      : { ...DEFAULT_PACE, persona: key === '' ? 'default' : key }
  return {
    persona: base.persona,
    maxPerSession: overrides.maxPerSession ?? base.maxPerSession,
    minTurnsBetween: overrides.minTurnsBetween ?? base.minTurnsBetween,
    cooldownMs: overrides.cooldownMs ?? base.cooldownMs,
    allowEmotionalCare: overrides.allowEmotionalCare ?? base.allowEmotionalCare,
  }
}
