import * as React from 'react'
import 'react-loading-skeleton/dist/skeleton.css'

const THEME_STYLE = {
  '--base-color': 'hsl(var(--muted))',
  '--highlight-color': 'hsl(var(--foreground) / 0.08)',
} as React.CSSProperties

export interface SkeletonProps {
  className?: string
  containerClassName?: string
  style?: React.CSSProperties
  width?: number | string
  height?: number | string
  borderRadius?: number | string
  count?: number
  inline?: boolean
  /** 兼容 react-loading-skeleton 的圆形简写。 */
  circle?: boolean
  /** 占位形状；默认矩形。 */
  variant?: 'text' | 'circle' | 'rect'
}

/**
 * 占位块。复用 react-loading-skeleton 的 CSS 动画，但不渲染它的容器 span：
 * 那个 span 硬编码 `aria-live="polite"`，一屏多个骨架会让读屏反复播报空内容。
 * 加载状态统一由 SkeletonGroup 的 `role="status"` 与 sr-only 文本表达。
 */
export function Skeleton({
  className,
  containerClassName,
  style,
  width,
  height,
  borderRadius,
  count = 1,
  inline = false,
  circle = false,
  variant = 'rect',
}: SkeletonProps): React.ReactElement {
  const itemStyle: React.CSSProperties = {
    ...THEME_STYLE,
    width,
    height,
    borderRadius: variant === 'circle' || circle ? '50%' : borderRadius,
    display: inline ? 'inline-flex' : undefined,
    ...style,
  }
  const total = Math.max(1, Math.ceil(count))
  const items = Array.from({ length: total }, (_, index) => (
    <React.Fragment key={index}>
      <span
        aria-hidden="true"
        className={['react-loading-skeleton', className].filter(Boolean).join(' ')}
        style={itemStyle}
      />
      {!inline && index < total - 1 ? <br /> : null}
    </React.Fragment>
  ))
  if (containerClassName) {
    return <span aria-hidden="true" className={containerClassName}>{items}</span>
  }
  if (total === 1) return items[0] as React.ReactElement
  return <React.Fragment>{items}</React.Fragment>
}

/** 屏幕阅读器可识别的加载容器。 */
export function SkeletonGroup({ label = '正在加载', className, children, ...props }: React.HTMLAttributes<HTMLDivElement> & { label?: string }): React.ReactElement {
  return (
    <div role="status" aria-label={label} aria-busy="true" className={className} {...props}>
      {children}
      <span className="sr-only">{label}…</span>
    </div>
  )
}
