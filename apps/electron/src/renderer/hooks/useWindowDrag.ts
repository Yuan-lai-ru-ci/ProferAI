import * as React from 'react'

const INTERACTIVE_TITLEBAR_SELECTOR =
  '.titlebar-no-drag, .mac-traffic-lights, [data-tab-id], [data-right-tab-id], button, input, textarea, select, a, [contenteditable="true"], [role="button"], [role="tab"]'
const DRAG_SURFACE_SELECTOR = '.titlebar-drag-region, [data-tab-surface="main"]'

/** 判定点击/双击目标是否落在可响应窗口拖动与双击缩放的顶栏空白区域。 */
export function isTitleBarBlankTarget(target: EventTarget | null): boolean {
  const element = target instanceof Element
    ? target
    : target instanceof Node
      ? target.parentElement
      : null
  if (!element) return false
  if (element.closest(INTERACTIVE_TITLEBAR_SELECTOR)) return false
  return element.closest(DRAG_SURFACE_SELECTOR) !== null
}

/** 主壳和首启使用同一个标题栏拖动与双击策略。 */
export function useWindowDrag(): void {
  // macOS 27 起自绘标题栏的原生拖动（performWindowDragWithEvent:）出现回归，
  // 按住标题栏经常完全不响应（Apple FB25207761）。这里把 drag 区改成 no-drag，
  // 改由主进程按光标位移移动窗口，并同步补齐被降级屏蔽的系统双击动作；
  // 非受影响系统仍走原生拖动与原生双击，行为不变。
  const needsJsWindowDrag = typeof window !== 'undefined' && window.electronAPI?.needsJsWindowDrag === true

  React.useEffect(() => {
    if (!needsJsWindowDrag) return
    document.body.classList.add('profer-js-window-drag')
    return () => document.body.classList.remove('profer-js-window-drag')
  }, [needsJsWindowDrag])

  React.useEffect(() => {
    if (!needsJsWindowDrag) return
    let pressed = false
    let dragging = false
    let startX = 0
    let startY = 0

    const handleMouseDown = (event: MouseEvent): void => {
      if (event.button !== 0) return
      // 标签栏的滚动视口在拖动底层之上，空白处的事件目标不是 drag 层本身。
      // 按实际顶栏容器命中空白，先排除标签、操作按钮和明确的 no-drag 区域。
      if (!isTitleBarBlankTarget(event.target)) return
      pressed = true
      dragging = false
      startX = event.screenX
      startY = event.screenY
    }

    const handleMouseMove = (event: MouseEvent): void => {
      if (!pressed || dragging) return
      // 3px 阈值：单击与双击不启动拖动；双击由下方 dblclick 监听转发给主进程。
      if (Math.abs(event.screenX - startX) < 3 && Math.abs(event.screenY - startY) < 3) return
      dragging = true
      window.electronAPI.windowDragStart()
    }

    const handleMouseUp = (): void => {
      if (dragging) window.electronAPI.windowDragEnd()
      pressed = false
      dragging = false
    }

    const handleDoubleClick = (event: MouseEvent): void => {
      if (event.button !== 0) return
      if (!isTitleBarBlankTarget(event.target)) return
      window.electronAPI.windowTitleBarDoubleClick()
    }

    document.addEventListener('mousedown', handleMouseDown, true)
    document.addEventListener('mousemove', handleMouseMove, true)
    document.addEventListener('mouseup', handleMouseUp, true)
    document.addEventListener('dblclick', handleDoubleClick, true)
    return () => {
      handleMouseUp()
      document.removeEventListener('mousedown', handleMouseDown, true)
      document.removeEventListener('mousemove', handleMouseMove, true)
      document.removeEventListener('mouseup', handleMouseUp, true)
      document.removeEventListener('dblclick', handleDoubleClick, true)
    }
  }, [needsJsWindowDrag])
}
