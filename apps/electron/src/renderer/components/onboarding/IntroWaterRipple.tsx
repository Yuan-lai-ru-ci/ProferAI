import * as React from 'react'
import { useAtomValue } from 'jotai'
import { resolvedThemeAtom } from '@/atoms/theme'
import lightVideo from '../../../../resources/splash/light.webm'
import darkVideo from '../../../../resources/splash/dark.webm'
import lightPoster from '../../../../resources/splash/light.png'
import darkPoster from '../../../../resources/splash/dark.png'

/** 首次启动已有原生字标窗，只接它的展开；设置重播才在窗口内播放同一张卡。 */
export function WelcomeHandoff({ replay, ready, children }: {
  replay: boolean
  ready: boolean
  children: React.ReactNode
}): React.ReactElement {
  const dark = useAtomValue(resolvedThemeAtom) === 'dark'
  const [reduce] = React.useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  const [leaving, setLeaving] = React.useState(!replay || reduce)
  const [finished, setFinished] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  const screenRef = React.useRef<HTMLDivElement>(null)
  const cardRef = React.useRef<HTMLSpanElement>(null)
  const color = dark ? '#141416' : '#faf9f6'
  const poster = dark ? darkPoster : lightPoster
  const skip = (): void => setLeaving(true)

  React.useEffect(() => {
    if (leaving) return
    // 解码失败、暂停或系统阻止自动播放时也不能困在开屏卡上。
    const fallback = window.setTimeout(skip, 3300)
    return () => window.clearTimeout(fallback)
  }, [leaving])

  React.useLayoutEffect(() => {
    const page = screenRef.current!
    page.inert = !finished
    if (finished || !ready || !leaving) return
    if (reduce) {
      setFinished(true)
      return
    }
    // 只裁切首屏，不缩放内部文字和 WebGL 画布，避免切换时重新排版。
    const reveal = page.animate([
      { clipPath: 'inset(37.5% 37.5% round 16px)', opacity: replay ? 0 : 1 },
      { clipPath: 'inset(0% 0% round 0px)', opacity: 1 },
    ], { duration: 540, easing: 'cubic-bezier(.22,.75,.2,1)', fill: 'both' })
    const fade = cardRef.current?.animate([
      { opacity: 1, transform: 'scale(1)' },
      { opacity: 0, transform: 'scale(1.1)' },
    ], { duration: 230, easing: 'ease-out', fill: 'both' })
    // 背景先铺开，再引入标题，避免裁切的半个标题和开屏字标叠在一起。
    const content = Array.from(page.querySelectorAll('.rf-welcome > .topbar, .rf-welcome > .body'), element =>
      element.animate([{ opacity: 0 }, { opacity: 1 }], {
        delay: 240, duration: 300, easing: 'ease-out', fill: 'both',
      }))
    reveal.onfinish = () => setFinished(true)
    return () => {
      reveal.cancel()
      fade?.cancel()
      content.forEach(animation => animation.cancel())
    }
  }, [ready, leaving, finished, reduce, replay])

  return (
    <div className="relative h-screen" style={{ background: color }}>
      <div ref={screenRef} className="h-full" style={{ opacity: finished ? 1 : 0 }}>{children}</div>
      {replay && !reduce && !finished && (
        <button type="button" autoFocus aria-label="跳过 Profer 开屏动画" data-profer-intro-overlay=""
          className="titlebar-no-drag absolute inset-0 z-[10000] grid w-full cursor-pointer place-items-center"
          onClick={skip} onKeyDown={event => { if (event.key === 'Escape') skip() }}>
          <span ref={cardRef} className="h-[25vh] w-[25vw] overflow-clip rounded-2xl shadow-2xl ring-1 ring-black/5 dark:ring-white/10" style={{ background: color }}>
            {failed ? <img src={poster} alt="" className="size-full object-contain" /> : (
              <video className="size-full object-contain" src={dark ? darkVideo : lightVideo}
                poster={poster} autoPlay muted playsInline onEnded={skip} onError={() => { setFailed(true); skip() }} />
            )}
          </span>
        </button>
      )}
    </div>
  )
}
