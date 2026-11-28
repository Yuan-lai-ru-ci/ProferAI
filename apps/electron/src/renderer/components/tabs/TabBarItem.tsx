/**
 * TabBarItem — 单个标签页 UI
 *
 * 显示：标题 + 工作区标签 + 流式指示器 + 关闭按钮
 * 支持：点击聚焦、中键关闭、拖拽重排
 * hover 预览面板由父级 TabBar 统一管理状态
 */

import * as React from 'react'
import { createPortal } from 'react-dom'
import { useAtomValue } from 'jotai'
import { Blocks, BookOpen, Bot, ChevronRight, FileText, GitBranch, GitFork, Globe2, SquareTerminal, Volume2, MessageSquare, StickyNote, X, XCircle, Clock, Pencil, Check, AppWindow, ArrowRightToLine } from 'lucide-react'
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
} from '@profer/ui/primitives/context-menu'
import { cn } from '@/lib/utils'
import type { TabType, TabMinimapItem } from '@/atoms/tab-atoms'
import type { SessionIndicatorStatus } from '@/atoms/agent-atoms'
import { tabMinimapItemsAtomFamily } from '@/atoms/tab-atoms'
import { TabPreviewPanel } from './TabPreviewPanel'
import { readNativePageRects, resolveTabPreviewLeft } from '@/lib/tab-preview-position'
import { SESSION_STATUS_DOT_CLASS, SESSION_STATUS_LABEL } from '@/lib/session-status-visual'

export interface TabBarItemProps {
  id: string
  type: TabType
  title: string
  workspaceName?: string
  /** 标签栏整体空间不足时隐藏工作区徽标，让位给会话标题 */
  hideWorkspaceName?: boolean
  isActive: boolean
  isStreaming: SessionIndicatorStatus
  /** 是否显示 hover 预览面板（由父级管理） */
  isHovered: boolean
  /** 预览面板是否正在退出动画 */
  isLeaving: boolean
  /** 该 Tab 正在被拖出 TabBar 转分屏（tear-off 触发瞬间） */
  isTearingOff?: boolean
  onActivate: () => void
  onClose: () => void
  onMiddleClick: () => void
  onDragStart: (e: React.PointerEvent) => void
  /** 右键菜单「移到新窗口」；仅会话 Tab 由 TabBar 传入 */
  onOpenInNewWindow?: () => void
  /** 右键菜单「移到右栏」；仅主区的工作 Tab（预览/浏览器）由 TabBar 传入 */
  onMoveToRight?: () => void
  /** 右键菜单「关闭其他」；由 TabBar 按顶栏可见条目算出范围 */
  onCloseOthers?: () => void
  /** 右键菜单「关闭右侧」 */
  onCloseToRight?: () => void
  /** 没有可关闭的其他条目时置灰，而不是点了没反应 */
  canCloseOthers?: boolean
  canCloseToRight?: boolean
  /** 该 Tab 对应的会话是否由定时任务创建 */
  isAutomation?: boolean
  /** 子会话血缘：探索分支（GitFork）或委派子会话（GitBranch），替换默认 agent 图标 */
  childKind?: 'exploration' | 'delegation'
  /** 浏览器页由 Agent 创建（顶栏显示 Agent 徽标） */
  agentOwned?: boolean
  audible?: boolean
  /** 在顶部标签栏中重命名 Agent 会话 */
  onRename?: (title: string) => Promise<void>
  /** hover 进入 Tab */
  onHoverEnter: () => void
  /** hover 离开 Tab */
  onHoverLeave: () => void
  /** hover 进入面板（阻止关闭） */
  onPanelHoverEnter: () => void
  /** hover 离开面板 */
  onPanelHoverLeave: () => void
}

