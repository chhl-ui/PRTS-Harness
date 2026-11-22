/**
 * 物理设备 Digital Twin 核对协议与安全联锁类型（C09 / P3-d）：
 *
 * 核心原则：**绝不把「指令发送成功」等同于「物理状态达成」**。
 * `setDesired` 仅将设备推入 `pending` 态；唯有物理世界传感器通过 `reportObserved`
 * 回报与目标态逐字段一致后才进入 `synced`；超时未对齐或已同步态发生意外漂移，
 * 高危设备自动触发安全联锁回退（`failed-safe`）并落入 `AuditLog`。
 */

export type DeviceRiskLevel = 'low' | 'medium' | 'high'

export type DeviceTwinStatus = 'synced' | 'pending' | 'drifted' | 'failed-safe' | 'offline'

export type DeviceActor = { kind: 'owner' } | { kind: 'model'; sessionId: string }

export interface DeviceDescriptor {
  deviceId: string
  name: string
  kind: string
  riskLevel: DeviceRiskLevel
  safeState: Record<string, unknown>
  reconcileTimeoutMs: number
  capabilities?: readonly string[]
  initialObserved?: Record<string, unknown>
}

export interface DeviceConfirmationToken {
  token: string
  deviceId: string
  desiredStateHash: string
  issuedAtMs: number
  expiresAtMs: number
  consumed: boolean
}

export interface DeviceTwinRecord {
  descriptor: DeviceDescriptor
  desired: Record<string, unknown>
  desiredVersion: number
  desiredAtMs: number | null
  observed: Record<string, unknown>
  observedAtMs: number | null
  status: DeviceTwinStatus
  driftFields: string[]
  lastError?: string
}

export interface DeviceTimeoutEvent {
  deviceId: string
  previousStatus: DeviceTwinStatus
  newStatus: DeviceTwinStatus
  reason: string
}

export interface SetDesiredOptions {
  confirmationToken?: string
  nowMs?: number
  dispatch?: (state: Record<string, unknown>) => Promise<void> | void
}
