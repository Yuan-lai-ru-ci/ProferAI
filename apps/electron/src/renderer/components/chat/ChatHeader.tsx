/**
 * ChatHeader - 对话头部
 *
 * 主窗口操作通过 Portal 进入顶栏；独立窗口保留标题与操作行。
 */

import * as React from 'react'
import { createPortal } from 'react-dom'
import { useAtomValue, useSetAtom } from 'jotai'
import { chatTopBarHostAtom } from '@/atoms/chat-topbar-atoms'
import { Pencil, Check, X, Pin, Columns2, GitBranch } from 'lucide-react'
import { conversationsAtom } from '@/atoms/chat-atoms'
import { useConversationParallelMode } from '@/hooks/useConversationSettings'
import type { ConversationMeta } from '@profer/shared'
import { SystemPromptSelector } from './SystemPromptSelector'
import { Button } from '@profer/ui/primitives/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@profer/ui/primitives/tooltip'
import { cn } from '@/lib/utils'

interface ChatHeaderProps {
  standalone?: boolean
  conversation: ConversationMeta | null
  /** 快捷打开分支树视图 */
  onOpenHistory?: () => void
}

/** 顶栏对话动作的 DOM 特征（由 actions 根节点提供，新旧实例都能被识别）。 */
const TOPBAR_ACTIONS_SELECTOR = '[role="toolbar"][aria-label="对话操作"]'
/** 实例归属标记：没有该属性的节点视为“旧版本残留”，排在所有新实例之前。 */
const TOPBAR_OWNER_ATTR = 'data-chat-topbar-owner'

/**
 * 顶栏动作槽位的仲裁规则：宿主里已有比自己“小”的实例时让位。
 *
 * 用真实 DOM 里的 owner 标记做依据，不猜 React 的 effect 执行顺序；空串代表旧版本残留的
 * 无标记节点，按最小处理——已经在场地里的那一份留下，避免新实例把它顶成两份。
 */
export function shouldOwnTopBarSlot(ownerIds: readonly string[], ownId: string): boolean {
  return ownerIds
    .filter((owner) => owner !== ownId)
    .every((owner) => owner > ownId)
}

/**
 * 顶栏对话动作在同一个宿主里只允许一份。
 *
 * 视图树重建（热更新、迁移会话后切工作区、恢复持久化标签）时，旧 ChatView 可能晚一步卸载，
 * 两个实例会各自把动作 portal 到同一个宿主：顶栏按钮从 4 个变 8 个，composer 也会出现两份。
 * 单靠“两栏去重”拦不住这类残留，因为重复发生在同一棵树的旧实例里。
 *
 * 仲裁用宿主里真实存在的 DOM 做依据，不猜 effect 执行顺序：
 * - 已有实例（包括无标记的旧版本节点）比自己“小”时让位，保证只留一份且结果确定；
 * - 占用者卸载后由 MutationObserver 重新评估，自己接管，不会留下空顶栏。
 */
function useTopBarActionsSlot(
  hostElement: HTMLElement | null,
  enabled: boolean,
): { owns: boolean; ownerId: string } {
  const ownerId = React.useId()
  const [owns, setOwns] = React.useState(true)

  React.useLayoutEffect(() => {
    if (!enabled || !hostElement) {
      setOwns(true)
      return
    }
    const evaluate = (): void => {
      const owners = Array.from(hostElement.querySelectorAll<HTMLElement>(TOPBAR_ACTIONS_SELECTOR))
        .map((node) => node.getAttribute(TOPBAR_OWNER_ATTR) ?? '')
      setOwns(shouldOwnTopBarSlot(owners, ownerId))
    }
    evaluate()
    const observer = new MutationObserver(evaluate)
    // portal 内容直接是宿主的子节点；不递归监听，避开工具栏内部重绘带来的无意义评估。
    observer.observe(hostElement, { childList: true })
    return () => observer.disconnect()
  }, [enabled, hostElement, ownerId])

  return { owns, ownerId }
}

