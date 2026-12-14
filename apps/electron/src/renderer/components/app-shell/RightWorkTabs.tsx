/**
 * RightWorkTabs — 右栏内容标签条（预览、浏览器等工作页）
 *
 * 与主界面顶栏的会话标签共用一套交互语义：
 * - 左键选中、右键菜单（移到主区 / 关闭）
 * - 中键关闭，与顶栏标签一致
 * - 左键拖动重排；拖到主顶栏上松手即移到主区（主顶栏拖到右栏同理）
 *
 * 纯展示组件：页面的加载/发声状态由调用方算好传入，焦点滚动由父级通过 ref 处理。
 * 拖动过程直接操作 DOM（插入线/落点高亮），不引入组件状态，避免整条标签带随指针重渲染。
 */

import * as React from 'react'
import { ArrowLeftToLine, FileText, Globe2, MessageSquare, SquareTerminal, Volume2, X } from 'lucide-react'
import { TOPBAR_CONTENT_OFFSET, TOPBAR_HEIGHT } from '@/components/tabs/topbar-layout'
import { ScrollRegion } from '@/components/ai-elements/scroll-region'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@profer/ui/primitives/context-menu'
import { cn } from '@/lib/utils'
import type { TabItem } from '@/atoms/tab-atoms'
import {
  adjustDropIndexForRemoval,
  clearTabDropHighlights,
  computeTabDropIndex,
  findTabSurface,
  isPointInsideTabSurface,
  readTabDropMetrics,
  setTabDropHighlight,
  showTabDropIndicator,
} from '@/lib/tab-surface-drag'

/** 右栏标签只需要浏览器页的加载中与发声两个实时信号。 */
export interface RightWorkPageState {
  loading?: boolean
  audible?: boolean
}

export interface RightWorkTabsProps {
  tabs: readonly TabItem[]
  newTabButton: React.ReactNode
  /** 当前选中的工作页；null 表示停在文件视图。 */
  selectedId: string | null
  /** 标签对应的浏览器页状态；预览页返回 undefined。 */
  pageOf: (tab: TabItem) => RightWorkPageState | undefined
  /** 选中标签的 ref，供父级在切换后滚动到可视范围。 */
  selectedTabRef?: React.MutableRefObject<HTMLButtonElement | null>
  onSelect: (tab: TabItem) => void
  onClose: (tabId: string) => void
  /** 右键「移到主区」；拖到主顶栏松手也走同一条路径。 */
  onMoveToMain: (tabId: string) => void
  /** 右栏内部拖动排序；index 是「移除被拖项后」的插入位置。 */
  onReorder?: (tabId: string, index: number) => void
}

interface RightTabDragSession {
  tabId: string
  pointerId: number
  startX: number
  startY: number
  dragging: boolean
  target: 'main' | 'right' | null
  dropIndex: number | null
  surface: HTMLElement
  button: HTMLButtonElement
  tabs: readonly TabItem[]
  onMoveToMain: (tabId: string) => void
  onReorder?: (tabId: string, index: number) => void
}

/** 同一窗口同一时刻只可能有一个指针拖动；模块级会话避免整条标签带引入 React 状态。 */
let activeDrag: {
  session: RightTabDragSession
  onMove: (event: PointerEvent) => void
  onUp: (event: PointerEvent) => void
  onCancel: (event: PointerEvent) => void
} | null = null

function cleanupDrag(drag: NonNullable<typeof activeDrag>): void {
  document.removeEventListener('pointermove', drag.onMove)
  document.removeEventListener('pointerup', drag.onUp)
  document.removeEventListener('pointercancel', drag.onCancel)
  if (activeDrag === drag) activeDrag = null
  if (drag.session.button.hasPointerCapture?.(drag.session.pointerId)) {
    drag.session.button.releasePointerCapture(drag.session.pointerId)
  }
  delete drag.session.button.dataset.tabDragging
  clearTabDropHighlights()
}

function cancelActiveDrag(): void {
  const drag = activeDrag
  if (!drag) return
  cleanupDrag(drag)
  delete drag.session.button.dataset.tabDragSuppress
}

