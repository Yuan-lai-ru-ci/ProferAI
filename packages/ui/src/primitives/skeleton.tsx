import * as React from 'react'
import LoadingSkeleton, { SkeletonTheme, type SkeletonProps as LoadingSkeletonProps } from 'react-loading-skeleton'
import 'react-loading-skeleton/dist/skeleton.css'

export interface SkeletonProps extends LoadingSkeletonProps {
  /** 占位形状；默认矩形。 */
  variant?: 'text' | 'circle' | 'rect'
}

/** 基于 react-loading-skeleton 的主题适配占位块；布局尺寸由 className 和 style 控制。 */
export function Skeleton({ className, variant = 'rect', ...props }: SkeletonProps): React.ReactElement {
  return <LoadingSkeleton className={className} circle={variant === 'circle'} {...props} />
}

/** 屏幕阅读器可识别的加载容器。 */
export function SkeletonGroup({ label = '正在加载', className, children, ...props }: React.HTMLAttributes<HTMLDivElement> & { label?: string }): React.ReactElement {
  return (
    <div role="status" aria-label={label} aria-busy="true" className={className} {...props}>
      <SkeletonTheme baseColor="hsl(var(--muted))" highlightColor="hsl(var(--foreground) / 0.08)">
        {children}
      </SkeletonTheme>
      <span className="sr-only">{label}…</span>
    </div>
  )
}
