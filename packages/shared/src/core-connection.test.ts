import { expect, test } from 'bun:test'
import { coreConnectionAllowsDesktopHost } from './core-connection'

/**
 * 宿主 RPC 版本矩阵：
 * - 新 owner Core：签发 desktop.host → 装配桌面宿主（预览/剪贴板可用）。
 * - 旧 owner Core（0.1.17）：只有 resources.manage/workspaces.write → 不装配宿主，避免
 *   对配对的拒绝逻辑误伤；远程 owner 的预览/剪贴板降级，但发送消息不受影响。
 * - 新配对 Core：资源管理已开放（resources.manage），但没有 desktop.host → 不装配宿主。
 * - 旧配对 Core / 无能力快照：同样不装配。
 */
test('桌面宿主判据只看 desktop.host，不随资源能力开放而放大', () => {
  expect(coreConnectionAllowsDesktopHost(['desktop.host'])).toBe(true)
  expect(coreConnectionAllowsDesktopHost(['resources.manage', 'workspaces.write'])).toBe(false)
  expect(coreConnectionAllowsDesktopHost(['resources.manage'])).toBe(false)
  expect(coreConnectionAllowsDesktopHost(['sessions.read', 'agent.events.resume'])).toBe(false)
  expect(coreConnectionAllowsDesktopHost(undefined)).toBe(false)
})
