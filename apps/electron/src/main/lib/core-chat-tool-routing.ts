import { CORE_CHAT_TOOL_OPERATIONS, CORE_CHAT_TOOLS_CAPABILITY, CORE_CHAT_TOOLS_CONFIGURE_CAPABILITY, CORE_CHAT_TOOLS_CREDENTIALS_CAPABILITY, type ChatToolInfo } from '@profer/shared'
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

type CoreChatToolOperation = 'list' | 'update_state' | 'update_credentials' | 'test'

const OPERATION_NAMES: Record<CoreChatToolOperation, string> = {
  list: CORE_CHAT_TOOL_OPERATIONS.LIST,
  update_state: CORE_CHAT_TOOL_OPERATIONS.UPDATE_STATE,
  update_credentials: CORE_CHAT_TOOL_OPERATIONS.UPDATE_CREDENTIALS,
  test: CORE_CHAT_TOOL_OPERATIONS.TEST,
}

/** 各操作额外需要的能力位；list 只需要目录能力。 */
const EXTRA_CAPABILITY: Partial<Record<CoreChatToolOperation, string>> = {
  update_state: CORE_CHAT_TOOLS_CONFIGURE_CAPABILITY,
  update_credentials: CORE_CHAT_TOOLS_CREDENTIALS_CAPABILITY,
  test: CORE_CHAT_TOOLS_CREDENTIALS_CAPABILITY,
}

const MISSING_CAPABILITY_MESSAGE: Partial<Record<CoreChatToolOperation, string>> = {
  update_state: '当前 Core 不允许修改 Chat 工具配置',
  update_credentials: '当前 Core 版本不支持在设置中配置 Chat 工具凭据',
  test: '当前 Core 版本不支持 Chat 工具连接测试',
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

/**
 * 解析一次 Core 归属的工具调用。
 * null 表示桌面仍持有 Chat，调用方回退本机配置；能力缺失直接拒绝，不回退桌面。
 */
function resolve(
  operation: CoreChatToolOperation,
  scope: ChatToolScope | undefined,
  readSnapshot: () => ChatToolRoutingSnapshot,
) {
  const current = readSnapshot()
  if (scope && (scope.targetId !== current.targetId || scope.generation !== current.generation)) throw new Error('Core 已切换，请重试工具操作')
  if (!current.ownsBusinessData) return null
  // 只有目录读取可以不绑定目标；写入与测试都必须带 Core 目标，避免落到切换后的 Core。
  if (operation !== 'list' && !scope) throw new Error('Chat 工具写入缺少 Core 目标')
  if (!current.client) throw new Error('当前 Core 未连接')
  if (!current.capabilities.includes(CORE_CHAT_TOOLS_CAPABILITY)) throw new Error('当前 Core 版本不支持 Chat 工具')
  const extra = EXTRA_CAPABILITY[operation]
  if (extra && !current.capabilities.includes(extra)) throw new Error(MISSING_CAPABILITY_MESSAGE[operation])
  const assertCurrent = () => {
    const now = readSnapshot()
    if (now.targetId !== current.targetId || now.generation !== current.generation || now.client !== current.client) throw new Error('Core 已切换，请重试工具操作')
  }
  return { client: current.client, operation: OPERATION_NAMES[operation], assertCurrent }
}

/** 目录读取、开关写入与凭据写入；返回 Core 工具目录快照。 */
export async function routeCoreChatTools(
  operation: 'list' | 'update_state' | 'update_credentials',
  args: unknown[],
  scope?: ChatToolScope,
  readSnapshot: () => ChatToolRoutingSnapshot = snapshot,
): Promise<{ tools: ChatToolInfo[] } | null> {
  const routed = resolve(operation, scope, readSnapshot)
  if (!routed) return null
  const tools = await routed.client.chatOperation<ChatToolInfo[]>(routed.operation, args, routed.assertCurrent)
  routed.assertCurrent()
  return { tools }
}

/** 连接测试由 Core 发起，凭据不经过桌面；返回 Core 的测试结论。 */
export async function routeCoreChatToolTest(
  args: unknown[],
  scope: ChatToolScope,
  readSnapshot: () => ChatToolRoutingSnapshot = snapshot,
): Promise<{ success: boolean; message: string } | null> {
  const routed = resolve('test', scope, readSnapshot)
  if (!routed) return null
  const result = await routed.client.chatOperation<{ success: boolean; message: string }>(routed.operation, args, routed.assertCurrent)
  routed.assertCurrent()
  return result
}
