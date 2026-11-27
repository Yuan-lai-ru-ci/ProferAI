/**
 * Chat Tool Atoms - Chat 工具状态管理
 *
 * 管理 Chat 模式下可用工具的列表和开关状态：
 * - chatToolsAtom: 从主进程加载的所有工具信息（唯一状态源，来自 chat-tools.json）
 * - activeToolIdsAtom: 当前实际启用的工具 ID（enabled AND available）
 */

import { atom } from 'jotai'
import { supportsCoreChatFeature } from '@profer/shared'
import { coreTargetsAtom, ownsCoreChat } from './core-target-atoms'
import type { ChatToolInfo } from '@profer/shared'
import type { CoreTargetsSnapshot } from '@/types/settings'

/** 工具目录必须带所有者身份：切换 Core 后旧目录既不能显示也不能作为本轮工具选择。 */
const chatToolsStateAtom = atom<{ targetId: string; generation: number; tools: ChatToolInfo[] } | null>(null)

/** 从主进程加载的所有工具列表（唯一状态源）；写入时按当前目标标记所有者。 */
export const chatToolsAtom = atom(
  (get) => get(chatToolsStateAtom)?.tools ?? [],
  (get, set, tools: ChatToolInfo[]) => {
    const target = get(coreTargetsAtom)
    set(chatToolsStateAtom, { targetId: target.currentId, generation: target.generation, tools })
  },
)

/**
 * 派生：当前实际启用的工具 ID 列表
 *
 * 条件：目录属于当前目标 AND 开关打开 AND 工具已配置可用。
 * 目录由 ChatToolInitializer 随目标变化重新加载；未及刷新时按空选择处理。
 */
export const activeToolIdsAtom = atom<string[]>((get) => {
  const state = get(chatToolsStateAtom)
  const target = get(coreTargetsAtom)
  if (!state || state.targetId !== target.currentId || state.generation !== target.generation) return []
  return state.tools
    .filter((t) => t.enabled && t.available)
    .map((t) => t.meta.id)
})

/** 派生：是否有任何工具启用 */
export const hasActiveToolsAtom = atom<boolean>((get) => {
  return get(activeToolIdsAtom).length > 0
})

function ownerCapabilities(target: CoreTargetsSnapshot) {
  return target.targets.find(item => item.id === target.currentId)?.capabilities
}

/** Core 是否广告了 Chat 工具目录；旧桌面链由本地 chat-tools.json 配置，恒为可用。 */
export const chatToolsUnavailableReasonAtom = atom(get => {
  const target = get(coreTargetsAtom)
  if (!ownsCoreChat(target)) return null
  return supportsCoreChatFeature(ownerCapabilities(target), 'tools') ? null : '当前 Core 不支持 Chat 工具'
})
