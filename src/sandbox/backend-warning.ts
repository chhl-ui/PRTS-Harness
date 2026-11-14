/**
 * 沙箱后端能力提示（2026-11-14 审计后加）。
 *
 * `local` 后端是**只限写、不限读**：DSH 的 `dsh-sandbox-windows-acl` 用
 * WRITE_RESTRICTED token 拦写，读侧没有任何机制。实测（2026-11-14）：
 * 默认后端下模型 shell 读 `C:\prts-data\secrets\deepseek.key` 成功（len=35），
 * 读数据根里的 canary 也成功；shell 是 Low IL，只挡住它连所有者命名管道（E10），
 * 不挡读文件。
 *
 * 读隔离只有 `appcontainer` 有（U3 实测：容器读同一 key 被拒）。代码默认仍是
 * `local`（既有决定，见 docs/TODO.md §E），部署入口（prts-chat.cmd / 桌面端）
 * 都已显式设 appcontainer——所以这条不是「修补默认值」，而是把**绕过部署入口**
 * 时的风险变得可见。
 *
 * 纯函数：调用方决定怎么输出（startRuntime 用 console.warn）。测试不必起运行时。
 */
export type SandboxBackendId = 'local' | 'appcontainer'

export function readIsolationWarning(backend: SandboxBackendId, dataRoot: string): string | undefined {
  if (backend !== 'local') return undefined
  return `[prts] 沙箱后端 local：没有读隔离——模型 shell 可读数据根 ${dataRoot}`
    + '（含 secrets/ 下的密钥文件）。需要读隔离请设 PRTS_SANDBOX_BACKEND=appcontainer'
    + '（prts-chat.cmd 与桌面端已默认）。'
}
