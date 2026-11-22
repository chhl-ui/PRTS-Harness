/** V1-07 主动回忆入口。设计见 `docs/` 下的 V1-07 条目与 `src/proactive/store.ts` 头部。 */
export { openProactiveStore, DEFAULT_COOLDOWN_MS } from './store.ts'
export {
  createSilenceBudget,
  resolveSilenceBudgetConfig,
  type SilenceBudget,
  type SilenceBudgetChannel,
  type SilenceBudgetCheckInput,
  type SilenceBudgetCheckResult,
  type SilenceBudgetConfig,
  type SilenceBudgetDenyReason,
  type SilenceBudgetSnapshot,
} from './silence-budget.ts'
export {
  createExternalEventIntake,
  type EventFastPathRule,
  type ExternalEventDecision,
  type ExternalEventIntake,
  type ExternalEventIntakeConfig,
  type ExternalEventIntakeStats,
  type ExternalEventPriority,
  type RawExternalEvent,
  type SanitizedExternalEvent,
} from './event-intake.ts'
export type {
  ProactiveKind,
  ProactiveListQuery,
  ProactiveMention,
  ProactiveRecordInput,
  ProactiveStore,
} from './types.ts'
export {
  PRIESTESS_NOTE_HINT,
  evaluatePriestessNoteTrigger,
  openPriestessNoteStore,
  type PriestessNote,
  type PriestessNoteMeta,
  type PriestessNoteStatus,
  type PriestessNoteStore,
  type PriestessTriggerDecision,
  type PriestessTriggerInput,
  type UnlockPriestessNotesResult,
} from './priestess-note.ts'
export {
  resolvePersonaProactiveProfile,
  type PersonaProactiveProfile,
} from './persona-pace.ts'
