import { isCoreConnectionTtl } from '@profer/shared'
import { safeStorage } from 'electron'
import type { CoreConnectionState, LocalCoreState } from '../../types/core-connection'
import { currentCorePrincipal, getActiveCoreClient, listCoreTargets, savePairedCoreTarget } from './core-target-service'
import { syncPairedEnvironment } from './execution-environment-service'
import { consumeCoreInvitation, decodeCoreInvitation, encodeCoreInvitation, withCoreInvitationTunnel } from './core-invitation'
import type { CoreClient } from './core-client'
import { CoreClientError } from './core-client'

/**
 * 设备共享与邀请只属于「当前连接的独立 Core」。
 *
 * 桌面直跑的本机目标没有可共享的 Core 端点；远程目标只有在 owner 连接下
 * （地址 + Token，或 SSH 转发的回环 owner 端口）才能管理共享与设备授权。
 * 配对连接只能消费邀请，不能反过来管理对方 Core。
 */
const LOCAL_DESKTOP_STATE: CoreConnectionState = {
  local: { status: 'running' }, sharing: false, endpoints: [], bindings: [], localDesktop: true, manageable: false,
}

function unmanageableState(error?: string): CoreConnectionState {
  return {
    local: { status: error ? 'stopped' : 'running', ...(error ? { error } : {}) },
    sharing: false, endpoints: [], bindings: [], localDesktop: false, manageable: false,
  }
}

/** 把 Core 的共享状态投影成设置页使用的形状；本机直跑不会走到这里。 */
export function projectCoreConnectionState(state: import('@profer/shared').CoreConnectionState, manageable = true): CoreConnectionState {
  return {
    local: { status: 'running' },
    sharing: state.sharingEnabled,
    coreId: state.coreId,
    name: state.name,
    endpoints: state.sharingEnabled ? state.endpoints : [],
    bindings: state.bindings.map(binding => ({
      id: binding.id, name: binding.clientName, createdAt: binding.createdAt,
      ...(binding.expiresAt !== undefined ? { expiresAt: binding.expiresAt } : {}),
    })),
    localDesktop: false,
    manageable,
  }
}

function requireOwnerClient(): CoreClient {
  const snapshot = listCoreTargets()
  if (snapshot.currentId === 'local') throw new Error('本机由桌面直接运行，不提供设备共享；请连接独立 Core 的 owner 端点后再管理')
  const client = getActiveCoreClient()
  if (!client) throw new Error('当前内核未连接，不能管理设备共享')
  if (currentCorePrincipal() !== 'owner') throw new Error('当前连接不是 owner，不能管理该 Core 的设备共享')
  return client
}

export async function retryLocalCoreConnection(): Promise<LocalCoreState> { return { status: 'running' } }

export async function getCoreConnectionState(): Promise<CoreConnectionState> {
  const snapshot = listCoreTargets()
  if (snapshot.currentId === 'local') return LOCAL_DESKTOP_STATE
  const client = getActiveCoreClient()
  if (!client) return unmanageableState('当前内核未连接')
  // 配对线路在 Core 侧被 owner_only 拒绝；不发起请求，直接按不可管理展示。
  if (currentCorePrincipal() !== 'owner') return unmanageableState()
  try {
    return projectCoreConnectionState(await client.connectionState(), true)
  } catch (error) {
    // 旧 Core 没有 owner 共享路由（404）；LAN/TLS 线路对 owner 管理返回 403。
    // 两种情况都按不可管理降级，不把传输错误抛给设置页。
    if (error instanceof CoreClientError && (error.status === 403 || error.status === 404)) return unmanageableState()
    throw error
  }
}

export async function setCoreSharing(enabled: boolean): Promise<CoreConnectionState> {
  if (typeof enabled !== 'boolean') throw new Error('共享开关无效')
  await requireOwnerClient().setSharing(enabled)
  return getCoreConnectionState()
}

export async function createCoreInvitation(ttlSeconds?: number, bindingTtlSeconds?: number): Promise<import('../../types').CoreInvitationResult> {
  if (ttlSeconds !== undefined && !isCoreConnectionTtl(ttlSeconds)) throw new Error('邀请时长无效')
  if (bindingTtlSeconds !== undefined && !isCoreConnectionTtl(bindingTtlSeconds)) throw new Error('连接期限无效')
  const invitation = await requireOwnerClient().createInvitation({ ttlSeconds, bindingTtlSeconds })
  if (!invitation.endpoints.length) throw new Error('未发现局域网地址，请连接网络后重试')
  return { url: encodeCoreInvitation(invitation), expiresAt: invitation.expiresAt }
}

async function pairAndSaveCoreInvitation(input: string, tunnelUrl?: string) {
  // 消费一次性邀请之前，先确认客户端能够保存独立授权。
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统安全存储不可用，无法保存 Core 授权')
  if (tunnelUrl !== undefined && typeof tunnelUrl !== 'string') throw new Error('隧道地址无效')
  const invitation = withCoreInvitationTunnel(decodeCoreInvitation(input), tunnelUrl)
  const result = await consumeCoreInvitation(invitation)
  return savePairedCoreTarget({
    name: invitation.name, coreId: invitation.coreId, endpoints: invitation.endpoints,
    identityPin: invitation.pin.value, bindingId: result.bindingId, credential: result.credential, expiresAt: result.expiresAt,
    ...(tunnelUrl?.trim() ? { tunnel: true } : {}),
  })
}

export async function pairCoreInvitation(input: string, tunnelUrl?: string) {
  const target = await pairAndSaveCoreInvitation(input, tunnelUrl)
  return syncPairedEnvironment(target.id, false)
}

export async function pairAndSelectCoreInvitation(input: string, tunnelUrl?: string): Promise<import('../../types').CoreTargetsSnapshot> {
  const target = await pairAndSaveCoreInvitation(input, tunnelUrl)
  try { return await syncPairedEnvironment(target.id, true) }
  catch { throw new Error('已配对，但连接失败，可在设备列表重试连接') }
}

export async function revokeCoreBinding(id: string): Promise<CoreConnectionState> {
  if (!id || typeof id !== 'string') throw new Error('设备授权 ID 无效')
  await requireOwnerClient().revokeBinding(id)
  return getCoreConnectionState()
}
