import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { CORE_DOMAIN_CHANNELS } from '../../lib/core-domain-channels'
import { captureCoreMaintenanceScope } from './core-maintenance-scope'
import { localCoreOwnsBusinessData } from './core-business-ownership'
import { getLocalCoreClient } from './core-local-bridge'
import type { CoreClient } from './core-client'
import { CoreClientError } from './core-client'
import { cachedProfilePassword, forgetProfilePassword, rethrowProfileAccessError } from './core-profile-access'
import { getActiveCoreClient, listCoreTargets, namespaceCoreSessionId, parseCoreSessionId } from './core-target-service'
import { parseCoreChatId } from './core-chat-projection'

/** 用户档案读写走领域操作，但配对连接需要附加访问密码；其余领域操作保持原判定。 */
const PROFILE_ACCESS_OPERATIONS = new Set(['getUserProfile', 'updateUserProfile'])

interface DomainTransport { domainOperation<T>(operation: string, args: unknown[], assertCurrent?: () => void): Promise<T> }
function hasDomainTransport(client: CoreClient): client is CoreClient & DomainTransport {
  return 'domainOperation' in client && typeof client.domainOperation === 'function'
}

/** The caller can take the legacy path only when the desktop actually owns the data. */
export function captureCoreDomainRoute(rawArgs: unknown[]) {
  const { args, assertCurrent: assertTarget } = captureCoreMaintenanceScope<unknown[]>(rawArgs)
  while (args.at(-1) === undefined && args.length) args.pop()
  const state = listCoreTargets(), current = state.targets.find(item => item.id === state.currentId)
  const local = state.currentId === 'local'
  if (local && !localCoreOwnsBusinessData()) return null
  const client = local ? getLocalCoreClient() : getActiveCoreClient()
  const coreId = current?.coreId
  if (!client || !current || (!local && !coreId)) throw new Error('当前 Core 未连接，无法读取所属领域数据')
  const assertCurrent = () => {
    assertTarget()
    if (client !== (local ? getLocalCoreClient() : getActiveCoreClient())) throw new Error('Core 连接已切换，忽略旧领域响应')
  }
  return {
    targetId: state.currentId, generation: state.generation, client, args, assertCurrent,
    capabilities: current.capabilities ?? [],
    projectSessionId(id: string) { return !local && coreId ? namespaceCoreSessionId(id, coreId) : id },
    rawSessionId(id: string) {
      const parsed = parseCoreSessionId(id)
      if (local ? !!parsed : !parsed || parsed.coreId !== coreId) throw new Error('会话不属于当前 Core')
      return parsed?.sessionId ?? id
    },
    /** Chat 在前端使用 core-chat:<coreId>:<uuid>；领域操作只接受核内裸 UUID。 */
    rawChatId(id: string) {
      const parsed = parseCoreChatId(id)
      if (!parsed) return id
      if (parsed.coreId !== coreId) throw new Error('对话不属于当前 Core')
      return parsed.conversationId
    },
    async dispatch<T>(operation: string, input: unknown[]): Promise<T> {
      assertCurrent()
      const profileOperation = PROFILE_ACCESS_OPERATIONS.has(operation)
      // 档案密码可能晚于连接建立才由 owner 设置，能力快照会滞后；档案操作交给 Core 权威判定。
      if (!profileOperation && !current.capabilities?.includes(`domain.${operation}.v1`)) throw new Error(`当前 Core 未向本连接开放领域操作：${operation}`)
      if (!hasDomainTransport(client)) throw new Error('桌面未装配 Core 领域传输')
      const password = profileOperation ? cachedProfilePassword(state.currentId, state.generation) : undefined
      try {
        const result = await client.domainOperation<T>(operation, input, assertCurrent, password)
        assertCurrent()
        return result
      } catch (error) {
        // 缓存密码失效（owner 改过密码）时清除，下一次让用户重新输入。
        if (profileOperation && password !== undefined && error instanceof CoreClientError && error.code === 'PROFILE_ACCESS_DENIED') {
          forgetProfilePassword(state.currentId, state.generation)
        }
        if (profileOperation) rethrowProfileAccessError(error)
        throw error
      }
    },
  }
}

/** For workspace operations whose existing DTO, arguments and legacy implementation remain unchanged. */
export function registerCoreDomainHandler(channel: keyof typeof CORE_DOMAIN_CHANNELS, fallback: (event: IpcMainInvokeEvent, ...args: never[]) => unknown, authorize?: (event: IpcMainInvokeEvent) => void): void {
  ipcMain.handle(channel, async (event, ...raw: unknown[]) => {
    authorize?.(event)
    const route = captureCoreDomainRoute(raw)
    if (route) return route.dispatch(CORE_DOMAIN_CHANNELS[channel], route.args)
    return fallback(event, ...captureCoreMaintenanceScope<never[]>(raw).args)
  })
}
