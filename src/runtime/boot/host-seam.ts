/**
 * Wave 4 · 「大脑 / 身体」薄宿主切口（`src/runtime/boot/host-seam.ts`）：
 *
 * 将 Cordis `Context` 在启动入口一次性适配为纯结构化最小宿主接口，
 * 使全部新拆出的 `src/runtime/boot/*.ts` 装配模块保持零 `@deepseek-ai/cordis`、
 * 零 `@deepseek-ai/dsh-*` 静态依赖，同时消除 `start.ts` 中散落的 `ctx as unknown as ...` 强转。
 */

export interface RuntimeEventBus {
  on(name: string, fn: (...args: unknown[]) => void): () => void
}

export interface RuntimeHookBus {
  // 钩子签名因事件名而异（agent/pre-step、tools/execute、llm/request 等），
  // 保持宽泛回调参数以兼容各专项接线模块的窄函数类型。
  on(
    name: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fn: (...args: any[]) => any,
    options?: { global?: boolean; prepend?: boolean },
  ): () => void
  get?(name: string): unknown
  sandbox?: unknown
}

export interface RuntimeServiceLocator {
  get(name: string): unknown
}

export interface RuntimeToolRegistry {
  guard(guard: (execution: unknown) => string | undefined): () => void
  register(definition: unknown): () => void
  schemas?: () => Array<{ name?: unknown }>
  list?: () => unknown[]
}

export interface RuntimeHostSeam {
  /** 仅透传给既有的 DSH/Cordis 边界适配器（authority/mcp/wake-clock/route-providers），新模块不得直接强依赖 Cordis。 */
  readonly rawCtx: unknown
  readonly hooks: RuntimeHookBus
  readonly events?: RuntimeEventBus
  readonly services: RuntimeServiceLocator
  readonly tools: RuntimeToolRegistry
}

/**
 * 将已启动的运行时宿主适配为最小结构化切口，并执行 K2a 守卫前置校验。
 * 若 `tools` 服务缺失或 `tools.guard` 不可用，立即抛错拒绝以无守卫状态启动。
 */
export function adaptRuntimeHost(rawCtx: unknown): RuntimeHostSeam {
  const services = rawCtx as RuntimeServiceLocator
  const tools = services.get('tools') as RuntimeToolRegistry | undefined
  if (tools === undefined || typeof tools.guard !== 'function') {
    throw new Error('prts: tools 服务缺失或不可用，无法挂载 K2a 守卫，拒绝以无守卫状态启动')
  }
  const maybeEvents = (rawCtx as { events?: RuntimeEventBus }).events
  const hooks = rawCtx as RuntimeHookBus
  return {
    rawCtx,
    hooks,
    ...(maybeEvents === undefined ? {} : { events: maybeEvents }),
    services,
    tools,
  }
}
