/**
 * AgentHistorySelectionLayer — Agent 历史选区引用入口
 *
 * 在 Agent 历史消息里划选文本后，提供轻量动作：
 * 引用到 Agent 输入框、侧边聊天或探索分支
 */

import * as React from 'react'
import { useSetAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { agentSessionsAtom } from '@/atoms/agent-atoms'
import { openSideChat } from '@/lib/side-chat'
import { openExplorationBranchTab } from '@/lib/exploration-tab'
import { pendingQuoteInsertMapAtom } from '@/atoms/preview-atoms'
import type { QuotedSelection } from '@/atoms/preview-atoms'
import { SELECTION_ACTION_TARGET_SELECTOR } from '@/lib/quoted-selection'
import {
  AGENT_BLOCK_ID_ATTRIBUTE,
  AGENT_BLOCK_SELECTION_EVENT,
  AGENT_SELECTION_SIDE_CHAT_EVENT,
  AGENT_SELECTION_EXPLORE_EVENT,
  AGENT_SELECTION_QUOTE_EVENT,
} from '@/components/ai-elements/agent-block-copy'

const MAX_AGENT_HISTORY_QUOTED_CHARS = 2000

interface AgentHistorySelection {
  text: string
  x: number
  y: number
  direction: 'up' | 'down'
  sourceLabel: string
  messageId?: string
  messageRole?: 'user' | 'assistant' | 'system'
}

function historyQuote(selection: AgentHistorySelection): QuotedSelection {
  return {
    text: selection.text,
    filePath: selection.sourceLabel,
    sourceType: 'agent-history',
    sourceLabel: selection.sourceLabel,
    messageId: selection.messageId,
    messageRole: selection.messageRole,
    capturedAt: Date.now(),
  }
}

interface AgentHistorySelectionLayerProps {
  sessionId: string
  rootRef: React.RefObject<HTMLDivElement>
  /** 嵌入的探索分支自身不能继续创建没有容器承载的二级探索。 */
  explorationEnabled?: boolean
}

function getElementFromNode(node: Node | null): Element | null {
  if (!node) return null
  return node instanceof Element ? node : node.parentElement
}

function normalizeSelectedText(text: string): string {
  return text.replace(/\s+\n/g, '\n').replace(/\n\s+/g, '\n').trim()
}

export interface SelectionRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
}

export interface SelectionAnchor {
  x: number
  y: number
  direction: 'up' | 'down'
}

/** 按钮与抬手点（或键盘选择时的选区底部兜底锚点）之间的间距，避免按钮紧贴抬手点。 */
const ANCHOR_GAP = 24

/** 锚点：水平居中于选区包围盒、垂直取鼠标抬手点（并留出间距），根据选择方向决定按钮展开方向——
 *  按钮始终落在抬手点的「选区外侧」，避免压住选中文字：
 *  - 抬手点在选区下半部（从上往下选）：按钮放抬手点下方（向下展开）
 *  - 抬手点在选区上半部（从下往上选）：按钮放抬手点上方（向上展开）
 *  键盘选择无抬手点（pointerY 为 null）时退回选区底部、向上展开兜底。 */
export function pickSelectionAnchor(anchorRect: SelectionRect, pointerY: number | null): SelectionAnchor {
  const x = anchorRect.left + anchorRect.width / 2
  if (pointerY == null) {
    return { x, y: anchorRect.bottom - ANCHOR_GAP, direction: 'up' }
  }
  const centerY = (anchorRect.top + anchorRect.bottom) / 2
  if (pointerY >= centerY) {
    return { x, y: pointerY + ANCHOR_GAP, direction: 'down' }
  }
  return { x, y: pointerY - ANCHOR_GAP, direction: 'up' }
}

function getRoleLabel(role?: string): string {
  if (role === 'user') return 'Agent 历史 · 用户消息'
  if (role === 'assistant') return 'Agent 历史 · Agent 回复'
  if (role === 'system') return 'Agent 历史 · 系统消息'
  return 'Agent 历史'
}

