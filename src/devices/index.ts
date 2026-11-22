/** 物理设备 Digital Twin 核对协议与安全联锁模块入口。 */
export {
  createDeviceTwinRegistry,
  type DeviceTwinRegistry,
  type DeviceTwinRegistryDeps,
} from './twin.ts'
export type {
  DeviceActor,
  DeviceConfirmationToken,
  DeviceDescriptor,
  DeviceRiskLevel,
  DeviceTimeoutEvent,
  DeviceTwinRecord,
  DeviceTwinStatus,
  SetDesiredOptions,
} from './types.ts'
