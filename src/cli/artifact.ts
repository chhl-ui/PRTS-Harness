/**
 * CLI 子命令：`prts artifact check <file...> [--require-formula]`。
 */
import { verifyArtifact } from '../artifacts/index.ts'

export function artifactCommand(args: string[]): number {
  const sub = args[0]
  if (sub !== 'check') {
    console.error('usage: prts artifact check <file...> [--require-formula]')
    return 2
  }
  const requireFormula = args.includes('--require-formula')
  const files = args.slice(1).filter((a) => !a.startsWith('--'))
  if (files.length === 0) {
    console.error('usage: prts artifact check <file...> [--require-formula]')
    return 2
  }

  let failed = 0
  for (const file of files) {
    const res = verifyArtifact(file, { requireFormula })
    if (res.ok) {
      console.log(`PASS\t${res.kind}\t${res.filePath}\t${JSON.stringify(res.stats)}`)
    } else {
      failed += 1
      console.error(`FAIL\t${res.kind}\t${res.filePath}`)
      for (const p of res.problems) {
        console.error(`  [${p.code}] ${p.detail}`)
      }
    }
  }
  return failed === 0 ? 0 : 1
}