function finishDrag(drag: NonNullable<typeof activeDrag>, commit: boolean): void {
  const { session } = drag
  const shouldCommit = commit && session.dragging
  cleanupDrag(drag)
  if (!shouldCommit) {
    // pointercancel 不会补 click，直接清掉防误触标记；正常松手保留到 click 消费。
    if (!commit) delete session.button.dataset.tabDragSuppress
    return
  }
  if (session.target === 'main') {
    session.onMoveToMain(session.tabId)
    return
  }
  if (session.target !== 'right' || session.dropIndex === null || !session.onReorder) return
  const fromIndex = session.tabs.findIndex(tab => tab.id === session.tabId)
  const targetIndex = adjustDropIndexForRemoval(session.dropIndex, fromIndex)
  if (fromIndex !== -1 && targetIndex !== fromIndex) session.onReorder(session.tabId, targetIndex)
}

function beginDrag(
  event: React.PointerEvent<HTMLButtonElement>,
  tabId: string,
  surface: HTMLElement,
  tabs: readonly TabItem[],
  onMoveToMain: (tabId: string) => void,
  onReorder?: (tabId: string, index: number) => void,
): void {
  if (event.button !== 0) return
  if ((event.target as HTMLElement).closest('[data-right-tab-close]')) return
  cancelActiveDrag()

  const button = event.currentTarget
  delete button.dataset.tabDragSuppress
  button.setPointerCapture?.(event.pointerId)

  const session: RightTabDragSession = {
    tabId,
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    dragging: false,
    target: null,
    dropIndex: null,
    surface,
    button,
    tabs,
    onMoveToMain,
    onReorder,
  }

  const onMove = (moveEvent: PointerEvent): void => {
    if (!activeDrag || activeDrag.session !== session) return
    if (!session.dragging) {
      const dx = Math.abs(moveEvent.clientX - session.startX)
      const dy = Math.abs(moveEvent.clientY - session.startY)
      if (Math.max(dx, dy) <= 5) return
      session.dragging = true
      session.button.dataset.tabDragging = 'true'
      session.button.dataset.tabDragSuppress = 'true'
    }
    moveEvent.preventDefault()

    const main = tabs.some(tab => tab.id === tabId && tab.type === 'side-chat') ? null : findTabSurface('main')
    if (main && isPointInsideTabSurface(main, moveEvent.clientX, moveEvent.clientY, 4)) {
      if (session.target !== 'main') {
        clearTabDropHighlights()
        setTabDropHighlight(main, true)
      }
      session.target = 'main'
      session.dropIndex = null
      return
    }

    if (!isPointInsideTabSurface(session.surface, moveEvent.clientX, moveEvent.clientY, 8)) {
      if (session.target !== null) clearTabDropHighlights()
      session.target = null
      session.dropIndex = null
      return
    }

    if (session.target !== 'right') clearTabDropHighlights()
    session.target = 'right'
    const metrics = readTabDropMetrics(session.surface, '[data-right-tab-id]')
    const dropIndex = computeTabDropIndex(metrics, moveEvent.clientX)
    session.dropIndex = dropIndex
    showTabDropIndicator(session.surface, metrics, dropIndex)
  }

  const onUp = (upEvent: PointerEvent): void => {
    if (!activeDrag || activeDrag.session !== session) return
    if (session.dragging) upEvent.preventDefault()
    finishDrag(activeDrag, true)
  }

  const onCancel = (): void => {
    if (!activeDrag || activeDrag.session !== session) return
    finishDrag(activeDrag, false)
  }

  activeDrag = { session, onMove, onUp, onCancel }
  document.addEventListener('pointermove', onMove, { passive: false })
  document.addEventListener('pointerup', onUp)
  document.addEventListener('pointercancel', onCancel)
}

