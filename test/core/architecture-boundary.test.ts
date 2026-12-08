/**
 * Wave 4 · 架构边界静态门禁（「大脑 / 身体」薄切口 + 核心层零 Cordis / 零 DSH）：
 *
 * 沿用 `test/runtime/env-zero-registry.test.ts` 的「先自证能红，再判全仓绿」纪律：
 * - AB1（自证夹具）：证明扫描器能拦住静态 import、import type、multiline import、
 *   export-from、动态 import()、require() 以及 `../runtime/` 上行导入，且不被注释误伤；
 * - AB2（核心层双零红线）：19 个受保护核心与领域数据目录零 `@deepseek-ai/*`、
 *   零 `../runtime/`、零 `../cli/` 上行导入；
 * - AB3（全仓 `@deepseek-ai/*` 严格白名单）：仅允许 `src/runtime/`、`src/cli/`、
 *   `src/sandbox/`、`src/supervisor/` 四个底座适配目录引用 `@deepseek-ai/*`；
 *   `src/exploration/`、`src/evolve/`、`src/bench/` 及未来新增领域目录一律禁止；
 * - AB4（`src/runtime/boot/` 薄切口门禁）：除既有 DSH 插件适配文件
 *   `mcp-wiring.ts` / `wake-clock-wiring.ts` 外，其余全部 `boot/*.ts` 必须零 `@deepseek-ai/*`；
 * - AB5（`start.ts` 体积预算）：`src/runtime/start.ts` 行数硬上限 `<= 400` 行，防重新膨胀。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const REPO_ROOT = join(import.meta.dirname, '..', '..')
const SRC_ROOT = join(REPO_ROOT, 'src')

/** 19 个受保护核心与领域数据层：不得直接依赖 Cordis/DSH，也不得反向依赖 runtime/cli。 */
const PURE_CORE_DIRS = [
  'archive',
  'artifacts',
  'audit',
  'authority',
  'chain',
  'core',
  'cost',
  'devices',
  'emotion',
  'integrity',
  'kb',
  'ledger',
  'memory',
  'persona',
  'proactive',
  'reminders',
  'skills',
  'spill',
  'stop',
] as const

/** 全仓允许出现 `@deepseek-ai/*` 导入的唯一 4 个底座适配目录。 */
const ALLOWED_DSH_TOP_DIRS = new Set([
  'runtime',
  'cli',
  'sandbox',
  'supervisor',
])

/** `src/runtime/boot/` 下允许保留 `@deepseek-ai/*` 导入的既有 DSH 适配白名单。 */
const ALLOWED_BOOT_DSH_FILES = new Set([
  'mcp-wiring.ts',
  'wake-clock-wiring.ts',
])

const START_TS_MAX_LINES = 400

/** 剥离 JS/TS 注释，保留字符串字面量，防止注释里的 URL 或示例触发误报。 */
function stripComments(source: string): string {
  return source.replace(
    /('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match, strLiteral: string | undefined) => (strLiteral !== undefined ? strLiteral : ' '),
  )
}

/** 提取源码中全部静态/动态模块说明符（import / export-from / import() / require()）。 */
function extractModuleSpecifiers(source: string): string[] {
  const clean = stripComments(source)
  const specs: string[] = []
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const re of patterns) {
    for (const m of clean.matchAll(re)) {
      const spec = m[1]
      if (spec !== undefined) specs.push(spec)
    }
  }
  return [...new Set(specs)]
}

function listTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full))
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full)
    }
  }
  return out.sort()
}

function isDshOrCordisSpecifier(spec: string): boolean {
  return spec.startsWith('@deepseek-ai/') || spec === 'cordis' || spec.startsWith('cordis-')
}

function isUpwardRuntimeOrCliSpecifier(spec: string): boolean {
  return /(?:^|\/)\.\.\/(?:runtime|cli)(?:\/|$)/.test(spec)
    || /^(?:\.\.\/)+(?:runtime|cli)(?:\/|$)/.test(spec)
}

test('AB1 扫描器自证：合成违规夹具必红，注释中的提及不误报', () => {
  const syntheticViolations = [
    `import type { Context } from '@deepseek-ai/cordis'`,
    `import {\n  createUserMessage,\n} from '@deepseek-ai/dsh-llm'`,
    `export { boot } from '@deepseek-ai/dsh-app-boot'`,
    `const mod = await import('@deepseek-ai/dsh-tools')`,
    `const legacy = require('@deepseek-ai/cordis')`,
  ]
  for (const sample of syntheticViolations) {
    const specs = extractModuleSpecifiers(sample)
    assert.ok(
      specs.some(isDshOrCordisSpecifier),
      `扫描器未能拦截合成 DSH/Cordis 导入：${sample}`,
    )
  }

  const upwardSamples = [
    `import { startRuntime } from '../runtime/start.ts'`,
    `import type { Foo } from '../../runtime/gpu-mutex.ts'`,
    `import { x } from '../cli/chat.ts'`,
  ]
  for (const sample of upwardSamples) {
    const specs = extractModuleSpecifiers(sample)
    assert.ok(
      specs.some(isUpwardRuntimeOrCliSpecifier),
      `扫描器未能拦截合成 runtime/cli 上行导入：${sample}`,
    )
  }

  const commentOnly = [
    `// 注意：@deepseek-ai/dsh-web-fetch-http 的行为由 net-guard 兜底`,
    `/* import { boot } from '@deepseek-ai/dsh-app-boot' */`,
    `export const docUrl = 'https://example.com/@deepseek-ai/cordis'`,
  ].join('\n')
  const commentSpecs = extractModuleSpecifiers(commentOnly)
  assert.equal(
    commentSpecs.some(isDshOrCordisSpecifier),
    false,
    `注释或普通字符串常量不应被误报为导入：${commentSpecs.join(', ')}`,
  )
})

