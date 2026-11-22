/**
 * Egress 出境凭据防火墙 & 本地 L0/L1 节点降级联动（ADR-15 / E6 / P2-d）：
 *
 * 硬不变量：
 * 1. 只扫描、绝不静默改写/脱敏原始载荷；
 * 2. 错误消息与命中清单中只含脱敏预览（`maskedPreview`），严禁回显完整密钥原文；
 * 3. `tool-egress` 命中凭据恒阻断；`llm-egress` 仅在配置开启 `autoRerouteLocal`（或调用显式传
 *    `allowLocalReroute`）且本机 `localFallback` 启用并可达时返回 `reroute-local` 指示切至本地 Strata，
 *    否则 fail-closed 阻断并提示可用的本地降级信息。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  DEFAULT_LOCAL_FALLBACK,
  readLocalFallback,
  resolveLocalFallback,
  type LocalFallbackConfig,
  type ModelProfileId,
} from './model-profile.ts'

export type EgressTarget = 'tool-egress' | 'llm-egress'

export interface EgressFinding {
  ruleId: string
  label: string
  /** 脱敏片段（如前 4 位 + `***` + 后 2 位），严禁包含完整密钥原文。 */
  maskedPreview: string
  fieldPath: string
}

export interface LocalFallbackRoute {
  profile: ModelProfileId
  tier: 'L0' | 'L1'
  safeContextWindow: number
  disableDualLoop: boolean
  enforceGpuMutex: boolean
}

export type EgressDecision =
  | { action: 'allow' }
  | {
    action: 'block'
    findings: readonly EgressFinding[]
    reason: string
    localFallbackAvailable: boolean
  }
  | {
    action: 'reroute-local'
    findings: readonly EgressFinding[]
    reason: string
    localRoute: LocalFallbackRoute
  }

export interface EgressInspectRequest {
  target: EgressTarget
  payload: unknown
  sessionId?: string
  tool?: string
  /** 仅对 `llm-egress` 生效；`tool-egress` 命中凭据始终阻断。 */
  allowLocalReroute?: boolean
}

export interface EgressFirewallOptions {
  dataRoot?: string
  secretsDir?: string
  extraSecrets?: readonly { label: string; value: string }[]
  autoRerouteLocal?: boolean
  localFallback?: Partial<LocalFallbackConfig>
  env?: Record<string, string | undefined>
  isLocalNodeReachable?: () => boolean
  onViolation?: (decision: Exclude<EgressDecision, { action: 'allow' }>, req: EgressInspectRequest) => void
}

export interface EgressFirewall {
  inspect(req: EgressInspectRequest): EgressDecision
  reloadSecrets(): number
  secretCount(): number
}

interface SecretEntry {
  label: string
  value: string
}

interface PatternRule {
  ruleId: string
  label: string
  regex: RegExp
}

const MIN_SECRET_LENGTH = 8
const MAX_SCAN_DEPTH = 16