export function RightWorkTabs({
  tabs,
  selectedId,
  newTabButton,
  pageOf,
  selectedTabRef,
  onSelect,
  onClose,
  onMoveToMain,
  onReorder,
}: RightWorkTabsProps): React.ReactElement {
  return (
    <div
      className="relative flex min-w-0 flex-1 self-start"
      style={{ height: TOPBAR_HEIGHT - TOPBAR_CONTENT_OFFSET }}
      data-tab-surface="right"
    >
      <ScrollRegion
        className="flex h-full min-w-0 flex-1 items-start gap-1 overflow-x-auto px-2"
        aria-label="右侧工作区"
      >
        {tabs.map((tab) => {
          const isSelected = selectedId === tab.id
          const page = pageOf(tab)
          const tabButton = (
            <button
              type="button"
              title={tab.title}
              aria-label={tab.title}
              data-right-tab-id={tab.id}
              ref={isSelected ? selectedTabRef : undefined}
              aria-pressed={isSelected}
              className={cn(
                'group flex h-[37px] max-w-40 min-w-0 shrink-0 items-center gap-1 rounded-[8px] border border-transparent px-2.5 text-xs transition-colors select-none titlebar-no-drag',
                isSelected
                  ? 'topbar-tab-active text-foreground'
                  : 'topbar-tab-inactive text-muted-foreground hover:text-foreground',
              )}
              onPointerDown={(event) => {
                const surface = event.currentTarget.closest<HTMLElement>('[data-tab-surface="right"]')
                if (surface) beginDrag(event, tab.id, surface, tabs, onMoveToMain, onReorder)
              }}
              onMouseDown={(event) => {
                // 中键关闭与顶栏标签一致；preventDefault 同时抑制中键自动滚动/粘贴。
                if (event.button !== 1) return
                event.preventDefault()
                event.stopPropagation()
                onClose(tab.id)
              }}
              onClick={(event) => {
                if (event.currentTarget.dataset.tabDragSuppress === 'true') {
                  delete event.currentTarget.dataset.tabDragSuppress
                  event.preventDefault()
                  event.stopPropagation()
                  return
                }
                onSelect(tab)
                if (tab.browserTabId) void window.electronAPI.selectAgentBrowserTab({ sessionId: tab.sessionId, tabId: tab.browserTabId }).catch(() => undefined)
              }}
            >
              {tab.type === 'side-chat' && <MessageSquare className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />}
              {tab.type === 'preview'
                ? <FileText className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
                : tab.type === 'browser'
                  ? <Globe2 className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
                  : tab.type === 'terminal'
                    ? <SquareTerminal className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
                    : null}
              {page?.loading && (
                <span className="size-2 shrink-0 animate-spin rounded-full border border-current border-t-transparent" aria-label="加载中" />
              )}
              {page?.audible && <Volume2 className="size-3 shrink-0 text-primary" aria-hidden="true" />}
              <span className="min-w-0 truncate">{tab.title}</span>
              <span
                role="button"
                tabIndex={-1}
                data-right-tab-close=""
                aria-label={`关闭 ${tab.title}`}
                className={cn(
                  'topbar-tab-action flex size-4 shrink-0 items-center justify-center rounded-sm',
                  !isSelected && 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
                )}
                onClick={(event) => { event.stopPropagation(); onClose(tab.id) }}
              >
                <X className="size-3" />
              </span>
            </button>
          )
          return (
            <ContextMenu key={tab.id}>
              <ContextMenuTrigger asChild>
                <div className="topbar-tab-slot flex min-w-0 shrink-0 items-start">{tabButton}</div>
              </ContextMenuTrigger>
              <ContextMenuContent className="z-[9999] w-40 min-w-0 p-0.5">
                {tab.type !== 'side-chat' && (
                  <ContextMenuItem className="text-xs py-1 [&>svg]:size-3.5" onSelect={() => onMoveToMain(tab.id)}>
                    <ArrowLeftToLine size={14} />
                    移到主区
                  </ContextMenuItem>
                )}
                <ContextMenuItem className="text-xs py-1 [&>svg]:size-3.5" onSelect={() => onClose(tab.id)}>
                  <X size={14} />
                  关闭
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          )
        })}
        {newTabButton}
      </ScrollRegion>
      <span
        data-right-tab-drop-indicator=""
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-1 z-20 hidden w-0.5 -translate-x-1/2 rounded-full bg-primary shadow-sm"
      />
    </div>
  )
}