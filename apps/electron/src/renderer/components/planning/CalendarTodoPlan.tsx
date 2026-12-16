import * as React from 'react'
import { useAtomValue } from 'jotai'
import { PLANNING_CONFLICT_ERROR } from '@profer/shared'
import type { CalendarTodoPlan, Todo, TodoExecutionTarget } from '@profer/shared'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@profer/ui/primitives/select'
import { Textarea } from '@profer/ui/primitives/textarea'
import { TodoDatePicker } from '@profer/ui/primitives/todo-date-picker'
import { agentWorkspacesAtom } from '@/atoms/agent-atoms'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { getVisibleAgentWorkspaces } from '@/lib/product-feature-flags'
import { TodoPlanControls } from './TodoExecution'

type Choice = { agent: boolean; remind: boolean; target?: TodoExecutionTarget }
export interface CalendarPlanDraft {
  todoId: string
  plan?: Choice & { version?: number }
  newTodo?: { workspaceId?: string; dueAt?: number }
  eventId?: string
  allDay: boolean
  title: string
  notes: string
  startAt: number
  autoExecuteTodo: boolean
}

export function useCalendarPlans(): boolean {
  const core = useAtomValue(coreTargetsAtom)
  const target = core.targets.find(item => item.id === core.currentId)
  return (target?.kind === 'local' && (target.executionOwner === 'legacy' || !target.capabilities?.includes('planning')))
    || !!target?.capabilities?.includes('planning.todo-execution.v1')
}

export function calendarPlan(draft: CalendarPlanDraft, todo?: Todo): CalendarTodoPlan | undefined {
  const choice = draft.plan
  if (!choice || draft.allDay) return undefined
  if (!draft.newTodo && (!todo || todo.id !== draft.todoId || todo.status !== 'open')) throw new Error('请选择可安排的待办')
  if (choice.version !== undefined && choice.version !== todo?.updatedAt) throw new Error(PLANNING_CONFLICT_ERROR)
  if (choice.agent && (!choice.target || draft.startAt <= Date.now())) throw new Error('请确认执行配置并选择未来的开始时间')
  return {
    ...(draft.newTodo ? { create: { ...draft.newTodo, title: draft.title.trim(), notes: draft.notes } } : { expectedUpdatedAt: todo?.updatedAt }),
    remind: choice.remind,
    target: choice.agent ? choice.target : undefined,
  }
}

export function CalendarLink({ draft, patch, todos, scope = 'all', saving }: {
  draft: CalendarPlanDraft
  patch: (fields: Partial<CalendarPlanDraft>) => void
  todos: Todo[]
  scope?: string
  saving?: boolean
}) {
  const native = useCalendarPlans()
  const projects = getVisibleAgentWorkspaces(useAtomValue(agentWorkspacesAtom))
  const todo = todos.find(item => item.id === draft.todoId)
  const linked = !!draft.eventId && todo?.arrangement?.eventId === draft.eventId
  const execution = linked && todo?.execution?.status === 'pending' ? todo.execution : undefined
  const value = draft.plan ?? (linked ? { agent: !!execution, remind: !!todo?.arrangement?.remind, target: execution?.target } : undefined)
  const planning = native && !draft.allDay && !!value
  const workspaceId = draft.newTodo?.workspaceId ?? todo?.workspaceId
  const workspace = projects.find(project => project.id === workspaceId)
  const reset = { plan: undefined, newTodo: undefined, autoExecuteTodo: false, todoId: '__none__' }
  const initial = { agent: false, remind: false }
  const mode = planning ? (draft.newTodo ? 'new' : 'existing') : 'link'
  return <fieldset disabled={saving} className="min-w-0 space-y-3 text-sm">
    {native && !draft.allDay && <div className="space-y-2">
      <span className="font-medium">安排待办</span>
      <div className="flex gap-1 rounded-lg bg-muted/50 p-1">
        {(['link', 'existing', 'new'] as const).map(item => item === 'new' && draft.eventId ? null : <button key={item} type="button" aria-pressed={mode === item}
          className="flex-1 rounded-md py-1 text-xs aria-pressed:bg-background aria-pressed:shadow-sm"
          onClick={() => {
            if (item === mode) return
            if (item === 'link') patch(reset)
            else if (item === 'new') patch({ ...reset, plan: initial, newTodo: { workspaceId: projects.find(p => p.id === scope)?.id } })
            else patch({ ...reset, todoId: todo?.id ?? '__none__', plan: initial })
          }}>{item === 'link' ? (linked ? '解除关联' : '仅日程 / 关联') : item === 'existing' ? '现有' : '新建'}</button>)}
      </div>
    </div>}
    {mode === 'new' ? <>
      <Textarea value={draft.notes} placeholder="待办说明" aria-label="待办说明" onChange={e => patch({ notes: e.target.value })} />
      <Select value={workspaceId ?? '__none__'} onValueChange={id => patch({ plan: { agent: false, remind: !!value?.remind }, newTodo: { ...draft.newTodo, workspaceId: id === '__none__' ? undefined : id } })}>
        <SelectTrigger aria-label="工作区"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="__none__">未归属</SelectItem>{projects.map(p => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectContent>
      </Select>
      <div className="flex items-center gap-2">截止<TodoDatePicker value={draft.newTodo?.dueAt} onChange={dueAt => patch({ newTodo: { ...draft.newTodo, dueAt } })} label="选择截止时间" /></div>
    </> : <label className="grid gap-2 font-medium">{planning ? '选择待办' : '关联 Todo'}
      <Select value={draft.todoId} onValueChange={id => {
        if (id === draft.todoId) return
        const selected = todos.find(t => t.id === id)
        patch({ ...reset, todoId: id, plan: planning ? { ...initial, version: selected?.updatedAt } : undefined, ...(!draft.eventId && !draft.title.trim() && selected ? { title: selected.title } : {}) })
      }}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent>
        <SelectItem value="__none__">{planning ? '请选择待办' : '不关联 Todo'}</SelectItem>
        {todos.filter(t => t.status === 'open' || t.id === draft.todoId).map(t => <SelectItem key={t.id} value={t.id}>{t.title}{t.status === 'completed' && '（已完成）'}</SelectItem>)}
      </SelectContent></Select>
    </label>}
    {planning && (draft.newTodo || todo) && <>
      {todo?.arrangement && !linked && <p className="text-xs text-muted-foreground">保存后将替换该待办原有安排。</p>}
      <TodoPlanControls todo={todo} workspace={workspace} startAt={draft.startAt} dueAt={draft.newTodo?.dueAt ?? todo?.dueAt}
        disabled={!!saving || todo?.status === 'completed' || todo?.execution?.status === 'running'} value={value} onChange={plan => {
          // 模型加载时控件会暂时清空目标，不能把水合当作主动授权。
          if (!draft.plan && plan.agent && execution && (!plan.target || plan.target === execution.target) && plan.remind === value.remind) return
          patch({ plan: { ...plan, version: draft.plan?.version ?? todo?.updatedAt } })
        }} />
    </>}
  </fieldset>
}
