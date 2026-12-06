/** 记忆模块入口。设计见 `docs/design-memory-v1.md`。 */
export {
  MemoryStore, escapeLike, resolveFactMinImportance, resolvePersonaScope, visiblePersonaScopes,
  BASELINE_FACT_IMPORTANCE, DEFAULT_FACT_MIN_IMPORTANCE,
} from './store.ts'
export { MemVectorIndex, type VectorEntry, type VectorHit } from './vector-index.ts'
export { SCHEMA, openMemoryDb } from './schema.ts'
export { applyMemoryEvent } from './fold.ts'
export { parseTime } from './time.ts'
export { tokenize } from './tokenize.ts'
export {
  OllamaEmbedder, OpenAiCompatibleEmbedder, resolveEmbedGpuLayers,
  cosineSimilarity, decodeVector, encodeVector, type Embedder,
} from './embedding.ts'
export { extractEntities, normalizeKey, type EntityKind, type ExtractedEntity } from './extract.ts'
export {
  consolidationStats, readConsolidationCursor, runConsolidation, consolidateProfiles,
  type ConsolidateOptions, type ConsolidateResult,
  type ConsolidateModelOptions, type ConsolidateModelResult,
} from './consolidate.ts'
export { OllamaGenerator, OpenAIGenerator, extractJsonArray, type TextGenerator } from './generate.ts'
export {
  buildFactPrompt, parseFacts, extractFacts,
  type ExtractedFact, type FactPromptTurn,
} from './consolidate-facts.ts'
export {
  buildObserverPrompt, parseObserverOutput, runObserver, sanitizeFactSlot,
  type ObservationPriority, type ObserverTurn, type ObservedFact,
  type ObservedPreference, type ObservedNote, type ObserverOutput,
} from './observer.ts'
export {
  DEFAULT_TIER1_OBS_BUDGET, runReflector,
  type RunReflectorOptions, type RunReflectorResult,
} from './reflector.ts'
export {
  buildSessionCardsPrompt, parseSessionCards, applySessionCards, distillSessions, distillSessionOnEnd,
  type ParsedSessionCards, type SessionPreference, type SessionState,
  type ApplyCardsResult, type SessionDistillRow, type SessionDistillTotals,
} from './session-cards.ts'
export { writeProfile, writeSummary, type WriteProfileInput, type WriteSummaryInput } from './write.ts'
export {
  decayedImportance, shouldRetire,
  IMPORTANCE_HALF_LIFE_DAYS, RETIRE_IMPORTANCE_FLOOR, RETIRE_MIN_AGE_DAYS,
  type RetireCandidate,
} from './lifecycle.ts'
export type {
  ActorKind,
  AssertFactInput,
  ConfirmationBasis,
  ContextManifestEntry,
  ContextManifestTierTokens,
  FactMeta,
  InjectionRecord,
  MemoryEventKind,
  MemoryEventRow,
  MemoryHit,
  MemoryQuery,
  ObservationRow,
  ObservationTier,
  Origin,
  PersonaScope,
  PinnedFactView,
  RecordObservationInput,
  Provenance,
  RecallPath,
  RecentSummary,
  RecentTurn,
  RecordInjectionInput,
  RetentionClass,
  SourceTrust,
  TurnEntityMention,
  UpdateSpokenOffsetInput,
  CreateIntentInput,
  IntentRow,
  IntentStatus,
  VectorOwnerKind,
  ForgetPlan,
  ForgetResult,
} from './types.ts'
export { isValidSourceTrust, coerceSourceTrust, minSourceTrust } from './trust.ts'
export { findForOwner, forgetFlow, correctFlow } from './forget-flow.ts'
export type { OwnerHit, ForgetFlowResult } from './forget-flow.ts'
export { looksLikeCorrection } from './correction.ts'
export {
  readMemoryHeadSeq,
  detectWritebackConflicts,
  hasProtectedSlotOwner,
  commitWithBaseSeq,
  type WritebackScope,
  type WritebackConflictKind,
  type WritebackConflict,
} from './optimistic-writeback.ts'
export {
  parseConstraintsFromText,
  extractSlideOutConstraints,
  type SlideOutTurnInput,
  type ParsedConstraint,
  type ExtractedConstraint,
} from './slideout-constraints.ts'
export {
  organizeReading, renderReading,
  type ReadingDeps, type ReadingCard, type ReadingRender,
} from './reading.ts'
export {
  compilePolicyRules,
  listActivePolicyRules,
  searchActivePolicyRules,
  type CompilePolicyOptions,
  type ListPolicyOptions,
  type SearchPolicyOptions,
} from './policy-mem.ts'
export {
  compileTimeline,
  queryTimeline,
  type CompileTimelineOptions,
  type QueryTimelineOptions,
} from './timeline.ts'
export {
  canonicalizeSubjectNorm,
  isAdditiveWorldSlot,
  compileWorldModel,
  listActiveWorldStates,
  searchActiveWorldStates,
  getWorldStateHistory,
  type CompileWorldModelOptions,
  type ListWorldStatesOptions,
  type SearchWorldStatesOptions,
} from './world-model.ts'
export {
  compileCognitiveProjections,
  type CompileCognitiveOptions,
} from './cognitive-compiler.ts'
export type {
  PolicyRuleRow,
  TimelineEventRow,
  WorldStateRow,
  CompileStageResult,
  CognitiveCompileResult,
} from './types.ts'
