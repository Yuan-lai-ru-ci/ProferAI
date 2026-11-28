/**
 * ChatToolActivityIndicator - Chat 模式工具活动指示器
 *
 * 将 ChatToolActivity[] 的 start/result 事件合并后渲染。
 * - 运行中 / 展开：按 ChatToolBlock 逐条展示（ContentBlock 风格，可展开结果）
 * - 多个工具且已结束：折叠成一行「运行了 N 个工具」，点开后才是明细
 */

import * as React from 'react'
import { ChevronRight, Wrench } from 'lucide-react'
import { cn } from '@/lib/utils'
import { StreamingActivityStatus } from '@/components/ai-elements/streaming-activity'
import { useStreamElapsed } from '@/hooks/use-stream-elapsed'
import { getToolIcon } from '@/components/agent/tool-utils'
import { getToolPhrase } from '@/components/agent/tool-phrase'
import { ChatToolBlock } from './ChatToolBlock'
import type { ChatToolActivity } from '@profer/shared'

interface MergedActivity {
  toolName: string
  done: boolean
  isError?: boolean
  result?: string
  input: Record<string, unknown>
}

export function ChatToolActivityIndicator({
  activities,
  isStreaming = false,
  startedAt,
}: {
  activities: ChatToolActivity[]
  isStreaming?: boolean
  /** 本轮流式开始时间戳；用于「持续 X 秒」跨会话切换保持连续。 */
  startedAt?: number
}): React.ReactElement | null {
  const [expanded, setExpanded] = React.useState(false)
  const merged = React.useMemo(() => {
    const map = new Map<string, MergedActivity>()
    for (const a of activities) {
      const existing = map.get(a.toolCallId)
      if (a.type === 'start') {
        map.set(a.toolCallId, {
          toolName: a.toolName,
          done: false,
          input: a.input ?? existing?.input ?? {},
        })
      } else if (a.type === 'result') {
        map.set(a.toolCallId, {
          toolName: existing?.toolName ?? a.toolName,
          done: true,
          isError: a.isError,
          result: a.result,
          input: a.input ?? existing?.input ?? {},
        })
      }
    }
    return Array.from(map.entries())
  }, [activities])
  const elapsedSeconds = useStreamElapsed(isStreaming, isStreaming && merged.length > 1 && !expanded, startedAt)

  if (merged.length === 0) return null

  const rows = merged.map(([callId, item], idx) => (
    <ChatToolBlock
      key={callId}
      toolName={item.toolName}
      input={item.input}
      result={item.result}
      isError={item.isError}
      isCompleted={item.done}
      animate={isStreaming}
      index={idx}
    />
  ))

  // 单个工具本身就是一行，不需要摘要层。
  if (merged.length === 1) {
    return <div className="space-y-0.5 mb-2">{rows}</div>
  }

  // 流式中且收起：状态条（已完成 N 步 · 持续 X 秒）+ 当前步骤一行；点状态行才展开明细。
  if (isStreaming && !expanded) {
    const running = [...merged].reverse().find(([, item]) => !item.done)
    return (
      <div className="mb-2">
        <StreamingActivityStatus
          completedSteps={merged.filter(([, item]) => item.done).length}
          elapsedSeconds={elapsedSeconds}
          current={running
            ? { icon: getToolIcon(running[1].toolName), label: getToolPhrase(running[1].toolName, running[1].input).loadingLabel }
            : null}
          onExpand={() => setExpanded(true)}
        />
      </div>
    )
  }

  const failures = merged.filter(([, item]) => item.isError).length
  return (
    <div className="mb-2">
      <button
        type="button"
        className="group flex items-center gap-2 py-0.5 text-left text-[14px] text-muted-foreground transition-opacity hover:opacity-70"
        aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}
      >
        <Wrench className="size-3.5 shrink-0" />
        <span>运行了 {merged.length} 个工具</span>
        {failures > 0 && <span className="text-destructive/80">· {failures} 个失败</span>}
        <ChevronRight
          className={cn(
            'size-3 shrink-0 text-muted-foreground/40 transition-transform duration-150 group-hover:text-muted-foreground',
            expanded && 'rotate-90',
          )}
        />
      </button>
      {expanded && <div className="space-y-0.5">{rows}</div>}
    </div>
  )
}
