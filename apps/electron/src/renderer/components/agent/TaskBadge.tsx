import * as React from 'react'
import { Terminal, GitBranch, Square, FileOutput } from 'lucide-react'
import type { BackgroundTask } from '@/atoms/agent-atoms'
import { startVisibleInterval } from '@/lib/visible-interval'

export interface TaskBadgeProps {
  task: BackgroundTask
  onClick: () => void
  onStop?: () => void
  onOutput?: () => void
}

/**
 * 格式化耗时（紧凑格式）
 *
 * @example
 * formatElapsed(30) → "30s"
 * formatElapsed(90) → "1m 30s"
 * formatElapsed(3660) → "1h 1m"
 */
export function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)}s`

  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = Math.floor(seconds % 60)

  if (minutes < 60) {
    return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`
  }

  const hours = Math.floor(minutes / 60)
  const remainingMinutes = minutes % 60
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`
}

/**
 * 缩短 ID（显示前 8 位）
 *
 * @example
 * shortenId("abc123def456") → "abc123de..."
 * shortenId("short") → "short"
 */
export function shortenId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 8)}...` : id
}

/**
 * TaskBadge 组件
 *
 * 显示运行中的后台任务，点击后滚动到对应的实时工具调用。
 */
export function TaskBadge({ task, onClick, onStop, onOutput }: TaskBadgeProps): React.ReactElement {
  // 本地计时器（Shell 任务），Agent 任务使用事件驱动的 elapsedSeconds
  const [localElapsed, setLocalElapsed] = React.useState(() =>
    Math.floor((Date.now() - task.startTime) / 1000)
  )

  React.useEffect(() => {
    // 仅 Shell 任务使用本地计时器；它是展示型耗时，页面隐藏时暂停刷新，恢复可见后重新计时。
    if (task.type !== 'shell') return

    return startVisibleInterval(() => {
      setLocalElapsed(Math.floor((Date.now() - task.startTime) / 1000))
    }, 1000)
  }, [task.type, task.startTime])

  const displayElapsed = task.type === 'shell' ? localElapsed : task.elapsedSeconds
  const Icon = task.type === 'shell' ? Terminal : GitBranch

  const label = task.intent || (task.type === 'shell' ? '后台命令' : '子 Agent')
  return (
    <div className="flex min-w-0 items-center gap-1 rounded-lg px-1.5 py-0.5 text-xs hover:bg-muted/50">
      <button
        type="button"
        onClick={task.type === 'shell' && onOutput ? onOutput : onClick}
        className="inline-flex min-w-0 flex-1 min-h-7 items-center gap-2 hover:text-foreground"
        title={label}
      >
        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        {task.kind === 'service' && <span className="shrink-0 text-muted-foreground">常驻服务</span>}
        <span className="min-w-0 flex-1 truncate text-left font-mono">{label}</span>
        <span className="mr-1 shrink-0 tabular-nums text-muted-foreground">{formatElapsed(displayElapsed)}</span>
      </button>
      {onOutput && (
        <button
          type="button"
          title="查看任务输出"
          aria-label={`查看任务 ${task.id} 的输出`}
          onClick={onOutput}
          className="grid size-7 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <FileOutput className="size-3.5" />
        </button>
      )}
      {onStop && (
        <button
          type="button"
          title={task.kind === 'service' ? '停止常驻服务' : '停止任务'}
          aria-label={`${task.kind === 'service' ? '停止常驻服务' : '停止任务'} ${task.id}`}
          onClick={onStop}
          className="grid size-7 shrink-0 place-items-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
        >
          <Square className="size-3.5" />
        </button>
      )}
    </div>
  )
}
