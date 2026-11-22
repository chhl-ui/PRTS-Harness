/** 工具结果与视觉多尺度卸载模块入口。 */
export { encodeSegment } from './encode.ts'
export { createSpillPolicy, type SpillPolicy, type SpillPolicyDeps, type SpillPolicyInput, type SpillPolicyResult } from './policy.ts'
export { retainText } from './retention.ts'
export { createLocalSpillStore, type LocalSpillStoreOptions } from './store.ts'
export type { SpillRef, SpillSaveInput, SpillStore } from './types.ts'
export {
  attachSpill,
  resolveSpillRoot,
  spillRootProblem,
  type AttachSpillOptions,
  type SpillAttachment,
} from './wiring.ts'
export {
  createVisualSpillStore,
  parseImageDimensions,
  type ImageDimensions,
  type VisualLoadResult,
  type VisualRegion,
  type VisualSpillInput,
  type VisualSpillRef,
  type VisualSpillStore,
  type VisualSpillStoreOptions,
} from './visual-spill.ts'
