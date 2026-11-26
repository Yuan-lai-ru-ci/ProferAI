import { CORE_CHAT_TOOL_OPERATIONS, CORE_CHAT_TOOLS_CAPABILITY, CORE_CHAT_TOOLS_CONFIGURE_CAPABILITY, type ChatToolInfo } from '@profer/shared'
import { localCoreOwnsBusinessData } from './core-business-ownership'
import { getLocalCoreClient } from './core-local-bridge'
import { getActiveCoreClient, listCoreTargets } from './core-target-service'

interface ChatToolScope { targetId: string; generation: number }
interface ChatToolClient { chatOperation<T>(operation: string, args: unknown[], assertCurrent?: () => void): Promise<T> }
export interface ChatToolRoutingSnapshot {
  targetId: string
  generation: number
  /** 桌面仍持有 Chat 时返回 false，调用方继续用本机 chat-tools.json。 */
  ownsBusinessData: boolean
  capabilities: readonly string[]
  client: ChatToolClient | null
}

function snapshot(): ChatToolRoutingSnapshot {
  const state = listCoreTargets()
  return {
    targetId: state.currentId,
    generation: state.generation,
    ownsBusinessData: state.currentId !== 'local' || localCoreOwnsBusinessData(),
    capabilities: state.targets.find(item => item.id === state.currentId)?.capabilities ?? [],
    client: state.currentId === 'local' ? getLocalCoreClient() : getActiveCoreClient(),
  }
}

/** null means the legacy desktop owns Chat; missing capability is not a legacy fallback. */
export async function routeCoreChatTools(
  operation: 'list' | 'update_state',
  args: unknown[],
  scope?: ChatToolScope,
  readSnapshot: () => ChatToolRoutingSnapshot = snapshot,
): Promise<{ tools: ChatToolInfo[] } | null> {
  const current = readSnapshot()
  if (scope && (scope.targetId !== current.targetId || scope.generation !== current.generation)) throw new Error('Core 已切换，请重试工具操作')
  if (!current.ownsBusinessData) return null
  if (operation !== 'list' && !scope) throw new Error('Chat 工具写入缺少 Core 目标')
  if (!current.client) throw new Error('当前 Core 未连接')
  if (!current.capabilities.includes(CORE_CHAT_TOOLS_CAPABILITY)) throw new Error('当前 Core 版本不支持 Chat 工具')
  if (operation === 'update_state' && !current.capabilities.includes(CORE_CHAT_TOOLS_CONFIGURE_CAPABILITY)) throw new Error('当前 Core 不允许修改 Chat 工具配置')
  const assertCurrent = () => {
    const now = readSnapshot()
    if (now.targetId !== current.targetId || now.generation !== current.generation || now.client !== current.client) throw new Error('Core 已切换，请重试工具操作')
  }
  const tools = await current.client.chatOperation<ChatToolInfo[]>(operation === 'list' ? CORE_CHAT_TOOL_OPERATIONS.LIST : CORE_CHAT_TOOL_OPERATIONS.UPDATE_STATE, args, assertCurrent)
  assertCurrent()
  return { tools }
}
