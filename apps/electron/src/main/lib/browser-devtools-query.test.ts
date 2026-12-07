import { expect, test } from 'bun:test'
import type { WebContents } from 'electron'
import { BrowserController } from './browser-controller'

test('仅返回前台会话可见活动标签的现存 contents，查询不创建或切换页面', () => {
  const controller = new BrowserController()
  let destroyed = false
  const contents = { isDestroyed: () => destroyed } as WebContents
  const active = { contents, state: { visible: true } }
  const session = { activeTabId: 'active', agentTabId: 'agent', tabs: new Map([
    ['active', active], ['agent', { contents: {} as WebContents, state: { visible: true } }],
  ]) }
  const internals = controller as unknown as { sessions: Map<string, typeof session> }
  internals.sessions.set('s', session)
  expect(controller.getActiveDisplayContents()).toBeNull()
  controller.setForegroundSession('s')
  expect(controller.getActiveDisplayContents()).toBe(contents)
  active.state.visible = false
  expect(controller.getActiveDisplayContents()).toBeNull()
  active.state.visible = true; destroyed = true
  expect(controller.getActiveDisplayContents()).toBeNull()
  destroyed = false; session.tabs.delete('active')
  expect(controller.getActiveDisplayContents()).toBeNull()
  controller.setForegroundSession('missing')
  expect(controller.getActiveDisplayContents()).toBeNull()
  expect(internals.sessions.size).toBe(1)
  expect(session.activeTabId).toBe('active')
})
