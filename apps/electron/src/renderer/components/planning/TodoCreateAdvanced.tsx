import * as React from 'react'
import { ChevronDown } from 'lucide-react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@profer/ui/primitives/select'
import { Textarea } from '@profer/ui/primitives/textarea'
import { TodoDatePicker } from '@profer/ui/primitives/todo-date-picker'
import type { AgentWorkspace, PlanningTag } from '@profer/shared'
import { cn } from '@/lib/utils'
import { TodoPlanControls, useTodoPlans } from './TodoExecution'
import { formatExecutionTime, type PlanValue } from './TodoSchedule'

export interface AdvancedTodoDraft {
  notes: string
  tagIds: string[]
  project: string
  start?: number
  until?: number
  plan: PlanValue
}

export function emptyAdvancedDraft(scope: string): AdvancedTodoDraft {
  return { notes: '', tagIds: [], project: scope === 'all' || scope === 'inbox' ? '' : scope, plan: { agent: false, remind: false } }
}

export function advancedTodoIssue({ start, until, plan }: AdvancedTodoDraft, dueAt?: number): string | undefined {
  if (until && start && until <= start) return '预留结束时间要晚于开始时间'
  if (!plan.agent) return
  if (!start || start <= Date.now()) return '请选择未来的开始时间'
  if (dueAt && dueAt <= start) return '计划完成时间应晚于自动开始时间'
  if (!plan.target) return '请选择执行配置'
}

interface ToggleProps {
  advanced: boolean
  edited: boolean
  onToggleAdvanced: (next: boolean) => void
}

/** 「高级」入口按钮，放在工具条里、添加按钮之前。 */
export function TodoCreateAdvancedToggle({ advanced, onToggleAdvanced, edited }: ToggleProps): React.ReactElement {
  return (
    <button
      type="button"
      id="advanced-toggle"
      aria-controls="advanced-fields"
      aria-expanded={advanced}
      onClick={() => onToggleAdvanced(!advanced)}
      className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-md border border-surface-border-strong px-2.5 text-sm transition-colors hover:bg-muted/70 aria-expanded:border-primary/50 aria-expanded:bg-primary/10 aria-expanded:text-primary"
    >
      高级
      {!advanced && edited && <span aria-label="已设置" className="size-1.5 shrink-0 rounded-full bg-primary" />}
      <ChevronDown size={15} className={cn('transition-transform', advanced && 'rotate-180')} />
    </button>
  )
}

/** 高级可折叠字段、错误提示与折叠态执行摘要（置于工具条下方）。 */
export function TodoCreateAdvanced({ advanced, tags, agentWorkspaces, draft, patch, dueAt, issue, disabled }: {
  advanced: boolean
  tags: PlanningTag[]
  agentWorkspaces: AgentWorkspace[]
  draft: AdvancedTodoDraft
  patch: (changes: Partial<AdvancedTodoDraft>) => void
  dueAt?: number
  issue?: string
  disabled: boolean
}): React.ReactElement {
  const native = useTodoPlans()
  const { notes, tagIds, project, start, until, plan } = draft
  const current = agentWorkspaces.find(workspace => workspace.id === project)
  // 折叠时保留已挂载的执行设置，否则重开会把选定的模型、预设和会话重置为默认值。
  return (
    <>
      <section id="advanced-fields" hidden={!advanced} className={cn('grid-cols-[72px_minmax(0,1fr)] items-center gap-x-2.5 gap-y-3 border-t px-3.5 pb-3.5 pt-4 text-[13px]', advanced ? 'grid' : 'hidden')}>
        <label htmlFor="more-notes" className="self-start pt-2 text-muted-foreground">描述</label>
        <Textarea
          id="more-notes"
          value={notes}
          onChange={(event) => patch({ notes: event.target.value })}
          placeholder="添加描述…"
          rows={2}
          className="max-h-[140px] min-h-[62px] resize-y border border-surface-border-strong bg-transparent text-[13px] leading-relaxed"
        />
        <span className="text-muted-foreground">标签</span>
        <div className="flex flex-wrap gap-1.5">
          {tags.map((tag) => (
            <button
              key={tag.id}
              type="button"
              aria-pressed={tagIds.includes(tag.id)}
              onClick={() => patch({ tagIds: tagIds.includes(tag.id) ? tagIds.filter(id => id !== tag.id) : [...tagIds, tag.id] })}
              className={cn(
                'h-7 rounded-md border px-2 text-xs transition-colors',
                tagIds.includes(tag.id) ? 'border-primary/40 bg-primary/10 text-primary' : 'border-border text-muted-foreground hover:bg-muted/70',
              )}
            >
              #{tag.name}
            </button>
          ))}
          {tags.length === 0 && <span className="text-xs text-muted-foreground">暂无标签</span>}
        </div>
        <span className="text-muted-foreground">执行项目</span>
        <Select
          value={project || 'none'}
          onValueChange={(value) => {
            patch({ project: value === 'none' ? '' : value, plan: { agent: false, remind: plan.remind } })
          }}
        >
          <SelectTrigger aria-label="执行项目" className="h-9 w-full border border-surface-border-strong bg-transparent text-sm"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="none">未选择项目</SelectItem>
            {agentWorkspaces.map((workspace) => <SelectItem key={workspace.id} value={workspace.id}>{workspace.name}</SelectItem>)}
          </SelectContent>
        </Select>
        {native && <div className="col-span-full flex items-center gap-2 border-t pt-3">
          <label className="flex cursor-pointer items-center gap-2 font-medium">
            <input
              type="checkbox"
              className="size-4 accent-primary"
              checked={start !== undefined}
              onChange={event => patch(event.target.checked
                ? { start: (Math.floor(Date.now() / 900_000) + 1) * 900_000 }
                : { start: undefined, until: undefined, plan: { agent: false, remind: false } })}
            />
            安排时间
          </label>
        </div>}
        {native && start !== undefined && (
          <>
            <span className="text-muted-foreground">开始时间</span>
            <TodoDatePicker label="开始时间" value={start} timeRequired allowClear={false}
              onChange={value => patch({ start: value, until: value && until ? value + until - start : until })}
              className="h-9 w-full justify-start rounded-md border border-surface-border-strong bg-transparent text-sm" />
            <span className="text-muted-foreground">预留至</span>
            <TodoDatePicker label="结束时间（可选）" value={until} timeRequired onChange={value => patch({ until: value })}
              className="h-9 w-full justify-start rounded-md border border-surface-border-strong bg-transparent text-sm" />
            <div className="col-span-full space-y-2">
              <TodoPlanControls workspace={current} startAt={start} endAt={until} dueAt={dueAt} value={plan} onChange={value => patch({ plan: value })} disabled={disabled} />
            </div>
          </>
        )}
      </section>
      {issue && <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs leading-relaxed text-destructive">{issue}</p>}
      {!issue && !advanced && plan.agent && start !== undefined && (
        <p className="rounded-md bg-muted/55 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          {formatExecutionTime(start)} 自动开始 · {current?.name ?? '未选择项目'} · 交给 Agent
        </p>
      )}
    </>
  )
}
