import type { BrowserTabInput, BrowserViewState } from '@profer/shared'
import type { TabItem } from '@/atoms/tab-atoms'

/** 真实关页由主进程确认；保留拒绝或仍出现在返回快照中的页面。 */
export async function confirmBrowserTabClose(
  page: TabItem,
  close: (input: BrowserTabInput) => Promise<BrowserViewState | null>,
): Promise<void> {
  if (!page.browserTabId) throw new Error('网页缺少标签 ID。')
  const state = await close({ sessionId: page.sessionId, tabId: page.browserTabId })
  if (state?.tabs.some(tab => tab.tabId === page.browserTabId)) throw new Error('网页未关闭')
}
