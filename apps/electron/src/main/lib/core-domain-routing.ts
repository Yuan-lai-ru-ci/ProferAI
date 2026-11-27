import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { CORE_DOMAIN_CHANNELS } from '../../lib/core-domain-channels'
import { captureCoreMaintenanceScope } from './core-maintenance-scope'
import { localCoreOwnsBusinessData } from './core-business-ownership'
import { getLocalCoreClient } from './core-local-bridge'
import type { CoreClient } from './core-client'
import { getActiveCoreClient, listCoreTargets, namespaceCoreSessionId, parseCoreSessionId } from './core-target-service'
import { parseCoreChatId } from './core-chat-projection'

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
    targetId: state.currentId, client, args, assertCurrent,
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
      if (!current.capabilities?.includes(`domain.${operation}.v1`)) throw new Error(`当前 Core 版本不支持领域操作：${operation}`)
      if (!hasDomainTransport(client)) throw new Error('桌面未装配 Core 领域传输')
      const result = await client.domainOperation<T>(operation, input, assertCurrent)
      assertCurrent()
      return result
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
