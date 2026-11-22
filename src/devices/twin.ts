/**
 * 物理设备 Digital Twin 状态核对注册表与高危安全联锁（C09 / P3-d）。
 */
import { randomUUID } from 'node:crypto'
import type { AuditLog } from '../audit/index.ts'
import { canonicalJson, sha256hex } from '../chain/index.ts'
import { raise } from '../ledger/errors.ts'
import type {
  DeviceActor,
  DeviceConfirmationToken,
  DeviceDescriptor,
  DeviceTimeoutEvent,
  DeviceTwinRecord,
  SetDesiredOptions,
} from './types.ts'

export interface DeviceTwinRegistryDeps {
  auditLog?: AuditLog
  now?: () => number
  defaultTokenTtlMs?: number
  onFailSafe?: (record: DeviceTwinRecord, reason: string) => Promise<void> | void
}

export interface DeviceTwinRegistry {
  register(descriptor: DeviceDescriptor): DeviceTwinRecord
  issueConfirmation(
    actor: DeviceActor,
    deviceId: string,
    desiredState: Record<string, unknown>,
    opts?: { ttlMs?: number; nowMs?: number },
  ): DeviceConfirmationToken
  setDesired(
    actor: DeviceActor,
    deviceId: string,
    desiredState: Record<string, unknown>,
    opts?: SetDesiredOptions,
  ): Promise<DeviceTwinRecord>
  reportObserved(
    deviceId: string,
    observedState: Record<string, unknown>,
    opts?: { nowMs?: number },
  ): Promise<DeviceTwinRecord>
  checkTimeouts(nowMs?: number): Promise<DeviceTimeoutEvent[]>
  forceSafeState(actor: DeviceActor, deviceId: string, reason: string, nowMs?: number): Promise<DeviceTwinRecord>
  get(deviceId: string): DeviceTwinRecord | undefined
  list(): DeviceTwinRecord[]
}

const DEFAULT_TOKEN_TTL_MS = 120_000

function cloneObj(obj: Record<string, unknown>): Record<string, unknown> {
  return structuredClone(obj)
}

function diffFields(desired: Record<string, unknown>, observed: Record<string, unknown>): string[] {
  const keys = new Set<string>([...Object.keys(desired), ...Object.keys(observed)])
  const diffs: string[] = []
  for (const k of [...keys].sort()) {
    if (canonicalJson(desired[k]) !== canonicalJson(observed[k])) {
      diffs.push(k)
    }
  }
  return diffs
}

function hashState(state: Record<string, unknown>): string {
  return sha256hex(canonicalJson(state))
}

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    raise('INVALID_INPUT', `${field} must be a non-empty string`)
  }
  return value.trim()
}

