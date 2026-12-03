/**
 * 双人格独立频道（分会话）控制器：
 *
 * 将「PRTS 战术台」与「普瑞赛斯 沉浸」等不同人格预设映射到各自独立的 DSH 会话槽位：
 * - 单次运行内每个频道各自持有独立的 live 会话与 Prompt Cache，互不串语气与上下文；
 * - 频道会话惰性创建：首次切入某人格时才按「先 registerPrimarySession → 再 agents.create」创建；
 * - 运行中（当前 agent.status === 'running' 或存在未决审批）fail-closed 拒绝切换，避免半截输出与错位审批；
 * - `/new` 仅重置当前频道槽位，不影响另一频道的活跃会话与绑定任务；
 * - 严守 V1-04：切换频道绝不新增、修改或放宽任何权限 grant。
 */
import type { Authority } from '../authority/index.ts'
import type { Ledger, TaskSnapshot } from '../ledger/index.ts'
import type { PersonaStore } from '../persona/index.ts'

const OWNER = { kind: 'owner' } as const

export interface ChannelAgentLike {
  status: string
  session?: { id?: string }
  followup?(m: unknown): void
  cancel?(c: unknown): void
}

export interface ChannelAgentRegistryLike {
  get?(id: string): ChannelAgentLike | undefined
  list?(): ChannelAgentLike[]
  create(opts: {
    sessionId: string
    meta: { cwd: string }
    agentOptions: { provider: string; model: string }
  }): Promise<{ agent: ChannelAgentLike }>
}

export interface PersonaChannelSwitchResult {
  active: string
  sessionId: string
  previousSessionId: string
  created: boolean
  channels: Record<string, string>
  boundTask: TaskSnapshot | null
}

export interface PersonaChannelManagerDeps {
  persona: Pick<PersonaStore, 'activePreset' | 'get' | 'switchTo'>
  agents: ChannelAgentRegistryLike
  authority?: Pick<Authority, 'hasSessionScope' | 'registerPrimarySession' | 'releaseSession'>
  ledger?: Pick<Ledger, 'taskForSession'>
  workspace: string
  provider: string
  model: string | (() => string)
  initialSessionId: string
  currentSessionId: () => string
  hasPendingApproval?: (sessionId: string) => boolean
  bindSessionPersona?: (sessionId: string, preset: string) => void
  applyExternalSwitch?: (agent: ChannelAgentLike, sessionId: string) => void
  onSessionIdChanged?: (sessionId: string) => void
  now?: () => number
}

export interface PersonaChannelManager {
  switchChannel(targetPreset: string): Promise<PersonaChannelSwitchResult>
  recordSessionChange(sessionId: string, preset?: string): void
  channelsSnapshot(): Record<string, string>
  activeSessionIds(): string[]
  presetForSession(sessionId: string): string | undefined
}

interface CodedError extends Error {
  code: 'bad-request' | 'conflict' | 'not-found' | 'internal'
}

function channelError(code: CodedError['code'], message: string): CodedError {
  const err = new Error(message) as CodedError
  err.code = code
  return err
}

function sanitizePresetSlug(preset: string): string {
  const slug = preset.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-')
  return slug === '' ? 'persona' : slug
}

