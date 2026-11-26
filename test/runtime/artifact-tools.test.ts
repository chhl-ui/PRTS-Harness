/**
 * 模型侧交付物结构自检工具 `prts_artifact_check` 测试（AT1–AT4）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createArtifactTools } from '../../src/runtime/artifact-tools.ts'
import { makeTmp } from '../support/tmp.ts'

interface RegisteredDef {
  name: string
  output: { render: (args: unknown, value: unknown) => Array<{ type: string; text: string }> }
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>
}

function setupTool(workspace: string, protectedRoots: string[] = []) {
  let def: RegisteredDef | undefined
  const tools = createArtifactTools(
    {
      register(d: unknown) {
        def = d as RegisteredDef
        return () => {}
      },
    },
    { workspace, authority: { protectedRootPaths: () => protectedRoots } },
  )
  assert.ok(def !== undefined)
  return { def: def!, tools }
}

test('AT1 prts_artifact_check 支持相对路径检查 .json / .csv / .md 并给出 PASS/FAIL 与 render', async () => {
  const t = makeTmp('prts-at1-')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(ws, 'out'), { recursive: true })
  try {
    writeFileSync(join(ws, 'out/ok.json'), '{"x": 42}', 'utf8')
    writeFileSync(join(ws, 'out/bad.csv'), 'a,b\n1\n', 'utf8')
    writeFileSync(join(ws, 'out/report.md'), '# Title\n\n### Skipped\n', 'utf8')

    const { def, tools } = setupTool(ws)
    assert.deepEqual([...tools.names], ['prts_artifact_check'])

    const r1 = await def.execute({ path: 'out/ok.json' }, {})
    assert.equal(r1.ok, true)
    assert.match(String(r1.message), /\[PASS\] json/)
    assert.equal(def.output.render({ path: 'out/ok.json' }, r1)[0]?.text, r1.message)

    const r2 = await def.execute({ path: 'out/bad.csv' }, {})
    assert.equal(r2.ok, false)
    assert.match(String(r2.message), /csv-column-mismatch/)

    const r3 = await def.execute({ path: 'out/report.md' }, {})
    assert.equal(r3.ok, false)
    assert.match(String(r3.message), /md-heading-skip/)
    tools.dispose()
  } finally {
    t.cleanup()
  }
})

test('AT2 prts_artifact_check 检查 .xlsx 公式错误与 requireFormula', async () => {
  const t = makeTmp('prts-at2-')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(ws, 'out'), { recursive: true })
  try {
    const xlsxPath = join(ws, 'out/no-formula.xlsx')
    const py = spawnSync(
      'python',
      [
        '-c',
        'import os, openpyxl; wb=openpyxl.Workbook(); ws=wb.active; ws.append(["项","值"]); ws.append(["A",10]); wb.save(os.environ["OUT"])',
      ],
      { encoding: 'utf8', env: { ...process.env, OUT: xlsxPath } },
    )
    assert.equal(py.status, 0, py.stderr)

    const { def, tools } = setupTool(ws)
    const rLoose = await def.execute({ path: 'out/no-formula.xlsx' }, {})
    assert.equal(rLoose.ok, true)

    const rStrict = await def.execute({ path: 'out/no-formula.xlsx', requireFormula: true }, {})
    assert.equal(rStrict.ok, false)
    assert.match(String(rStrict.message), /xlsx-missing-formula/)
    tools.dispose()
  } finally {
    t.cleanup()
  }
})

test('AT3 prts_artifact_check 拒绝工作区外路径与受保护目录路径', async () => {
  const t = makeTmp('prts-at3-')
  const ws = join(t.dir, 'ws')
  const prot = join(t.dir, 'secrets')
  mkdirSync(ws, { recursive: true })
  mkdirSync(prot, { recursive: true })
  writeFileSync(join(prot, 'key.json'), '{"secret":"no"}', 'utf8')
  writeFileSync(join(t.dir, 'outside.json'), '{"out":true}', 'utf8')
  try {
    const { def, tools } = setupTool(ws, [prot])
    await assert.rejects(def.execute({ path: '../outside.json' }, {}), /必须位于工作区内/)
    await assert.rejects(def.execute({ path: join(prot, 'key.json') }, {}), /受保护|必须位于工作区内/)
    tools.dispose()
  } finally {
    t.cleanup()
  }
})
