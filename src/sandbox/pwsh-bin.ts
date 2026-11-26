/**
 * 统一解析 PowerShell 7 (`pwsh.exe`) 可执行路径，替代旧版 Windows PowerShell 5.1 (`powershell.exe`)。
 *
 * 查找顺序：
 * 1. `$ProgramFiles\PowerShell\7\pwsh.exe` / `C:\Program Files\PowerShell\7\pwsh.exe`
 * 2. 扫描 `PATH` 中的 `pwsh.exe`
 * 3. 回退 `'pwsh.exe'`
 */
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

export function resolvePwshExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const pf = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files'
  const candidates = [
    join(pf, 'PowerShell', '7', 'pwsh.exe'),
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path')
  const pathVal = pathKey ? env[pathKey] : undefined
  if (typeof pathVal === 'string' && pathVal !== '') {
    for (const dir of pathVal.split(delimiter)) {
      const trimmed = dir.trim()
      if (trimmed === '') continue
      const candidate = join(trimmed, 'pwsh.exe')
      if (existsSync(candidate)) return candidate
    }
  }
  return 'pwsh.exe'
}
