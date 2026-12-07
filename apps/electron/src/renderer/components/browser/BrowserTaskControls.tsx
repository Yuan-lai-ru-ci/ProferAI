import * as React from 'react'
import { Button } from '@profer/ui/primitives/button'

interface Props {
  title: string
  manual: boolean
  viewing: boolean
  pending: boolean
  onView: () => void
  onToggle: () => void
}

export function BrowserTaskControls({ title, manual, viewing, pending, onView, onToggle }: Props): React.ReactElement {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border/40 px-2 py-1 text-xs">
      <span role="status" className="mr-auto min-w-0 truncate text-muted-foreground" title={title}>
        {manual ? '你已接管 · Agent 已暂停操作浏览器' : 'Agent 任务页'}{title && ` · ${title}`}
      </span>
      {!viewing && <Button type="button" size="sm" variant="ghost" className="h-7" disabled={pending}
        onClick={onView}>查看任务页</Button>}
      <Button type="button" size="sm" variant="outline" className="h-7" disabled={pending} onClick={onToggle}>
        {pending ? '正在切换…' : manual ? '交还给 Agent' : '接管任务页'}
      </Button>
    </div>
  )
}
