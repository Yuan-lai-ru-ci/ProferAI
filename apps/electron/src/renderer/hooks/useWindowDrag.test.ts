import { describe, expect, test } from 'bun:test'
import { isTitleBarBlankTarget } from './useWindowDrag'

function createFakeElement(matches: string[]): Element {
  return {
    closest: (selector: string) => {
      const parts = selector.split(',').map((item) => item.trim())
      return parts.some((part) => matches.includes(part)) ? ({} as Element) : null
    },
  } as unknown as Element
}

describe('isTitleBarBlankTarget', () => {
  test('允许主顶栏空白和 drag 区域，排除交互控件与标签', () => {
    const originalElement = globalThis.Element
    class FakeElement {}
    globalThis.Element = FakeElement as unknown as typeof Element
    try {
      const dragSurface = Object.assign(new FakeElement(), createFakeElement(['.titlebar-drag-region']))
      expect(isTitleBarBlankTarget(dragSurface)).toBe(true)

      const mainTabSurface = Object.assign(new FakeElement(), createFakeElement(['[data-tab-surface="main"]']))
      expect(isTitleBarBlankTarget(mainTabSurface)).toBe(true)

      const tabItem = Object.assign(new FakeElement(), createFakeElement(['[data-tab-id]', '[data-tab-surface="main"]']))
      expect(isTitleBarBlankTarget(tabItem)).toBe(false)

      const rightTabItem = Object.assign(new FakeElement(), createFakeElement(['[data-right-tab-id]', '.titlebar-drag-region']))
      expect(isTitleBarBlankTarget(rightTabItem)).toBe(false)

      const noDragLayer = Object.assign(new FakeElement(), createFakeElement(['.titlebar-no-drag', '[data-tab-surface="main"]']))
      expect(isTitleBarBlankTarget(noDragLayer)).toBe(false)
    } finally {
      globalThis.Element = originalElement
    }
  })

  test('非元素目标安全返回 false', () => {
    const originalNode = globalThis.Node
    const originalElement = globalThis.Element
    class FakeElement {}
    class FakeNode {}
    globalThis.Element = FakeElement as unknown as typeof Element
    globalThis.Node = FakeNode as unknown as typeof Node
    try {
      expect(isTitleBarBlankTarget(null)).toBe(false)
      expect(isTitleBarBlankTarget(Object.assign(new FakeNode(), { parentElement: null }) as unknown as EventTarget)).toBe(false)
    } finally {
      globalThis.Element = originalElement
      globalThis.Node = originalNode
    }
  })
})
