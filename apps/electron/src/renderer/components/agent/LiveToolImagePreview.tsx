import * as React from 'react'
import { ImageLightbox } from '@profer/ui/primitives/image-lightbox'
import type { SDKMessage } from '@profer/shared'
import { cn } from '@/lib/utils'
import { collectLiveToolImages, type LiveToolImage } from './live-tool-images'

interface Gallery {
  sessionId: string
  startedAt?: number
  images: LiveToolImage[]
  index: number
}

/** 弹窗归消息列表所有，不随运行行卸载。只在用户打开时保留本轮图片的引用。 */
export function useLiveToolImagePreview(
  sessionId: string,
  startedAt: number | undefined,
  liveMessages: readonly SDKMessage[] | undefined,
  hidden: boolean,
): { entry: React.ReactNode; lightbox: React.ReactNode } {
  const images = React.useMemo(() => !hidden && liveMessages
    ? collectLiveToolImages(liveMessages, startedAt) : [], [hidden, liveMessages, startedAt])
  const [gallery, setGallery] = React.useState<Gallery | null>(null)
  if (gallery) {
    if (hidden || gallery.sessionId !== sessionId || (liveMessages && gallery.startedAt !== startedAt)) {
      setGallery(null)
    } else if (images.length > gallery.images.length) {
      // 新图加入可翻页范围，但不抢走正在看的那一张。
      setGallery({ ...gallery, images })
    }
  }

  const latest = images.at(-1)
  const previous = images.at(-2)
  const label = `查看模型已读图片（${images.length} 张）`
  const thumb = 'h-11 w-16 rounded-lg object-cover bg-muted ring-1 ring-border shadow-sm'
  const entry = latest && (
    <button
      type="button"
      className={cn(
        'agent-image-stack relative ml-auto mr-2.5 h-11 w-16 shrink-0 rounded-lg transition-shadow hover:shadow-md',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        previous && 'mt-1.5 mr-4',
      )}
      aria-label={label}
      title={label}
      aria-haspopup="dialog"
      onClick={() => setGallery({ sessionId, startedAt, images, index: images.length - 1 })}
    >
      {previous && <img alt="" draggable={false} src={previous.src} className={cn(thumb, 'absolute -top-1.5 left-1.5 opacity-75')} />}
      <img alt="" draggable={false} src={latest.src} className={cn(thumb, 'relative')} />
      <span className="absolute bottom-1 right-1 rounded-md bg-black/60 px-1.5 text-[10px] font-medium leading-4 tabular-nums text-white backdrop-blur-sm">
        {images.length} 张
      </span>
    </button>
  )
  const lightbox = gallery && (
    <ImageLightbox
      open
      src={gallery.images[gallery.index]!.src}
      alt={`模型已读图片 ${gallery.index + 1}`}
      onOpenChange={(open) => { if (!open) setGallery(null) }}
      page={{
        index: gallery.index,
        total: gallery.images.length,
        onChange: (index) => setGallery({ ...gallery, index }),
      }}
    />
  )
  return { entry, lightbox }
}
