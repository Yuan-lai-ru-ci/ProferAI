import { isIndependentLocalCore } from './core-local-mode'
import { readCatalogCache } from './core-catalog-cache'
import { getLocalCoreClient } from './core-local-bridge'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { addCoreTarget, currentCorePrincipal, getActiveCoreClient, listCoreTargets, removeCoreEndpoint, removeCoreTarget, saveCoreEndpoint, selectCoreEndpoint, selectCoreTarget, testCoreEndpoint, testCoreTarget, updateCoreTarget } from './core-target-service'
import { CORE_TARGET_IPC_CHANNELS, CORE_CONNECTION_IPC_CHANNELS } from '../../types'
import { getCoreConnectionState, retryLocalCoreConnection, setCoreSharing, createCoreInvitation, pairCoreInvitation, pairAndSelectCoreInvitation, revokeCoreBinding } from './core-connection-service'

export function registerCoreTargetIpc(authorize: (event: IpcMainInvokeEvent) => void): void {
  ipcMain.handle(CORE_CONNECTION_IPC_CHANNELS.STATE, event => { authorize(event); return getCoreConnectionState() })
  ipcMain.handle(CORE_CONNECTION_IPC_CHANNELS.RETRY_LOCAL, event => { authorize(event); return retryLocalCoreConnection() })
  ipcMain.handle(CORE_CONNECTION_IPC_CHANNELS.SET_SHARING, (event, enabled) => { authorize(event); return setCoreSharing(enabled) })
  ipcMain.handle(CORE_CONNECTION_IPC_CHANNELS.INVITE, (event, ttlSeconds, bindingTtlSeconds) => { authorize(event); return createCoreInvitation(ttlSeconds, bindingTtlSeconds) })
  ipcMain.handle(CORE_CONNECTION_IPC_CHANNELS.PAIR, (event, invitation, tunnelUrl) => { authorize(event); return pairCoreInvitation(invitation, tunnelUrl) })
  ipcMain.handle(CORE_CONNECTION_IPC_CHANNELS.PAIR_AND_SELECT, (event, invitation, tunnelUrl) => { authorize(event); return pairAndSelectCoreInvitation(invitation, tunnelUrl) })
  ipcMain.handle(CORE_CONNECTION_IPC_CHANNELS.REVOKE, (event, id) => { authorize(event); return revokeCoreBinding(id) })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.LIST, () => listCoreTargets())
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.CATALOG_CACHE, () => {
    const state = listCoreTargets()
    const target = state.targets.find(item => item.id === state.currentId)
    const entry = readCatalogCache({ id: state.currentId, ...(target?.coreId ? { coreId: target.coreId } : {}) })
    if (!entry) return null
    return {
      targetId: entry.targetId, savedAt: entry.savedAt,
      ...(entry.coreId ? { coreId: entry.coreId } : {}),
      ...(entry.sessions ? { sessions: entry.sessions } : {}),
      ...(entry.workspaces ? { workspaces: entry.workspaces } : {}),
    }
  })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.CHANNELS, async () => {
    const state = listCoreTargets()
    const selected = state.targets.find(target => target.id === state.currentId)
    if (state.currentId === 'local' && !isIndependentLocalCore() && !selected?.capabilities?.includes('chat')) return []
    const client = state.currentId === 'local' ? getLocalCoreClient() : getActiveCoreClient()
    if (!client) throw new Error('当前内核未连接，不能读取模型目录')
    const channels = await client.listChannels()
    const latest = listCoreTargets()
    if (latest.currentId !== state.currentId || latest.generation !== state.generation
      || (state.currentId === 'local' && isIndependentLocalCore() && getLocalCoreClient() !== client)) throw new Error('Core已切换，忽略旧模型目录')
    // 配对 Core 的渠道 DTO 不携带 baseUrl（脱敏）且可能省略 models；渲染层按 Channel 使用，
    // 这里补成字符串/数组，避免任何消费者把缺失字段变成渲染期异常。
    // 旧核心的配对 DTO 还没有 chatUnavailableReason：按可用处理，发送时由 Core 最终校验，
    // 否则升级桌面后远程 Chat 模型列表会被整体判成“无端点”而隐藏。
    // 兼容注入只对配对线路生效：owner 渠道「没有 baseUrl」是真实配置（如订阅渠道），
    // 注入 null 会把 Core 的 subscription-only 判定短路掉。
    const paired = currentCorePrincipal() === 'paired'
    return channels.map(channel => {
      const redacted = paired && channel.baseUrl === undefined
      return {
        ...channel,
        baseUrl: channel.baseUrl ?? '',
        models: channel.models ?? [],
        ...(redacted && channel.chatUnavailableReason === undefined ? { chatUnavailableReason: null } : {}),
      }
    })
  })
  /**
   * 渠道写入只允许归属该 Core 的客户端：远程 Core 或独立本机 Core。
   * 嵌入式本机 Core 的渠道仍由桌面持有并单向同步，不能从这里直写 Core。
   * 响应返回后复核目标与客户端实例，迟到的旧响应不落到新目标。
   */
  const coreChannelClient = () => {
    const state = listCoreTargets()
    const local = state.currentId === 'local'
    if (local && !isIndependentLocalCore()) throw new Error('嵌入式本机 Core 的渠道由桌面管理，不能直接写入 Core')
    const client = local ? getLocalCoreClient() : getActiveCoreClient()
    if (!client) throw new Error(local ? '本机 Core 未连接，不能管理渠道' : '当前远程内核未连接，不能管理渠道')
    const assertCurrent = () => {
      const now = listCoreTargets()
      const current = now.currentId === 'local' ? getLocalCoreClient() : getActiveCoreClient()
      if (now.currentId !== state.currentId || now.generation !== state.generation || current !== client) throw new Error('Core已切换，忽略旧渠道响应')
    }
    return { client, assertCurrent }
  }
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.CREATE_CHANNEL, async (_event, input) => {
    const { client, assertCurrent } = coreChannelClient()
    const created = await client.createChannel(input)
    assertCurrent()
    return created
  })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.UPDATE_CHANNEL, async (_event, id: string, input) => {
    const { client, assertCurrent } = coreChannelClient()
    const updated = await client.updateChannel(id, input)
    assertCurrent()
    return updated
  })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.DELETE_CHANNEL, async (_event, id: string) => {
    const { client, assertCurrent } = coreChannelClient()
    await client.deleteChannel(id)
    assertCurrent()
  })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.FETCH_MODELS, async (_event, input) => {
    const { client, assertCurrent } = coreChannelClient()
    const result = await client.fetchChannelModels(input)
    assertCurrent()
    return result
  })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.TEST_CHANNEL, async (_event, input) => {
    const { client, assertCurrent } = coreChannelClient()
    const result = await client.testChannel(input)
    assertCurrent()
    return result
  })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.TEST, (event, input) => { authorize(event); return testCoreTarget(input) })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.ADD, (event, input) => { authorize(event); return addCoreTarget(input) })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.UPDATE, (event, id, input) => { authorize(event); return updateCoreTarget(id, input) })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.SAVE_ENDPOINT, (event, id, input) => { authorize(event); return saveCoreEndpoint(id, input) })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.SELECT_ENDPOINT, (event, id, endpointId) => { authorize(event); return selectCoreEndpoint(id, endpointId) })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.TEST_ENDPOINT, (event, id, endpointId) => { authorize(event); return testCoreEndpoint(id, endpointId) })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.REMOVE_ENDPOINT, (event, id, endpointId) => { authorize(event); return removeCoreEndpoint(id, endpointId) })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.SELECT, (event, id: string) => { authorize(event); return selectCoreTarget(id) })
  ipcMain.handle(CORE_TARGET_IPC_CHANNELS.REMOVE, (event, id: string) => { authorize(event); return removeCoreTarget(id) })
}
