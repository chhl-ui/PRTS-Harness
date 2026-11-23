import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { installServeFileLogger } from '../../src/runtime/serve-log.ts'
import { makeTmp } from '../support/tmp.ts'

test('SL1 installServeFileLogger 拦截 console.error 落盘 serve.log，超上限自动轮转 serve.log.1 且支持解绑', () => {
  const t = makeTmp('prts-serve-log-')
  try {
    const forwarded: string[] = []
    const logger = installServeFileLogger({
      dataRoot: t.dir,
      maxBytes: 180,
      env: {},
      sink: (line) => forwarded.push(line),
    })
    try {
      logger.write('first boot line')
      logger.write('second warning line with extra padding to exceed threshold')
      logger.write('third line after rotation')
    } finally {
      logger.dispose()
    }

    const logPath = join(t.dir, 'serve.log')
    const rotatedPath = join(t.dir, 'serve.log.1')
    assert.equal(existsSync(logPath), true, '应生成 serve.log')
    assert.equal(existsSync(rotatedPath), true, '超过 maxBytes 应轮转生成 serve.log.1')
    assert.match(readFileSync(rotatedPath, 'utf8'), /first boot line/)
    assert.match(readFileSync(logPath, 'utf8'), /third line after rotation/)
    assert.equal(forwarded.length, 3)
  } finally {
    t.cleanup()
  }
})

test('SL2 PRTS_SERVE_LOG=off 时不创建日志文件，原输出照常透传', () => {
  const t = makeTmp('prts-serve-log-off-')
  try {
    const forwarded: string[] = []
    const logger = installServeFileLogger({
      dataRoot: t.dir,
      env: { PRTS_SERVE_LOG: 'off' },
      sink: (line) => forwarded.push(line),
    })
    logger.write('only to stderr')
    logger.dispose()
    assert.equal(existsSync(join(t.dir, 'serve.log')), false)
    assert.equal(forwarded.length, 1)
  } finally {
    t.cleanup()
  }
})
