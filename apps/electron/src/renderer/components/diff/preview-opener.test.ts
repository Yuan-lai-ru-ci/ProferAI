/**
 * preview-opener 测试：预览打开方式（独立标签页 / 与对话分屏）。
 *
 * 只覆盖纯状态行为（jotai store + tab atoms），不涉及渲染。
 */

import { expect, test } from 'bun:test'
import { createStore } from 'jotai'
import { previewOpenModeAtom } from '@/atoms/ui-preferences'
import { activeTabIdAtom, createPreviewTabId, tabsAtom } from '@/atoms/tab-atoms'
import { tabGroupsAtom } from '@/atoms/tab-group-atoms'
import { previewFilesByTabAtom } from '@/atoms/preview-atoms'
import { agentSessionPathMapAtom } from '@/atoms/agent-atoms'
import { openFilePreviewTab } from './preview-opener'
import { appModeAtom } from '@/atoms/app-mode'
import { currentAgentSessionIdAtom } from '@/atoms/agent-atoms'
import { panelVisibilityAtom, windowWidthAtom } from '@/atoms/panel-layout-atoms'
import { rightWorkspaceSelectionAtom } from '@/lib/right-workspace'

/** preview-opener 的 store 形参类型取自 React useStore，测试里用 vanilla store 桥接 */
type OpenerStore = Parameters<typeof openFilePreviewTab>[0]

function setup(mode: 'tab' | 'split'): { store: ReturnType<typeof createStore>; openerStore: OpenerStore } {
  const store = createStore()
  store.set(previewOpenModeAtom, mode)
  return { store, openerStore: store as unknown as OpenerStore }
}

const file = (filePath: string) => ({ filePath })

test('独立标签页模式：不同文件各开一个预览 Tab，重复打开只聚焦', () => {
  const { store, openerStore } = setup('tab')
  const first = openFilePreviewTab(openerStore, 's1', file('/w/a.ts'))
  const second = openFilePreviewTab(openerStore, 's1', file('/w/b.ts'))
  expect(first).toBe(createPreviewTabId('s1', '/w/a.ts'))
  expect(second).not.toBe(first)
  expect(store.get(tabsAtom).filter((t) => t.type === 'preview')).toHaveLength(2)
  // 独立标签页模式不组合，预览不与会话并排
  expect(store.get(tabGroupsAtom)).toEqual([])

  const again = openFilePreviewTab(openerStore, 's1', file('/w/a.ts'))
  expect(again).toBe(first)
  expect(store.get(tabsAtom).filter((t) => t.type === 'preview')).toHaveLength(2)
})

test('旧分屏偏好不再生效：连续打开文件使用右栏，不切走主区会话', () => {
  const { store, openerStore } = setup('split')
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(windowWidthAtom, 1600)
  store.set(activeTabIdAtom, 's1')
  const first = openFilePreviewTab(openerStore, 's1', file('/w/a.ts'))
  const second = openFilePreviewTab(openerStore, 's1', file('/w/b.ts'))
  expect(store.get(tabsAtom).filter(tab => tab.workSurface === 'right').map(tab => tab.id)).toEqual([first, second])
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe(second)
  expect(store.get(activeTabIdAtom)).toBe('s1')
  expect(store.get(tabGroupsAtom)).toEqual([])
})

test('旧分屏偏好遇到窄窗时仅激活主区单页，保留会话标签', () => {
  const { store, openerStore } = setup('split')
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(windowWidthAtom, 600)
  const tabId = openFilePreviewTab(openerStore, 's1', file('/w/a.ts'))
  expect(store.get(tabGroupsAtom)).toEqual([])
  expect(store.get(activeTabIdAtom)).toBe(tabId)
  expect(store.get(tabsAtom).map(tab => tab.id)).toEqual(['__scratch-pad__', 's1', tabId])
})

