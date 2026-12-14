import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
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

test('面板可见时操作入口移交给右栏；窄窗暂时隐藏时主栏仍可取消展开', () => {
  const main = readFileSync(new URL('./TabBar.tsx', import.meta.url), 'utf8')
  const panel = readFileSync(new URL('../app-shell/RightPanelHeader.tsx', import.meta.url), 'utf8')
  expect(main).toContain('visible: activeAgentSessionId !== null && !rightSidePanelIsVisible')
  expect(main).toContain('取消展开文件面板')
  expect(main).not.toContain('PanelRightClose')
  expect(panel).toContain('aria-label="新建标签页"')
  expect(panel).toContain('aria-label="收起文件面板"')
  expect(panel).toContain('setSidePanelOpen(false)')
})

test('右栏顶栏同一行按实际内容让位：可收缩标签、独立拖动区、操作胶囊和 Windows 窗口控件', () => {
  const panel = readFileSync(new URL('../app-shell/RightPanelHeader.tsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../../styles/globals.css', import.meta.url), 'utf8')
  expect(panel).toContain('top: TOPBAR_CONTENT_OFFSET, height: TOPBAR_CONTENT_HEIGHT')
  expect(panel).toMatch(/\{children\}[\s\S]*titlebar-drag-region[\s\S]*topbar-actions-slot[\s\S]*titlebar-no-drag[\s\S]*<WindowControlsHost id="right-side-panel" active=\{isOpen\} priority=\{30\}/)
  expect(css).toMatch(/\.topbar-actions-slot\.right-panel-actions\s*\{[^}]*position: relative/)
  const body = readFileSync(new URL('../agent/SidePanel.tsx', import.meta.url), 'utf8')
  expect(body).toContain('style={{ top: TOPBAR_HEIGHT }}')
})

test('跨栏提示不再复用顶栏 1px 底线的伪元素', () => {
  const css = readFileSync(new URL('../../styles/globals.css', import.meta.url), 'utf8')
  expect(css).toContain('.topbar-editorial.tabbar-bg::after')
  expect(css).toMatch(/data-tab-drop-active='true'\]::before\s*\{[^}]*inset:[^}]*solid/)
})
