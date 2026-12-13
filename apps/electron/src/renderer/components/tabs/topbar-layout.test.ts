import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolveWindowControlsRightInset } from '@/lib/window-controls-layout'
import {
  TOPBAR_ACTIONS_EDGE_GAP,
  TOPBAR_CONTENT_HEIGHT,
  TOPBAR_CONTENT_OFFSET,
  TOPBAR_HEIGHT,
  resolveTopBarDragRightInset,
  resolveTopBarGeometry,
} from './topbar-layout'

test('顶栏内容行保持 40px 外框与 37px 内容行，垂直偏移取整数', () => {
  expect(resolveTopBarGeometry({ brandWidth: 32, actionWidth: 96, availableWidth: 800 })).toEqual({
    frameHeight: 40,
    contentHeight: 37,
    contentOffset: 1,
    bottomGutter: 2,
    tabsViewportWidth: 672,
  })
  // 半像素居中会在 Windows 125%/150%/175% 缩放后变成非整数物理像素
  expect(Number.isInteger(TOPBAR_CONTENT_OFFSET)).toBe(true)
  expect(TOPBAR_CONTENT_OFFSET).toBe(1)
})

test('顶栏垂直几何在常见外框/内容高度组合下始终是整数 CSS px', () => {
  const frames = [20, 32, 36, 40, 44, 48]
  const contents = [0, 24, 31, 32, 36, 37, 40, 56]

  for (const frameHeight of frames) {
    for (const contentHeight of contents) {
      const geometry = resolveTopBarGeometry({
        frameHeight,
        contentHeight,
        brandWidth: 0,
        actionWidth: 0,
        availableWidth: 800,
      })
      expect(Number.isInteger(geometry.contentOffset)).toBe(true)
      expect(Number.isInteger(geometry.bottomGutter)).toBe(true)
      // 偏移 + 内容 + 下边距必须正好等于外框，不允许丢像素或溢出
      expect(geometry.contentOffset + geometry.contentHeight + geometry.bottomGutter).toBe(
        geometry.frameHeight,
      )
      expect(geometry.contentOffset).toBeGreaterThanOrEqual(0)
      expect(geometry.bottomGutter).toBeGreaterThanOrEqual(0)
    }
  }
})

test('操作区宽度只影响 Tab 横向视口，不影响垂直偏移', () => {
  const withoutActions = resolveTopBarGeometry({ brandWidth: 32, actionWidth: 0, availableWidth: 800 })
  const withActions = resolveTopBarGeometry({ brandWidth: 32, actionWidth: 160, availableWidth: 800 })

  expect(withoutActions.contentOffset).toBe(withActions.contentOffset)
  expect(withoutActions.bottomGutter).toBe(withActions.bottomGutter)
  expect(withActions.tabsViewportWidth).toBe(608)
})

test('异常尺寸不会产生负内边距或负视口', () => {
  expect(resolveTopBarGeometry({ frameHeight: 20, contentHeight: 32, brandWidth: 100, actionWidth: 100, availableWidth: 50 })).toEqual({
    frameHeight: 20,
    contentHeight: 20,
    contentOffset: 0,
    bottomGutter: 0,
    tabsViewportWidth: 0,
  })
})

test('拖拽层右边界紧贴操作胶囊左缘，不与其重叠', () => {
  // 操作区实测宽度 + 边缘间距 = 拖拽层必须让开的宽度；胶囊本身定位在 right: 12px
  expect(resolveTopBarDragRightInset(96)).toBe(96 + TOPBAR_ACTIONS_EDGE_GAP)
  expect(resolveTopBarDragRightInset(0)).toBe(TOPBAR_ACTIONS_EDGE_GAP)

  // 无操作区时不能出现负偏移；异常输入（undefined 被调用方兜成 0）也要安全
  expect(resolveTopBarDragRightInset(-10)).toBe(TOPBAR_ACTIONS_EDGE_GAP)

  const barWidth = 1000
  const actionsWidth = 168
  const dragRightEdge = barWidth - resolveTopBarDragRightInset(actionsWidth)
  const actionsLeftEdge = barWidth - TOPBAR_ACTIONS_EDGE_GAP - actionsWidth
  expect(dragRightEdge).toBe(actionsLeftEdge)
})

test('顶栏常量关系保持稳定', () => {
  expect(TOPBAR_HEIGHT).toBeGreaterThan(TOPBAR_CONTENT_HEIGHT)
  expect(TOPBAR_ACTIONS_EDGE_GAP).toBeGreaterThan(0)
})

test('右栏窗口按钮复用主栏胶囊与同一条内容线', () => {
  const main = readFileSync(new URL('./TabBar.tsx', import.meta.url), 'utf8')
  const panel = readFileSync(new URL('../agent/SidePanel.tsx', import.meta.url), 'utf8')
  const capsule = 'topbar-actions-slot'
  const row = 'top: TOPBAR_CONTENT_OFFSET, height: TOPBAR_CONTENT_HEIGHT'

  expect(main).toContain(`className="${capsule} `)
  expect(main).toContain(row)
  expect(panel).toContain(row)
  expect(panel).toMatch(/<div className=\{cn\('topbar-actions-slot[^']*', isOpen \? 'flex' : 'hidden'\)\}>\s*<WindowControlsHost id="right-side-panel" active=\{isOpen\} priority=\{30\}/)
})

test('Windows 右栏标签轨道铺满按钮下方，顶栏底色连续且内容从顶栏下方开始', () => {
  const panel = readFileSync(new URL('../agent/SidePanel.tsx', import.meta.url), 'utf8')
  const tabs = readFileSync(new URL('../app-shell/RightSidePanel.tsx', import.meta.url), 'utf8')
  expect(panel).toContain('resolveWindowControlsRightInset(isWindows)')
  expect(panel).toContain('className="topbar-editorial tabbar-bg h-full"')
  expect(panel).not.toContain('paddingRight: windowControlsInset + headerDragWidth')
  expect(panel).toContain('right: windowControlsInset, width: headerDragWidth')
  expect(panel).toContain('style={{ top: TOPBAR_HEIGHT }}')
  expect(panel).not.toContain('{isWindows && workspaceTabs}')
  expect(tabs).toContain('top: TOPBAR_CONTENT_OFFSET, height: TOPBAR_CONTENT_HEIGHT')

  const { tabsViewportWidth, contentOffset } = resolveTopBarGeometry({
    availableWidth: 300,
    brandWidth: 0,
    actionWidth: 0,
  })
  expect(tabsViewportWidth).toBe(300)
  expect(contentOffset).toBe(TOPBAR_CONTENT_OFFSET)
})
