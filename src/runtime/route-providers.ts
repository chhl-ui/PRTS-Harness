/**
 * 双端点模型路由 Provider 注册与纯内存密钥/定价解析（S1）。
 *
 * 在不改动 `deepseek-official` 启动主路由、不修改全局 `DEEPSEEK_BASE_URL` 的前提下，
 * 通过 DSH 原生 `registerDeepSeekProvider(ctx, provider, deps)` 注册互补端点：
 * - `prts-cloud`：DeepSeek 官方 API（1M 上下文，官方单价计费）
 * - `prts-local`：本机 llama.cpp（128K 上下文，`$0` 计费，占位 key）
 *
 * 凭证纪律：云端 API Key 仅驻留进程内存，绝不写入子进程环境或日志。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  PUBLIC_BASE_URL,
  catalogModelInfo,
  registerDeepSeekProvider,
  resolveAdapterOptions,
} from '@deepseek-ai/dsh-llm-deepseek'
import { resolveActiveModelPrice, type PriceTable } from '../cost/index.ts'
import { isLocalLoopbackBaseUrl } from './anthropic-sse-compat.ts'
import { resolveProfile } from './model-profile.ts'

export const PRTS_CLOUD_PROVIDER = 'prts-cloud'
export const PRTS_LOCAL_PROVIDER = 'prts-local'
export const PRIMARY_DEEPSEEK_PROVIDER = 'deepseek-official'

const PLACEHOLDER_KEYS: ReadonlySet<string> = new Set([
  'llama-local',
  'strata-local',
  'local',
  'placeholder',
  'dummy',
])

export function isPlaceholderApiKey(raw: string | undefined): boolean {
  if (typeof raw !== 'string') return true
  const trimmed = raw.trim()
  if (trimmed === '') return true
  return PLACEHOLDER_KEYS.has(trimmed.toLowerCase())
}

export interface ResolveCloudApiKeyOptions {
  dataRoot?: string
  credentials?: Record<string, string | undefined>
  env?: Record<string, string | undefined>
}

/**
 * 纯内存解析真实云端 DeepSeek API Key（拒收本地占位 key）。
 * 优先级：
 * 1. `credentials.PRTS_CLOUD_API_KEY` / `env.PRTS_CLOUD_API_KEY`
 * 2. `<dataRoot>/secrets/deepseek.key`
 * 3. 非占位符的 `credentials.DEEPSEEK_API_KEY` / `env.DEEPSEEK_API_KEY`
 */
export function resolveCloudApiKey(opts: ResolveCloudApiKeyOptions = {}): string | undefined {
  const env = opts.env ?? process.env
  const explicit = opts.credentials?.PRTS_CLOUD_API_KEY ?? env.PRTS_CLOUD_API_KEY
  if (!isPlaceholderApiKey(explicit)) return explicit!.trim()

  if (typeof opts.dataRoot === 'string' && opts.dataRoot.trim() !== '') {
    try {
      const fromFile = readFileSync(join(opts.dataRoot, 'secrets', 'deepseek.key'), 'utf8').trim()
      if (!isPlaceholderApiKey(fromFile)) return fromFile
    } catch { /* 无密钥文件时继续向下回落 */ }
  }

  const credKey = opts.credentials?.DEEPSEEK_API_KEY
  if (!isPlaceholderApiKey(credKey)) return credKey!.trim()

  const envKey = env.DEEPSEEK_API_KEY
  if (!isPlaceholderApiKey(envKey)) return envKey!.trim()

  return undefined
}

export interface RouteEndpoints {
  /** 启动主路由是否指向本地 loopback。 */
  primaryIsLocal: boolean
  localProvider: string
  localModel: string
  localBaseUrl: string
  localContextWindow: number
  cloudProvider: string
  cloudModel: string
  cloudBaseUrl: string
  cloudContextWindow: number
}

