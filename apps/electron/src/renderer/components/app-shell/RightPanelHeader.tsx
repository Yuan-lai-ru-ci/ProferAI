import * as React from 'react'
import { useSetAtom, useStore } from 'jotai'
import { Globe2, MessageSquarePlus, PanelRightClose, Plus, SquareTerminal } from 'lucide-react'
import { toast } from 'sonner'
import { detectIsMac, detectIsWindows } from '@profer/ui'
import { Button } from '@profer/ui/primitives/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@profer/ui/primitives/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@profer/ui/primitives/tooltip'
import { agentSidePanelOpenAtom } from '@/atoms/agent-atoms'
import { WindowControlsHost } from '@/components/WindowControlsTemplate'
import { TOPBAR_CONTENT_HEIGHT, TOPBAR_CONTENT_OFFSET } from '@/components/tabs/topbar-layout'
import { createBrowserPage } from '@/lib/browser-tab'
import { openSideChat } from '@/lib/side-chat'
import { openTerminalTab } from '@/lib/terminal-tab'

interface RightPanelNewTabProps {
  sessionId: string
  isRemoteCore: boolean
}

export function RightPanelNewTab({ sessionId, isRemoteCore }: RightPanelNewTabProps): React.ReactElement {
  const store = useStore()
  const newBrowserPage = (): void => {
    void createBrowserPage(store, sessionId).catch((error: unknown) => {
      toast.error('无法新建浏览器页', { description: error instanceof Error ? error.message : String(error) })
    })
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" data-right-new-tab="" className="topbar-tool-button mt-[5px] shrink-0 titlebar-no-drag" aria-label="新建标签页" title="新建标签页">
          <Plus className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="z-[9999] min-w-[9.5rem]">
        <DropdownMenuItem className="text-xs [&>svg]:size-3.5" onSelect={() => {
          void openSideChat(store, sessionId).catch((error: unknown) => {
            toast.error('无法新建侧边聊天', { description: error instanceof Error ? error.message : String(error) })
          })
        }}>
          <MessageSquarePlus /> 新建侧边聊天
        </DropdownMenuItem>
        <DropdownMenuItem className="text-xs [&>svg]:size-3.5" onSelect={newBrowserPage}>
          <Globe2 /> 新建浏览器页
        </DropdownMenuItem>
        {!isRemoteCore && (
          <DropdownMenuItem className="text-xs [&>svg]:size-3.5" onSelect={() => openTerminalTab(store, sessionId)}>
            <SquareTerminal /> 新建终端
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface RightPanelHeaderProps {
  isOpen: boolean
  children: React.ReactNode
}

/** 标签带吃掉剩余空间；拖动区与操作区并排，避免 Windows 高 DPI 下原生拖动区盖住按钮。 */
export function RightPanelHeader({ isOpen, children }: RightPanelHeaderProps): React.ReactElement {
  const isWindows = detectIsWindows()
  const setSidePanelOpen = useSetAtom(agentSidePanelOpenAtom)
  return (
    <div className="topbar-editorial tabbar-bg h-full" data-tab-drop-target="right">
      <div
        className="absolute inset-x-0 z-10 flex min-w-0 items-start pl-2 pr-3"
        style={{ top: TOPBAR_CONTENT_OFFSET, height: TOPBAR_CONTENT_HEIGHT }}
      >
        {children}
        {isWindows && <div aria-hidden="true" className="titlebar-drag-region h-full w-4 shrink-0" />}
        <div data-bare={!isWindows} className="topbar-actions-slot right-panel-actions flex shrink-0 items-center gap-1 titlebar-no-drag">
          <div className="topbar-tool-group flex items-center" role="toolbar" aria-label="右栏工具">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" className="topbar-tool-button" aria-label="收起文件面板" onClick={() => setSidePanelOpen(false)}>
                  <PanelRightClose className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">收起文件面板 ({detectIsMac() ? '⌘⇧B' : 'Ctrl+Shift+B'})</TooltipContent>
            </Tooltip>
          </div>
          <WindowControlsHost id="right-side-panel" active={isOpen} priority={30} />
        </div>
      </div>
    </div>
  )
}
