import { afterAll, describe, expect, test } from 'bun:test'
import * as React from 'react'
import { RightWorkTabs, type RightWorkTabsProps } from './RightWorkTabs'
import type { TabItem } from '@/atoms/tab-atoms'

// 组件在左键点击时会同步主进程展示页；bun 测试环境没有 window。
interface TestWindow {
  electronAPI: { selectAgentBrowserTab: (input: unknown) => Promise<unknown> }
}
const globalWithWindow = globalThis as unknown as { window: TestWindow | undefined }
const originalWindow = globalWithWindow.window
globalWithWindow.window = { electronAPI: { selectAgentBrowserTab: async () => null } }
afterAll(() => { globalWithWindow.window = originalWindow })

const browserTab = (id: string, title: string): TabItem => ({
  id,
  type: 'browser',
  sessionId: 'session-1',
  title,
  browserTabId: `page-${id}`,
  workSurface: 'right',
})

function collect(
  node: React.ReactNode,
  acc: React.ReactElement<Record<string, unknown>>[] = [],
): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) {
    for (const child of node) collect(child, acc)
    return acc
  }
  if (!React.isValidElement(node)) return acc
  acc.push(node as React.ReactElement<Record<string, unknown>>)
  collect((node.props as { children?: React.ReactNode }).children, acc)
  return acc
}

function mount(overrides: Partial<RightWorkTabsProps> = {}) {
  const closed: string[] = []
  const selected: string[] = []
  const tree = RightWorkTabs({
    tabs: [browserTab('a', '网页 A'), browserTab('b', '网页 B')],
    selectedId: 'a',
    newTabButton: <button aria-label="新建标签页" />,
    pageOf: () => undefined,
    onSelect: (tab) => selected.push(tab.id),
    onClose: (tabId) => closed.push(tabId),
    onMoveToMain: () => {},
    ...overrides,
  })
  const tabButton = (title: string) => {
    const node = collect(tree).find((element) => element.props.title === title)
    if (!node) throw new Error(`找不到标签：${title}`)
    return node
  }
  const mouseDown = (title: string, button: number) => {
    (tabButton(title).props.onMouseDown as (event: unknown) => void)({
      button,
      preventDefault() {},
      stopPropagation() {},
    })
  }
  const click = (title: string) => {
    (tabButton(title).props.onClick as (event: unknown) => void)({
      currentTarget: { dataset: {} },
      preventDefault() {},
      stopPropagation() {},
    })
  }
  return { tree, closed, selected, mouseDown, click }
}

describe('右栏内容标签的中键关闭', () => {
  test('中键点击关闭对应标签，与顶栏会话标签行为一致', () => {
    const view = mount()
    view.mouseDown('网页 B', 1)
    expect(view.closed).toEqual(['b'])
    // 中键不触发选中
    expect(view.selected).toEqual([])
  })

  test('左键与右键不关闭标签', () => {
    const view = mount()
    view.mouseDown('网页 A', 0)
    view.mouseDown('网页 A', 2)
    expect(view.closed).toEqual([])
  })

  test('左键点击选中标签', () => {
    const view = mount()
    view.click('网页 B')
    expect(view.selected).toEqual(['b'])
  })
})

test('新建入口在滚动带末尾，零个或多个工作页都只出现一次', () => {
  for (const tabs of [[], [browserTab('a', '网页 A'), browserTab('b', '网页 B')]]) {
    const { tree } = mount({ tabs })
    const rail = collect(tree).find(node => node.props['aria-label'] === '右侧工作区')
    const order = collect(rail).flatMap(({ props }) => {
      if (props['data-right-tab-id']) return [props['data-right-tab-id']]
      return props['aria-label'] === '新建标签页' ? ['+'] : []
    })
    expect(order).toEqual([...tabs.map(tab => tab.id), '+'])
  }
})
