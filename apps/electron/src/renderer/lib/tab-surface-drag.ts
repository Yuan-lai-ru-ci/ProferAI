/**
 * 主顶栏 / 右栏标签带的跨栏拖动共用几何。
 *
 * 两条标签带分别渲染在 MainArea 与 RightSidePanel 的独立子树里，但共用同一条
 * 40px 顶栏基线。这里只提供 DOM 无关的落点计算与几个轻量 DOM 辅助：
 * - `computeTabDropIndex`：按标签矩形中心线算插入位置，拖动标签自身也参与，
 *   调用方在提交前用 `adjustDropIndexForRemoval` 扣掉被拖项。
 * - `data-tab-surface` / `data-tab-drop-active`：跨栏命中与落点高亮共用的 DOM 协议。
 */

export type TabSurface = 'main' | 'right'

export interface TabDropMetric {
  left: number
  width: number
}

/** 指针落在标签中心线左侧即插到它前面；都已越过则插到末尾。 */
export function computeTabDropIndex(metrics: readonly TabDropMetric[], clientX: number): number {
  for (let index = 0; index < metrics.length; index++) {
    const metric = metrics[index]
    if (!metric) continue
    if (clientX < metric.left + metric.width / 2) return index
  }
  return metrics.length
}

/**
 * 把「包含被拖项的原列表落点」换算成「移除被拖项后的落点」。
 * 例如 A/B/C，把 A 拖到 C 前得到 rawIndex=2，移除 A 后应插到 1。
 */
export function adjustDropIndexForRemoval(index: number, fromIndex: number): number {
  return fromIndex >= 0 && fromIndex < index ? index - 1 : index
}

export function findTabSurface(surface: TabSurface): HTMLElement | null {
  if (typeof document === 'undefined') return null
  return document.querySelector<HTMLElement>(`[data-tab-surface="${surface}"]`)
}

/** 落点可能比标签带本身更宽（例如整个右栏顶栏），优先取显式投放区。 */
export function findTabDropTarget(surface: TabSurface): HTMLElement | null {
  if (typeof document === 'undefined') return null
  return document.querySelector<HTMLElement>(`[data-tab-drop-target="${surface}"]`)
    ?? findTabSurface(surface)
}

/** 顶栏是 40px 的窄带，落点允许几像素越界，避免指针刚压线就丢失目标。 */
export function isPointInsideTabSurface(
  surface: HTMLElement,
  clientX: number,
  clientY: number,
  tolerance = 6,
): boolean {
  const rect = surface.getBoundingClientRect()
  return clientX >= rect.left - tolerance
    && clientX <= rect.right + tolerance
    && clientY >= rect.top - tolerance
    && clientY <= rect.bottom + tolerance
}

/** 读取某个标签带内标签的实际矩形；只在拖动帧里调用，不能用它做派生状态。 */
export function readTabDropMetrics(surface: HTMLElement, selector: string): TabDropMetric[] {
  return Array.from(surface.querySelectorAll<HTMLElement>(selector)).map((node) => {
    const rect = node.getBoundingClientRect()
    return { left: rect.left, width: rect.width }
  })
}

export function setTabDropHighlight(surface: HTMLElement, active: boolean): void {
  if (active) surface.dataset.tabDropActive = 'true'
  else delete surface.dataset.tabDropActive
}

/** 右栏插入线由标签带自己渲染一个空节点，跨栏拖动时只改位置不引入 React 状态。 */
export const TAB_DROP_INDICATOR_SELECTOR = '[data-right-tab-drop-indicator]'

export function showTabDropIndicator(
  surface: HTMLElement,
  metrics: readonly TabDropMetric[],
  index: number,
): void {
  const indicator = surface.querySelector<HTMLElement>(TAB_DROP_INDICATOR_SELECTOR)
  if (!indicator) return
  // 插入线相对自己的定位父级（右栏标签带 wrapper）计算；投放区对象可能是一个更大的顶栏。
  const originRect = (indicator.parentElement ?? surface).getBoundingClientRect()
  const metric = metrics[Math.min(index, metrics.length - 1)]
  const left = index < metrics.length && metric
    ? metric.left - originRect.left - 1
    : metric
      ? metric.left + metric.width - originRect.left + 1
      : 6
  // 横向滚出视口的标签仍有完整矩形；插入线不能跟着越过滚动区盖到工具按钮上。
  indicator.style.left = `${Math.max(1, Math.min(originRect.width - 1, Math.round(left)))}px`
  indicator.style.display = 'block'
}

export function hideTabDropIndicator(surface: HTMLElement): void {
  const indicator = surface.querySelector<HTMLElement>(TAB_DROP_INDICATOR_SELECTOR)
  if (indicator) indicator.style.display = 'none'
}

/** 一次拖动最多跨两条带，清整个文档的落点态比跟踪上一个目标更不容易漏。 */
export function clearTabDropHighlights(): void {
  if (typeof document === 'undefined') return
  for (const element of document.querySelectorAll<HTMLElement>('[data-tab-surface], [data-tab-drop-target]')) {
    delete element.dataset.tabDropActive
    hideTabDropIndicator(element)
  }
}