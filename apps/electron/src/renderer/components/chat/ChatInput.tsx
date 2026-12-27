/**
 * ChatInput - 输入区域
 *
 * 完整输入体验，包含：
 * - RichTextInput (TipTap 编辑器) 替代原生 textarea
 * - 附件预览区域（pendingAttachments 缩略图列表）
 * - Footer 工具栏（左右分布）：
 *   左侧：Paperclip 附件按钮、ModelSelector、ThinkingButton、SpeechButton、ContextSettingsPopover、ClearContextButton
 *   右侧：Send/Stop 按钮
 * - 拖放文件支持（onDragOver/onDragLeave/onDrop）
 * - 监听 profer:clear-context 和 profer:focus-input 自定义事件
 * - 卡片式容器样式
 */

import * as React from 'react'
import { atom, useAtomValue, useSetAtom, useStore } from 'jotai'
import { pendingSideQuotesAtom } from '@/lib/side-chat'
import { buildQuotedSelectionsPrefix } from '@/lib/quoted-selection'
import { ArrowUp, Square, Brain, Paperclip } from 'lucide-react'
import { openComposerFileDialog } from '@/domains/composer/composer-api'
import { createChatComposerToolbarItems } from './chat-composer-toolbar-config'
import { composerToolbarPreferencesAtom } from '@/atoms/composer-toolbar-preferences'
import { AttachmentPreviewItem } from './AttachmentPreviewItem'
import { PEN_INK_ENABLED, PenInkLayerSafe } from './PenInkLayer'
import type { RichTextInputHandle } from '@/components/ai-elements/rich-text-input'
import { RichTextInput } from '@/components/ai-elements/rich-text-input'
import { useLoadVoiceDictationSettings } from '@/components/ai-elements/speech-button'
import { voiceDictationEnabledAtom } from '@/atoms/voice-dictation-atoms'
import { ComposerToolbar } from '@/components/ai-elements/composer/ComposerToolbar'
import { ComposerDropHint } from '@/components/ai-elements/composer/ComposerDropHint'
import { AgentComposerToolTrigger } from '@/components/ai-elements/composer/ComposerTool'
import { extractDroppedText, isDropInsideEditor, isSupportedInputDrop, resolveInputDropHint } from '@/lib/input-drop-payload'
import { getActiveAccelerator, getAcceleratorDisplay } from '@/lib/shortcut-registry'
import {
  conversationDraftsAtom,
} from '@/atoms/chat-atoms'
import type { PendingAttachment } from '@/atoms/chat-atoms'
import {
  useConversationModel,
  useConversationThinkingEnabled,
} from '@/hooks/useConversationSettings'
import { cn } from '@/lib/utils'
import { fileToBase64, formatFileNames } from '@/lib/file-utils'
import { MAX_ATTACHMENT_SIZE } from '@profer/shared'
import { sendWithCmdEnterAtom } from '@/atoms/shortcut-atoms'
import { toast } from 'sonner'
import { dedupPendingAgainst, formatDuplicateSummary } from './dedup-helpers'

const sideHtmlDraftsAtom = atom(new Map<string, string>())

interface ChatInputProps {
  sideChat?: boolean
  /** 当前对话 ID */
  conversationId: string
  /** 是否正在流式生成 */
  streaming: boolean
  /** 待发送附件列表 */
  pendingAttachments: PendingAttachment[]
  /** 设置待发送附件 */
  onSetPendingAttachments: React.Dispatch<React.SetStateAction<PendingAttachment[]>>
  /** 发送消息回调 */
  onSend: (content: string) => void
  /** 停止生成回调 */
  onStop: () => void
  /** 清除上下文回调 */
  onClearContext?: () => void
  /** 自定义占位文字 */
  placeholder?: string
  /** 嵌入居中欢迎布局：去掉外层留白，由外层容器控制宽度与间距 */
  flush?: boolean
}

