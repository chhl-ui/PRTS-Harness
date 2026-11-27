/**
 * 分层测试运行器（Tier 1 并行隔离层 + Tier 2 串行 OS/PTY/沙箱层）。
 *
 * 为什么不直接把 316 个文件全塞给单个 `node --test --test-concurrency=4`：
 * Windows 下持久 `pwsh`（ConPTY）、AppContainer Profile 销毁与 `C:\` ACL 操作
 * 在高并发下会争用文件系统锁或引发 `PTY shell exited during startup` 假死/假红。
 *
 * 用法：
 *   node scripts/run-tests.mjs         # 先跑 Tier 1（并行），再跑 Tier 2（逐文件串行）
 *   node scripts/run-tests.mjs --unit  # 仅跑 Tier 1
 *   node scripts/run-tests.mjs --os    # 仅跑 Tier 2
 *
 * 提示：若在 IDE 嵌套 ConPTY 终端中跑 Tier 2 遇 0xC0000142 或 PTY 挂起，可先用
 * `npm run test:unit` 跑 307 个并行文件，再在无 ConPTY/原生终端跑 `npm run test:os`。
 */
import { spawn, spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

const OS_SERIAL_FILES = new Set([
  'test/runtime/runtime.test.ts',
  'test/runtime/sandbox-mode-live.test.ts',
  'test/sandbox/appcontainer.test.ts',
  'test/sandbox/live-wiring.test.ts',
  'test/sandbox/mode-flag.test.ts',
  'test/sandbox/profile-isolation.test.ts',
  'test/sandbox/runner.test.ts',
  'test/sandbox/workspace-acl.test.ts',
  'test/spill/live-wiring.test.ts',
])

const UNIT_BATCH_SIZE = 24
const UNIT_CONCURRENCY = 4
const UNIT_BATCH_TIMEOUT_MS = 240_000
const OS_FILE_TIMEOUT_MS = 120_000

function toPosix(p) {
  return p.replace(/\\/g, '/')
}

function walkTests(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkTests(full))
    else if (entry.name.endsWith('.test.ts')) out.push(toPosix(relative(process.cwd(), full)))
  }
  return out.sort()
}

function killTree(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' })
  } else {
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
}

function parseTapCounts(text) {
  const metric = (name) => {
    const m = text.match(new RegExp(`ℹ ${name} (\\d+)`))
    return m ? Number(m[1]) : 0
  }
  return {
    tests: metric('tests'),
    pass: metric('pass'),
    fail: metric('fail'),
    cancelled: metric('cancelled'),
    skipped: metric('skipped'),
  }
}

function runNodeTest(label, files, concurrency, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const args = [
      '--disable-warning=ExperimentalWarning',
      '--test',
      `--test-concurrency=${concurrency}`,
      '--test-reporter=spec',
      ...files,
    ]
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: process.cwd(),
      windowsHide: true,
    })

    let out = ''
    let err = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child.pid)
    }, timeoutMs)

    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8') })

    child.on('close', (code) => {
      clearTimeout(timer)
      const sec = (Date.now() - t0) / 1000
      const counts = parseTapCounts(out)
      const ok = code === 0 && !timedOut && counts.fail === 0
      const status = timedOut ? 'TIMEOUT' : ok ? 'PASS' : 'FAIL'
      console.log(
        `[${label}] ${status} (${sec.toFixed(1)}s) | files=${files.length} tests=${counts.tests} pass=${counts.pass} fail=${counts.fail} skip=${counts.skipped}`,
      )
      if (!ok) {
        const failLines = out.split(/\r?\n/).filter((l) => /✖|not ok|Error:|AssertionError/i.test(l))
        if (failLines.length > 0) {
          console.error('  Failure details:\n  ' + failLines.slice(0, 25).join('\n  '))
        }
        if (err.trim()) {
          console.error('  Stderr tail:\n  ' + err.trim().split(/\r?\n/).slice(-12).join('\n  '))
        }
      }
      resolve({ ok, timedOut, sec, filesCount: files.length, ...counts })
    })
  })
}

async function main() {
  const args = new Set(process.argv.slice(2))
  const onlyUnit = args.has('--unit')
  const onlyOs = args.has('--os')
  const runUnit = !onlyOs
  const runOs = !onlyUnit

  const allFiles = walkTests('test')
  const osFiles = allFiles.filter((f) => OS_SERIAL_FILES.has(f))
  const unitFiles = allFiles.filter((f) => !OS_SERIAL_FILES.has(f))

  for (const configured of OS_SERIAL_FILES) {
    if (!allFiles.includes(configured)) {
      console.warn(`[warn] OS_SERIAL_FILES entry missing on disk: ${configured}`)
    }
  }

  console.log(
    `PRTS Test Runner: total=${allFiles.length} (Tier 1 unit=${unitFiles.length}, Tier 2 os-serial=${osFiles.length})`,
  )

  const results = []
  const tStart = Date.now()

  if (runUnit) {
    const batches = []
    for (let i = 0; i < unitFiles.length; i += UNIT_BATCH_SIZE) {
      batches.push(unitFiles.slice(i, i + UNIT_BATCH_SIZE))
    }
    console.log(`\n--- Tier 1: Parallel Unit/Integration (${batches.length} batches, concurrency=${UNIT_CONCURRENCY}) ---`)
    for (let i = 0; i < batches.length; i++) {
      results.push(await runNodeTest(`unit ${i + 1}/${batches.length}`, batches[i], UNIT_CONCURRENCY, UNIT_BATCH_TIMEOUT_MS))
    }
  }

  if (runOs) {
    console.log(`\n--- Tier 2: Serial OS/PTY/Sandbox (${osFiles.length} files, isolated) ---`)
    for (let i = 0; i < osFiles.length; i++) {
      results.push(await runNodeTest(`os ${i + 1}/${osFiles.length} ${osFiles[i]}`, [osFiles[i]], 1, OS_FILE_TIMEOUT_MS))
    }
  }

  const totalWall = (Date.now() - tStart) / 1000
  const summary = results.reduce(
    (acc, r) => ({
      files: acc.files + r.filesCount,
      tests: acc.tests + r.tests,
      pass: acc.pass + r.pass,
      fail: acc.fail + r.fail,
      cancelled: acc.cancelled + r.cancelled,
      skipped: acc.skipped + r.skipped,
      failedRuns: acc.failedRuns + (r.ok ? 0 : 1),
    }),
    { files: 0, tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, failedRuns: 0 },
  )

  console.log(
    `\n=== PRTS TEST SUMMARY ===\nFiles: ${summary.files} | Tests: ${summary.tests} | Pass: ${summary.pass} | Fail: ${summary.fail} | Cancelled: ${summary.cancelled} | Skipped: ${summary.skipped} | Wall: ${totalWall.toFixed(1)}s`,
  )
  process.exit(summary.failedRuns === 0 && summary.fail === 0 ? 0 : 1)
}

await main()
