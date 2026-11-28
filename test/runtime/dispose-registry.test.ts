/**
 * DisposeRegistry 单元测试：守卫 7 阶段销毁顺序、同阶段 LIFO、容错不漏关库、幂等。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DISPOSE_PHASE_ORDER, DisposeRegistry } from '../../src/runtime/boot/disposables.ts'

test('DR1 严格按 7 阶段顺序销毁，不随注册先后错位', async () => {
  const reg = new DisposeRegistry()
  const order: string[] = []
  // 故意逆序注册
  for (const phase of [...DISPOSE_PHASE_ORDER].reverse()) {
    reg.add(phase, () => { order.push(phase) }, phase)
  }
  await reg.dispose()
  assert.deepEqual(order, [...DISPOSE_PHASE_ORDER])
})

test('DR2 同阶段内按 LIFO 逆序执行，支持异步 disposer', async () => {
  const reg = new DisposeRegistry()
  const order: string[] = []
  reg.add('core', () => { order.push('coreDb') })
  reg.add('core', () => { order.push('authority') })
  reg.add('core', async () => {
    await new Promise((r) => setTimeout(r, 5))
    order.push('ledger')
  })
  await reg.dispose()
  assert.deepEqual(order, ['ledger', 'authority', 'coreDb'])
})

test('DR3 早期阶段抛错不阻止后续 SQLite 句柄关闭，最后统一抛出', async () => {
  const reg = new DisposeRegistry()
  const closed: string[] = []
  reg.add('hooks', () => { throw new Error('hook-boom') })
  reg.add('memory', () => { closed.push('memory') })
  reg.add('cost', () => { throw new Error('cost-boom') })
  reg.add('core', () => { closed.push('core') })
  reg.add('ctx', () => { closed.push('ctx') })

  await assert.rejects(
    () => reg.dispose(),
    (err: unknown) => err instanceof AggregateError && err.errors.length === 2,
  )
  assert.deepEqual(closed, ['memory', 'core', 'ctx'])
})

test('DR4 重复调用 dispose() 幂等', async () => {
  const reg = new DisposeRegistry()
  let count = 0
  reg.add('hooks', () => { count += 1 })
  await reg.dispose()
  await reg.dispose()
  assert.equal(count, 1)
})
