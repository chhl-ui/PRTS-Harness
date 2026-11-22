/** 三年尺度冷热分层与加密灾备模块入口。 */
export {
  hydrateFromColdTier,
  migrateToColdTier,
  verifyColdLinks,
  type ColdLinkProblem,
  type ColdLinksVerifyResult,
  type ColdPointer,
} from './tiering.ts'
export {
  createEncryptedBackup,
  decryptBytes,
  encryptBytes,
  restoreEncryptedBackup,
  runDisasterRecoveryDrill,
  type BackupChainStatus,
  type BackupCreateResult,
  type BackupFileEntry,
  type BackupManifest,
  type BackupRestoreResult,
  type DisasterRecoveryDrillResult,
} from './backup.ts'
