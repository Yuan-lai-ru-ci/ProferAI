import * as React from 'react'
import { TaskBadge } from './TaskBadge'
import { cn } from '@/lib/utils'
import type { BackgroundTask } from '@/atoms/agent-atoms'

export interface ActiveTasksBarProps {
  /** 后台任务列表 */
  tasks: BackgroundTask[]
  /** 点击任务回调 */
  onTaskClick: (toolUseId: string) => void
  /** 停止任务回调 */
  onTaskStop?: (task: BackgroundTask) => Promise<void>
  /** 查看任务输出回调 */
  onTaskOutput?: (task: BackgroundTask) => Promise<void>
  /** 附加样式 */
  className?: string
}

export function ActiveTasksBar({
  tasks,
  onTaskClick,
  onTaskStop,
  onTaskOutput,
  className,
}: ActiveTasksBarProps): React.ReactElement | null {
  // 无任务时不渲染
  if (tasks.length === 0) return null

  return (
    <div className={cn('min-w-0', className)}>
      {tasks.map(task => (
        <TaskBadge
          key={task.id}
          task={task}
          onClick={() => onTaskClick(task.toolUseId)}
          onStop={onTaskStop ? () => onTaskStop(task) : undefined}
          onOutput={onTaskOutput ? () => onTaskOutput(task) : undefined}
        />
      ))}
    </div>
  )
}
