/**
 * FileViewTabs — 右栏「文件」模块 Tab（三合一）
 *
 * 会话文件 / 工作区文件 / 文件改动（远端内核再加系统文件）合并成一个「文件」Tab：
 * Tab 标题显示当前子视图，标题上的下拉切换子视图；「文件改动」有未读时在 Tab 上显示圆点。
 * 文件入口与内容标签共用融合页签外沿；视图切换按钮保持独立。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { Check, ChevronDown, FileDiff, FolderOpen, FolderPlus, FolderTree, HardDrive, Paperclip } from 'lucide-react'
import { cn } from '@/lib/utils'
import { TOPBAR_CONTENT_OFFSET, TOPBAR_HEIGHT } from '@/components/tabs/topbar-layout'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@profer/ui/primitives/dropdown-menu'
import {
  agentDiffUnseenChangesAtom,
  currentAgentSessionIdAtom,
  type AgentSidePanelTab,
} from '@/atoms/agent-atoms'

const FILE_SCOPE_TABS: readonly AgentSidePanelTab[] = ['session', 'workspace', 'system']

/** 是否为文件视图（会话/工作区/系统）；「文件改动」和内容 Tab 都不算。 */
export function isFileScopeTab(tab: AgentSidePanelTab | null | undefined): boolean {
  return !!tab && FILE_SCOPE_TABS.includes(tab)
}

interface FileViewTabsProps {
  /** 文件模块是否正在展示；null 表示正在看内容 Tab。 */
  activeView: AgentSidePanelTab | null
  /** 当前子视图（会话文件 / 工作区文件 / 系统文件 / 文件改动）。 */
  currentView: AgentSidePanelTab
  onChangeView: (view: AgentSidePanelTab) => void
  /** 非本机内核没有本机 git 信息：隐藏「文件改动」。 */
  hideChanges?: boolean
  /** 非本机内核：文件作用域包含「系统文件」。 */
  showSystemFiles?: boolean
  onAddFiles: () => void
  onAttachFolder: () => void
}

const VIEW_META: Record<'session' | 'workspace' | 'system' | 'changes', { label: string; icon: React.ReactNode }> = {
  session: { label: '会话文件', icon: <FolderOpen className="size-3.5" /> },
  workspace: { label: '工作区文件', icon: <FolderTree className="size-3.5" /> },
  system: { label: '系统文件', icon: <HardDrive className="size-3.5" /> },
  changes: { label: '文件改动', icon: <FileDiff className="size-3.5" /> },
}

export function FileViewTabs({
  activeView,
  currentView,
  onChangeView,
  hideChanges = false,
  showSystemFiles = false,
  onAddFiles,
  onAttachFolder,
}: FileViewTabsProps): React.ReactElement {
  const unseenMap = useAtomValue(agentDiffUnseenChangesAtom)
  const setUnseenMap = useSetAtom(agentDiffUnseenChangesAtom)
  const currentSessionId = useAtomValue(currentAgentSessionIdAtom)
  const unseenChanges = unseenMap.get(currentSessionId ?? '') ?? false
  const prevStateRef = React.useRef({ sessionId: currentSessionId, currentView })

  const clearUnseen = React.useCallback((sessionId = currentSessionId) => {
    if (!sessionId) return
    setUnseenMap((prev) => {
      if (prev.get(sessionId) === false) return prev
      const m = new Map(prev)
      m.set(sessionId, false)
      return m
    })
  }, [currentSessionId, setUnseenMap])

  // 同一会话内，从「文件改动」切走时，说明用户已经看过当前改动。
  React.useEffect(() => {
    const previous = prevStateRef.current
    if (previous.sessionId === currentSessionId && previous.currentView === 'changes' && currentView !== 'changes') {
      clearUnseen(currentSessionId)
    }
    prevStateRef.current = { sessionId: currentSessionId, currentView }
  }, [currentView, currentSessionId, clearUnseen])

  const views: AgentSidePanelTab[] = showSystemFiles
    ? ['workspace', 'system', ...(hideChanges ? [] : ['changes' as const])]
    : ['session', 'workspace', ...(hideChanges ? [] : ['changes' as const])]
  const current = VIEW_META[currentView]
  const active = activeView !== null

  return (
    <DropdownMenu>
      <div role="tablist" aria-label="文件视图" className="topbar-tab-slot flex shrink-0 self-start items-start" style={{ height: TOPBAR_HEIGHT - TOPBAR_CONTENT_OFFSET }}>
        <div
          className={cn(
            'relative flex h-[37px] shrink-0 items-center rounded-[8px] border border-transparent pr-1 transition-colors select-none',
            active
              ? 'topbar-tab-active text-foreground'
              : 'topbar-tab-inactive text-muted-foreground hover:text-foreground',
          )}
        >
          <button
            type="button"
            role="tab"
            aria-selected={active}
            aria-label={current.label}
            title={current.label}
            onClick={() => onChangeView(currentView)}
            className="relative flex h-full items-center gap-1.5 pl-2.5 text-xs cursor-pointer"
          >
            <span className="relative flex shrink-0">
              {current.icon}
              {unseenChanges && currentView !== 'changes' && (
                <span className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-primary ring-1 ring-tabbar" role="img" aria-label="有未读文件改动" />
              )}
            </span>
            <span className="file-view-label">{current.label}</span>
          </button>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="切换文件视图"
              title="切换文件视图"
              className="topbar-tab-action relative ml-1 flex size-5 items-center justify-center rounded-[5px] cursor-pointer data-[state=open]:bg-foreground/10"
            >
              <ChevronDown className="size-3" />
            </button>
          </DropdownMenuTrigger>
        </div>
      </div>
      <DropdownMenuContent align="start" className="z-[9999] min-w-[9rem]">
        {views.map(view => (
          <DropdownMenuItem
            key={view}
            onSelect={() => {
              if (view === 'changes') clearUnseen()
              onChangeView(view)
            }}
            className="text-xs [&>svg]:size-3.5"
          >
            {VIEW_META[view as keyof typeof VIEW_META].icon}
            {VIEW_META[view as keyof typeof VIEW_META].label}
            {currentView === view && <Check className="ml-auto size-3.5" />}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem className="text-xs [&>svg]:size-3.5" onSelect={onAddFiles}>
          <Paperclip />
          添加文件
        </DropdownMenuItem>
        <DropdownMenuItem className="text-xs [&>svg]:size-3.5" onSelect={onAttachFolder}>
          <FolderPlus />
          附加文件夹
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