export function ChatInput({ conversationId, streaming, pendingAttachments, onSetPendingAttachments, onSend, onStop, onClearContext, placeholder, flush = false, sideChat = false }: ChatInputProps): React.ReactElement {
  const richTextInputRef = React.useRef<RichTextInputHandle | null>(null)
  const store = useStore()
  const [editorReady, setEditorReady] = React.useState(false)
  const pending = useAtomValue(pendingSideQuotesAtom).get(conversationId)
  const htmlDraft = useAtomValue(sideHtmlDraftsAtom).get(conversationId)
  const saveHtml = React.useCallback((html: string) => {
    store.set(sideHtmlDraftsAtom, previous => {
      const next = new Map(previous)
      if (html) next.set(conversationId, html)
      else next.delete(conversationId)
      return next
    })
  }, [store, conversationId])

  React.useEffect(() => {
    const editor = richTextInputRef.current
    if (!sideChat || !editorReady || !editor || !pending?.length) return
    // 严格模式可能重放 effect；以实时队列为准，失败项留待编辑器恢复。
    const queue = store.get(pendingSideQuotesAtom)
    if (queue.get(conversationId) !== pending) return
    const remaining = pending.filter(quote => !editor.insertQuoteReference(quote))
    if (remaining.length === pending.length) return
    const next = new Map(queue)
    if (remaining.length) next.set(conversationId, remaining)
    else next.delete(conversationId)
    store.set(pendingSideQuotesAtom, next)
  }, [sideChat, editorReady, pending, store, conversationId])

  const sendWithCmdEnter = useAtomValue(sendWithCmdEnterAtom)
  // 从 Map atom 读写草稿
  const draftsMap = useAtomValue(conversationDraftsAtom)
  const setDraftsMap = useSetAtom(conversationDraftsAtom)
  const content = draftsMap.get(conversationId) ?? ''
  const setContent = React.useCallback((value: string) => {
    setDraftsMap((prev) => {
      const map = new Map(prev)
      if (value.trim() === '') {
        map.delete(conversationId)
      } else {
        map.set(conversationId, value)
      }
      return map
    })
  }, [conversationId, setDraftsMap])

  const [selectedModel] = useConversationModel()
  const [thinkingEnabled, setThinkingEnabled] = useConversationThinkingEnabled()
  const setPendingAttachments = onSetPendingAttachments
  const [dragHint, setDragHint] = React.useState<string | null>(null)
  const isDragOver = dragHint !== null
  const stagedAttachmentDataRef = React.useRef(new Map<string, { base64: string; previewUrl?: string }>())

  // 异步准备附件时先暂存资源；只有真正进入 state 的附件才写入全局缓存。
  // 被判重/准备失败的候选会在这里回收，避免 base64 和 blob URL 成为孤儿资源。
  React.useEffect(() => {
    const currentIds = new Set(pendingAttachments.map((attachment) => attachment.id))
    for (const [id, staged] of stagedAttachmentDataRef.current) {
      if (currentIds.has(id)) {
        if (!window.__pendingAttachmentData) window.__pendingAttachmentData = new Map<string, string>()
        window.__pendingAttachmentData.set(id, staged.base64)
        stagedAttachmentDataRef.current.delete(id)
      } else {
        if (staged.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(staged.previewUrl)
        stagedAttachmentDataRef.current.delete(id)
      }
    }
  }, [pendingAttachments])

  React.useEffect(() => () => {
    for (const staged of stagedAttachmentDataRef.current.values()) {
      if (staged.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(staged.previewUrl)
    }
    stagedAttachmentDataRef.current.clear()
  }, [])

  const canSend = (content.trim().length > 0 || pendingAttachments.length > 0) && selectedModel !== null && !streaming

  /**
   * 将文件列表添加为附件（race-free 去重）
   *
   * 设计要点（原 PR #122 review 反馈）：
   * 不能先读 pendingAttachments 闭包快照判重，再异步写——快速重复拖入或两入口
   * 并发时两次调用读到同一旧快照，会重复入 atom。
   *
   * 修法：把判重与写入都放进 setPendingAttachments(prev => ...) 的 prev 回调内，
   * 由 React/Jotai 序列化执行 prev 回调，每次回调拿到的 prev 都是链上最新值，
   * 从根上消除"读陈旧快照"的竞态。判重逻辑复用 dedup-helpers 的纯函数。
   */
  const addFilesAsAttachments = React.useCallback(async (files: File[]): Promise<void> => {
    const oversized: string[] = []
    const okFiles: File[] = []

    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_SIZE) {
        oversized.push(file.name)
      } else {
        okFiles.push(file)
      }
    }

    if (oversized.length > 0) {
      toast.error(`以下文件超过 100MB，Chat 附件暂不支持，已跳过：${formatFileNames(oversized)}`)
    }

    if (okFiles.length === 0) return

    // 并行准备所有 base64 + PendingAttachment（异步仍不可避免，但仅此处有 race）
    // 下面是 catch + map forEach 收集成功的 Attachment，失败的文件静默忽略（沿袭旧行为）
    const prepared = (
      await Promise.all(
        okFiles.map(async (file): Promise<{ name: string; size: number; attachment: PendingAttachment } | null> => {
          try {
            const base64 = await fileToBase64(file)

            // 创建 blob URL 仅用于图片本地预览
            const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined

            const pendingAttachment: PendingAttachment = {
              id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
              filename: file.name,
              mediaType: file.type || 'application/octet-stream',
              localPath: '', // 发送时填充
              size: file.size,
              previewUrl,
            }

            stagedAttachmentDataRef.current.set(pendingAttachment.id, { base64, previewUrl })

            return { name: file.name, size: file.size, attachment: pendingAttachment }
          } catch (error) {
            console.error('[ChatInput] 添加附件失败:', error)
            return null
          }
        })
      )
    ).filter((item): item is { name: string; size: number; attachment: PendingAttachment } => item !== null)

    if (prepared.length === 0) return

    const candidates = prepared.map((p) => ({ fileLike: { name: p.name, size: p.size }, item: p.attachment }))
    // Toast 是事件副作用，不能放进可能被 React 重放的 state updater。
    // 判重写入仍在 updater 内完成；这里的提示基于当前快照，重复候选即使并发时
    // 被 updater 再次过滤，也只会少提示而不会重复入 atom。
    const duplicateSummary = formatDuplicateSummary(dedupPendingAgainst(pendingAttachments, candidates).duplicateNames)
    if (duplicateSummary) toast.info(`已跳过重复文件：${duplicateSummary}`, { id: 'chat-attach-skip-dup' })

    setPendingAttachments((prev) => {
      const result = dedupPendingAgainst(prev, candidates)
      return result.accepted.length > 0 ? [...prev, ...result.accepted] : prev
    })
  }, [pendingAttachments, setPendingAttachments])

  /** 通过 IPC 打开文件选择对话框（race-free 去重） */
  const handleOpenFileDialog = React.useCallback(async (): Promise<void> => {
    try {
      const result = await openComposerFileDialog()
      const largeFiles = result.largeFiles ?? []
      const skippedFiles = result.skippedFiles ?? []
      if (result.files.length === 0 && largeFiles.length === 0 && skippedFiles.length === 0) return

      if (largeFiles.length > 0) {
        toast.error(`以下文件超过 100MB，Chat 附件暂不支持，已跳过：${formatFileNames(largeFiles.map((f) => f.filename))}`)
      }
      if (skippedFiles.length > 0) {
        toast.warning(`以下文件无法读取，已跳过：${formatFileNames(skippedFiles.map((f) => f.filename))}`)
      }

      // 构建候选（包含 oversized 冗余检查，防御 IPC 未来不再预分大文件）
      const oversized: string[] = []
      const candidates: Array<{ name: string; size: number; attachment: PendingAttachment }> = []

      for (const fileInfo of result.files) {
        if (fileInfo.size > MAX_ATTACHMENT_SIZE) {
          oversized.push(fileInfo.filename)
          continue
        }

        const previewUrl = fileInfo.mediaType.startsWith('image/')
          ? `data:${fileInfo.mediaType};base64,${fileInfo.data}`
          : undefined

        const pendingAttachment: PendingAttachment = {
          id: `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          filename: fileInfo.filename,
          mediaType: fileInfo.mediaType,
          localPath: '',
          size: fileInfo.size,
          previewUrl,
        }

        stagedAttachmentDataRef.current.set(pendingAttachment.id, { base64: fileInfo.data })
        candidates.push({ name: fileInfo.filename, size: fileInfo.size, attachment: pendingAttachment })
      }

      if (oversized.length > 0) {
        toast.error(`以下文件超过 100MB，Chat 附件暂不支持，已跳过：${formatFileNames(oversized)}`)
      }

      if (candidates.length === 0) return

      const candidateItems = candidates.map((c) => ({ fileLike: { name: c.name, size: c.size }, item: c.attachment }))
      const duplicateSummary = formatDuplicateSummary(dedupPendingAgainst(pendingAttachments, candidateItems).duplicateNames)
      if (duplicateSummary) toast.info(`已跳过重复文件：${duplicateSummary}`, { id: 'chat-attach-skip-dup' })

      // 原子判重 + 写入：复用同一 dedup helper，与 addFilesAsAttachments 走同一条 race-free 路径
      setPendingAttachments((prev) => {
        const result = dedupPendingAgainst(prev, candidateItems)
        return result.accepted.length > 0 ? [...prev, ...result.accepted] : prev
      })
    } catch (error) {
      console.error('[ChatInput] 文件选择对话框失败:', error)
    }
  }, [pendingAttachments, setPendingAttachments])

  /** 移除待发送附件 */
  const handleRemoveAttachment = React.useCallback((id: string): void => {
    setPendingAttachments((prev) => {
      const attachment = prev.find((a) => a.id === id)
      // 回收 blob URL
      if (attachment?.previewUrl?.startsWith('blob:')) {
        URL.revokeObjectURL(attachment.previewUrl)
      }
      // 清理临时 base64 缓存
      window.__pendingAttachmentData?.delete(id)
      return prev.filter((a) => a.id !== id)
    })
  }, [setPendingAttachments])

  /** 发送消息 */
  const handleSend = React.useCallback((markdown?: string): void => {
    const editor = richTextInputRef.current
    const text = (markdown ?? editor?.getMarkdown() ?? content).trim()
    const quotes = sideChat ? editor?.getQuoteSelections() ?? [] : []
    if (!selectedModel || streaming || (!text && !quotes.length && !pendingAttachments.length)) return
    onSend(buildQuotedSelectionsPrefix(quotes) + text)
    editor?.clear()
  }, [content, sideChat, selectedModel, streaming, pendingAttachments.length, onSend])

  /** 粘贴文件回调 */
  const handlePasteFiles = React.useCallback((files: File[]): void => {
    addFilesAsAttachments(files)
  }, [addFilesAsAttachments])

  /**
   * 手写笔落墨：composer 卡片即起笔点。
   *
   * 没有开关、没有设备扫描——笔一落笔 PenInkLayer 自己判定笔设备，
   * 抬手空闲后调系统手写引擎识别成文字插到光标处；认不出来只提示，不塞图片附件。
   */
  const composerCardRef = React.useRef<HTMLDivElement | null>(null)

  const handleInkText = React.useCallback((text: string): void => {
    if (richTextInputRef.current?.insertText(text)) return
    // 编辑器还没就绪（极少见）：退化成追加到草稿末尾，至少不丢字
    setContent(content.trim().length > 0 ? `${content} ${text}` : text)
  }, [content, setContent])

  // 拖放处理
  const handleDragOver = React.useCallback((e: React.DragEvent): void => {
    if (!isSupportedInputDrop(e.dataTransfer, { allowReferences: false })) {
      e.stopPropagation()
      setDragHint(null)
      return
    }
    e.preventDefault()
    e.stopPropagation()
    setDragHint(resolveInputDropHint(e.dataTransfer, { allowReferences: false }))
  }, [])

  const handleDragLeave = React.useCallback((e: React.DragEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
    setDragHint(null)
  }, [])

  const handleDrop = React.useCallback((e: React.DragEvent): void => {
    e.stopPropagation()
    setDragHint(null)
    if (!isSupportedInputDrop(e.dataTransfer, { allowReferences: false })) return

    const files = Array.from(e.dataTransfer.files)
    if (files.length === 0) {
      if (isDropInsideEditor(e.target)) return
      const droppedText = extractDroppedText(e.dataTransfer)
      if (droppedText) {
        e.preventDefault()
        if (!richTextInputRef.current?.insertText(droppedText)) {
          setContent(content.trim().length > 0 ? `${content} ${droppedText}` : droppedText)
        }
      }
      return
    }

    e.preventDefault()
    addFilesAsAttachments(files)
  }, [addFilesAsAttachments, content, setContent])

  // 监听快捷键系统分发的 clear-context 事件（Cmd+K）
  React.useEffect(() => {
    if (sideChat) return
    const handler = (): void => {
      onClearContext?.()
    }
    window.addEventListener('profer:clear-context', handler)
    return () => window.removeEventListener('profer:clear-context', handler)
  }, [onClearContext, sideChat])

  // 监听快捷键系统分发的 focus-input 事件（Cmd+L）
  React.useEffect(() => {
    if (sideChat) return
    const handler = (): void => {
      // 聚焦 TipTap 编辑器：查找 Chat 输入框内的 ProseMirror 元素
      const proseMirror = document.querySelector('[data-input-mode="chat"] .ProseMirror') as HTMLElement | null
      proseMirror?.focus()
    }
    window.addEventListener('profer:focus-input', handler)
    return () => window.removeEventListener('profer:focus-input', handler)
  }, [sideChat])

  const voiceDictationEnabled = useAtomValue(voiceDictationEnabledAtom)
  const composerToolbarPreferences = useAtomValue(composerToolbarPreferencesAtom)
  useLoadVoiceDictationSettings()
  const toolbarItems = React.useMemo(() => createChatComposerToolbarItems({
    thinkingEnabled,
    sideChat,
    voiceDictationEnabled,
    onToggleThinking: () => setThinkingEnabled(!thinkingEnabled),
    onOpenFileDialog: handleOpenFileDialog,
    onClearContext,
    toolbarPreferences: composerToolbarPreferences,
  }), [composerToolbarPreferences, handleOpenFileDialog, onClearContext, setThinkingEnabled, thinkingEnabled, voiceDictationEnabled, sideChat])


  const trailingNode = streaming ? (
    <AgentComposerToolTrigger
      label="停止生成"
      data-composer-primary-action="true"
      tooltip={`停止生成 (${getAcceleratorDisplay(getActiveAccelerator('stop-generation'))})`}
      state="destructive"
      className="size-[34px] rounded-full bg-foreground text-background shadow-xs hover:bg-destructive hover:text-destructive-foreground active:scale-[0.94]"
      onClick={onStop}
    >
      <Square className="size-[11px] rounded-[2px]" fill="currentColor" strokeWidth={0} />
    </AgentComposerToolTrigger>
  ) : (
    <AgentComposerToolTrigger
      label="发送消息"
      data-composer-primary-action="true"
      tooltip="发送消息"
      state={canSend ? 'active' : 'muted'}
      className={canSend
        ? 'size-[34px] rounded-full bg-primary text-primary-foreground shadow-[0_1px_2px_hsl(var(--primary)/0.28),inset_0_1px_0_rgb(255_255_255/0.16)] hover:bg-primary/90 hover:text-primary-foreground active:scale-[0.94] disabled:cursor-not-allowed'
        : 'size-[34px] rounded-full bg-foreground/[0.08] text-muted-foreground/75 hover:bg-foreground/[0.08] hover:text-muted-foreground/75 disabled:cursor-not-allowed disabled:opacity-80'}
      onClick={() => handleSend()}
      disabled={!canSend}
    >
      <ArrowUp className="size-[17px] stroke-[2.25]" />
    </AgentComposerToolTrigger>
  )

  return (
    <div className={cn(sideChat ? 'px-2 pt-2 pb-[18px]' : flush ? 'w-full' : 'px-2.5 pt-2 pb-2.5 md:px-[18px] md:pt-3 md:pb-[18px]')} data-input-mode="chat">
        {/* 卡片式输入容器 — 大尺寸输入泡取 24px 圆角，外壳保持更硬的 14px，形成内外层级 */}
        <div
          ref={composerCardRef}
          className={cn(
            'agent-input-surface relative rounded-[24px] border border-surface-border transition-[background-color,border-color,box-shadow] duration-200',
            isDragOver && 'agent-input-dragover'
          )}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {dragHint && <ComposerDropHint label={dragHint} />}
          {/* 手写板：卡片内部的一块区域，笔一点输入框就展开 */}
          {PEN_INK_ENABLED ? (
            <PenInkLayerSafe
              containerRef={composerCardRef}
              onText={handleInkText}
            />
          ) : null}

          {/* 附件预览区域 — Cherry Studio: padding 5px 15px, flex-wrap, gap 4px */}
          {pendingAttachments.length > 0 && (
            <div className="flex flex-wrap gap-1 px-[15px] pt-[10px] pb-[15px]">
              {pendingAttachments.map((att) => (
                <AttachmentPreviewItem
                  key={att.id}
                  filename={att.filename}
                  mediaType={att.mediaType}
                  previewUrl={att.previewUrl}
                  onRemove={() => handleRemoveAttachment(att.id)}
                />
              ))}
            </div>
          )}

          {/* TipTap 富文本编辑器 */}
          <RichTextInput
            ref={richTextInputRef}
            value={content}
            onChange={setContent}
            onEditorReady={sideChat ? setEditorReady : undefined}
            htmlValue={sideChat ? htmlDraft : undefined}
            onHtmlChange={sideChat ? saveHtml : undefined}
            onSubmit={handleSend}
            onPasteFiles={handlePasteFiles}
            placeholder={placeholder ?? (sendWithCmdEnter ? '输入消息... (⌘/Ctrl+Enter 发送，Enter 换行)' : '输入消息... (Enter 发送，Shift+Enter 换行)')}
            autoFocusTrigger={conversationId}
            sendWithCmdEnter={sendWithCmdEnter}
          />

          {/* Footer 工具栏 — 容器变窄时尾部按钮自动折叠进「更多」Popover */}
          <ComposerToolbar items={toolbarItems} trailing={trailingNode} />
        </div>

    </div>
  )
}
