import { atom } from 'jotai'
import { coreCapabilitiesOwnBusinessData, supportsCoreDomainOperation, supportsCoreResourceOperation, type AgentWorkspace, type Channel } from '@profer/shared'
import type { CoreTargetsSnapshot, CoreTargetSummary } from '@/types/settings'

export interface CoreTargetsState {
  currentId: string
  generation: number
  targets: CoreTargetSummary[]
}

export const coreTargetsAtom = atom<CoreTargetsSnapshot>({ currentId: 'local', generation: 0, targets: [{ id: 'local', name: '本机内核', kind: 'local', status: 'starting' }] })

/** 第一份真实目标快照到达之前，界面不得把默认值当成“已断开/未选择预设”。 */
export const coreTargetsLoadedAtom = atom(false)

/** starting/connecting 都是启动或握手的中间态，不是故障。 */
export function coreTargetTransient(status: CoreTargetSummary['status'] | undefined): boolean {
  return status === 'starting' || status === 'connecting'
}

/** 缓存水合过的工作区引用；真实目录到达时允许覆盖它（否则启动期快照相等判断会挡住刷新）。 */
export const coreCatalogCacheWorkspacesAtom = atom<AgentWorkspace[] | null>(null)

/** 比较同一窗口路由的快照版本；迟到查询不能覆盖已收到的较新切换。 */
export function mergeWindowCoreSnapshot(current: CoreTargetsSnapshot, incoming: CoreTargetsSnapshot): CoreTargetsSnapshot {
  const version = incoming.revision ?? incoming.generation
  const currentVersion = current.revision ?? current.generation
  if (version < currentVersion) return current
  return incoming
}

export interface CoreChannelSnapshot {
  id: string
  name: string
  provider: import('@profer/shared').ProviderType
  baseUrl?: string
  agentBaseUrl?: string
  credentialMode?: 'api-key' | 'oauth'
  apiProtocol?: 'responses' | 'chat-completions'
  models?: Array<{ id: string; name: string; enabled: boolean; context1m?: boolean }>
  enabled?: boolean
  agentRuntimes?: Array<'claude' | 'pi'>
  /** Core 权威 Chat 资格判定；远程配对 Core 脱敏 baseUrl 后由该字段给出结果。 */
  chatUnavailableReason?: import('@profer/shared').ChatUnavailableReason | null
}

export const coreChannelsAtom = atom<Channel[]>([])
/** 当前Core资源变化只刷新目录，不改变路由代际或会话导航。 */
export const coreCatalogRevisionAtom = atom(0)
/** 目录是否已为当前目标加载；空目录与加载中不是同一状态。 */
export const coreChannelsLoadedAtom = atom<{ targetId: string; generation: number } | null>(null)
/** 全局会话恢复器的阶段；空态不得触发WelcomeView自动创建/复用其他会话。 */
export const coreSessionNavigationPhaseAtom = atom<'loading' | 'ready' | 'error' | null>('loading')

export async function loadCoreTargets(): Promise<CoreTargetsSnapshot> {
  return window.electronAPI.listCoreTargets()
}

/** 本机 Core 同样拥有 Chat 目录；旧桌面 local 不声明 chat 能力。 */
export function ownsCoreChat(target: CoreTargetsSnapshot): boolean {
  return target.currentId !== 'local' || Boolean(target.targets.find(item => item.id === target.currentId)?.capabilities?.includes('chat'))
}

/** Core 接管（包括本机断连）后不得调用仅桌面实现的资源入口。 */
export function ownsCoreResources(target: CoreTargetsSnapshot): boolean {
  return target.currentId !== 'local' || target.targets.find(item => item.id === target.currentId)?.executionOwner === 'core'
    || coreCapabilitiesOwnBusinessData(target.targets.find(item => item.id === target.currentId)?.capabilities)
}

export function usesIndependentLocalCore(target: CoreTargetsSnapshot): boolean {
  return target.currentId === 'local' && target.targets.some(item => item.id === 'local' && item.independent)
}

export type CoreResourceAccess = 'legacy' | 'available' | 'disconnected' | 'owner-only' | 'unsupported'

/** Renderer uses the same operation contract as main; permission never changes ownership. */
export function coreResourceAccess(target: CoreTargetsSnapshot, operation: string): CoreResourceAccess {
  if (!ownsCoreResources(target)) return 'legacy'
  const current = target.targets.find(item => item.id === target.currentId)
  if (current?.status !== 'connected') return 'disconnected'
  if (!current.capabilities?.includes('resources.manage')) return 'owner-only'
  return supportsCoreResourceOperation(current.capabilities, operation) ? 'available' : 'unsupported'
}

export function coreResourceAccessMessage(access: CoreResourceAccess): string | null {
  switch (access) {
    case 'disconnected': return '当前 Core 未连接；不会读取或修改桌面全局配置。'
    case 'owner-only': return '当前连接的 Core 未开放资源管理；不会回退桌面。'
    case 'unsupported': return '当前 Core 未提供此全局 MCP 操作；不会回退桌面。'
    default: return null
  }
}

export type CoreDomainAccess = 'legacy' | 'available' | 'disconnected' | 'unsupported'

/**
 * 领域操作（工作区记忆、可视化、全局记忆等）在当前连接上的可用性。
 *
 * 与资源管理不同，领域操作没有统一的版本标记，Core 只广告本连接可用的操作：
 * 配对连接只有只读集合，工作区记忆这类 owner 操作不在其中。渲染层必须据此
 * 直接给出「当前连接不可用」，而不是发一个必然被拒绝的请求再弹错误。
 */
export function coreDomainAccess(target: CoreTargetsSnapshot, operation: string): CoreDomainAccess {
  if (!ownsCoreResources(target)) return 'legacy'
  const current = target.targets.find(item => item.id === target.currentId)
  if (current?.status !== 'connected') return 'disconnected'
  return supportsCoreDomainOperation(current.capabilities, operation) ? 'available' : 'unsupported'
}

export function coreDomainAccessMessage(access: CoreDomainAccess, label: string): string | null {
  switch (access) {
    case 'disconnected': return `当前 Core 未连接，暂不能${label}。`
    case 'unsupported': return `当前连接未向本设备开放${label}（配对连接默认只读）；请在本机 Core 上查看，或解除配对限制。`
    default: return null
  }
}

/**
 * 是否应阻断领域操作请求。
 *
 * legacy 表示本机不启用 Core、业务由桌面主进程直接实现：此时能力位为空不代表
 * 未授权，按「不是 available 就阻断」粗判会把可用的本地功能一起挡掉。
 */
export function coreDomainAccessBlocked(access: CoreDomainAccess): boolean {
  return access !== 'available' && access !== 'legacy'
}
