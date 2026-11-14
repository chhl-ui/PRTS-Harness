/**
 * 模型后端 profile 的落 env 语义（2026-11-14 审计修正）。
 *
 * 此前只有 `chat-serve.ts` 读 `<dataRoot>/model-profile.json`，而 `prts-chat.cmd`
 * 跑的是 `npm run chat`（`chat-main.ts`）——桌面端或 `/model` 切到 Strata 后，
 * 用 .cmd 启动仍是官方端点，切换看起来「没生效」。两个入口现在都走
 * `applyProfileEnv`；本文件同时钉住「没有 profile 文件就不接管」的旧语义。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyProfileEnv, MODEL_PROFILE_FILE } from '../../src/runtime/model-profile.ts'
import { makeTmp } from '../support/tmp.ts'

test('MP1 有 profile 文件：strata 的四个 env 全部落下，返回预设', () => {
  const t = makeTmp('prts-profile-')
  try {
    writeFileSync(join(t.dir, MODEL_PROFILE_FILE), JSON.stringify({ profile: 'strata' }), 'utf8')
    const env: NodeJS.ProcessEnv = {}
    const p = applyProfileEnv(t.dir, env)
    assert.equal(p?.id, 'strata')
    assert.equal(env.DEEPSEEK_BASE_URL, 'http://127.0.0.1:8080')
    assert.equal(env.PRTS_LLM_MODEL, 'qwen3.8-flash-next-iq3_xxs')
    assert.equal(env.DSH_CONTEXT_WINDOW, '131072')
    assert.equal(env.DEEPSEEK_API_KEY, 'strata-local', '本地后端要占位 key，否则适配器报缺凭据')
  } finally {
    t.cleanup()
  }
})

test('MP2 没有 profile 文件：不接管手动 env', () => {
  const t = makeTmp('prts-profile-')
  try {
    const env: NodeJS.ProcessEnv = { DEEPSEEK_BASE_URL: 'http://127.0.0.1:9999', PRTS_LLM_MODEL: 'manual-model' }
    const p = applyProfileEnv(t.dir, env)
    assert.equal(p, undefined)
    assert.equal(env.DEEPSEEK_BASE_URL, 'http://127.0.0.1:9999', '没有 profile 时不得覆盖手动调试用的 env')
    assert.equal(env.PRTS_LLM_MODEL, 'manual-model')
  } finally {
    t.cleanup()
  }
})

test('MP3 文件里的 contextWindow 覆盖生效；切回 deepseek 会清掉 baseUrl/模型名', () => {
  const t = makeTmp('prts-profile-')
  try {
    writeFileSync(join(t.dir, MODEL_PROFILE_FILE), JSON.stringify({ profile: 'strata', contextWindow: 32768 }), 'utf8')
    const env: NodeJS.ProcessEnv = {}
    const p = applyProfileEnv(t.dir, env)
    assert.equal(p?.contextWindow, 32768)
    assert.equal(env.DSH_CONTEXT_WINDOW, '32768')

    writeFileSync(join(t.dir, MODEL_PROFILE_FILE), JSON.stringify({ profile: 'deepseek' }), 'utf8')
    const p2 = applyProfileEnv(t.dir, env)
    assert.equal(p2?.id, 'deepseek')
    assert.equal(env.DEEPSEEK_BASE_URL, undefined, '切回官方必须清掉本地端点')
    assert.equal(env.PRTS_LLM_MODEL, undefined, '切回官方必须清掉本地模型名')
    assert.equal(env.DSH_CONTEXT_WINDOW, '1000000')
  } finally {
    t.cleanup()
  }
})

test('MP4 两个入口都走 applyProfileEnv（源码守卫）', () => {
  for (const entry of ['chat-serve.ts', 'chat-main.ts']) {
    const source = readFileSync(fileURLToPath(new URL(`../../src/cli/${entry}`, import.meta.url)), 'utf8')
    assert.match(source, /applyProfileEnv\(/, `${entry} 必须读 model-profile，否则 .cmd 与桌面端切换会分叉`)
  }
})
