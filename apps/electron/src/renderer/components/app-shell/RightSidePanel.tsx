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
  agentAttachedDirectoriesMapAtom,
  agentSessionsAtom,
  agentWorkspacesAtom,
  currentAgentWorkspaceIdAtom,
  workspaceFilesVersionAtom,
  fileBrowserAutoRevealAtom,
  type AgentSidePanelTab,
} from '@/atoms/agent-atoms'
import { SidePanel } from '@/components/agent/SidePanel'
import { TabContent } from '@/components/tabs/TabContent'
import { FileViewTabs } from '@/components/diff/FileViewTabs'
import { RightWorkTabs } from '@/components/app-shell/RightWorkTabs'
import { TOPBAR_CONTENT_HEIGHT, TOPBAR_CONTENT_OFFSET, TOPBAR_HEIGHT } from '@/components/tabs/topbar-layout'
import { activeTabIdAtom } from '@/atoms/tab-atoms'
import { browserStateMapAtom } from '@/atoms/browser-atoms'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { changeWorkSurface, reorderRightWorkspaceTab, rightWorkspaceFocusAtom, rightWorkspaceSelectionAtom, rightWorkspaceTabsAtom, rightWorkspaceVisibleAtom, selectRightWorkspace } from '@/lib/right-workspace'
import { resolveSidePanelTab } from '@/lib/side-panel-tab'
import { useCloseTab } from '@/hooks/useCloseTab'
import { toast } from 'sonner'

/**
 * 右侧文件面板。
 *
 * 性能约束：宽度变化由 AppShell 每帧传入，memo 能让其它状态（如左栏拖拽预览）
 * 引起的父级重渲染在这里断链；宽度自身变化仍会正常重渲染。
 */
function RightSidePanelView({ width }: { width?: number }): React.ReactElement | null {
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
  const workspaces = useAtomValue(agentWorkspacesAtom)
  const currentWorkspaceId = useAtomValue(currentAgentWorkspaceIdAtom)
  const agentSessions = useAtomValue(agentSessionsAtom)
  const setFilesVersion = useSetAtom(workspaceFilesVersionAtom)
  const setAutoReveal = useSetAtom(fileBrowserAutoRevealAtom)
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
  const reorderWorkTab = (tabId: string, index: number): void => {
    reorderRightWorkspaceTab(store, tabId, index)
  }
  // 切到文件视图 = 退回右栏的无内容态；已打开的工作 Tab 保留在内容标签里。
  const changeView = (view: AgentSidePanelTab): void => {
    setActiveTab(view)
    selectRightWorkspace(store, null)
    store.set(rightWorkspaceFocusAtom, null)
  }
  // 把文件导入会话目录，或把外部文件夹附加给 Agent。
  const addFilesToSession = async (): Promise<void> => {
    // 以会话自己的 workspaceId 为准：全局选择可能与会话归属不一致。
    const sessionWorkspaceId = agentSessions.find(item => item.id === currentSessionId)?.workspaceId ?? currentWorkspaceId
    const workspaceSlug = workspaces.find(item => item.id === sessionWorkspaceId)?.slug
    if (!workspaceSlug) {
      toast.error('当前工作区不可用，无法添加文件')
      return
    }
    const result = await window.electronAPI.openFileDialog()
    const files = (result?.files ?? []).filter(file => file.data)
    if (files.length === 0) return
    const saved = await window.electronAPI.saveFilesToAgentSession({
      workspaceSlug,
      sessionId: currentSessionId,
      files: files.map(file => ({ filename: file.filename, data: file.data })),
      destination: 'session',
    })
    if (saved.length === 0) {
      toast.error('文件未能导入会话文件夹')
      return
    }
    // 导入落点为会话文件夹根目录：刷新文件树、退回文件视图并定位新文件，
    // 让用户在侧边看到的目录里立刻找到它。
    setFilesVersion(prev => prev + 1)
    if (!isRemoteCore) {
      setActiveTab('session')
      selectRightWorkspace(store, null)
      store.set(rightWorkspaceFocusAtom, null)
      setAutoReveal({ sessionId: currentSessionId, path: saved[0]!.targetPath, ts: Date.now() })
    }
    toast.success(`已添加 ${saved.length} 个文件到会话文件夹`)
  }
  const attachFolder = async (): Promise<void> => {
    const folder = await window.electronAPI.openFolderDialog()
    if (!folder) return
    const updated = await window.electronAPI.attachDirectory({ sessionId: currentSessionId, directoryPath: folder.path })
    setAttachedDirsMap(prev => {
      const map = new Map(prev)
      map.set(currentSessionId, updated)
      return map
    })
    toast.success(`已附加文件夹：${folder.name}`)
  }

  const header = (
    <div className="relative" style={{ height: TOPBAR_HEIGHT }} data-tab-drop-target="right">
      <div className="absolute inset-x-0 flex min-w-0 items-center gap-1 px-2" style={{ top: TOPBAR_CONTENT_OFFSET, height: TOPBAR_CONTENT_HEIGHT }}>
        <div className="titlebar-no-drag flex shrink-0 items-center">
          <FileViewTabs
            activeView={selected ? null : visibleTab}
            currentView={visibleTab}
            onChangeView={changeView}
            hideChanges={isRemoteCore}
            showSystemFiles={isRemoteCore}
            onAddFiles={() => {
              void addFilesToSession().catch((error: unknown) => {
                toast.error('添加文件失败', { description: error instanceof Error ? error.message : String(error) })
              })
            }}
            onAttachFolder={() => {
              void attachFolder().catch((error: unknown) => {
                toast.error('附加文件夹失败', { description: error instanceof Error ? error.message : String(error) })
              })
            }}
          />
        </div>
        <span className="mx-0.5 h-4 w-px shrink-0 bg-foreground/10" aria-hidden="true" />
        <RightWorkTabs
          tabs={workTabs}
          selectedId={selected?.id ?? null}
          pageOf={(tab) => tab.type === 'browser'
            ? browserStateMap.get(tab.sessionId)?.tabs.find(item => item.tabId === tab.browserTabId)
            : undefined}
          selectedTabRef={selectedTabRef}
          onSelect={(tab) => {
            selectRightWorkspace(store, tab.id)
            store.set(rightWorkspaceFocusAtom, tab.id)
          }}
          onClose={requestClose}
          onMoveToMain={moveToMain}
          onReorder={reorderWorkTab}
        />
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

export const RightSidePanel = React.memo(RightSidePanelView)
