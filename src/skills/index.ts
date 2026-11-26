/** V1-09 进化（技能与经验）：模块入口。 */
export { SkillStore } from './store.ts'
export { applySkillEvent } from './fold.ts'
export { openSkillDb } from './schema.ts'
export type {
  OfferRecord,
  SkillActor,
  SkillEvaluation,
  SkillEventKind,
  SkillEventRow,
  SkillId,
  SkillPhase,
  SkillProposal,
  SkillRef,
  SkillSnapshot,
  SkillVerdict,
} from './types.ts'
export {
  MetaAssetGraph,
  SENTINEL_ACTOR,
  type AssetActor,
  type AssetKind,
  type AssetPhase,
  type AssetTier,
  type CapabilityManifest,
  type EvolutionGateReceipt,
  type MetaAssetProposal,
  type MetaAssetRef,
  type MetaAssetSnapshot,
  type ParetoMetricsSummary,
  type StructuralSearchHit,
  type StructuralSearchOptions,
} from './meta-graph.ts'
export {
  evaluateAssetMetabolism,
  runEvolutionGate,
  type EvolutionGateOptions,
  type EvolutionGateRunResult,
  evaluateParetoDominance,
  summarizeParetoMetrics,
  type MetabolismAction,
  type MetabolismOptions,
  type MetabolismRecommendation,
  type ReplaySample,
  type ReplaySampleKind,
  type SampleEvalResult,
  type SampleEvaluator,
} from './evolution-gate.ts'
export {
  buildPolicyBundleProposal,
  DEFAULT_POLICY_BUNDLE,
  L0_SAFE_SUBTASK_TOOLS,
  loadActivePolicyBundle,
  POLICY_BUNDLE_STEP_PREFIX,
  validateAndClampPolicyBundle,
  type PolicyBundle,
} from './policy-bundle.ts'
