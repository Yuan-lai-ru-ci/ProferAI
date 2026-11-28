/**
 * RightWorkTabs — 右栏内容标签条（预览、浏览器等工作页）
 *
 * 与主界面顶栏的会话标签共用一套交互语义：
 * - 左键选中、右键菜单（移到主区 / 关闭）
 * - 中键关闭，与顶栏标签一致
 *
 * 纯展示组件：页面的加载/发声状态由调用方算好传入，焦点滚动由父级通过 ref 处理。
 */

import * as React from 'react'
import { ArrowLeftToLine, FileText, Globe2, SquareTerminal, Volume2, X } from 'lucide-react'
import { ScrollRegion } from '@/components/ai-elements/scroll-region'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@profer/ui/primitives/context-menu'
import { cn } from '@/lib/utils'
import type { TabItem } from '@/atoms/tab-atoms'

/** 右栏标签只需要浏览器页的加载中与发声两个实时信号。 */
export interface RightWorkPageState {
  loading?: boolean
  audible?: boolean
}

export interface RightWorkTabsProps {
  tabs: readonly TabItem[]
  /** 当前选中的工作页；null 表示停在文件视图。 */
  selectedId: string | null
  /** 标签对应的浏览器页状态；预览页返回 undefined。 */
  pageOf: (tab: TabItem) => RightWorkPageState | undefined
  /** 选中标签的 ref，供父级在切换后滚动到可视范围。 */
  selectedTabRef?: React.MutableRefObject<HTMLButtonElement | null>
  onSelect: (tab: TabItem) => void
  onClose: (tabId: string) => void
  /** 右键「移到主区」。 */
  onMoveToMain: (tabId: string) => void
}

export function RightWorkTabs({
  tabs,
  selectedId,
  pageOf,
  selectedTabRef,
  onSelect,
  onClose,
  onMoveToMain,
}: RightWorkTabsProps): React.ReactElement {
  return (
    <ScrollRegion className="flex h-[37px] min-w-0 flex-1 items-center gap-1 overflow-x-auto" aria-label="右侧工作区">
      {tabs.map((tab) => {
        const isSelected = selectedId === tab.id
        const page = pageOf(tab)
        const tabButton = (
          <button
            type="button"
            title={tab.title}
            ref={isSelected ? selectedTabRef : undefined}
            aria-pressed={isSelected}
            className={cn(
              'group flex h-[37px] max-w-40 min-w-0 shrink-0 items-center gap-1 rounded-[8px] border border-transparent px-2.5 text-xs transition-colors select-none',
              isSelected
                ? 'topbar-tab-active text-foreground'
                : 'topbar-tab-inactive text-muted-foreground hover:text-foreground',
            )}
            onMouseDown={(event) => {
              // 中键关闭与顶栏标签一致；preventDefault 同时抑制中键自动滚动/粘贴。
              if (event.button !== 1) return
              event.preventDefault()
              event.stopPropagation()
              onClose(tab.id)
            }}
            onClick={() => {
              onSelect(tab)
              if (tab.browserTabId) void window.electronAPI.selectAgentBrowserTab({ sessionId: tab.sessionId, tabId: tab.browserTabId }).catch(() => undefined)
            }}
          >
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
              aria-label={`关闭 ${tab.title}`}
              className={cn(
                'flex size-4 shrink-0 items-center justify-center rounded-sm transition-opacity hover:bg-muted-foreground/20',
                isSelected ? 'opacity-60' : 'opacity-0 group-hover:opacity-100',
              )}
              onClick={(event) => { event.stopPropagation(); onClose(tab.id) }}
            >
              <X className="size-2.5" />
            </span>
          </button>
        )
        return (
          <ContextMenu key={tab.id}>
            <ContextMenuTrigger asChild>{tabButton}</ContextMenuTrigger>
            <ContextMenuContent className="z-[9999] w-40 min-w-0 p-0.5">
              <ContextMenuItem className="text-xs py-1 [&>svg]:size-3.5" onSelect={() => onMoveToMain(tab.id)}>
                <ArrowLeftToLine size={14} />
                移到主区
              </ContextMenuItem>
              <ContextMenuItem className="text-xs py-1 [&>svg]:size-3.5" onSelect={() => onClose(tab.id)}>
                <X size={14} />
                关闭
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        )
      })}
    </ScrollRegion>
  )
}