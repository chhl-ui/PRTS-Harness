/**
 * 人格 section 热更新（G）的契约测试。
 *
 * 钉住的是**机制**而不是措辞：DSH 每次装配 system prompt 都会重新调用
 * `section.text`（`dsh-system-prompt/lib/index.js:386`），所以只要
 * `text` 是函数且每次都直查库，`/persona` 切换就必须在下一回合生效。
 * 这四个用例失败，说明「切换需重启」那个老限制又回来了。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  attachPersonaSection,
  PERSONA_SECTION_NAME,
  PERSONA_SECTION_ORDER,
} from '../../src/runtime/persona-section.ts'

interface Registered {
  name: string
  order: number
  text: string | ((context: unknown) => string)
}

/** 最小 fake ctx：只实现 `get('systemPrompt')`，把注册的 section 收进数组。 */
function fakeCtx(withService = true): { ctx: { get(name: string): unknown }; registered: Registered[] } {
  const registered: Registered[] = []
  const service = {
    section(s: Registered): unknown {
      registered.push(s)
      return undefined
    },
  }
  return {
    ctx: { get: (name: string) => (withService && name === 'systemPrompt' ? service : undefined) },
    registered,
  }
}

test('PS1 section 的 text 必须是函数（字符串 = 启动时固定，热更新不可能）', () => {
  const { ctx, registered } = fakeCtx()
  assert.equal(attachPersonaSection(ctx, () => '人设 A'), true)
  assert.equal(registered.length, 1)
  assert.equal(typeof registered[0]!.text, 'function')
})

test('PS2 每次装配都重新取前缀——切换预设后同一逻辑立刻返回新值', () => {
  const { ctx, registered } = fakeCtx()
  let current = '人设 A'
  attachPersonaSection(ctx, () => current)
  const text = registered[0]!.text as (c: unknown) => string
  assert.equal(text(undefined), '人设 A')
  // 模拟 `/persona` 在另一个连接里改库：renderPrefix 直查，所以这里换掉闭包值
  current = '人设 B'
  assert.equal(text(undefined), '人设 B')
})

test('PS3 名字与 order 对齐 DSH：独立名字（避免 already registered）、order=0（人格位）', () => {
  const { ctx, registered } = fakeCtx()
  attachPersonaSection(ctx, () => 'x')
  assert.equal(registered[0]!.name, PERSONA_SECTION_NAME)
  assert.notEqual(PERSONA_SECTION_NAME, 'DEPLOYMENT_PERSONA_PREFIX')
  assert.equal(registered[0]!.order, PERSONA_SECTION_ORDER)
  assert.equal(PERSONA_SECTION_ORDER, 0)
})

test('PS4 没有 systemPrompt service 时返回 false（调用方据此大声报错，不静默丢人格）', () => {
  const { ctx, registered } = fakeCtx(false)
  assert.equal(attachPersonaSection(ctx, () => 'x'), false)
  assert.equal(registered.length, 0)
})

test('PS5 suffix 会拼在前缀之后（运行时事实不能因为改成动态而丢）', () => {
  const { ctx, registered } = fakeCtx()
  attachPersonaSection(ctx, () => '人设', ' 后端事实')
  const text = registered[0]!.text as (c: unknown) => string
  assert.equal(text(undefined), '人设 后端事实')
})
