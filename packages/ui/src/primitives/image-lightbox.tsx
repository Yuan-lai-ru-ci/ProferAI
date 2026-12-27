/**
 * ImageLightbox - 图片预览弹窗
 *
 * 类似 macOS Quick Look 的全屏图片预览效果：
 * - 点击图片打开，点击遮罩层或按 Esc 关闭
 * - 深色半透明背景 + 居中大图
 * - 支持下载按钮
 */

import * as React from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { ChevronLeft, ChevronRight, Copy, Download, X } from 'lucide-react'
import { cn } from '../lib/cn'
import { useSmoothZoom } from '../hooks/use-smooth-zoom'

/** 多图翻页：仅在传入时渲染左右按钮、方向键与页码；单图用法完全不变。 */
interface ImageLightboxPage {
  /** 当前索引（0 起） */
  index: number
  /** 总张数（>= 2 时生效） */
  total: number
  onChange: (index: number) => void
}

interface ImageLightboxProps {
  /** 图片 src（data URL 或普通 URL） */
  src: string | null
  /** 图片 alt / 文件名 */
  alt?: string
  /** 是否打开 */
  open: boolean
  /** 关闭回调 */
  onOpenChange: (open: boolean) => void
  /** 下载回调（可选） */
  onSave?: () => void
  /** 复制到剪贴板回调（可选） */
  onCopy?: () => void
  /** 多图翻页（可选） */
  page?: ImageLightboxPage
}

export function ImageLightbox({
  src,
  alt,
  open,
  onOpenChange,
  onSave,
  onCopy,
  page,
}: ImageLightboxProps): React.ReactElement | null {
  // rAF 平滑缩放 + 指针锚点（translate+scale 模型，origin 固定 0 0）+ 拖拽平移
  const { zoom, pan, bindRef, reset, onPanMouseDown } = useSmoothZoom({ minZoom: 0.5, maxZoom: 5 })

  React.useEffect(() => {
    reset(1)
  }, [open, src, reset])

  const paging = page && page.total > 1 ? page : undefined
  function move(offset: number): void {
    if (!paging) return
    const index = paging.index + offset
    if (index >= 0 && index < paging.total) paging.onChange(index)
  }

  if (!src) return null

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        {/* 遮罩层 — 点击关闭。图片预览语义不同于普通弹窗：背景需要"消失"让图片成为焦点，
         * 所以 80% 深 + md blur，对比 Dialog 的 40% sm blur 更强烈。
         */}
        <DialogPrimitive.Overlay
          className={cn(
            'fixed inset-0 z-[200] bg-black/80 backdrop-blur-md titlebar-no-drag',
            'data-[state=open]:animate-in data-[state=closed]:animate-out',
            'data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0'
          )}
        />
        {/* 内容层 */}
        <DialogPrimitive.Content
          data-browser-blocking
          onKeyDown={(event) => {
            if (!paging || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
            event.stopPropagation()
            event.preventDefault()
            move(event.key === 'ArrowLeft' ? -1 : 1)
          }}
          className={cn(
            'fixed inset-0 z-[200] flex items-center justify-center titlebar-no-drag',
            'data-[state=open]:animate-in data-[state=closed]:animate-out',
            'data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
            'data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',
            'duration-200'
          )}
          /* 点击背景区域（非图片）关闭 */
          onClick={(e) => {
            if (e.target === e.currentTarget) onOpenChange(false)
          }}
        >
          {/* 隐藏的标题（无障碍） */}
          <DialogPrimitive.Title className="sr-only">
            {alt || '图片预览'}
          </DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">
            预览图片：{alt || '图片'}
          </DialogPrimitive.Description>

          {/* 大图：指针位于图片上时，滚轮缩放，不影响弹窗空白区域。 */}
          <img
            // 切换图片时重新绑定缩放 hook，新图从 1x/无平移开始
            key={src}
            src={src}
            alt={alt}
            className="max-w-[90vw] max-h-[90vh] rounded-lg object-contain shadow-2xl select-none cursor-grab"
            ref={bindRef}
            style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`, transformOrigin: '0 0' }}
            onMouseDown={onPanMouseDown}
            draggable={false}
            title="滚动滚轮缩放，拖拽平移"
          />

          {paging && (
            <>
              {([-1, 1] as const).map((offset) => {
                const prev = offset === -1
                const Icon = prev ? ChevronLeft : ChevronRight
                return (
                  <button
                    key={offset}
                    type="button"
                    aria-label={prev ? '上一张' : '下一张'}
                    aria-disabled={prev ? paging.index === 0 : paging.index === paging.total - 1}
                    onClick={() => move(offset)}
                    className={cn(
                      'absolute top-1/2 -translate-y-1/2 rounded-full bg-black/50 p-2.5 text-white/80 backdrop-blur-sm',
                      'transition-colors hover:bg-black/70 hover:text-white focus-visible:ring-2 focus-visible:ring-white/70',
                      'aria-disabled:cursor-default aria-disabled:opacity-30',
                      prev ? 'left-4' : 'right-4',
                    )}
                  >
                    <Icon className="size-5" />
                  </button>
                )
              })}
              <div aria-live="polite" className="absolute bottom-6 rounded-full bg-black/50 px-3 py-1 text-xs tabular-nums text-white backdrop-blur-sm">
                {paging.index + 1} / {paging.total}
              </div>
            </>
          )}

          {/* 右上角关闭按钮 */}
          <DialogPrimitive.Close
            aria-label="关闭预览"
            className={cn(
              'absolute top-4 right-4 p-2 rounded-full',
              'bg-black/50 text-white/80 backdrop-blur-sm',
              'hover:bg-black/70 hover:text-white transition-colors',
              'focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70'
            )}
          >
            <X className="size-5" />
          </DialogPrimitive.Close>

          {/* 底部操作按钮（可选）：复制在左、保存在右 */}
          {onCopy && (
            <button
              type="button"
              onClick={onCopy}
              className={cn(
                'absolute bottom-6 p-2.5 rounded-full',
                'bg-black/50 text-white/80 backdrop-blur-sm',
                'hover:bg-black/70 hover:text-white transition-colors',
                'focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70',
                onSave ? 'right-[4.5rem]' : 'right-6'
              )}
              title="复制图片"
            >
              <Copy className="size-5" />
            </button>
          )}

          {/* 底部下载按钮（可选） */}
          {onSave && (
            <button
              type="button"
              onClick={onSave}
              className={cn(
                'absolute bottom-6 right-6 p-2.5 rounded-full',
                'bg-black/50 text-white/80 backdrop-blur-sm',
                'hover:bg-black/70 hover:text-white transition-colors'
              )}
              title="保存图片"
            >
              <Download className="size-5" />
            </button>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