test('旧分屏偏好：自动预览（activate:false）不抢视图，仅后台开 Tab', () => {
  const { store, openerStore } = setup('split')
  const tabId = openFilePreviewTab(openerStore, 's1', file('/w/a.ts'), { activate: false })

  expect(tabId).toBe(createPreviewTabId('s1', '/w/a.ts'))
  expect(store.get(tabGroupsAtom)).toEqual([])
  expect(store.get(activeTabIdAtom)).toBeNull()
})

test('相对父级路径先折叠再落 Tab：路径不再带 /../，同一文件两种写法共享一个 Tab', () => {
  const { store, openerStore } = setup('tab')
  store.set(agentSessionPathMapAtom, new Map([['s1', 'C:\\ws\\5714\\8333efcc']]))

  const relativeTabId = openFilePreviewTab(openerStore, 's1', file('../合并_20261027_时间轴.txt'))
  expect(store.get(previewFilesByTabAtom).get(relativeTabId)?.filePath).toBe('C:/ws/5714/合并_20261027_时间轴.txt')

  // 同一文件的绝对写法聚焦同一个 Tab，而不是再开一个
  const absoluteTabId = openFilePreviewTab(openerStore, 's1', file('C:/ws/5714/合并_20261027_时间轴.txt'))
  expect(absoluteTabId).toBe(relativeTabId)
  expect(store.get(tabsAtom).filter((t) => t.type === 'preview')).toHaveLength(1)
})

test('普通预览默认放右栏，后台更新不选中页面', () => {
  const { store, openerStore } = setup('tab')
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(windowWidthAtom, 1600)
  store.set(activeTabIdAtom, 's1')
  const a = openFilePreviewTab(openerStore, 's1', file('/w/a.ts'))
  const b = openFilePreviewTab(openerStore, 's1', file('/w/b.ts'), { activate: false })
  expect(store.get(tabsAtom).find(tab => tab.id === a)?.workSurface).toBe('right')
  expect(store.get(tabsAtom).find(tab => tab.id === b)?.workSurface).toBe('right')
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe(a)
  expect(store.get(activeTabIdAtom)).toBe('s1')
})

test('窄窗主动打开退回主区，不伪造右栏可见；正式预览也只在主区', () => {
  const { store, openerStore } = setup('tab')
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(windowWidthAtom, 600)
  store.set(panelVisibilityAtom, { filePanel: false })
  const a = openFilePreviewTab(openerStore, 's1', file('/w/a.ts'))
  expect(store.get(tabsAtom).find(tab => tab.id === a)?.workSurface).toBe('main')
  expect(store.get(panelVisibilityAtom).filePanel).toBe(false)
  expect(store.get(activeTabIdAtom)).toBe(a)
  store.set(windowWidthAtom, 1600)
  const pptx = openFilePreviewTab(openerStore, 's1', { filePath: '/w/deck.pptx', previewRequestId: 'r1', previewRevision: 'v1' })
  expect(store.get(tabsAtom).find(tab => tab.id === pptx)?.workSurface).toBe('main')
  expect(store.get(activeTabIdAtom)).toBe(pptx)
})

test('同一文件的正式预览移到主区，后台文件更新不能替换回执身份', () => {
  const { store, openerStore } = setup('tab')
  store.set(appModeAtom, 'agent')
  store.set(currentAgentSessionIdAtom, 's1')
  store.set(windowWidthAtom, 1600)
  const tabId = openFilePreviewTab(openerStore, 's1', file('/w/deck.pptx'))
  expect(store.get(rightWorkspaceSelectionAtom)?.id).toBe(tabId)
  expect(openFilePreviewTab(openerStore, 's1', { filePath: '/w/deck.pptx', previewOnly: true, previewRequestId: 'r1', previewRevision: 'v1' })).toBe(tabId)
  expect(store.get(rightWorkspaceSelectionAtom)).toBeNull()
  expect(store.get(activeTabIdAtom)).toBe(tabId)
  openFilePreviewTab(openerStore, 's1', file('/w/deck.pptx'), { activate: false })
  expect(store.get(previewFilesByTabAtom).get(tabId)?.previewRevision).toBe('v1')
  expect(store.get(tabsAtom).filter(tab => tab.id === tabId)).toHaveLength(1)
})