export function AgentHistorySelectionLayer({
  sessionId,
  rootRef,
  explorationEnabled = true,
}: AgentHistorySelectionLayerProps): React.ReactElement | null {
  const setPendingQuoteInsert = useSetAtom(pendingQuoteInsertMapAtom)
  const store = useStore()
  const setAgentSessions = useSetAtom(agentSessionsAtom)
  const [selection, setSelection] = React.useState<AgentHistorySelection | null>(null)
  const openExplorationPendingRef = React.useRef(false)
  const pointerSelectingRef = React.useRef(false)
  const pointerUpYRef = React.useRef<number | null>(null)
  const captureTimerRef = React.useRef<number | null>(null)

  const clearSelection = React.useCallback((): void => {
    setSelection(null)
    window.dispatchEvent(new CustomEvent(AGENT_BLOCK_SELECTION_EVENT, { detail: { blockId: null } }))
  }, [])

  const captureSelection = React.useCallback((): void => {
    const root = rootRef.current
    if (!root) return
    const activeEl = document.activeElement
    if (activeEl?.closest?.(`.ProseMirror, [data-input-mode], ${SELECTION_ACTION_TARGET_SELECTOR}`)) return

    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      clearSelection()
      return
    }

    const range = sel.getRangeAt(0)
    const startEl = getElementFromNode(range.startContainer)
    const endEl = getElementFromNode(range.endContainer)
    if (!startEl || !endEl || !root.contains(startEl) || !root.contains(endEl)) {
      clearSelection()
      return
    }

    const startBlockEl = startEl.closest(`[${AGENT_BLOCK_ID_ATTRIBUTE}]`)
    const selectionBlockId = startBlockEl?.getAttribute(AGENT_BLOCK_ID_ATTRIBUTE) ?? null

    const startMessageEl = startEl.closest('[data-message-id]')
    const endMessageEl = endEl.closest('[data-message-id]')
    if (!startMessageEl || !endMessageEl) {
      clearSelection()
      return
    }

    const rawText = normalizeSelectedText(sel.toString())
    if (!rawText) {
      clearSelection()
      return
    }

    const truncated = rawText.length > MAX_AGENT_HISTORY_QUOTED_CHARS
    const text = truncated ? rawText.slice(0, MAX_AGENT_HISTORY_QUOTED_CHARS) : rawText
    // 锚点取选区包围盒：水平居中于选区、垂直取鼠标抬手点（松手必在视口内）。
    // 跨屏选区时包围盒 top/bottom 总有一端会滚出视口，固定取哪一端都会在某个选择方向下越界，故垂直跟随抬手点。
    const rect = range.getBoundingClientRect()
    const firstRect = range.getClientRects()[0]
    const anchorRect = rect.width > 0 || rect.height > 0 ? rect : firstRect
    if (!anchorRect) return
    const { x, y, direction } = pickSelectionAnchor(anchorRect, pointerUpYRef.current)

    const sameMessage = startMessageEl === endMessageEl
    const role = sameMessage
      ? (startMessageEl.getAttribute('data-message-role') as AgentHistorySelection['messageRole'] | null)
      : null
    const messageId = sameMessage
      ? startMessageEl.getAttribute('data-message-fork-id') ?? startMessageEl.getAttribute('data-message-id') ?? undefined
      : undefined

    setSelection({
      text,
      x,
      y,
      direction,
      sourceLabel: sameMessage ? getRoleLabel(role ?? undefined) : 'Agent 历史 · 多条消息',
      messageId,
      messageRole: role ?? undefined,
    })

    // 让选区所在的消息块把工具栏固定显示出来，划词后无需 hover 就能点「引用」。
    window.dispatchEvent(new CustomEvent(AGENT_BLOCK_SELECTION_EVENT, { detail: { blockId: selectionBlockId } }))

    if (truncated) {
      toast.warning(`已选中超过 ${MAX_AGENT_HISTORY_QUOTED_CHARS} 字符，仅引用前 ${MAX_AGENT_HISTORY_QUOTED_CHARS} 字符`, {
        id: `agent-history-selection-cap:${sessionId}`,
        duration: 3000,
      })
    }
  }, [clearSelection, rootRef, sessionId])

  const scheduleCaptureSelection = React.useCallback((): void => {
    if (captureTimerRef.current != null) {
      window.clearTimeout(captureTimerRef.current)
    }
    captureTimerRef.current = window.setTimeout(() => {
      captureTimerRef.current = null
      captureSelection()
    }, 80)
  }, [captureSelection])

  React.useEffect(() => {
    const onSelectionChange = (): void => {
      if (pointerSelectingRef.current) return
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed) clearSelection()
    }
    const onPointerDown = (event: PointerEvent): void => {
      // 右键用于弹「引用到输入框」：必须保留当前选区与已捕获的选区状态
      if (event.button === 2) return
      const target = event.target
      if (target instanceof Element && target.closest(SELECTION_ACTION_TARGET_SELECTOR)) return
      if (target instanceof Element && rootRef.current?.contains(target)) {
        pointerSelectingRef.current = true
        pointerUpYRef.current = null
        clearSelection()
        return
      }
      clearSelection()
    }
    const onPointerUp = (event: PointerEvent): void => {
      if (!pointerSelectingRef.current) return
      pointerSelectingRef.current = false
      pointerUpYRef.current = event.clientY
      scheduleCaptureSelection()
    }
    const onPointerCancel = (): void => {
      pointerSelectingRef.current = false
      pointerUpYRef.current = null
    }
    const onKeyUp = (event: KeyboardEvent): void => {
      if (!event.shiftKey && !['Shift', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) return
      // 键盘选择没有抬手点，清空后用选区底部兜底定位。
      pointerUpYRef.current = null
      scheduleCaptureSelection()
    }

    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerup', onPointerUp, true)
    document.addEventListener('pointercancel', onPointerCancel, true)
    document.addEventListener('keyup', onKeyUp, true)
    return () => {
      if (captureTimerRef.current != null) {
        window.clearTimeout(captureTimerRef.current)
        captureTimerRef.current = null
      }
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerup', onPointerUp, true)
      document.removeEventListener('pointercancel', onPointerCancel, true)
      document.removeEventListener('keyup', onKeyUp, true)
    }
  }, [clearSelection, rootRef, scheduleCaptureSelection])

  const handleAddToAgent = React.useCallback((): void => {
    if (!selection) return
    const quotedSelection = historyQuote(selection)
    // 引用直接落到输入框正文里（内联 [n] 胶囊），这里只把请求交给 AgentView
    setPendingQuoteInsert((prev) => {
      const next = new Map(prev)
      next.set(sessionId, [...(prev.get(sessionId) ?? []), quotedSelection])
      return next
    })
    window.getSelection()?.removeAllRanges()
    clearSelection()
  }, [clearSelection, selection, sessionId, setPendingQuoteInsert])

  React.useEffect(() => {
    const onQuoteCurrentSelection = (): void => handleAddToAgent()
    window.addEventListener(AGENT_SELECTION_QUOTE_EVENT, onQuoteCurrentSelection)
    return () => window.removeEventListener(AGENT_SELECTION_QUOTE_EVENT, onQuoteCurrentSelection)
  }, [handleAddToAgent])

  React.useEffect(() => {
    if (!selection) return
    const onSideChat = (): void => {
      void openSideChat(store, sessionId, historyQuote(selection)).catch((error) => {
        toast.error('打开侧边聊天失败', { description: error instanceof Error ? error.message : undefined })
      })
      window.getSelection()?.removeAllRanges()
      clearSelection()
    }
    window.addEventListener(AGENT_SELECTION_SIDE_CHAT_EVENT, onSideChat)
    const unsubscribe = window.electronAPI.onAgentSideChatSelection?.(onSideChat)
    return () => {
      window.removeEventListener(AGENT_SELECTION_SIDE_CHAT_EVENT, onSideChat)
      unsubscribe?.()
    }
  }, [clearSelection, selection, sessionId, store])

  // 右键菜单「引用到输入框」：主进程只转发点击，选区仍留在 DOM 里
  React.useEffect(() => {
    const subscribe = (window.electronAPI as Partial<typeof window.electronAPI>).onAgentQuoteSelection
    if (!subscribe) return
    return subscribe(() => handleAddToAgent())
  }, [handleAddToAgent])

  // 告诉主进程当前选区是否可引用：只有可引用时才往右键菜单里加项，
  // 避免在设置页、无关面板里出现点不动的菜单。
  React.useEffect(() => {
    const setQuoteable = (window.electronAPI as Partial<typeof window.electronAPI>).setQuoteableSelection
    if (!setQuoteable) return
    void setQuoteable(Boolean(selection)).catch(() => {})
    return () => {
      void setQuoteable(false).catch(() => {})
    }
  }, [selection])

  const handleOpenExplorationBranch = React.useCallback(async (): Promise<void> => {
    if (!selection || openExplorationPendingRef.current) return
    if (selection.messageRole !== 'assistant' || !selection.messageId) {
      toast.info('请在一条已完成的 Agent 回复中选择内容，再从该节点探索')
      return
    }
    // 列表投影已裁掉 piEntryBindings（避免每次列表刷新传输十几 MB），改走专用查询。
    const hasForkNode = await window.electronAPI
      .hasAgentSessionPiForkEntry(sessionId, selection.messageId)
      .catch(() => false)
    if (!hasForkNode) {
      toast.warning('这个回复没有可用的 Pi 分叉节点，暂时无法从这里探索')
      return
    }

    openExplorationPendingRef.current = true
    try {
      const sourceLabel = selection.text.slice(0, 80)
      const branch = await window.electronAPI.forkAgentSession({
        sessionId,
        upToMessageUuid: selection.messageId,
        explorationSourceLabel: sourceLabel,
      })
      const quotedSelection = historyQuote(selection)
      setAgentSessions((prev) => prev.some((item) => item.id === branch.id) ? prev : [branch, ...prev])
      setPendingQuoteInsert((prev) => new Map(prev).set(branch.id, [quotedSelection]))
      // 分支成为父会话上下文内的顶栏 Tab：激活分支，并自动与父会话并排（焦点在分支）。
      openExplorationBranchTab(store, sessionId, { sessionId: branch.id, title: branch.title || '探索分支' }, { autoGroup: true })
      window.getSelection()?.removeAllRanges()
      clearSelection()
      toast.success('已创建探索分支', { description: '它继承此回复之前的完整上下文；结论可带回主线。' })
    } catch (error) {
      console.error('[AgentHistorySelectionLayer] 创建探索分支失败:', error)
      toast.error('创建探索分支失败', { description: error instanceof Error ? error.message : undefined })
    } finally {
      openExplorationPendingRef.current = false
    }
  }, [clearSelection, selection, sessionId, setAgentSessions, setPendingQuoteInsert, store])

  // 工具栏「探索」按钮接手划词：嵌入的探索分支内不再允许二级探索。
  React.useEffect(() => {
    const onExploreCurrentSelection = (): void => {
      if (!explorationEnabled) {
        toast.info('探索分支内不能再创建二级探索分支')
        return
      }
      void handleOpenExplorationBranch()
    }
    window.addEventListener(AGENT_SELECTION_EXPLORE_EVENT, onExploreCurrentSelection)
    return () => window.removeEventListener(AGENT_SELECTION_EXPLORE_EVENT, onExploreCurrentSelection)
  }, [explorationEnabled, handleOpenExplorationBranch])

  return null
}