export function ChatHeader({ conversation, onOpenHistory, standalone = false }: ChatHeaderProps): React.ReactElement | null {
  const setConversations = useSetAtom(conversationsAtom)
  const host = useAtomValue(chatTopBarHostAtom)
  const [parallelMode, setParallelMode] = useConversationParallelMode()
  const [editing, setEditing] = React.useState(false)
  const [editTitle, setEditTitle] = React.useState('')
  const inputRef = React.useRef<HTMLInputElement>(null)
  const conversationId = conversation?.id ?? null
  const { owns: ownsTopBarSlot, ownerId } = useTopBarActionsSlot(
    host?.element ?? null,
    !standalone && !!conversationId && host?.conversationId === conversationId,
  )

  if (!conversation) return null

  /** 进入编辑模式 */
  const startEdit = (): void => {
    setEditTitle(conversation.title)
    setEditing(true)
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  /** 保存标题 */
  const saveTitle = async (): Promise<void> => {
    const trimmed = editTitle.trim()
    if (!trimmed || trimmed === conversation.title) {
      setEditing(false)
      return
    }

    try {
      const updated = await window.electronAPI.updateConversationTitle(conversation.id, trimmed)
      setConversations((prev) =>
        prev.map((c) => (c.id === updated.id ? updated : c))
      )
    } catch (error) {
      console.error('[ChatHeader] 更新标题失败:', error)
    }
    setEditing(false)
  }

  /** 键盘事件 */
  const handleKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Enter') {
      e.preventDefault()
      saveTitle()
    } else if (e.key === 'Escape') {
      setEditing(false)
    }
  }

  const actions = (
    <div data-chat-topbar-owner={ownerId} className="topbar-tool-group relative z-10 flex h-7 items-center gap-0.5 titlebar-no-drag" role="toolbar" aria-label="对话操作">
      {onOpenHistory && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="topbar-tool-button h-7 w-7"
              aria-label="对话节点树"
              onClick={onOpenHistory}
            >
              <GitBranch className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom"><p>对话节点树</p></TooltipContent>
        </Tooltip>
      )}
      <SystemPromptSelector />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn('topbar-tool-button h-7 w-7', conversation.pinned && 'bg-accent text-accent-foreground')}
            aria-label={conversation.pinned ? '取消置顶' : '置顶对话'}
            aria-pressed={Boolean(conversation.pinned)}
            onClick={async () => {
              const updated = await window.electronAPI.togglePinConversation(conversation.id)
              setConversations((prev) => prev.map((c) => (c.id === updated.id ? updated : c)))
            }}
          >
            <Pin className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom"><p>{conversation.pinned ? '取消置顶' : '置顶对话'}</p></TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn('topbar-tool-button h-7 w-7', parallelMode && 'bg-accent text-accent-foreground')}
            aria-label={parallelMode ? '关闭并排模式' : '并排模式'}
            aria-pressed={parallelMode}
            onClick={() => setParallelMode(!parallelMode)}
          >
            <Columns2 className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom"><p>{parallelMode ? '关闭并排模式' : '并排模式'}</p></TooltipContent>
      </Tooltip>
    </div>
  )

  if (!standalone) {
    // 只保留一份：宿主里已经有更早的实例时，本次不 portal，避免顶栏动作翻倍。
    if (!ownsTopBarSlot) return null
    return host?.conversationId === conversation.id ? createPortal(actions, host.element) : null
  }

  return (
    <div className="relative z-[51] flex items-center gap-2 px-4 h-[48px]">
      {/* 拖拽层仅覆盖左侧区域，避开右上角 WindowControls（Windows 上 ~126px）。
          否则 header 的 drag-region 会与按钮重叠，导致 OS hitmask 把单击当成标题栏点击。 */}
      <div className="absolute inset-0 right-[126px] titlebar-drag-region pointer-events-none" />
      {editing ? (
        <div className="flex items-center gap-1.5 flex-1 min-w-0 titlebar-no-drag">
          <input
            ref={inputRef}
            value={editTitle}
            onChange={(e) => setEditTitle(e.target.value)}
            onKeyDown={handleKeyDown}
            onBlur={saveTitle}
            className="flex-1 bg-transparent text-sm font-medium border-b border-primary/50 outline-none px-0 py-0.5 min-w-0"
            maxLength={100}
          />
          <button
            type="button"
            aria-label="保存标题"
            title="保存标题"
            onMouseDown={(e) => e.preventDefault()}
            onClick={saveTitle}
            className="p-1 rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus transition-colors"
          >
            <Check className="size-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="取消编辑"
            title="取消编辑"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setEditing(false)}
            className="p-1 rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus transition-colors"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-1.5 flex-1 min-w-0">
          <span className="truncate text-sm font-medium text-foreground">
            {conversation.title}
          </span>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={startEdit}
            className="titlebar-no-drag p-1 text-muted-foreground hover:text-foreground transition-colors"
            aria-label="编辑标题"
          >
            <Pencil className="size-3.5" />
          </button>
        </div>
      )}

      {actions}
    </div>
  )
}
