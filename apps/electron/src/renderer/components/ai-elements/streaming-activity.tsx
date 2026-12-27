/**
 * 流式中的任务状态条
 *
 * 一行状态（进行中 · 已完成 N 步 · 持续 X 秒）+ 一条分隔线 + 当前步骤一行。
 * 完成后由各自的消息区换成折叠摘要（Claude 风格的一行）。
 */

import * as React from 'react'
import { ChevronRight, Loader2, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

export interface StreamingActivityCurrent {
  /** 当前步骤的图标 */
  icon: LucideIcon
  /** 当前步骤的一行描述，如「正在执行 sleep 20 && …」 */
  label: string
}

export interface StreamingActivityStatusProps {
  /** 已完成的步骤数 */
  completedSteps: number
  /** 已持续秒数 */
  elapsedSeconds: number
  /** 当前正在执行的步骤；没有时只显示状态行 */
  current?: StreamingActivityCurrent | null
  /** 点状态行展开明细 */
  onExpand?: () => void
}

export function StreamingActivityStatus({
  completedSteps,
  elapsedSeconds,
  current,
  onExpand,
}: StreamingActivityStatusProps): React.ReactElement {
  return (
    <div className="py-0.5">
      <button
        type="button"
        className={cn(
          'group flex w-full items-center gap-2 py-0.5 text-left text-[13px] text-muted-foreground transition-colors',
          onExpand && 'hover:text-foreground',
        )}
        aria-expanded={false}
        disabled={!onExpand}
        onClick={onExpand}
      >
        <Loader2 className="size-3.5 shrink-0 animate-spin text-primary/70 motion-reduce:animate-none" />
        <span className="shrink-0 font-medium text-foreground/75">正在执行任务</span>
        {completedSteps > 0 && <span className="shrink-0 tabular-nums">· 已完成 {completedSteps} 步</span>}
        <span className="shrink-0 tabular-nums">· 持续 {elapsedSeconds} 秒</span>
        {onExpand && (
          <ChevronRight className="size-3 shrink-0 text-muted-foreground/50 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground" />
        )}
      </button>
      {current && (
        <>
          <div className="my-1.5 border-t border-surface-border/50" />
          <div className="streaming-current-step flex items-center gap-2 py-0.5 text-[13px] text-muted-foreground">
            <current.icon className="size-3.5 shrink-0 text-muted-foreground/80" />
            <span className="min-w-0 truncate">{current.label}</span>
          </div>
        </>
      )}
    </div>
  )
}
