/**
 * 输入框旁的列宽拖动手柄
 *
 * 左右各一个，仅在输入区悬停 / 获得焦点时显示。拖动以内容列中心为基准对称
 * 伸缩，被拖的一边始终跟手；双击复位默认宽度。列宽随输入框、消息、代码块共用，
 * 写入 settings.json（chatContentWidth），重启后保持。
 */
import * as React from 'react'
import { useAtom } from 'jotai'
import { cn } from '@/lib/utils'
import { chatContentWidthAtom, updateChatContentWidth } from '@/atoms/ui-preferences'
import {
  DEFAULT_CHAT_CONTENT_WIDTH,
  MAX_CHAT_CONTENT_WIDTH,
  MIN_CHAT_CONTENT_WIDTH,
} from '@/types/settings'

interface ComposerWidthGripProps {
  /** 手柄所在边：拖右侧改右边缘，拖左侧改左边缘（两个方向都是向外变宽） */
  side: 'left' | 'right'
}

function clampWidth(value: number): number {
  return Math.min(Math.max(Math.round(value), MIN_CHAT_CONTENT_WIDTH), MAX_CHAT_CONTENT_WIDTH)
}

export function ComposerWidthGrip({ side }: ComposerWidthGripProps): React.ReactElement {
  const [width, setWidth] = useAtom(chatContentWidthAtom)
  const widthRef = React.useRef(width)
  widthRef.current = width
  const [dragging, setDragging] = React.useState(false)
  const gripRef = React.useRef<HTMLDivElement>(null)

  /** 由指针位置反推目标列宽：列居中，宽度 = 指针到列中心距离的 2 倍 */
  const widthFromPointer = (clientX: number): number | null => {
    const column = gripRef.current?.parentElement
    if (!column) return null
    const rect = column.getBoundingClientRect()
    const centerX = rect.left + rect.width / 2
    return clampWidth(side === 'right' ? (clientX - centerX) * 2 : (centerX - clientX) * 2)
  }

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    // 阻止拖拽顺带选中正文；手动聚焦让键盘调节在点击后可用
    event.preventDefault()
    event.currentTarget.focus()
    event.currentTarget.setPointerCapture(event.pointerId)
    setDragging(true)
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!dragging) return
    const next = widthFromPointer(event.clientX)
    if (next !== null) setWidth(next)
  }

  const finishDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!dragging) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    setDragging(false)
    void updateChatContentWidth(widthRef.current)
  }

  const resetWidth = (): void => {
    setWidth(DEFAULT_CHAT_CONTENT_WIDTH)
    void updateChatContentWidth(DEFAULT_CHAT_CONTENT_WIDTH)
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    // 按边语义调整：右边缘按 → 变宽，左边缘按 ← 变宽
    const widen = side === 'right' ? event.key === 'ArrowRight' : event.key === 'ArrowLeft'
    const next = clampWidth(widthRef.current + (widen ? 24 : -24))
    setWidth(next)
    void updateChatContentWidth(next)
  }

  return (
    <div
      ref={gripRef}
      role="separator"
      aria-orientation="vertical"
      aria-label="拖动调整对话内容宽度，双击复位"
      aria-valuenow={width}
      aria-valuemin={MIN_CHAT_CONTENT_WIDTH}
      aria-valuemax={MAX_CHAT_CONTENT_WIDTH}
      title="拖动调整对话宽度，双击复位"
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onDoubleClick={resetWidth}
      onKeyDown={handleKeyDown}
      className={cn(
        'group/grip absolute top-1/2 z-20 flex h-9 w-3 -translate-y-1/2 cursor-col-resize touch-none select-none items-center justify-center opacity-0 outline-none transition-opacity duration-150',
        'hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-primary',
        dragging && 'opacity-100',
        side === 'right' ? 'right-1 md:right-3' : 'left-1 md:left-3'
      )}
    >
      {/* 视觉只占 3px：贴在输入卡片边缘，悬停才出现，不抢正文注意力 */}
      <div
        aria-hidden="true"
        className={cn(
          'h-8 w-[3px] rounded-full transition-colors duration-150',
          dragging ? 'bg-primary' : 'bg-border group-hover/grip:bg-primary/60'
        )}
      />
      {dragging && (
        <div
          className={cn(
            'absolute bottom-full mb-1 rounded-md border border-border bg-popover px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground shadow-sm',
            side === 'right' ? 'right-0' : 'left-0'
          )}
        >
          {width}px
        </div>
      )}
    </div>
  )
}