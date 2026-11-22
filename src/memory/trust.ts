/**
 * P1-g / ADR-15 入境污点（`source_trust`）等级与单调聚合辅助。
 *
 * 信任梯度：`owner > local > external`。
 * 派生/巩固产出的条目必须取源集合的最小值 $\min(\text{trust})$，防止经巩固洗白 `external` 数据。
 */
import type { SourceTrust } from './types.ts'

const TRUST_RANK: Readonly<Record<SourceTrust, number>> = {
  external: 0,
  local: 1,
  owner: 2,
}

export function isValidSourceTrust(value: unknown): value is SourceTrust {
  return value === 'owner' || value === 'local' || value === 'external'
}

export function coerceSourceTrust(value: unknown, fallback: SourceTrust = 'local'): SourceTrust {
  return isValidSourceTrust(value) ? value : fallback
}

export function minSourceTrust(levels: readonly SourceTrust[]): SourceTrust {
  if (levels.length === 0) return 'local'
  let best: SourceTrust = levels[0]!
  for (let i = 1; i < levels.length; i++) {
    const next = levels[i]!
    if (TRUST_RANK[next] < TRUST_RANK[best]) best = next
  }
  return best
}
