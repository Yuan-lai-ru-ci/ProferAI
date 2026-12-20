/**
 * PenInkLayer — 输入框内嵌的手写板
 *
 * 设计要点：
 * - 手写板是 composer 卡片内部的一块区域：同一个圆角、同一条边框、一条分隔线，
 *   卡片自然长高，工具栏留在底部——读起来是一个整体，不是两个窗口
 * - 事件只挂在「卡片」和「手写板」两个元素上，**不碰 window**：
 *   任何全局 pointer 监听 + preventDefault 都可能吞掉应用其它区域的点击
 * - 笔点输入框只负责把板子叫出来，这一下不计入书写（编辑器照常获得焦点）
 * - 抬手空闲后识别成文字插到光标处；认不出只提示，绝不往输入框塞图片附件
 * - 零轮询：笔的存在完全由 Pointer Events 表达
 *
 * 关于 pointerType：Wacom 在 macOS 上常把笔报成 'mouse'，但压力不是鼠标恒定的 0.5，
 * 所以判定是「pen 类型」或「mouse 类型且压力偏离 0.5」。
 */

import * as React from 'react'
import { Pencil, X } from 'lucide-react'
import { toast } from 'sonner'
import {
  buildStrokePath,
  INK_BASE_SIZE,
  strokesToPngDataUrl,
  type InkPoint,
  type InkStroke,
} from '@/lib/pen-ink'
import { isPenLikePointer } from '@/lib/pen-device'

/** 手写板高度 */
const PAD_HEIGHT = 190
/** 空置多久自动收起 */
const PAD_IDLE_CLOSE_MS = 8000
/** 小于这个位移视为点击，不落墨 */
const TAP_SLOP = 4
/** 低于这个位移不采样 */
const MIN_SEGMENT = 0.7
/** 抬手后多久自动识别 */
const DEFAULT_COMMIT_DELAY_MS = 650
/** 橡皮擦半径（CSS px） */
const ERASER_RADIUS = 14
/** 笔点这些元素时当点击处理，不落墨 */
const INTERACTIVE_SELECTOR = 'button, a, input, textarea, select, [role="button"], [contenteditable="false"]'

/** 总开关：出问题时可一键关掉，不影响输入框 */
export const PEN_INK_ENABLED = true

/** 笔点在这些元素上时当点击处理，不落墨 */
function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(INTERACTIVE_SELECTOR) !== null
}

export interface PenInkLayerProps {
  /** composer 卡片：量宽度 + 判定「笔点在输入框上」 */
  containerRef: React.RefObject<HTMLElement | null>
  /** 识别成功：把文本插回输入框 */
  onText: (text: string) => void
  /** 抬手后等待多久自动提交 */
  commitDelayMs?: number
}