const BUILTIN_CREDENTIAL_RULES: readonly PatternRule[] = [
  {
    ruleId: 'pem-private-key',
    label: 'PEM Private Key',
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/,
  },
  {
    ruleId: 'openai-deepseek-key',
    label: 'API Key (sk-*)',
    regex: /\bsk-[A-Za-z0-9_-]{20,}\b/,
  },
  {
    ruleId: 'github-token',
    label: 'GitHub Token',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  {
    ruleId: 'aws-access-key',
    label: 'AWS Access Key',
    regex: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    ruleId: 'firecrawl-key',
    label: 'Firecrawl Key (fc-*)',
    regex: /\bfc-[A-Za-z0-9]{16,}\b/,
  },
  {
    ruleId: 'bearer-token',
    label: 'Authorization Bearer Token',
    regex: /\bBearer\s+[A-Za-z0-9._-]{24,}\b/,
  },
]

function maskValue(raw: string): string {
  const t = raw.trim()
  if (t.length <= 8) return '***'
  return `${t.slice(0, 4)}***${t.slice(-2)}`
}

function loadSecretsFromDir(dirPath: string | undefined): SecretEntry[] {
  if (dirPath === undefined || !existsSync(dirPath)) return []
  let stat
  try {
    stat = statSync(dirPath)
  } catch {
    return []
  }
  if (!stat.isDirectory()) return []

  const entries: SecretEntry[] = []
  let names: string[]
  try {
    names = readdirSync(dirPath).sort()
  } catch {
    return []
  }

  for (const name of names) {
    if (name.startsWith('.') || name.endsWith('.tmp')) continue
    const full = join(dirPath, name)
    try {
      const st = statSync(full)
      if (!st.isFile() || st.size > 128 * 1024) continue
      const content = readFileSync(full, 'utf8').trim()
      if (content.length >= MIN_SECRET_LENGTH) {
        entries.push({ label: `secret:${name}`, value: content })
      }
    } catch {
      // 单个 unreadable 文件不破坏防火墙初始化
    }
  }
  return entries
}

export function createEgressFirewall(opts: EgressFirewallOptions = {}): EgressFirewall {
  const secretsDir = opts.secretsDir ?? (opts.dataRoot !== undefined ? join(opts.dataRoot, 'secrets') : undefined)
  let secrets: SecretEntry[] = []

  const reloadSecrets = (): number => {
    const loaded = loadSecretsFromDir(secretsDir)
    if (opts.extraSecrets !== undefined) {
      for (const item of opts.extraSecrets) {
        if (typeof item?.value === 'string' && item.value.trim().length >= MIN_SECRET_LENGTH) {
          loaded.push({ label: item.label || 'extra-secret', value: item.value.trim() })
        }
      }
    }
    secrets = loaded
    return secrets.length
  }
  reloadSecrets()

  const resolveFbConfig = (): LocalFallbackConfig => {
    if (opts.localFallback !== undefined) {
      return resolveLocalFallback(opts.localFallback, opts.env ?? {})
    }
    if (opts.dataRoot !== undefined) {
      return readLocalFallback(opts.dataRoot, opts.env)
    }
    return { ...DEFAULT_LOCAL_FALLBACK }
  }

  return {
    reloadSecrets,
    secretCount(): number {
      return secrets.length
    },

    inspect(req: EgressInspectRequest): EgressDecision {
      const findings: EgressFinding[] = []
      const seenFindingKeys = new Set<string>()
      const visited = new WeakSet<object>()

      const recordFinding = (finding: EgressFinding): void => {
        const key = `${finding.ruleId}\0${finding.label}\0${finding.fieldPath}`
        if (seenFindingKeys.has(key)) return
        seenFindingKeys.add(key)
        findings.push(finding)
      }

      const scanText = (text: string, fieldPath: string): void => {
        if (text === '') return
        for (const sec of secrets) {
          if (text.includes(sec.value)) {
            recordFinding({
              ruleId: 'secret-file-match',
              label: sec.label,
              maskedPreview: maskValue(sec.value),
              fieldPath,
            })
          }
        }
        for (const rule of BUILTIN_CREDENTIAL_RULES) {
          const match = rule.regex.exec(text)
          if (match !== null) {
            recordFinding({
              ruleId: rule.ruleId,
              label: rule.label,
              maskedPreview: maskValue(match[0]),
              fieldPath,
            })
          }
        }
      }

      const walk = (val: unknown, fieldPath: string, depth: number): void => {
        if (depth > MAX_SCAN_DEPTH || val === null || val === undefined) return
        if (typeof val === 'string') {
          scanText(val, fieldPath)
          return
        }
        if (typeof val !== 'object') return
        if (visited.has(val)) return
        visited.add(val)

        if (Array.isArray(val)) {
          for (let i = 0; i < val.length; i += 1) {
            walk(val[i], `${fieldPath}[${i}]`, depth + 1)
          }
          return
        }
        if (val instanceof Uint8Array || val instanceof ArrayBuffer) {
          const buf = val instanceof ArrayBuffer ? Buffer.from(val) : Buffer.from(val.buffer, val.byteOffset, val.byteLength)
          scanText(buf.toString('utf8'), fieldPath)
          return
        }
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          const nextPath = fieldPath === '$' ? `$.${k}` : `${fieldPath}.${k}`
          walk(v, nextPath, depth + 1)
        }
      }

      walk(req.payload, '$', 0)
      if (findings.length === 0) {
        return { action: 'allow' }
      }

      const fb = resolveFbConfig()
      const localReachable = opts.isLocalNodeReachable?.() ?? true
      const localAvailable = fb.enabled && localReachable
      const summaryLabels = [...new Set(findings.map((f) => `${f.label}(${f.maskedPreview})`))].join(', ')

      if (
        req.target === 'llm-egress'
        && (req.allowLocalReroute ?? (opts.autoRerouteLocal === true))
        && localAvailable
      ) {
        const tier: 'L0' | 'L1' = fb.targetProfile === 'strata' ? 'L0' : 'L1'
        const decision: Exclude<EgressDecision, { action: 'allow' }> = {
          action: 'reroute-local',
          findings,
          reason: `egress-firewall: 检测到敏感凭据 [${summaryLabels}]，已自动降级路由至本地 ${tier} 节点（${fb.targetProfile}，安全窗口=${fb.safeContextWindow}，不向公网发送）`,
          localRoute: {
            profile: fb.targetProfile,
            tier,
            safeContextWindow: fb.safeContextWindow,
            disableDualLoop: fb.disableDualLoop,
            enforceGpuMutex: fb.enforceGpuMutex,
          },
        }
        try { opts.onViolation?.(decision, req) } catch { /* 回调异常不掩盖拦截结果 */ }
        return decision
      }

      const hint = req.target === 'llm-egress' && localAvailable
        ? `；可降级至本地节点 (${fb.targetProfile}, safeWindow=${fb.safeContextWindow})`
        : ''
      const decision: Exclude<EgressDecision, { action: 'allow' }> = {
        action: 'block',
        findings,
        reason: `egress-firewall: 检测到敏感凭据 [${summaryLabels}]，已阻断出境（未静默改写）${hint}`,
        localFallbackAvailable: localAvailable,
      }
      try { opts.onViolation?.(decision, req) } catch { /* 回调异常不掩盖拦截结果 */ }
      return decision
    },
  }
}