export function resolveRouteEndpoints(opts: {
  env?: Record<string, string | undefined>
  primaryIsLocal?: boolean
  localModel?: string
  cloudModel?: string
} = {}): RouteEndpoints {
  const env = opts.env ?? process.env
  const primaryIsLocal = opts.primaryIsLocal ?? isLocalLoopbackBaseUrl(env.DEEPSEEK_BASE_URL)
  const localProfile = resolveProfile('llama-qwen4-35b')
  const cloudProfile = resolveProfile('deepseek')
  const localBaseUrl = (
    env.PRTS_LOCAL_BASE_URL?.trim()
    || (primaryIsLocal ? env.DEEPSEEK_BASE_URL?.trim() : undefined)
    || localProfile.baseUrl
  )
  const localModel = opts.localModel?.trim() || env.PRTS_LOCAL_MODEL?.trim() || (primaryIsLocal && env.PRTS_LLM_MODEL?.trim() ? env.PRTS_LLM_MODEL.trim() : localProfile.model)
  const cloudModel = opts.cloudModel?.trim() || env.PRTS_CLOUD_MODEL?.trim() || (!primaryIsLocal && env.PRTS_LLM_MODEL?.trim() ? env.PRTS_LLM_MODEL.trim() : 'deepseek-chat')

  return {
    primaryIsLocal,
    localProvider: primaryIsLocal ? PRIMARY_DEEPSEEK_PROVIDER : PRTS_LOCAL_PROVIDER,
    localModel,
    localBaseUrl,
    localContextWindow: localProfile.contextWindow,
    cloudProvider: primaryIsLocal ? PRTS_CLOUD_PROVIDER : PRIMARY_DEEPSEEK_PROVIDER,
    cloudModel,
    cloudBaseUrl: PUBLIC_BASE_URL,
    cloudContextWindow: cloudProfile.contextWindow,
  }
}

/** 按 provider 精确返回单价：本地路由 `$0`，云端路由走官方单价。 */
export function resolvePriceForProvider(
  provider: string | undefined,
  primaryIsLocal: boolean,
  env: NodeJS.ProcessEnv = process.env,
): PriceTable {
  if (provider === PRTS_LOCAL_PROVIDER) return resolveActiveModelPrice(true, env)
  if (provider === PRTS_CLOUD_PROVIDER) return resolveActiveModelPrice(false, env)
  return resolveActiveModelPrice(primaryIsLocal, env)
}

export function isLocalProviderRoute(provider: string | undefined, primaryIsLocal: boolean): boolean {
  if (provider === PRTS_LOCAL_PROVIDER) return true
  if (provider === PRTS_CLOUD_PROVIDER) return false
  return primaryIsLocal
}

export interface RegisterRouteProvidersResult {
  registered: string[]
}

/**
 * 在已启动的 Cordis `ctx` 上注册互补端点（`prts-cloud` 与 `prts-local`）。
 * 始终通过 `ctx.inject(['llm'], ...)` 绑定生命周期，随 `ctx.fiber.dispose()` 自动卸载。
 */
export function registerComplementaryRouteProviders(
  ctx: Context,
  deps: {
    endpoints: RouteEndpoints
    getCloudApiKey: () => string | undefined
  },
): RegisterRouteProvidersResult {
  const registered: string[] = []
  if ((ctx as unknown as { get?(n: string): unknown }).get?.('llm') === undefined) {
    return { registered }
  }

  const registerOne = (
    provider: string,
    providerName: string,
    baseURL: string,
    defaultContextWindow: number,
    defaultModelId: string,
    resolveKey: () => string | undefined,
    missingMsg: string,
  ): void => {
    try {
      const connection = resolveAdapterOptions({
        baseURL,
        defaultContextWindow,
        maxTokens: 16_384,
        streamIdleTimeoutMs: 172_800_000,
        models: [
          {
            id: defaultModelId,
            name: defaultModelId,
            contextWindow: defaultContextWindow,
            maxTokens: 16_384,
          },
        ],
      })
      ctx.inject(['llm'], (llmCtx) => {
        registerDeepSeekProvider(llmCtx, provider, {
          providerName,
          options: () => connection,
          resolveAuth: async () => {
            const key = resolveKey()
            if (key === undefined || key.trim() === '') {
              throw new Error(missingMsg)
            }
            return { headers: { 'x-api-key': key } }
          },
          discoverModels: async (routeProvider) => {
            const key = resolveKey()
            if (key === undefined || key.trim() === '') return []
            return connection.models.map((m) => catalogModelInfo(routeProvider, m))
          },
        })
      })
      registered.push(provider)
    } catch (error) {
      console.error(
        `[prts] route provider ${provider} register failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  registerOne(
    PRTS_CLOUD_PROVIDER,
    'DeepSeek Cloud (PRTS)',
    deps.endpoints.cloudBaseUrl,
    deps.endpoints.cloudContextWindow,
    deps.endpoints.cloudModel,
    deps.getCloudApiKey,
    'prts-cloud: 缺少云端 DeepSeek API Key（请在 secrets/deepseek.key 或 PRTS_CLOUD_API_KEY 配置）',
  )

  registerOne(
    PRTS_LOCAL_PROVIDER,
    'Local llama.cpp (PRTS)',
    deps.endpoints.localBaseUrl,
    deps.endpoints.localContextWindow,
    deps.endpoints.localModel,
    () => 'llama-local',
    'prts-local: 本地端点凭证不可用',
  )

  return { registered }
}