export function TabBarItem({
  id,
  type,
  title,
  workspaceName,
  hideWorkspaceName = false,
  isActive,
  isStreaming,
  isHovered,
  isLeaving,
  isTearingOff,
  onActivate,
  onClose,
  onMiddleClick,
  onDragStart,
  onOpenInNewWindow,
  onMoveToRight,
  onCloseOthers,
  onCloseToRight,
  canCloseOthers = true,
  canCloseToRight = true,
  isAutomation,
  childKind,
  agentOwned,
  audible,
  onRename,
  onHoverEnter,
  onHoverLeave,
  onPanelHoverEnter,
  onPanelHoverLeave,
}: TabBarItemProps): React.ReactElement {
  const buttonRef = React.useRef<HTMLButtonElement>(null)
  const pointerStartRef = React.useRef<{ x: number; y: number } | null>(null)
  const suppressClickRef = React.useRef(false)
  const titleRef = React.useRef<HTMLSpanElement>(null)
  // 在捕获指针前记录真实命中；click 的 target 可能已被重定向到父按钮。
  const titlePointerRef = React.useRef(false)
  const lastTitleClickRef = React.useRef<number | null>(null)
  const renameOpenRef = React.useRef(false)
  const renameSavingRef = React.useRef(false)
  const [isNarrow, setIsNarrow] = React.useState(false)
  const [editingTitle, setEditingTitle] = React.useState(false)
  const [draftTitle, setDraftTitle] = React.useState(title)
  const [savingTitle, setSavingTitle] = React.useState(false)
  const titleInputRef = React.useRef<HTMLInputElement>(null)
  // 只订阅本 Tab 的切片：流式输出写缓存时不会连带重渲染整排标签
  const previewItems = useAtomValue(tabMinimapItemsAtomFamily(id))

  React.useEffect(() => {
    const el = buttonRef.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const width = entry.contentRect.width
      // 工作区徽标由 TabBar 依据整体溢出情况统一控制；单个标签只负责极窄时隐藏标题。
      setIsNarrow(width < 72)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const handleMouseDown = (e: React.MouseEvent): void => {
    // Scratch Pad 不可中键关闭
    if (type === 'scratch') return
    if (e.button === 1) {
      e.preventDefault()
      onMiddleClick()
    }
  }

  const handlePointerDown = (e: React.PointerEvent): void => {
    if (e.button !== 0) return
    titlePointerRef.current = !!titleRef.current?.contains(e.target as Node)
    pointerStartRef.current = { x: e.clientX, y: e.clientY }
    suppressClickRef.current = false
    e.currentTarget.setPointerCapture(e.pointerId)
    onDragStart(e)
  }

  const handleClick = (e: React.MouseEvent): void => {
    const titlePointer = titlePointerRef.current
    titlePointerRef.current = false
    if (suppressClickRef.current) {
      e.preventDefault()
      e.stopPropagation()
      suppressClickRef.current = false
      lastTitleClickRef.current = null
      return
    }
    const rect = titleRef.current?.getBoundingClientRect()
    const titleHit = titlePointer && e.detail > 0 && rect
      && e.clientX >= rect.left && e.clientX <= rect.right
      && e.clientY >= rect.top && e.clientY <= rect.bottom
    const now = Date.now()
    if (titleHit && onRename && !editingTitle) {
      const previous = lastTitleClickRef.current
      lastTitleClickRef.current = now
      if (previous !== null && now - previous < 320) {
        lastTitleClickRef.current = null
        startRename(e)
        return
      }
    } else {
      lastTitleClickRef.current = null
    }
    onActivate()
  }

  const handlePointerMove = (e: React.PointerEvent): void => {
    const start = pointerStartRef.current
    if (!start) return
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 5) {
      suppressClickRef.current = true
    }
  }

  const handlePointerUp = (e: React.PointerEvent): void => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    pointerStartRef.current = null
    if (e.type === 'pointercancel') {
      titlePointerRef.current = false
      lastTitleClickRef.current = null
      suppressClickRef.current = true
    }
  }

  const handleCloseClick = (e: React.MouseEvent): void => {
    e.stopPropagation()
    onClose()
  }

  const startRename = (e?: React.MouseEvent): void => {
    e?.stopPropagation()
    if (!onRename) return
    if (renameSavingRef.current) return
    renameOpenRef.current = true
    lastTitleClickRef.current = null
    setDraftTitle(title)
    setEditingTitle(true)
    requestAnimationFrame(() => {
      const input = titleInputRef.current
      if (!input) return
      input.focus()
      // 不全选文本，方便直接续写；鼠标拖选与 Shift+方向键可局部编辑。
      input.setSelectionRange(input.value.length, input.value.length)
    })
  }

  // 标题双击进入行内重命名：不再常驻铅笔按钮，避免高频切换标签时误点。
  // 实际判定在 handleClick 里完成（指针捕获会改写 dblclick 的 target）。

  const finishRename = async (): Promise<void> => {
    // Enter / blur / 保存按钮可能在 React 提交状态前连续触发。
    if (!renameOpenRef.current || renameSavingRef.current) return
    const nextTitle = draftTitle.trim()
    if (!nextTitle || nextTitle === title || !onRename) {
      renameOpenRef.current = false
      setEditingTitle(false)
      return
    }
    renameSavingRef.current = true
    setSavingTitle(true)
    try {
      await onRename(nextTitle)
      renameOpenRef.current = false
      setEditingTitle(false)
    } catch {
      // TabBar 的 onRename 已统一记录错误并 toast；保留草稿，允许重试。
    } finally {
      renameSavingRef.current = false
      setSavingTitle(false)
    }
  }

  const isScratch = type === 'scratch'
  const tabTypeIcon = type === 'agent'
    ? childKind === 'exploration'
      ? <GitFork className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      : childKind === 'delegation'
        ? <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        : <Bot className="size-3.5 shrink-0" aria-hidden="true" />
    : type === 'chat'
      ? <MessageSquare className="size-3.5 shrink-0" aria-hidden="true" />
      : type === 'preview'
        ? <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        : type === 'browser'
          ? audible
            ? <Volume2 className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
            : <Globe2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          : type === 'terminal'
            ? <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          : (type === 'tutorial' || type === 'frp-guide')
          ? <BookOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          : type === 'plugin'
            ? <Blocks className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            : null
  // 状态优先于聚焦态；所有边框都直接应用到 Tab 本体，确保完整贴合圆角。
  const stateBorderClass = isStreaming === 'completed'
    ? 'topbar-tab-status-completed'
    : isStreaming === 'blocked'
      ? 'topbar-tab-status-blocked'
      : isStreaming === 'running'
        ? 'topbar-tab-status-running'
        : isActive
          ? 'topbar-tab-focused'
          : undefined
  // 仅会话 Tab 有消息预览价值；浏览器、文件预览等工作区 Tab 不显示空态面板。
  const canShowPreview = (type === 'chat' || type === 'agent') && previewItems.length > 0
  const showPreview = isHovered && !isActive && canShowPreview

  // Scratch Pad 是固定草稿入口
  if (isScratch) {
    return (
      <div
        data-tab-id={id}
        className="relative flex-none"
        onMouseEnter={onHoverEnter}
        onMouseLeave={onHoverLeave}
      >
        <button
          ref={buttonRef}
          type="button"
          className={cn(
            // 草稿入口是纯图标固定按钮，用略大于普通标签的圆角 + 更淡的默认描边（见 globals.css
            // 的 .topbar-tab-scratch；顶栏规则权重高于 rounded-* 工具类，这里只做语义对齐）。
            'topbar-tab-scratch group relative flex h-[37px] w-[37px] items-center justify-center overflow-hidden rounded-[10px] px-0',
            'text-xs transition-colors select-none cursor-grab active:cursor-grabbing focus-visible:ring-0 focus-visible:ring-offset-0',
            'border border-transparent',
            isActive
              ? 'topbar-tab-active text-foreground'
              : 'topbar-tab-inactive text-muted-foreground hover:text-foreground',
            stateBorderClass,
          )}
          onClick={handleClick}
          onMouseDown={handleMouseDown}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          aria-label="草稿"
          title="草稿"
        >
          <StickyNote className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    )
  }

  const tabBody = (
    <div
      data-tab-id={id}
      className={cn(
        // 空间宽裕时按内容自然宽度排列；拥挤时由 min-width + 横向滚动承接，不把单个标签撑满顶栏。
        'relative w-fit max-w-[280px] flex-none transition-[min-width] duration-200 ease-out',
        hideWorkspaceName
          ? (isActive ? 'min-w-[144px]' : 'min-w-[128px] hover:min-w-[144px]')
          : (isActive ? 'min-w-[132px]' : 'min-w-[116px] hover:min-w-[132px]'),
      )}
      onMouseEnter={onHoverEnter}
      onMouseLeave={onHoverLeave}
    >
      <button
        ref={buttonRef}
        type="button"
        role="tab"
        aria-selected={isActive}
        aria-label={type === 'browser' && audible ? `${title}，正在发声` : undefined}
        className={cn(
          'group relative flex items-center gap-1.5 px-3 h-[37px] w-full rounded-[8px] overflow-hidden',
          'text-xs transition-colors select-none cursor-grab active:cursor-grabbing focus-visible:ring-0 focus-visible:ring-offset-0',
          'border border-transparent',
          isActive
            ? 'topbar-tab-active text-foreground'
            : 'topbar-tab-inactive text-muted-foreground hover:text-foreground',
          stateBorderClass,
          isTearingOff && 'ring-2 ring-primary/70 ring-offset-0 bg-primary/10',
        )}
        onClick={handleClick}
        onMouseDown={handleMouseDown}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        {tabTypeIcon}

        {/* 非激活标签的运行呼吸点：只提供环境感知，不抢激活标签的白色层级；
         * 激活标签的运行状态仍由 2px 蓝色状态环表达（见 globals.css）。 */}
        {isStreaming === 'running' && !isActive && (
          <span
            className={cn('topbar-tab-running-dot size-1.5 shrink-0 rounded-full motion-reduce:animate-none', SESSION_STATUS_DOT_CLASS.running)}
            title={SESSION_STATUS_LABEL.running}
            aria-hidden="true"
          />
        )}

        {/* 标题（窄状态下隐藏，用 spacer 撑开让关闭按钮靠右） */}
        {isNarrow ? (
          <span className="flex-1" />
        ) : (
          <span className="flex flex-1 min-w-0 items-center gap-1 text-left">
            {isAutomation && <Clock className="size-3 shrink-0 text-foreground/40" />}
            {agentOwned && (
              <span className="shrink-0 rounded bg-primary/10 px-1 py-px text-[9px] font-medium text-primary">Agent</span>
            )}
            {editingTitle ? (
              <input
                ref={titleInputRef}
                value={draftTitle}
                maxLength={100}
                disabled={savingTitle}
                aria-label="会话标题"
                className="h-5 min-w-0 flex-1 border-b border-primary/60 bg-transparent px-0 text-xs outline-none"
                onClick={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                // 编辑中键也会被父按钮当成「中键关闭」，必须拦截
                onMouseDown={(event) => event.stopPropagation()}
                onChange={(event) => setDraftTitle(event.target.value)}
                onBlur={() => void finishRename()}
                onKeyDown={(event) => {
                  event.stopPropagation()
                  if (event.nativeEvent.isComposing) return
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void finishRename()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    if (!renameSavingRef.current) {
                      renameOpenRef.current = false
                      setEditingTitle(false)
                    }
                  }
                }}
              />
            ) : (
              <span
                ref={titleRef}
                className={cn('min-w-0 flex-1 truncate', onRename && 'cursor-text')}
                title={onRename ? `${title}（双击重命名）` : title}
              >
                {title}
              </span>
            )}
            {editingTitle && (
              <span
                role="button"
                tabIndex={-1}
                aria-label="保存会话标题"
                className="flex size-4 shrink-0 items-center justify-center rounded-sm hover:bg-muted-foreground/20"
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => { event.preventDefault(); event.stopPropagation() }}
                onClick={(event) => { event.stopPropagation(); void finishRename() }}
              >
                <Check className="size-2.5" />
              </span>
            )}
          </span>
        )}

        {workspaceName && !hideWorkspaceName && !isNarrow && (
          <span className="shrink-0 px-1.5 py-0 rounded-full bg-primary/10 text-[10px] leading-4 workspace-badge font-medium truncate max-w-[86px]">
            {workspaceName}
          </span>
        )}

        {/* 关闭按钮（scratch 类型不显示） */}
        {!isScratch && (
        <span
          role="button"
          tabIndex={-1}
          className={cn(
            'h-4 shrink-0 rounded-sm flex items-center justify-center overflow-hidden',
            isActive
              ? 'w-4 opacity-60'
              : 'w-0 opacity-0 group-hover:w-4 group-hover:opacity-100',
            'hover:bg-muted-foreground/20 transition-[width,opacity]',
          )}
          // 阻止标签按钮把关闭操作误判为拖拽开始；否则父级会 setPointerCapture，
          // 鼠标松开时关闭点击可能被拖拽流程吞掉。中键关闭不受影响。
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={handleCloseClick}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') handleCloseClick(e as unknown as React.MouseEvent)
          }}
        >
          <X className="size-2.5" />
        </span>
        )}

      </button>

      {/* 悬浮预览面板（Portal 渲染到 body） */}
      {showPreview && (
        <TabPreviewDropdown
          buttonRef={buttonRef}
          title={title}
          items={previewItems}
          isLeaving={isLeaving}
          onMouseEnter={onPanelHoverEnter}
          onMouseLeave={onPanelHoverLeave}
        />
      )}
    </div>
  )

  // 草稿已在上方提前返回；其余 Tab 只要有任一项菜单动作就挂右键菜单：
  // 「移到新窗口」「重命名」「移到右栏」只属于支持对应能力的 Tab，批量关闭对所有非草稿 Tab 都成立。
  if (!onOpenInNewWindow && !onMoveToRight && !onCloseOthers && !onCloseToRight && !onRename) return tabBody

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{tabBody}</ContextMenuTrigger>
      <ContextMenuContent className="z-[9999] w-44 min-w-0 p-0.5">
        {onOpenInNewWindow && (
          <ContextMenuItem className="text-xs py-1 [&>svg]:size-3.5" onSelect={onOpenInNewWindow}>
            <AppWindow size={14} />
            移到新窗口
          </ContextMenuItem>
        )}
        {onRename && (
          <ContextMenuItem className="text-xs py-1 [&>svg]:size-3.5" onSelect={() => startRename()}>
            <Pencil size={14} />
            重命名
          </ContextMenuItem>
        )}
        {onMoveToRight && (
          <ContextMenuItem className="text-xs py-1 [&>svg]:size-3.5" onSelect={onMoveToRight}>
            <ArrowRightToLine size={14} />
            移到右栏
          </ContextMenuItem>
        )}
        {(onOpenInNewWindow || onRename || onMoveToRight) && <ContextMenuSeparator className="my-0.5" />}
        <ContextMenuItem className="text-xs py-1 [&>svg]:size-3.5" onSelect={onClose}>
          <X size={14} />
          关闭
        </ContextMenuItem>
        {onCloseOthers && (
          <ContextMenuItem
            className="text-xs py-1 [&>svg]:size-3.5"
            disabled={!canCloseOthers}
            onSelect={onCloseOthers}
          >
            <XCircle size={14} />
            关闭其他
          </ContextMenuItem>
        )}
        {onCloseToRight && (
          <ContextMenuItem
            className="text-xs py-1 [&>svg]:size-3.5"
            disabled={!canCloseToRight}
            onSelect={onCloseToRight}
          >
            <ChevronRight size={14} />
            关闭右侧
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** 使用 Portal 渲染到 body，避免被容器 overflow 裁剪或被内容区遮盖 */
function TabPreviewDropdown({
  buttonRef,
  title,
  items,
  isLeaving,
  onMouseEnter,
  onMouseLeave,
}: {
  buttonRef: React.RefObject<HTMLButtonElement | null>
  title: string
  items: TabMinimapItem[]
  isLeaving: boolean
  onMouseEnter: () => void
  onMouseLeave: () => void
}): React.ReactElement | null {
  const panelWidth = 280
  const [pos, setPos] = React.useState<{ top: number; left: number } | null>(null)

  React.useLayoutEffect(() => {
    const btn = buttonRef.current
    if (!btn) return
    const rect = btn.getBoundingClientRect()
    const viewportWidth = window.innerWidth
    const top = rect.bottom
    // 原生 WebContentsView 在 DOM 之上：面板不能压到原生网页区，否则相交部分被盖住。
    const left = resolveTabPreviewLeft({
      desiredLeft: rect.left,
      panelWidth,
      panelTop: top,
      // 面板实际高度随内容变化，用 maxHeight 上限做避让判定（宁可多让不可压住）
      panelHeight: Math.min(420, window.innerHeight * 0.6),
      hostRects: readNativePageRects(),
      viewportWidth,
    })
    setPos({ top, left })
  }, [buttonRef])

  if (!pos) return null

  return createPortal(
    <div
      className="fixed z-[9999] pt-1"
      style={{ top: pos.top, left: pos.left }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <TabPreviewPanel title={title} items={items} isLeaving={isLeaving} />
    </div>,
    document.body
  )
}