export function createDeviceTwinRegistry(deps: DeviceTwinRegistryDeps = {}): DeviceTwinRegistry {
  const now = deps.now ?? Date.now
  const defaultTokenTtlMs = deps.defaultTokenTtlMs ?? DEFAULT_TOKEN_TTL_MS
  const devices = new Map<string, DeviceTwinRecord>()
  const tokens = new Map<string, DeviceConfirmationToken>()

  const mustDevice = (deviceId: string): DeviceTwinRecord => {
    const rec = devices.get(deviceId)
    if (rec === undefined) raise('NOT_FOUND', `device not found: ${deviceId}`)
    return rec
  }

  const snapshot = (rec: DeviceTwinRecord): DeviceTwinRecord => ({
    descriptor: {
      ...rec.descriptor,
      safeState: cloneObj(rec.descriptor.safeState),
      ...(rec.descriptor.capabilities === undefined ? {} : { capabilities: [...rec.descriptor.capabilities] }),
    },
    desired: cloneObj(rec.desired),
    desiredVersion: rec.desiredVersion,
    desiredAtMs: rec.desiredAtMs,
    observed: cloneObj(rec.observed),
    observedAtMs: rec.observedAtMs,
    status: rec.status,
    driftFields: [...rec.driftFields],
    ...(rec.lastError === undefined ? {} : { lastError: rec.lastError }),
  })

  const triggerFailSafe = async (rec: DeviceTwinRecord, reason: string, atMs: number): Promise<void> => {
    rec.desired = cloneObj(rec.descriptor.safeState)
    rec.desiredVersion += 1
    rec.desiredAtMs = atMs
    rec.status = 'failed-safe'
    rec.lastError = reason
    rec.driftFields = diffFields(rec.desired, rec.observed)

    try {
      await deps.onFailSafe?.(snapshot(rec), reason)
    } catch { /* 安全回调失败不掩盖状态回退与审计 */ }

    try {
      deps.auditLog?.append({ kind: 'system', component: 'devices' }, {
        kind: 'device.fail-safe-triggered',
        deviceId: rec.descriptor.deviceId,
        reason,
      })
    } catch { /* ignore audit error */ }
  }

  return {
    register(descriptor): DeviceTwinRecord {
      const deviceId = nonEmpty(descriptor?.deviceId, 'deviceId')
      const name = nonEmpty(descriptor?.name, 'name')
      const kind = nonEmpty(descriptor?.kind, 'kind')
      if (descriptor.riskLevel !== 'low' && descriptor.riskLevel !== 'medium' && descriptor.riskLevel !== 'high') {
        raise('INVALID_INPUT', `invalid riskLevel: ${String(descriptor.riskLevel)}`)
      }
      if (!Number.isFinite(descriptor.reconcileTimeoutMs) || descriptor.reconcileTimeoutMs <= 0) {
        raise('INVALID_INPUT', 'reconcileTimeoutMs must be a positive finite number')
      }
      if (descriptor.safeState === null || typeof descriptor.safeState !== 'object' || Array.isArray(descriptor.safeState)) {
        raise('INVALID_INPUT', 'safeState must be an object')
      }

      const safeState = cloneObj(descriptor.safeState)
      const observed = descriptor.initialObserved !== undefined ? cloneObj(descriptor.initialObserved) : {}
      const drift = descriptor.initialObserved !== undefined ? diffFields(safeState, observed) : []
      const status = descriptor.initialObserved === undefined
        ? 'offline'
        : (drift.length === 0 ? 'synced' : 'drifted')

      const rec: DeviceTwinRecord = {
        descriptor: {
          deviceId,
          name,
          kind,
          riskLevel: descriptor.riskLevel,
          safeState,
          reconcileTimeoutMs: descriptor.reconcileTimeoutMs,
          ...(descriptor.capabilities === undefined ? {} : { capabilities: [...descriptor.capabilities] }),
        },
        desired: cloneObj(safeState),
        desiredVersion: 0,
        desiredAtMs: null,
        observed,
        observedAtMs: descriptor.initialObserved === undefined ? null : now(),
        status,
        driftFields: drift,
      }
      devices.set(deviceId, rec)
      return snapshot(rec)
    },

    issueConfirmation(actor, deviceId, desiredState, opts = {}): DeviceConfirmationToken {
      if (actor?.kind !== 'owner') {
        raise('FORBIDDEN', 'only owner may issue high-risk device confirmation tokens')
      }
      mustDevice(deviceId)
      const issuedAtMs = opts.nowMs ?? now()
      const ttlMs = opts.ttlMs ?? defaultTokenTtlMs
      const tok: DeviceConfirmationToken = {
        token: `dtok-${randomUUID()}`,
        deviceId,
        desiredStateHash: hashState(desiredState),
        issuedAtMs,
        expiresAtMs: issuedAtMs + ttlMs,
        consumed: false,
      }
      tokens.set(tok.token, tok)
      return { ...tok }
    },

    async setDesired(actor, deviceId, desiredState, opts = {}): Promise<DeviceTwinRecord> {
      if (actor?.kind !== 'owner' && actor?.kind !== 'model') {
        raise('FORBIDDEN', 'unknown actor kind for device control')
      }
      const rec = mustDevice(deviceId)
      const atMs = opts.nowMs ?? now()
      const stateHash = hashState(desiredState)

      if (rec.descriptor.riskLevel === 'high') {
        const tokenId = opts.confirmationToken
        if (typeof tokenId !== 'string' || tokenId === '') {
          raise('FORBIDDEN', `high-risk device ${deviceId} requires owner confirmation token`)
        }
        const tok = tokens.get(tokenId)
        if (tok === undefined) {
          raise('FORBIDDEN', `unknown confirmation token for device ${deviceId}`)
        }
        if (tok.consumed) {
          raise('FORBIDDEN', `confirmation token already consumed for device ${deviceId}`)
        }
        if (tok.deviceId !== deviceId) {
          raise('FORBIDDEN', `confirmation token does not match device ${deviceId}`)
        }
        if (atMs > tok.expiresAtMs) {
          raise('FORBIDDEN', `confirmation token expired for device ${deviceId}`)
        }
        if (tok.desiredStateHash !== stateHash) {
          raise('FORBIDDEN', `confirmation token state hash mismatch for device ${deviceId}`)
        }
        tok.consumed = true
      }

      rec.desired = cloneObj(desiredState)
      rec.desiredVersion += 1
      rec.desiredAtMs = atMs
      rec.status = 'pending'
      rec.lastError = undefined
      rec.driftFields = diffFields(rec.desired, rec.observed)

      try {
        await opts.dispatch?.(cloneObj(rec.desired))
      } catch (error) {
        rec.status = 'offline'
        rec.lastError = error instanceof Error ? error.message : String(error)
        throw error
      }

      try {
        deps.auditLog?.append({ kind: 'system', component: 'devices' }, {
          kind: 'device.desired-set',
          deviceId,
          desiredStateHash: stateHash,
          riskLevel: rec.descriptor.riskLevel,
        })
      } catch { /* ignore audit error */ }

      return snapshot(rec)
    },

    async reportObserved(deviceId, observedState, opts = {}): Promise<DeviceTwinRecord> {
      const rec = mustDevice(deviceId)
      const atMs = opts.nowMs ?? now()
      const prevStatus = rec.status
      rec.observed = cloneObj(observedState)
      rec.observedAtMs = atMs
      rec.driftFields = diffFields(rec.desired, rec.observed)

      if (rec.driftFields.length === 0) {
        rec.status = 'synced'
        rec.lastError = undefined
      } else if (prevStatus === 'synced') {
        const reason = `unexpected-drift:${rec.driftFields.join(',')}`
        if (rec.descriptor.riskLevel === 'high') {
          await triggerFailSafe(rec, reason, atMs)
        } else {
          rec.status = 'drifted'
          rec.lastError = reason
        }
      } else if (prevStatus === 'offline') {
        rec.status = 'drifted'
      }
      // Note: if prevStatus === 'pending' and driftFields.length > 0, remain 'pending' until aligned or timed out.
      return snapshot(rec)
    },

    async checkTimeouts(nowMs = now()): Promise<DeviceTimeoutEvent[]> {
      const events: DeviceTimeoutEvent[] = []
      for (const rec of devices.values()) {
        if (rec.status !== 'pending' || rec.desiredAtMs === null) continue
        if (nowMs - rec.desiredAtMs <= rec.descriptor.reconcileTimeoutMs) continue

        const previousStatus = rec.status
        if (rec.descriptor.riskLevel === 'high') {
          await triggerFailSafe(rec, 'reconcile-timeout', nowMs)
          events.push({
            deviceId: rec.descriptor.deviceId,
            previousStatus,
            newStatus: rec.status,
            reason: 'reconcile-timeout',
          })
        } else {
          rec.status = 'drifted'
          rec.lastError = 'reconcile-timeout'
          events.push({
            deviceId: rec.descriptor.deviceId,
            previousStatus,
            newStatus: rec.status,
            reason: 'reconcile-timeout',
          })
        }
      }
      return events
    },

    async forceSafeState(actor, deviceId, reason, nowMs = now()): Promise<DeviceTwinRecord> {
      if (actor?.kind !== 'owner') {
        raise('FORBIDDEN', 'only owner may force device safe state')
      }
      const rec = mustDevice(deviceId)
      const why = nonEmpty(reason, 'reason')
      rec.desired = cloneObj(rec.descriptor.safeState)
      rec.desiredVersion += 1
      rec.desiredAtMs = nowMs
      rec.driftFields = diffFields(rec.desired, rec.observed)
      rec.status = rec.driftFields.length === 0 ? 'synced' : 'pending'
      rec.lastError = undefined

      try {
        await deps.onFailSafe?.(snapshot(rec), why)
      } catch { /* ignore callback failure */ }

      try {
        deps.auditLog?.append({ kind: 'owner' }, {
          kind: 'device.fail-safe-triggered',
          deviceId,
          reason: why,
        })
      } catch { /* ignore audit error */ }

      return snapshot(rec)
    },

    get(deviceId): DeviceTwinRecord | undefined {
      const rec = devices.get(deviceId)
      return rec === undefined ? undefined : snapshot(rec)
    },

    list(): DeviceTwinRecord[] {
      return [...devices.values()].map(snapshot)
    },
  }
}