export function createPersonaChannelManager(deps: PersonaChannelManagerDeps): PersonaChannelManager {
  const channels = new Map<string, string>()
  const sessionToPreset = new Map<string, string>()
  const now = deps.now ?? Date.now
  let seq = 0
  let switching = false

  const bind = (sid: string, preset: string): void => {
    if (sid === '' || preset === '') return
    channels.set(preset, sid)
    sessionToPreset.set(sid, preset)
    deps.bindSessionPersona?.(sid, preset)
  }

  // 启动时把初始会话绑定到当前活跃预设（无预设时暂不抢占槽位）
  const initialPreset = deps.persona.activePreset()
  if (initialPreset !== undefined && deps.initialSessionId !== '') {
    bind(deps.initialSessionId, initialPreset)
  }

  const resolveModel = (): string => (typeof deps.model === 'function' ? deps.model() : deps.model)

  const resolvePresetForSwitch = (raw: string): string => {
    const preset = raw.trim()
    if (preset === '') throw channelError('bad-request', '缺少非空人格预设名')
    if (deps.persona.get(preset) === undefined) {
      throw channelError('not-found', `人格预设「${preset}」不存在`)
    }
    return preset
  }

  const ensureNotBusy = (currentSid: string): void => {
    const curAgent = currentSid === '' ? undefined : deps.agents.get?.(currentSid)
    if (curAgent?.status === 'running') {
      throw channelError('conflict', '当前频道回合正在执行，请等待完成或中止后再切换频道')
    }
    if (currentSid !== '' && deps.hasPendingApproval?.(currentSid) === true) {
      throw channelError('conflict', '当前频道存在待处理审批，请先响应审批后再切换频道')
    }
  }

  const channelsSnapshot = (): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const [preset, sid] of channels.entries()) out[preset] = sid
    return out
  }

  const recordSessionChange = (sessionId: string, preset?: string): void => {
    if (sessionId === '') return
    const resolved = preset ?? sessionToPreset.get(sessionId) ?? deps.persona.activePreset()
    if (resolved !== undefined) bind(sessionId, resolved)
  }

  const switchChannel = async (rawPreset: string): Promise<PersonaChannelSwitchResult> => {
    if (switching) {
      throw channelError('conflict', '正在切换频道，请稍候')
    }
    switching = true
    try {
      const targetPreset = resolvePresetForSwitch(rawPreset)
      const previousSessionId = deps.currentSessionId()
      const currentPreset = deps.persona.activePreset()

      // 若当前会话还没登记到旧预设槽位，先补记，防止切回来丢失原会话
      if (currentPreset !== undefined && previousSessionId !== '' && !sessionToPreset.has(previousSessionId)) {
        bind(previousSessionId, currentPreset)
      }

      // 幂等检查：已经在目标预设且已在目标频道会话上
      const existingSlot = channels.get(targetPreset)
      if (currentPreset === targetPreset && existingSlot === previousSessionId && previousSessionId !== '') {
        const boundTask = deps.ledger?.taskForSession(previousSessionId) ?? null
        return {
          active: targetPreset,
          sessionId: previousSessionId,
          previousSessionId,
          created: false,
          channels: channelsSnapshot(),
          boundTask,
        }
      }

      // 运行中 / 待审批时禁止切换，先拦后改库（fail-closed）
      ensureNotBusy(previousSessionId)

      let targetSid = existingSlot
      let targetAgent = targetSid === undefined ? undefined : deps.agents.get?.(targetSid)
      let created = false

      if (targetAgent === undefined) {
        seq += 1
        const newSid = `prts-ch-${sanitizePresetSlug(targetPreset)}-${process.pid}-${now().toString(36)}-${seq}`
        if (deps.authority !== undefined && !deps.authority.hasSessionScope(newSid)) {
          deps.authority.registerPrimarySession(newSid)
        }
        try {
          const res = await deps.agents.create({
            sessionId: newSid,
            meta: { cwd: deps.workspace },
            agentOptions: {
              provider: deps.provider,
              model: resolveModel(),
            },
          })
          targetAgent = res.agent
          targetSid = newSid
          created = true
        } catch (error) {
          try { deps.authority?.releaseSession(newSid) } catch { /* 释放失败不掩盖主错误 */ }
          throw error
        }
      } else if (deps.authority !== undefined && !deps.authority.hasSessionScope(targetSid!)) {
        deps.authority.registerPrimarySession(targetSid!)
      }

      // 所有会话准备就绪后再原子更新人格库与活跃频道映射；若落库失败且本次新建了会话则回滚注册
      let active: string
      try {
        active = deps.persona.switchTo(OWNER, targetPreset)
      } catch (error) {
        if (created && targetSid !== undefined) {
          try { deps.authority?.releaseSession(targetSid) } catch { /* 释放失败不掩盖主错误 */ }
        }
        throw error
      }
      bind(targetSid!, active)
      deps.applyExternalSwitch?.(targetAgent, targetSid!)
      deps.onSessionIdChanged?.(targetSid!)

      const boundTask = deps.ledger?.taskForSession(targetSid!) ?? null
      return {
        active,
        sessionId: targetSid!,
        previousSessionId,
        created,
        channels: channelsSnapshot(),
        boundTask,
      }
    } finally {
      switching = false
    }
  }

  return {
    switchChannel,
    recordSessionChange,
    channelsSnapshot,
    activeSessionIds(): string[] {
      const ids = new Set<string>()
      for (const sid of channels.values()) {
        if (sid !== '') ids.add(sid)
      }
      const cur = deps.currentSessionId()
      if (cur !== '') ids.add(cur)
      return [...ids]
    },
    presetForSession(sessionId: string): string | undefined {
      return sessionToPreset.get(sessionId)
    },
  }
}
