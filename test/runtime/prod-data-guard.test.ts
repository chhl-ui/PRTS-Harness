import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertSafeDataRoot } from '../../src/runtime/boot/sandbox-preflight.ts'

describe('prod-data-guard (M0 防污硬闸)', () => {
  it('测试上下文直指生产目录 C:\\prts-data 或其子目录时 fail-closed 拒绝', () => {
    const env = { NODE_TEST_CONTEXT: 'child-v8' }
    assert.throws(
      () => assertSafeDataRoot('C:\\prts-data', { env }),
      /拒绝在测试上下文中写入生产数据目录/,
    )
    assert.throws(
      () => assertSafeDataRoot('c:/prts-data/dsh-home', { env }),
      /拒绝在测试上下文中写入生产数据目录/,
    )
  })

  it('尊重 PRTS_PROD_DATA_ROOT 覆盖并拦截其路径及子路径', () => {
    const customProd = join(tmpdir(), 'fake-prod-root-m0')
    const env = { PRTS_TEST_GUARD: '1', PRTS_PROD_DATA_ROOT: customProd }
    assert.throws(
      () => assertSafeDataRoot(customProd, { env }),
      /拒绝在测试上下文中写入生产数据目录/,
    )
    assert.throws(
      () => assertSafeDataRoot(join(customProd, 'sub'), { env }),
      /拒绝在测试上下文中写入生产数据目录/,
    )
  })

  it('os.tmpdir() 下正常临时目录放行', () => {
    const env = { NODE_TEST_CONTEXT: 'child-v8' }
    assert.doesNotThrow(() => assertSafeDataRoot(join(tmpdir(), 'prts-unit-safe-dir'), { env }))
  })

  it('非测试上下文（正常生产启动）放行生产目录', () => {
    const env: NodeJS.ProcessEnv = {}
    assert.doesNotThrow(() => assertSafeDataRoot('C:\\prts-data', { env }))
  })

  it('显式声明 PRTS_ALLOW_PROD_DATA_IN_TEST=1 时放行', () => {
    const env = { NODE_TEST_CONTEXT: 'child-v8', PRTS_ALLOW_PROD_DATA_IN_TEST: '1' }
    assert.doesNotThrow(() => assertSafeDataRoot('C:\\prts-data', { env }))
  })
})
