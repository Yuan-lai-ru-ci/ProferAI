/**
 * RightSidePanel — 右侧边栏容器
 *
 * 在 Agent 模式下显示文件面板，样式与 LeftSidebar 一致。
 * 从全局 atom 读取当前会话 ID 和路径。
 * 顶部是与主界面顶栏同高同底色的标签带：左边是文件视图 Tab（「文件」合并会话/工作区作用域，
 * 加「文件改动」），右边是内容 Tab（预览、浏览器等右侧工作页）。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import { appModeAtom } from '@/atoms/app-mode'
import {
  currentAgentSessionIdAtom,
  agentSessionPathMapAtom,
  agentDiffPanelTabAtom,
  agentSidePanelOpenAtom,
  agentAttachedDirectoriesMapAtom,
  agentWorkspacesAtom,
  currentAgentWorkspaceIdAtom,
  type AgentSidePanelTab,
} from '@/atoms/agent-atoms'
import { SidePanel } from '@/components/agent/SidePanel'
import { TabContent } from '@/components/tabs/TabContent'
import { FileViewTabs } from '@/components/diff/FileViewTabs'
import { ScrollRegion } from '@/components/ai-elements/scroll-region'
import { ArrowLeftToLine, FileText, FolderPlus, Globe2, Paperclip, PanelRightClose, Plus, Volume2, X } from 'lucide-react'
import { Button } from '@profer/ui/primitives/button'
import { activeTabIdAtom } from '@/atoms/tab-atoms'
import { browserStateMapAtom } from '@/atoms/browser-atoms'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { createBrowserPage } from '@/lib/browser-tab'
import { changeWorkSurface, rightWorkspaceFocusAtom, rightWorkspaceSelectionAtom, rightWorkspaceTabsAtom, rightWorkspaceVisibleAtom, selectRightWorkspace } from '@/lib/right-workspace'
import { resolveSidePanelTab } from '@/lib/side-panel-tab'
import { useCloseTab } from '@/hooks/useCloseTab'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@profer/ui/primitives/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@profer/ui/primitives/dropdown-menu'

export function RightSidePanel({ width }: { width?: number }): React.ReactElement | null {
  const store = useStore()
  const workTabs = useAtomValue(rightWorkspaceTabsAtom)
  const selected = useAtomValue(rightWorkspaceSelectionAtom)
  const visible = useAtomValue(rightWorkspaceVisibleAtom)
  const browserStateMap = useAtomValue(browserStateMapAtom)
  const coreTarget = useAtomValue(coreTargetsAtom)
  const { requestClose } = useCloseTab()
  React.useLayoutEffect(() => {
    if (!visible || store.get(rightWorkspaceFocusAtom) !== selected?.id) store.set(rightWorkspaceFocusAtom, null)
  }, [selected?.id, store, visible])
  React.useEffect(() => () => store.set(rightWorkspaceFocusAtom, null), [store])
  const appMode = useAtomValue(appModeAtom)
  const currentSessionId = useAtomValue(currentAgentSessionIdAtom)
  const sessionPathMap = useAtomValue(agentSessionPathMapAtom)
  const diffPanelTabMap = useAtomValue(agentDiffPanelTabAtom)
  const setDiffPanelTabMap = useSetAtom(agentDiffPanelTabAtom)
  const setOpen = useSetAtom(agentSidePanelOpenAtom)
  const workspaces = useAtomValue(agentWorkspacesAtom)
  const currentWorkspaceId = useAtomValue(currentAgentWorkspaceIdAtom)
  const setAttachedDirsMap = useSetAtom(agentAttachedDirectoriesMapAtom)
  const selectedTabRef = React.useRef<HTMLButtonElement | null>(null)
  const isRemoteCore = coreTarget.currentId !== 'local'
  const defaultFileScope: AgentSidePanelTab = isRemoteCore ? 'workspace' : 'session'

  const setActiveTab = React.useCallback((tab: AgentSidePanelTab) => {
    if (!currentSessionId) return
    setDiffPanelTabMap((prev) => {
      const map = new Map(prev)
      map.set(currentSessionId, tab)
      return map
    })
  }, [currentSessionId, setDiffPanelTabMap])

  // 新开/切换工作页时把选中项滚进可视范围（标签带在窄栏里会横向滚动）。
  React.useEffect(() => {
    selectedTabRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selected?.id])

  // 右栏展示某个浏览器页时，同步主进程的展示页与前台所有权——
  // 面板重开、应用刷新、被其它页顶掉之后再回来，都不需要用户再点一次“激活”。
  React.useEffect(() => {
    if (!visible || selected?.type !== 'browser' || !selected.browserTabId) return
    void window.electronAPI.selectAgentBrowserTab({ sessionId: selected.sessionId, tabId: selected.browserTabId })
      .catch(() => undefined)
  }, [visible, selected?.id, selected?.browserTabId, selected?.type])

  if (appMode !== 'agent' || !currentSessionId) {
    return null
  }

  const sessionPath = sessionPathMap.get(currentSessionId) ?? null
  const activeTab: AgentSidePanelTab = diffPanelTabMap.get(currentSessionId) ?? defaultFileScope
  const visibleTab = resolveSidePanelTab(activeTab, isRemoteCore)
  const moveToMain = (tabId: string): void => {
    if (changeWorkSurface(store, tabId, 'main')) store.set(activeTabIdAtom, tabId)
    else toast.info('请先结束编辑，再移动预览')
  }
  // 切到文件视图 = 退回右栏的无内容态；已打开的工作 Tab 保留在内容标签里。
  const changeView = (view: AgentSidePanelTab): void => {
    setActiveTab(view)
    selectRightWorkspace(store, null)
    store.set(rightWorkspaceFocusAtom, null)
  }
  // 「+」菜单：把文件放进会话文件夹，或附加一个外部文件夹供 Agent 读取。
  const addFilesToSession = React.useCallback(async (): Promise<void> => {
    const workspaceSlug = workspaces.find(item => item.id === currentWorkspaceId)?.slug
    if (!workspaceSlug) {
      toast.error('当前工作区不可用，无法添加文件')
      return
    }
    const result = await window.electronAPI.openFileDialog()
    const files = (result?.files ?? []).filter(file => file.data)
    if (files.length === 0) return
    await window.electronAPI.saveFilesToAgentSession({
      workspaceSlug,
      sessionId: currentSessionId,
      files: files.map(file => ({ filename: file.filename, data: file.data })),
    })
    toast.success(`已添加 ${files.length} 个文件到会话文件夹`)
  }, [workspaces, currentWorkspaceId, currentSessionId])
  const attachFolder = React.useCallback(async (): Promise<void> => {
    const folder = await window.electronAPI.openFolderDialog()
    if (!folder) return
    const updated = await window.electronAPI.attachDirectory({ sessionId: currentSessionId, directoryPath: folder.path })
    setAttachedDirsMap(prev => {
      const map = new Map(prev)
      map.set(currentSessionId, updated)
      return map
    })
    toast.success(`已附加文件夹：${folder.name}`)
  }, [currentSessionId, setAttachedDirsMap])

  // 与主界面顶栏同高（40px 外框 / 37px 内容行）、同底色 token，让两条带在视觉上连成一条。
  const header = (
    <div className="topbar-editorial tabbar-bg relative flex h-10 shrink-0 items-center">
      <div className="pointer-events-none absolute inset-0 titlebar-drag-region" aria-hidden="true" />
      <div className="titlebar-no-drag relative flex h-[37px] min-w-0 flex-1 items-center gap-1 px-2">
        <FileViewTabs
          activeView={selected ? null : visibleTab}
          currentView={visibleTab}
          onChangeView={changeView}
          hideChanges={isRemoteCore}
          showSystemFiles={isRemoteCore}
        />
        <span className="mx-0.5 h-4 w-px shrink-0 bg-foreground/10" aria-hidden="true" />
        <ScrollRegion className="flex h-[37px] min-w-0 flex-1 items-center gap-1 overflow-x-auto" aria-label="右侧工作区">
        {workTabs.map(tab => {
          const isSelected = selected?.id === tab.id
          const page = tab.type === 'browser'
            ? browserStateMap.get(tab.sessionId)?.tabs.find(item => item.tabId === tab.browserTabId)
            : undefined
          const tabButton = (
            <button type="button" title={tab.title}
              ref={isSelected ? selectedTabRef : undefined}
              aria-pressed={isSelected}
              className={cn(
                'group flex h-[37px] max-w-40 min-w-0 shrink-0 items-center gap-1 rounded-[8px] border border-transparent px-2.5 text-xs transition-colors select-none',
                isSelected
                  ? 'topbar-tab-active text-foreground'
                  : 'topbar-tab-inactive text-muted-foreground hover:text-foreground',
              )}
              onClick={() => {
                selectRightWorkspace(store, tab.id)
                store.set(rightWorkspaceFocusAtom, tab.id)
                if (tab.browserTabId) void window.electronAPI.selectAgentBrowserTab({ sessionId: tab.sessionId, tabId: tab.browserTabId }).catch(() => undefined)
              }}>
              {tab.type === 'preview'
                ? <FileText className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
                : tab.type === 'browser'
                  ? <Globe2 className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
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
                onClick={(event) => { event.stopPropagation(); requestClose(tab.id) }}>
                <X className="size-2.5" />
              </span>
            </button>
          )
          return (
            <ContextMenu key={tab.id}>
              <ContextMenuTrigger asChild>{tabButton}</ContextMenuTrigger>
              <ContextMenuContent className="z-[9999] w-40 min-w-0 p-0.5">
                <ContextMenuItem className="text-xs py-1 [&>svg]:size-3.5" onSelect={() => moveToMain(tab.id)}>
                  <ArrowLeftToLine size={14} />
                  移到主区
                </ContextMenuItem>
                <ContextMenuItem className="text-xs py-1 [&>svg]:size-3.5" onSelect={() => requestClose(tab.id)}>
                  <X size={14} />
                  关闭
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          )
        })}
        </ScrollRegion>
        <div className="flex shrink-0 items-center gap-0.5">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon" variant="ghost" className="size-7 shrink-0" title="新建…" aria-label="新建">
                <Plus className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="z-[9999] min-w-[9.5rem]">
              <DropdownMenuItem className="text-xs [&>svg]:size-3.5" onSelect={() => {
                void createBrowserPage(currentSessionId).catch((error: unknown) => {
                  toast.error('无法新建浏览器页', { description: error instanceof Error ? error.message : String(error) })
                })
              }}>
                <Globe2 />
                新建浏览器页
              </DropdownMenuItem>
              <DropdownMenuItem className="text-xs [&>svg]:size-3.5" onSelect={() => {
                void addFilesToSession().catch((error: unknown) => {
                  toast.error('添加文件失败', { description: error instanceof Error ? error.message : String(error) })
                })
              }}>
                <Paperclip />
                添加文件
              </DropdownMenuItem>
              <DropdownMenuItem className="text-xs [&>svg]:size-3.5" onSelect={() => {
                void attachFolder().catch((error: unknown) => {
                  toast.error('附加文件夹失败', { description: error instanceof Error ? error.message : String(error) })
                })
              }}>
                <FolderPlus />
                附加文件夹
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button size="icon" variant="ghost" className="size-7 shrink-0" title="收起文件面板" aria-label="收起文件面板" onClick={() => setOpen(false)}>
            <PanelRightClose className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  )

  return (
    <SidePanel
      sessionId={currentSessionId}
      sessionPath={sessionPath}
      activeTab={activeTab}
      onTabChange={setActiveTab}
      workspaceTabs={header}
      workspacePage={selected && (
        <div key={selected.id} className="min-h-0 flex-1" data-workspace-page={selected.id}
          onFocusCapture={() => store.set(rightWorkspaceFocusAtom, selected.id)}>
          <TabContent tabId={selected.id} surface="right" />
        </div>
      )}
      width={width}
    />
  )
}
