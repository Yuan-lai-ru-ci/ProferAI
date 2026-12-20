import * as React from 'react'
import { Clock } from 'lucide-react'
import { Button } from '@profer/ui/primitives/button'
import { formatTodoDueDate, isTodoDateOnly, TodoDatePicker } from '@profer/ui/primitives/todo-date-picker'
import { resolveTodoWrapUp, type Todo, type TodoExecution, type UpdateTodoInput, type TodoExecutionTarget } from '@profer/shared'

export function formatExecutionTime(at: number): string {
  return `${formatTodoDueDate(at)}${isTodoDateOnly(at) ? ' 23:59' : ''}`
}

const labels: Record<TodoExecution['status'], string> = {
  pending: '自动开始', running: '执行中', succeeded: '执行结束', failed: '执行失败',
  blocked: '等待处理', missed: '已错过', interrupted: '运行中断',
}

export function executionLabel(execution: TodoExecution): string {
  if (execution.status !== 'pending') return labels[execution.status]
  return `${formatTodoDueDate(execution.startAt)} 自动开始`
}

export type PlanValue = { agent: boolean; remind: boolean; target?: TodoExecutionTarget }
export type SchedulePatch = Pick<UpdateTodoInput, 'arrangement' | 'execution' | 'runNow'>

export function immediatePatch(target: TodoExecutionTarget, startAt = Date.now()): SchedulePatch {
  return { runNow: true, execution: { startAt, target } }
}

export function schedulePatch(todo: Todo, startAt: number, endAt: number | undefined, value: PlanValue): SchedulePatch {
  const patch: SchedulePatch = { arrangement: { ...todo.arrangement, startAt, endAt, remind: value.remind } }
  if (value.agent) patch.execution = { startAt, target: value.target }
  else if (todo.execution?.status === 'pending') patch.execution = null
  return patch
}

interface Props {
  todo: Todo
  native: boolean
  disabled: boolean
  children?: React.ReactNode
  controls: (value: PlanValue, onChange: (value: PlanValue) => void, startAt?: number, endAt?: number) => React.ReactNode
  onSave: (value: SchedulePatch) => Promise<boolean>
  onOpen?: (sessionId: string) => void
}

function Result({ execution, todo, onOpen }: Pick<Props, 'todo' | 'onOpen'> & { execution: TodoExecution }) {
  const { sessionId, status, target } = execution
  const wrapUp = todo.status === 'open' && (status === 'pending' || status === 'running')
    ? resolveTodoWrapUp(execution.startAt, todo.arrangement?.endAt, todo.dueAt)
    : undefined
  return <div role="status" className="space-y-1.5 break-words">
    <div className="flex flex-wrap items-center gap-1.5 font-medium">
      <Clock size={14} className="text-primary" />{executionLabel(execution)}
      {execution.waitingForUser && <span>· 等待审批，请打开会话处理</span>}
      {status === 'succeeded' && todo.status === 'open' && <span>· 待确认</span>}
    </div>
    {status === 'pending' && <p>{target.targetSessionId ? '继续指定会话' : '新建会话'} · {target.modelId ?? '渠道默认模型'}</p>}
    {wrapUp && <p className="text-muted-foreground">计划于 {formatExecutionTime(wrapUp.at)} 提醒收尾，不强制停止</p>}
    {execution.summary && <p>{execution.summary}</p>}
    {execution.error && <p className="text-muted-foreground">{execution.error}</p>}
    {sessionId && (onOpen ? <Button type="button" size="sm" variant="link" className="h-auto p-0" onClick={() => onOpen(sessionId)}>查看执行会话</Button> : <p>请在主窗口查看执行会话</p>)}
  </div>
}

export function TodoSchedule({ todo, native, disabled, onSave, onOpen, controls, children }: Props) {
  const { execution, lastExecution, arrangement } = todo
  const pending = execution?.status === 'pending' ? execution : undefined
  const [editing, setEditing] = React.useState(false)
  const [at, setAt] = React.useState<number>()
  const [end, setEnd] = React.useState<number>()
  const [value, setValue] = React.useState<PlanValue>({ agent: false, remind: false })
  const editable = native && todo.status === 'open' && execution?.status !== 'running'
  function edit() {
    setAt(arrangement?.startAt ?? pending?.startAt ?? (Math.floor(Date.now() / 900_000) + 1) * 900_000)
    setEnd(arrangement?.endAt)
    setValue({ agent: !!pending, remind: arrangement?.remind ?? false, target: pending?.target })
    setEditing(true)
  }
  function move(next?: number) {
    if (next && at && end) setEnd(next + end - at)
    setAt(next)
  }
  async function save(patch: SchedulePatch) {
    if (await onSave(patch)) setEditing(false)
  }
  if (!editable && !execution && !lastExecution && !arrangement) return <>{children}</>
  return <>
  <div className="min-w-0 space-y-2 rounded-lg bg-muted/50 p-3 text-xs">
    {execution && !editing && <Result execution={execution} todo={todo} onOpen={onOpen} />}
    {lastExecution && lastExecution.id !== execution?.id && <div className="space-y-1 text-muted-foreground">上次执行<Result execution={lastExecution} todo={todo} onOpen={onOpen} /></div>}
    {(arrangement?.eventId || pending?.eventId) && <span className="text-muted-foreground">跟随日程</span>}
    {arrangement && !editing && <p>{formatTodoDueDate(arrangement.startAt)} 开始{arrangement.endAt && ` · ${formatTodoDueDate(arrangement.endAt)} 结束`}{arrangement.remind && ' · 开始时提醒'}</p>}
    {editable && (editing ? <>
      <div className="flex flex-wrap items-center gap-2">开始时间<TodoDatePicker label="开始时间" value={at} onChange={move} timeRequired allowClear={false} disabled={disabled} /></div>
      <div className="flex flex-wrap items-center gap-2">预留至<TodoDatePicker label="结束时间（可选）" value={end} onChange={setEnd} timeRequired allowClear={!arrangement?.eventId} disabled={disabled} /></div>
      {at && end && end <= at ? <p role="alert">结束时间须晚于开始时间</p> : null}
      {at && todo.dueAt && at > todo.dueAt ? <p>开始时间晚于截止时间</p> : null}
      {controls(value, setValue, at, end)}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => setEditing(false)}>返回</Button>
        <Button type="button" size="sm" disabled={disabled || !at || (end !== undefined && end <= at) || (value.agent && (!value.target || at <= Date.now()))}
          onClick={() => at && void save(schedulePatch(todo, at, end, value))}>{pending ? '保存改期' : '保存安排'}</Button>
      </div>
    </> : <div className="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={edit}>{pending || arrangement ? '改期' : execution ? '重新安排' : '安排时间'}</Button>
      {pending && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => void save({ execution: null })}>取消自动执行</Button>}
      {arrangement && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => void save({ arrangement: null })}>取消安排</Button>}
    </div>)}
  </div>
  {!editing && children}
  </>
}
