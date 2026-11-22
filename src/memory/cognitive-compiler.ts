/**
 * P1-e / ADR-02 · 认知编译器统一编排器（`PolicyMem` → `Timeline` → `WorldModel`）。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { TextGenerator } from './generate.ts'
import { compilePolicyRules } from './policy-mem.ts'
import { compileTimeline } from './timeline.ts'
import type { CognitiveCompileResult, Origin } from './types.ts'
import { compileWorldModel } from './world-model.ts'

export interface CompileCognitiveOptions {
  scope?: string
  origin?: Origin
  limit?: number
  nowMs?: number
  generator?: TextGenerator
}

export async function compileCognitiveProjections(
  db: DatabaseSync,
  opts: CompileCognitiveOptions = {},
): Promise<CognitiveCompileResult> {
  const policy = await compilePolicyRules(db, {
    ...(opts.scope === undefined ? {} : { scope: opts.scope }),
    ...(opts.origin === undefined ? {} : { origin: opts.origin }),
    ...(opts.limit === undefined ? {} : { limit: opts.limit }),
    ...(opts.nowMs === undefined ? {} : { nowMs: opts.nowMs }),
    ...(opts.generator === undefined ? {} : { generator: opts.generator }),
  })
  const timeline = compileTimeline(db, {
    ...(opts.scope === undefined ? {} : { scope: opts.scope }),
    ...(opts.origin === undefined ? {} : { origin: opts.origin }),
    ...(opts.limit === undefined ? {} : { limit: opts.limit }),
    ...(opts.nowMs === undefined ? {} : { nowMs: opts.nowMs }),
  })
  const worldModel = compileWorldModel(db, {
    ...(opts.scope === undefined ? {} : { scope: opts.scope }),
    ...(opts.origin === undefined ? {} : { origin: opts.origin }),
    ...(opts.limit === undefined ? {} : { limit: opts.limit }),
    ...(opts.nowMs === undefined ? {} : { nowMs: opts.nowMs }),
  })
  return { policy, timeline, worldModel }
}
