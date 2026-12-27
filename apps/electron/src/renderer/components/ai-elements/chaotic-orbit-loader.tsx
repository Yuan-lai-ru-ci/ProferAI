import * as React from 'react'
import { cn } from '@/lib/utils'

export interface ChaoticOrbitLoaderProps extends React.CanvasHTMLAttributes<HTMLCanvasElement> {
  /** 逻辑尺寸（px） */
  size?: number
  /** 动画速度倍率 */
  speed?: number
  /** 无障碍标签；传入 aria-hidden={true} 时忽略装饰性 role */
  label?: string
}

const ORBIT_PHASES = [0, (Math.PI * 2) / 3, (Math.PI * 4) / 3] as const
const TRAIL_STEPS = 10
const TRAIL_SPAN_SECONDS = 0.42
const COLOR_SAMPLE_INTERVAL_MS = 250
const STATIC_REDUCED_MOTION_TIME = 0.85

function orbitPosition(t: number, phase: number, cx: number, cy: number, radius: number): [number, number] {
  const x = Math.sin(t * 2.1 + phase) * Math.cos(t * 0.73 + phase * 0.5)
  const y = Math.cos(t * 1.9 + phase * 1.3) * Math.sin(t * 1.1 + phase)
  const mag = Math.hypot(x, y) || 1
  const scale = (0.35 + 0.65 * Math.min(1, mag)) / mag
  const amp = radius * (0.72 + 0.28 * Math.sin(t * 1.5 + phase))
  return [cx + x * scale * amp, cy + y * scale * amp]
}

function drawChaoticOrbit(
  ctx: CanvasRenderingContext2D,
  size: number,
  t: number,
  color: string,
): void {
  const cx = size / 2
  const cy = size / 2
  const radius = size * 0.36

  ctx.clearRect(0, 0, size, size)
  ctx.fillStyle = color
  ctx.strokeStyle = color

  // 极细外环轨道，帮助小尺寸下稳住视觉中心。
  ctx.globalAlpha = 0.16
  ctx.lineWidth = Math.max(0.8, size * 0.032)
  ctx.beginPath()
  ctx.arc(cx, cy, radius, 0, Math.PI * 2)
  ctx.stroke()

  for (const phase of ORBIT_PHASES) {
    for (let i = 0; i < TRAIL_STEPS; i++) {
      const f = i / TRAIL_STEPS
      const [tx, ty] = orbitPosition(t - (1 - f) * TRAIL_SPAN_SECONDS, phase, cx, cy, radius)
      ctx.globalAlpha = 0.08 + f * 0.36
      ctx.beginPath()
      ctx.arc(tx, ty, Math.max(0.75, size * (0.03 + f * 0.055)), 0, Math.PI * 2)
      ctx.fill()
    }

    const [hx, hy] = orbitPosition(t, phase, cx, cy, radius)
    ctx.globalAlpha = 1
    ctx.beginPath()
    ctx.arc(hx, hy, Math.max(1.35, size * 0.098), 0, Math.PI * 2)
    ctx.fill()
  }

  // 中心微核保持淡淡呼吸，强化“引擎仍在运转”的锚点感。
  ctx.globalAlpha = 0.45 + 0.2 * Math.sin(t * 3.4)
  ctx.beginPath()
  ctx.arc(cx, cy, Math.max(0.95, size * 0.052), 0, Math.PI * 2)
  ctx.fill()
  ctx.globalAlpha = 1
}

/**
 * 混沌三星运行指示器（Chaotic Orbit）。
 *
 * 灵感源自开源项目 GriffinJohnston/ldrs（MIT）的 chaoticOrbit 动效；
 * 零外部依赖，使用 Canvas 2D 绘制并直接跟随 CSS currentColor（兼容全部皮肤）。
 */
export function ChaoticOrbitLoader({
  size = 18,
  speed = 1,
  label = '运行中',
  className,
  style,
  'aria-hidden': ariaHidden,
  ...props
}: ChaoticOrbitLoaderProps): React.ReactElement {
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null)

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.round(size * dpr)
    canvas.height = Math.round(size * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    let currentColor = window.getComputedStyle(canvas).color || 'currentColor'
    let lastColorSample = performance.now()
    let rafId: number | null = null
    let startTime = performance.now()
    let disposed = false

    const reducedMotionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)')

    const sampleColor = (now: number): void => {
      if (now - lastColorSample >= COLOR_SAMPLE_INTERVAL_MS) {
        currentColor = window.getComputedStyle(canvas).color || currentColor
        lastColorSample = now
      }
    }

    const renderFrame = (now: number): void => {
      if (disposed || document.hidden) {
        rafId = null
        return
      }
      sampleColor(now)
      const elapsed = ((now - startTime) / 1000) * speed
      drawChaoticOrbit(ctx, size, elapsed, currentColor)
      rafId = window.requestAnimationFrame(renderFrame)
    }

    const stop = (): void => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId)
        rafId = null
      }
    }

    const syncMotionState = (): void => {
      stop()
      currentColor = window.getComputedStyle(canvas).color || currentColor
      if (reducedMotionQuery?.matches) {
        drawChaoticOrbit(ctx, size, STATIC_REDUCED_MOTION_TIME, currentColor)
        return
      }
      if (!document.hidden) {
        startTime = performance.now()
        rafId = window.requestAnimationFrame(renderFrame)
      }
    }

    const handleVisibilityChange = (): void => {
      syncMotionState()
    }

    const handleReducedMotionChange = (): void => {
      syncMotionState()
    }

    syncMotionState()
    document.addEventListener('visibilitychange', handleVisibilityChange)
    reducedMotionQuery?.addEventListener?.('change', handleReducedMotionChange)

    return () => {
      disposed = true
      stop()
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      reducedMotionQuery?.removeEventListener?.('change', handleReducedMotionChange)
    }
  }, [size, speed])

  return (
    <canvas
      ref={canvasRef}
      width={size}
      height={size}
      role={ariaHidden ? undefined : 'status'}
      aria-label={ariaHidden ? undefined : label}
      aria-hidden={ariaHidden}
      data-chaotic-orbit-loader="true"
      className={cn('inline-block shrink-0 align-middle', className)}
      style={{ width: size, height: size, ...style }}
      {...props}
    />
  )
}
