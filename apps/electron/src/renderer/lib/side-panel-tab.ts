/**
 * 右栏文件视图的生效 Tab。
 *
 * 非本机内核没有本机 git 信息（无「文件改动」）；本机内核没有「系统文件」。
 * 历史状态停在不可见的 Tab 上时回落到会话文件。
 */

import type { AgentSidePanelTab } from '@/atoms/agent-atoms'

export function resolveSidePanelTab(activeTab: AgentSidePanelTab, isRemoteCore: boolean): AgentSidePanelTab {
  if (isRemoteCore) return activeTab === 'changes' ? 'session' : activeTab
  return activeTab === 'system' ? 'session' : activeTab
}