test('AB2 19 个核心与领域数据层零 Cordis/DSH 且零 runtime/cli 上行导入', () => {
  const violations: string[] = []
  let scannedFiles = 0
  for (const dir of PURE_CORE_DIRS) {
    const files = listTsFiles(join(SRC_ROOT, dir))
    assert.ok(files.length > 0, `核心目录 src/${dir} 缺失或为空，请检查目录清单`)
    for (const file of files) {
      scannedFiles += 1
      const rel = relative(REPO_ROOT, file).replace(/\\/g, '/')
      const specs = extractModuleSpecifiers(readFileSync(file, 'utf8'))
      for (const spec of specs) {
        if (isDshOrCordisSpecifier(spec)) {
          violations.push(`${rel} 禁止导入 Cordis/DSH：${spec}`)
        }
        if (isUpwardRuntimeOrCliSpecifier(spec)) {
          violations.push(`${rel} 禁止上行导入 runtime/cli：${spec}`)
        }
      }
    }
  }
  assert.ok(scannedFiles >= 80, `核心层扫描基线异常偏低（仅 ${scannedFiles} 文件）`)
  assert.deepEqual(violations, [], `核心层架构红线违规：\n${violations.join('\n')}`)
})

test('AB3 全仓 @deepseek-ai/* 仅限 runtime/cli/sandbox/supervisor 四个底座适配目录', () => {
  const violations: string[] = []
  let adapterHitCount = 0
  for (const file of listTsFiles(SRC_ROOT)) {
    const rel = relative(SRC_ROOT, file).replace(/\\/g, '/')
    const topDir = rel.split('/')[0] ?? ''
    const specs = extractModuleSpecifiers(readFileSync(file, 'utf8'))
    const dshSpecs = specs.filter(isDshOrCordisSpecifier)
    if (dshSpecs.length === 0) continue
    if (ALLOWED_DSH_TOP_DIRS.has(topDir)) {
      adapterHitCount += 1
    } else {
      violations.push(`src/${rel} 越界导入 ${dshSpecs.join(', ')}`)
    }
  }
  // 防零匹配恒真：合法适配层中至少应命中现有 DSH 接入点
  assert.ok(adapterHitCount >= 10, `全仓 DSH 适配层命中数异常偏低（${adapterHitCount}），扫描器可能失效`)
  assert.deepEqual(violations, [], `非底座目录越界导入 @deepseek-ai/*：\n${violations.join('\n')}`)
})

test('AB4 src/runtime/boot/ 薄切口门禁：新拆出的装配模块保持零 Cordis/DSH', () => {
  const bootDir = join(SRC_ROOT, 'runtime', 'boot')
  const bootFiles = listTsFiles(bootDir)
  assert.ok(bootFiles.length >= 8, `src/runtime/boot/ 文件数异常偏低：${bootFiles.length}`)
  const violations: string[] = []
  for (const file of bootFiles) {
    const relInBoot = relative(bootDir, file).replace(/\\/g, '/')
    if (ALLOWED_BOOT_DSH_FILES.has(relInBoot)) continue
    const specs = extractModuleSpecifiers(readFileSync(file, 'utf8'))
    const dshSpecs = specs.filter(isDshOrCordisSpecifier)
    if (dshSpecs.length > 0) {
      violations.push(`src/runtime/boot/${relInBoot} 应走 host-seam 保持零 Cordis/DSH，实测导入：${dshSpecs.join(', ')}`)
    }
  }
  assert.deepEqual(violations, [], `boot 层薄切口违规：\n${violations.join('\n')}`)
})

test(`AB5 src/runtime/start.ts 体积预算：<= ${START_TS_MAX_LINES} 行`, () => {
  const startPath = join(SRC_ROOT, 'runtime', 'start.ts')
  const lines = readFileSync(startPath, 'utf8').split(/\r?\n/).length
  assert.ok(
    lines <= START_TS_MAX_LINES,
    `src/runtime/start.ts 当前 ${lines} 行，超过 Wave 4 预算上限 ${START_TS_MAX_LINES} 行`,
  )
})
