import * as React from 'react'

/** 主壳和首启使用同一个标题栏拖动策略。 */
export function useWindowDrag(): void {
  // macOS 27 起自绘标题栏的原生拖动（performWindowDragWithEvent:）出现回归，
  // 按住标题栏经常完全不响应（Apple FB25207761）。这里把 drag 区改成 no-drag，
  // 改由主进程按光标位移移动窗口；非受影响系统仍走原生拖动，行为不变。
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
      const target = event.target as Element | null
      if (!target) return
      // 标签栏的滚动视口在拖动底层之上，空白处的事件目标不是 drag 层本身。
      // 按实际顶栏容器命中空白，先排除标签、操作按钮和明确的 no-drag 区域。
      if (target.closest('.titlebar-no-drag, .mac-traffic-lights, [data-tab-id], button, input, textarea, select, a, [contenteditable="true"], [role="button"], [role="tab"]')) return
      if (!target.closest('.titlebar-drag-region, [data-tab-surface="main"]')) return
      pressed = true
      dragging = false
      startX = event.screenX
      startY = event.screenY
    }

    const handleMouseMove = (event: MouseEvent): void => {
      if (!pressed || dragging) return
      // 3px 阈值：单击、双击标题栏（最大化/还原）仍然交给系统处理。
      if (Math.abs(event.screenX - startX) < 3 && Math.abs(event.screenY - startY) < 3) return
      dragging = true
      window.electronAPI.windowDragStart()
    }

    const handleMouseUp = (): void => {
      if (dragging) window.electronAPI.windowDragEnd()
      pressed = false
      dragging = false
    }

    document.addEventListener('mousedown', handleMouseDown, true)
    document.addEventListener('mousemove', handleMouseMove, true)
    document.addEventListener('mouseup', handleMouseUp, true)
    return () => {
      handleMouseUp()
      document.removeEventListener('mousedown', handleMouseDown, true)
      document.removeEventListener('mousemove', handleMouseMove, true)
      document.removeEventListener('mouseup', handleMouseUp, true)
    }
  }, [needsJsWindowDrag])
}
