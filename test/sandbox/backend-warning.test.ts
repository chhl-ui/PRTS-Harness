/**
 * local 后端读隔离提示（2026-11-14 审计后补）：local 只限写、不限读，
 * 模型 shell 能读数据根与密钥。这条警告把默认值的风险变可见，默认值本身不变。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readIsolationWarning } from '../../src/sandbox/backend-warning.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'
const prtsYml = fileURLToPath(new URL('../../config/prts.yml', import.meta.url))

test('BW1 local：警告点名数据根与 appcontainer 出口', () => {
  const w = readIsolationWarning('local', 'C:\\prts-data')
  assert.ok(w !== undefined, 'local 必须有警告')
  assert.match(w, /没有读隔离/)
  assert.ok(w.includes('C:\\prts-data'), `警告应带数据根：${w}`)
  assert.match(w, /appcontainer/)
  assert.match(w, /密钥|secrets/, '要让人知道密钥在同一片可读范围里')
})

test('BW2 appcontainer：不产生警告', () => {
  assert.equal(readIsolationWarning('appcontainer', 'C:\\prts-data'), undefined)
})

test('BW3 接线：local 启动真的打出这条警告', { skip: !WIN, timeout: 180000 }, async () => {
  const t = makeTmp('prts-bw-')
  mkdirSync(join(t.dir, 'data'), { recursive: true })
  mkdirSync(join(t.dir, 'ws'), { recursive: true })
  const warns: string[] = []
  const orig = console.warn
  console.warn = (...a: unknown[]) => { warns.push(a.map(String).join(' ')); orig(...a) }
  try {
    const app = await startRuntime({
      configPath: prtsYml,
      dataRoot: join(t.dir, 'data'),
      workspace: join(t.dir, 'ws'),
      mode: 'normal',
      patches: [{ id: 'llm-deepseek', disabled: true }],
    })
    try {
      assert.equal(app.sandboxBackend, 'local', '本用例验的就是默认 local')
    } finally {
      await app.dispose()
    }
  } finally {
    console.warn = orig
    t.cleanup()
  }
  assert.ok(warns.some((w) => w.includes('没有读隔离')), `未打出读隔离警告：${warns.join(' | ')}`)
})
