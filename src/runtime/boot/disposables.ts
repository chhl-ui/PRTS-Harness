/**
 * 7 阶段托管销毁注册表（固化 AGENTS.md 红线 #7 严格顺序）。
 *
 * 阶段执行顺序固定：
 *   hooks → schedulers → aux-stores → memory → cost → core → ctx
 *
 * - 同阶段内按注册逆序（LIFO）执行；
 * - 任一阶段某个 disposer 抛错时记录错误并继续执行后续阶段，确保 SQLite 句柄
 *   全部关闭（防止 Windows 文件锁 EPERM），最后统一抛出首个错误或 AggregateError；
 * - 重复调用 `dispose()` 幂等（第二次起为 no-op）。
 */

export type DisposePhase =
  | 'hooks'
  | 'schedulers'
  | 'aux-stores'
  | 'memory'
  | 'cost'
  | 'core'
  | 'ctx'

export const DISPOSE_PHASE_ORDER: readonly DisposePhase[] = [
  'hooks',
  'schedulers',
  'aux-stores',
  'memory',
  'cost',
  'core',
  'ctx',
]

export type Disposer = () => void | Promise<void>

interface Entry {
  fn: Disposer
  label?: string
}

export class DisposeRegistry {
  private readonly buckets = new Map<DisposePhase, Entry[]>()
  private disposed = false

  constructor() {
    for (const phase of DISPOSE_PHASE_ORDER) {
      this.buckets.set(phase, [])
    }
  }

  add(phase: DisposePhase, fn: Disposer | undefined, label?: string): void {
    if (fn === undefined) return
    const list = this.buckets.get(phase)
    if (list === undefined) return
    list.push(label === undefined ? { fn } : { fn, label })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true

    const errors: unknown[] = []
    for (const phase of DISPOSE_PHASE_ORDER) {
      const list = this.buckets.get(phase) ?? []
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const entry = list[i]!
        try {
          await entry.fn()
        } catch (error) {
          errors.push(error)
        }
      }
      list.length = 0
    }

    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) {
      throw new AggregateError(errors, `DisposeRegistry: ${errors.length} disposer(s) failed`)
    }
  }
}