export function PenInkLayer({
  containerRef,
  onText,
  commitDelayMs = DEFAULT_COMMIT_DELAY_MS,
}: PenInkLayerProps): React.ReactElement {
  const padRef = React.useRef<HTMLDivElement | null>(null)
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null)
  const strokesRef = React.useRef<InkStroke[]>([])
  const currentRef = React.useRef<InkStroke | null>(null)
  const pendingRef = React.useRef<{ point: InkPoint; pointerId: number } | null>(null)
  const activeRef = React.useRef(false)
  const commitTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const idleTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const recognizingRef = React.useRef(false)
  /** 笔杆键（橡皮擦）按住中 */
  const erasingRef = React.useRef(false)
  const lastErasePointRef = React.useRef<InkPoint | null>(null)
  const dprRef = React.useRef(1)
  const colorRef = React.useRef('#111827')
  /** 已落定笔画的离屏画布：每帧只贴图 + 画当前一笔，不再重算所有笔画 */
  const committedCanvasRef = React.useRef<HTMLCanvasElement | null>(null)
  /** 本次书写期间缓存的画布位置，避免每个采样点都触发布局读取 */
  const canvasRectRef = React.useRef<{ left: number; top: number } | null>(null)
  const rafRef = React.useRef<number | null>(null)
  /** 笔按下后还没抬手：抬手且没有拖动才展开手写板 */
  const penDownRef = React.useRef<{ pointerId: number; x: number; y: number } | null>(null)
  const openTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 识别期间又有新笔画落定：识别结束后补一轮提交 */
  const inFlightBatchRef = React.useRef<InkStroke[]>([])
  /** 手写板会话代号：收起/重开后在途识别结果不再插字 */
  const sessionRef = React.useRef(0)
  const [padVisible, setPadVisible] = React.useState(false)
  const [recognizing, setRecognizing] = React.useState(false)

  const onTextRef = React.useRef(onText)
  onTextRef.current = onText

  const setActive = React.useCallback((next: boolean) => {
    if (activeRef.current === next) return
    activeRef.current = next
    setPadVisible(next)
  }, [])

  const redraw = React.useCallback(() => {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return

    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    const committed = committedCanvasRef.current
    if (committed && committed.width > 0 && committed.height > 0) {
      ctx.drawImage(committed, 0, 0)
    }
    const current = currentRef.current
    if (current) {
      const dpr = dprRef.current
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.fillStyle = colorRef.current
      ctx.fill(buildStrokePath(current.points, current.size))
    }
  }, [])

  /** 笔迹采样很密，合到一帧里只重画一次 */
  const scheduleRedraw = React.useCallback(() => {
    if (rafRef.current !== null) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null
      redraw()
    })
  }, [redraw])

  const ensureCommittedCanvas = React.useCallback((width: number, height: number): void => {
    let off = committedCanvasRef.current
    if (!off) {
      off = document.createElement('canvas')
      committedCanvasRef.current = off
    }
    if (off.width !== width) off.width = width
    if (off.height !== height) off.height = height
  }, [])

  /** 把一笔完整笔画画到离屏画布上（只算一次平滑） */
  const paintCommittedStroke = React.useCallback((stroke: InkStroke): void => {
    const off = committedCanvasRef.current
    const ctx = off?.getContext('2d')
    if (!off || !ctx) return
    const dpr = dprRef.current
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = colorRef.current
    ctx.fill(buildStrokePath(stroke.points, stroke.size))
  }, [])

  /** 擦除/尺寸变化后重建离屏画布，再同步到可见画布 */
  const rebuildCommitted = React.useCallback(() => {
    const canvas = canvasRef.current
    const off = committedCanvasRef.current
    if (!canvas || !off) {
      redraw()
      return
    }
    const ctx = off.getContext('2d')
    if (!ctx) return
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, off.width, off.height)
    const dpr = dprRef.current
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = colorRef.current
    for (const stroke of strokesRef.current) {
      ctx.fill(buildStrokePath(stroke.points, stroke.size))
    }
    redraw()
  }, [redraw])

  /**
   * 画布尺寸只从「卡片宽度 + 固定板高」算，并写死 CSS 宽高。
   *
   * 不能读 canvas 自己的 rect：canvas 是 replaced element，width:auto 时按 width 属性
   * 当固有尺寸，偏移约束不住，会「属性 ← rect ← 属性」自激翻倍，最后分配不出内存、
   * 渲染成一块白色区域。
   */
  const resizeCanvas = React.useCallback(() => {
    const canvas = canvasRef.current
    const container = containerRef.current
    if (!canvas || !container) return

    const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 2))
    dprRef.current = dpr
    const cssWidth = Math.max(1, Math.round(container.getBoundingClientRect().width))
    const cssHeight = PAD_HEIGHT

    canvas.style.width = `${cssWidth}px`
    canvas.style.height = `${cssHeight}px`

    const width = Math.round(cssWidth * dpr)
    const height = Math.round(cssHeight * dpr)
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    colorRef.current = getComputedStyle(canvas).color || '#111827'
    ensureCommittedCanvas(width, height)
    canvasRectRef.current = null
    rebuildCommitted()
  }, [containerRef, ensureCommittedCanvas, rebuildCommitted])

  const clearCommitTimer = React.useCallback(() => {
    if (commitTimerRef.current !== null) {
      clearTimeout(commitTimerRef.current)
      commitTimerRef.current = null
    }
  }, [])

  const clearIdleTimer = React.useCallback(() => {
    if (idleTimerRef.current !== null) {
      clearTimeout(idleTimerRef.current)
      idleTimerRef.current = null
    }
  }, [])

  /** 手动收起：丢弃当前墨迹（卡住时用笔直接点 × 退出） */
  const closePad = React.useCallback(() => {
    clearCommitTimer()
    clearIdleTimer()
    sessionRef.current += 1
    strokesRef.current = []
    currentRef.current = null
    pendingRef.current = null
    penDownRef.current = null
    rebuildCommitted()
    setActive(false)
  }, [clearCommitTimer, clearIdleTimer, rebuildCommitted, setActive])

  const schedulePadIdleRef = React.useRef<() => void>(() => {})
  const scheduleCommitRef = React.useRef<() => void>(() => {})
  const commitRef = React.useRef<() => void>(() => {})

  /**
   * 空置收起：没有残留墨迹时 8s 收；有残留（识别失败）再多等一轮后强制收起，
   * 避免手写板永远挂在输入框上方。
   */
  const schedulePadIdle = React.useCallback(() => {
    clearIdleTimer()
    const wait = strokesRef.current.length === 0 ? PAD_IDLE_CLOSE_MS : PAD_IDLE_CLOSE_MS * 2
    idleTimerRef.current = setTimeout(() => {
      idleTimerRef.current = null
      if (currentRef.current || recognizingRef.current) {
        schedulePadIdleRef.current()
        return
      }
      strokesRef.current = []
      sessionRef.current += 1
      rebuildCommitted()
      setActive(false)
    }, wait)
  }, [clearIdleTimer, rebuildCommitted, setActive])

  schedulePadIdleRef.current = schedulePadIdle

  const scheduleCommit = React.useCallback(() => {
    clearCommitTimer()
    commitTimerRef.current = setTimeout(() => {
      commitTimerRef.current = null
      commitRef.current()
    }, commitDelayMs)
  }, [clearCommitTimer, commitDelayMs])

  scheduleCommitRef.current = scheduleCommit

  const commit = React.useCallback(() => {
    clearCommitTimer()

    // 还在写、刚落笔、或正在擦：等这一轮结束再提交，别把正在处理的墨迹清掉
    if (currentRef.current || pendingRef.current || erasingRef.current) {
      scheduleCommitRef.current()
      return
    }

    // 识别期间又落笔：等这一批结束再补一轮提交，避免把新笔画一起清掉
    if (recognizingRef.current) return

    const batch = strokesRef.current.slice()
    if (batch.length === 0) return

    // 首选在线笔迹识别：只传点列，不再每次把墨迹导成图片；旧系统才在回退时补图
    const strokes = batch.map((stroke) =>
      stroke.points.map((point) => [Math.round(point.x * 10) / 10, Math.round(point.y * 10) / 10]),
    )
    const recognize = window.electronAPI?.recognizeHandwriting
    if (typeof recognize !== 'function') {
      toast.warning('手写识别不可用')
      return
    }

    recognizingRef.current = true
    inFlightBatchRef.current = batch
    const session = sessionRef.current
    setRecognizing(true)
    void recognize({ strokes })
      .then((result) => {
        if (result?.error === 'ink-unavailable') {
          const image = strokesToPngDataUrl(batch, { scale: 3, padding: 24, weight: 1.6 })
          return image ? recognize({ image }) : result
        }
        return result
      })
      .then((result) => {
        if (sessionRef.current !== session) return
        const text = result?.text?.trim() ?? ''
        if (text.length > 0) {
          // 只摘掉这一批，识别期间新写的笔画保留
          strokesRef.current = strokesRef.current.filter((stroke) => !batch.includes(stroke))
          rebuildCommitted()
          onTextRef.current(text)
          return
        }
        // 只回文字，不回图片；认不出就保留墨迹，让用户接着写
        if (result?.error === 'unsupported-platform') {
          toast.warning('当前系统暂不支持手写识别')
          return
        }
        if (result?.error === 'helper-missing') {
          toast.error('手写识别组件缺失，请重新安装应用')
          return
        }
        toast.warning('没认出文字，可以接着写')
      })
      .catch((error: unknown) => {
        console.error('[PenInkLayer] 手写识别失败:', error)
        toast.error('手写识别失败')
      })
      .finally(() => {
        recognizingRef.current = false
        const inFlight = inFlightBatchRef.current
        inFlightBatchRef.current = []
        setRecognizing(false)
        if (sessionRef.current !== session) {
          // 旧会话的识别结束了；新会话如果已经写了墨迹，补一轮提交
          if (strokesRef.current.length > 0) scheduleCommitRef.current()
          return
        }
        schedulePadIdle()
        // 识别期间又有新笔画落定：补一轮提交，避免墨迹永远不被识别；
        // 识别失败的那一批不自动重试，留给用户接着写或手动收起。
        if (strokesRef.current.some((stroke) => !inFlight.includes(stroke))) {
          scheduleCommitRef.current()
        }
      })
  }, [clearCommitTimer, rebuildCommitted, schedulePadIdle])

  commitRef.current = commit

  // 画布尺寸跟着卡片宽度走
  React.useEffect(() => {
    const container = containerRef.current
    if (!container) return
    resizeCanvas()
    const observer = new ResizeObserver(() => resizeCanvas())
    observer.observe(container)
    return () => observer.disconnect()
  }, [containerRef, resizeCanvas])

  /**
   * 打开手写板：只监听 composer 卡片本身（元素级）。
   * 不用 window 监听、不 preventDefault —— 编辑器照常拿到点击和光标。
   *
   * 在 pointerup 且没有拖动时、等 click 与光标落定后再展开：
   * pointerdown 就展开会把编辑器顶下去，这一下点不中光标，识别结果就插到旧位置。
   */
  React.useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const handleOpenDown = (event: PointerEvent): void => {
      // 任何新的 pointerdown 都清掉上一次残留的笔按下记录，避免鼠标抬起时误触展开
      penDownRef.current = null
      if (!event.isPrimary || !isPenLikePointer(event)) return
      if (isInteractiveTarget(event.target)) return
      if (activeRef.current) return
      penDownRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
    }

    const handleOpenUp = (event: PointerEvent): void => {
      const down = penDownRef.current
      if (!down || down.pointerId !== event.pointerId) return
      penDownRef.current = null
      // 拖动是选字/拖拽，不是点按，不展开手写板
      if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > TAP_SLOP) return
      if (activeRef.current) return
      if (openTimerRef.current !== null) clearTimeout(openTimerRef.current)
      openTimerRef.current = setTimeout(() => {
        openTimerRef.current = null
        if (activeRef.current) return
        setActive(true)
        schedulePadIdle()
      }, 0)
    }

    const handleOpenCancel = (): void => {
      penDownRef.current = null
    }

    container.addEventListener('pointerdown', handleOpenDown)
    container.addEventListener('pointerup', handleOpenUp)
    container.addEventListener('pointercancel', handleOpenCancel)
    return () => {
      container.removeEventListener('pointerdown', handleOpenDown)
      container.removeEventListener('pointerup', handleOpenUp)
      container.removeEventListener('pointercancel', handleOpenCancel)
    }
  }, [containerRef, schedulePadIdle, setActive])

  React.useEffect(() => () => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    if (openTimerRef.current !== null) clearTimeout(openTimerRef.current)
    clearCommitTimer()
    clearIdleTimer()
  }, [clearCommitTimer, clearIdleTimer])

  const pointFromEvent = React.useCallback((event: PointerEvent): InkPoint => {
    const canvas = canvasRef.current
    if (!canvas) return { x: 0, y: 0, pressure: 0 }
    const rect = canvasRectRef.current ?? canvas.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top, pressure: event.pressure ?? 0 }
  }, [])

  /** 擦掉落在半径内的笔画；返回是否有笔画被擦掉 */
  const eraseAt = React.useCallback((point: InkPoint): boolean => {
    const before = strokesRef.current.length
    strokesRef.current = strokesRef.current.filter(
      (stroke) => !stroke.points.some((p) => Math.hypot(p.x - point.x, p.y - point.y) <= ERASER_RADIUS),
    )
    return strokesRef.current.length !== before
  }, [])

  const handlePadPointerDown = React.useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    const native = event.nativeEvent
    // 关闭按钮等交互元素：放行，不拦事件（笔点上去就是一次普通点击）
    const target = native.target
    if (target instanceof Element && target.closest('button')) return
    if (!native.isPrimary) return

    // 笔杆键 = 橡皮擦（Wacom 默认映射为右键；带橡皮擦笔尖的上报 button 5）
    const isEraser = native.button === 5 || native.button === 2 || (native.buttons & 32) !== 0
    if (isEraser) {
      event.preventDefault()
      event.stopPropagation()
      erasingRef.current = true
      canvasRectRef.current = canvasRef.current?.getBoundingClientRect() ?? null
      const point = pointFromEvent(native)
      lastErasePointRef.current = point
      if (eraseAt(point)) rebuildCommitted()
      try {
        event.currentTarget.setPointerCapture(native.pointerId)
      } catch {
        // 忽略
      }
      clearCommitTimer()
      clearIdleTimer()
      return
    }

    if (!isPenLikePointer(native)) return
    // 只吃掉手写板内部的默认行为，不影响应用其它区域
    event.preventDefault()
    event.stopPropagation()
    canvasRectRef.current = canvasRef.current?.getBoundingClientRect() ?? null
    try {
      event.currentTarget.setPointerCapture(native.pointerId)
    } catch {
      // 捕获失败不影响绘制
    }
    clearCommitTimer()
    clearIdleTimer()
    pendingRef.current = { point: pointFromEvent(native), pointerId: native.pointerId }
  }, [clearCommitTimer, clearIdleTimer, pointFromEvent, rebuildCommitted])

  const handlePadPointerMove = React.useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    const native = event.nativeEvent

    if (erasingRef.current) {
      event.preventDefault()
      const point = pointFromEvent(native)
      const last = lastErasePointRef.current
      let changed = false
      // 快速划动时补采样，避免漏擦
      if (last) {
        const distance = Math.hypot(point.x - last.x, point.y - last.y)
        const steps = Math.max(1, Math.floor(distance / (ERASER_RADIUS / 2)))
        for (let i = 1; i <= steps; i++) {
          changed = eraseAt({ x: last.x + ((point.x - last.x) * i) / steps, y: last.y + ((point.y - last.y) * i) / steps, pressure: 0 }) || changed
        }
      }
      changed = eraseAt(point) || changed
      lastErasePointRef.current = point
      if (changed) rebuildCommitted()
      return
    }
    const pending = pendingRef.current
    if (pending && !currentRef.current) {
      const point = pointFromEvent(native)
      if (Math.hypot(point.x - pending.point.x, point.y - pending.point.y) < TAP_SLOP) return
      currentRef.current = { points: [pending.point, point], size: INK_BASE_SIZE }
      pendingRef.current = null
      redraw()
      return
    }

    const current = currentRef.current
    if (!current) return
    event.preventDefault()

    const samples = typeof native.getCoalescedEvents === 'function' ? native.getCoalescedEvents() : [native]
    for (const sample of samples.length > 0 ? samples : [native]) {
      const point = pointFromEvent(sample)
      const last = current.points[current.points.length - 1]
      if (!last) break
      if (Math.hypot(point.x - last.x, point.y - last.y) < MIN_SEGMENT) continue
      current.points.push(point)
    }
    scheduleRedraw()
  }, [eraseAt, pointFromEvent, rebuildCommitted, redraw, scheduleRedraw])

  const finishStroke = React.useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    const native = event.nativeEvent

    if (erasingRef.current) {
      erasingRef.current = false
      lastErasePointRef.current = null
      canvasRectRef.current = null
      try {
        if (event.currentTarget.hasPointerCapture(native.pointerId)) {
          event.currentTarget.releasePointerCapture(native.pointerId)
        }
      } catch {
        // 忽略
      }
      // 擦完把剩下的墨迹送去识别
      if (strokesRef.current.length > 0) scheduleCommit()
      else schedulePadIdle()
      return
    }
    canvasRectRef.current = null
    try {
      if (event.currentTarget.hasPointerCapture(native.pointerId)) {
        event.currentTarget.releasePointerCapture(native.pointerId)
      }
    } catch {
      // 忽略
    }

    if (pendingRef.current) {
      // 手写板上的纯点击：不留墨
      pendingRef.current = null
      return
    }

    const current = currentRef.current
    if (!current) return
    currentRef.current = null
    strokesRef.current.push(current)
    paintCommittedStroke(current)
    redraw()
    scheduleCommit()
  }, [paintCommittedStroke, redraw, scheduleCommit, schedulePadIdle])

  return (
    <div
      className={[
        'grid overflow-hidden transition-[grid-template-rows,opacity] duration-200 ease-out',
        padVisible ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
      ].join(' ')}
      aria-hidden={!padVisible}
    >
      <div className="min-h-0 overflow-hidden">
        <div
          ref={padRef}
          onPointerDown={handlePadPointerDown}
          onPointerMove={handlePadPointerMove}
          onPointerUp={finishStroke}
          onPointerCancel={finishStroke}
          onContextMenu={(event) => event.preventDefault()}
          className="relative cursor-crosshair rounded-t-[24px] border-b-[0.5px] border-surface-border bg-input/40"
          style={{
            height: PAD_HEIGHT,
            // Windows 上不声明 touch-action，笔拖动会被当成滚动/手势，浏览器直接发 pointercancel
            touchAction: 'none',
            userSelect: 'none',
            WebkitUserSelect: 'none',
          }}
        >
          {/* 手写纸感底纹 */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 opacity-70"
            style={{
              backgroundImage: 'radial-gradient(circle, hsl(var(--border) / 0.55) 1px, transparent 1px)',
              backgroundSize: '18px 18px',
            }}
          />
          <div className="pointer-events-none absolute left-3.5 top-2.5 flex items-center gap-1.5 text-[11px] leading-none text-muted-foreground">
            <Pencil className="size-3" />
            <span>{recognizing ? '识别中…' : '手写板 · 写完自动转文字'}</span>
          </div>
          <canvas
            ref={canvasRef}
            aria-hidden="true"
            className="pointer-events-none absolute left-0 top-0 text-foreground"
            style={{ touchAction: 'none' }}
          />
          {/* 收起按钮压在画布之上：板子卡住时用笔直接点它 */}
          <button
            type="button"
            onClick={closePad}
            aria-label="收起手写板"
            tabIndex={padVisible ? 0 : -1}
            className="absolute right-2.5 top-2 z-10 flex size-6 items-center justify-center rounded-md bg-background/60 text-muted-foreground backdrop-blur-sm transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
      </div>
    </div>
  )
}

interface PenInkGuardState {
  failed: boolean
}

/**
 * 手写是可选增强：墨迹层自身抛错时只停用自己，不能让输入框跟着挂掉。
 */
class PenInkGuard extends React.Component<{ children: React.ReactNode }, PenInkGuardState> {
  override state: PenInkGuardState = { failed: false }

  static getDerivedStateFromError(): PenInkGuardState {
    return { failed: true }
  }

  override componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    console.error('[PenInkLayer] 手写板异常，已自动停用:', error, info.componentStack)
  }

  override render(): React.ReactNode {
    return this.state.failed ? null : this.props.children
  }
}

/** 带异常隔离的手写板，composer 里一律用这个。 */
export function PenInkLayerSafe(props: PenInkLayerProps): React.ReactElement {
  return (
    <PenInkGuard>
      <PenInkLayer {...props} />
    </PenInkGuard>
  )
}
