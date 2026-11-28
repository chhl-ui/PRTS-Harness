/**
 * 架构边界守卫（静态扫描 src/**\/*.ts 的相对 import/export-from）。
 * AB1 护栏层零环；AB2 runtime/exploration 不反向依赖 cli；AB3 备份清单覆盖全部生产 sqlite 库。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALL_BACKUP_DBS } from '../../src/archive/backup.ts'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

function walk(d: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name)
    if (e.isDirectory()) out.push(...walk(p))
    else if (e.name.endsWith('.ts')) out.push(p)
  }
  return out
}

const files = walk(SRC)
const rel = (f: string): string => relative(SRC, f).split(sep).join('/')

/** 模块级边：from-module -> to-module（带来源文件，便于报错）。 */
const edges: { from: string; to: string; file: string }[] = []
for (const f of files) {
  const r = rel(f)
  const from = r.split('/')[0]!
  const text = readFileSync(f, 'utf8')
  for (const m of text.matchAll(/(?:import|export)\s+(?:type\s+)?[^;]*?from\s+['"](\.[^'"]+)['"]|import\s+['"](\.[^'"]+)['"]/g)) {
    const spec = (m[1] ?? m[2])!
    const target = normalize(join(dirname(r), spec)).split(sep).join('/')
    const to = target.split('/')[0]!
    if (to !== from && !to.startsWith('..')) edges.push({ from, to, file: r })
  }
}

test('AB1 护栏层子图无环', () => {
  const guard = new Set(['chain', 'core', 'ledger', 'audit', 'authority', 'integrity', 'sandbox', 'stop', 'supervisor'])
  const adj = new Map<string, Set<string>>()
  for (const e of edges) {
    if (!guard.has(e.from) || !guard.has(e.to)) continue
    if (!adj.has(e.from)) adj.set(e.from, new Set())
    adj.get(e.from)!.add(e.to)
  }
  const state = new Map<string, number>()
  const stack: string[] = []
  const cycles: string[] = []
  const dfs = (n: string): void => {
    state.set(n, 1); stack.push(n)
    for (const nx of adj.get(n) ?? []) {
      if (state.get(nx) === 1) cycles.push([...stack.slice(stack.indexOf(nx)), nx].join(' -> '))
      else if (state.get(nx) === undefined) dfs(nx)
    }
    stack.pop(); state.set(n, 2)
  }
  for (const n of guard) if (state.get(n) === undefined) dfs(n)
  assert.deepEqual(cycles, [], `护栏层出现环：${cycles.join('; ')}`)
})

test('AB2 runtime/ 与 exploration/ 不得依赖 cli/', () => {
  const bad = edges.filter((e) => (e.from === 'runtime' || e.from === 'exploration') && e.to === 'cli')
  assert.deepEqual(bad.map((e) => `${e.file} -> cli`), [])
})

test('AB3 所有生产 sqlite 库名都在 ALL_BACKUP_DBS 中', () => {
  const found = new Map<string, string>()
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    for (const m of text.matchAll(/['"]([\w-]+\.sqlite)['"]/g)) {
      if (!found.has(m[1]!)) found.set(m[1]!, rel(f))
    }
  }
  const missing = [...found].filter(([name]) => !ALL_BACKUP_DBS.includes(name))
  assert.deepEqual(missing.map(([n, f]) => `${n}（${f}）`), [], '存在未纳入备份清单的 sqlite 库')
})

test('AB4 skills/ 纯净机制层不依赖上层编排，cli/ 不反向依赖 bench/', () => {
  const upperForSkills = new Set(['runtime', 'exploration', 'bench', 'cli', 'evolve'])
  const badSkills = edges.filter((e) => e.from === 'skills' && upperForSkills.has(e.to))
  assert.deepEqual(badSkills.map((e) => `${e.file} -> ${e.to}`), [])

  const badCliBench = edges.filter((e) => e.from === 'cli' && e.to === 'bench')
  assert.deepEqual(badCliBench.map((e) => `${e.file} -> bench`), [])
})
