import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { Bot, Clock } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@profer/ui/primitives/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@profer/ui/primitives/select'
import { resolveTodoWrapUp, type AgentPreset, type AgentRuntime, type AgentWorkspace, type ExecutionModelRoute, type StartTodoAgentInput, type Todo, type TodoExecutionTarget } from '@profer/shared'
import { agentChannelIdAtom, agentModelIdAtom, agentSessionsAtom } from '@/atoms/agent-atoms'
import { automationFormAtom, automationsAtom, automationToDraft } from '@/atoms/automation-atoms'
import { ModelRecovery } from '@/components/agent-skills/ModelRecovery'
import { useExecutionPreferences } from '@/hooks/useExecutionPreferences'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { selectableAgentPresets } from '@/components/agent/preset-selector-utils'
import { ModelSelector } from '@/components/chat/ModelSelector'
import { listAgentPresets } from '@/domains/automation/automation-api'
import { formatTodoDueDate } from '@profer/ui/primitives/todo-date-picker'
import { TodoSchedule, formatExecutionTime, immediatePatch, type SchedulePatch, type PlanValue } from './TodoSchedule'
import { cn } from '@/lib/utils'

interface Props {
  todo: Todo
  workspace?: AgentWorkspace
  disabled: boolean
  onOpen?: (sessionId: string) => void
  onSchedule: (patch: SchedulePatch) => Promise<boolean>
  onStart: (input: StartTodoAgentInput) => Promise<void>
}

export function useTodoPlans(): boolean {
  const core = useAtomValue(coreTargetsAtom)
  const current = core.targets.find(t => t.id === core.currentId)
  return (current?.kind === 'local' && (current.executionOwner === 'legacy' || !current.capabilities?.includes('planning')))
    || !!current?.capabilities?.includes('planning.todo-execution.v1')
}

export function TodoExecution(props: Props) {
  const core = useAtomValue(coreTargetsAtom)
  return <TodoControls key={JSON.stringify([core.currentId, core.generation, props.workspace?.id, props.todo.id, props.todo.execution?.id])} {...props} />
}

function TodoControls({ todo, workspace, disabled, onStart, onSchedule, onOpen }: Props) {
  const [saving, setSaving] = React.useState(false)
  const automations = useAtomValue(automationsAtom)
  const setForm = useSetAtom(automationFormAtom)
  const linked = automations.find(a => a.workspaceId === workspace?.id && a.linkedTodoId === todo.id && a.active)
  const native = useTodoPlans()
  const [target, setTarget] = React.useState<TodoExecutionTarget>()
  const inactive = disabled || saving || todo.status !== 'open' || todo.execution?.status === 'running'
  const pending = todo.execution?.status === 'pending'
  const retry = todo.execution && ['failed', 'missed', 'interrupted', 'blocked'].includes(todo.execution.status)
  async function save(patch: SchedulePatch) {
    if (inactive) return false
    if (!patch.runNow && patch.execution && patch.execution.startAt <= Date.now()) {
      toast.error('请选择未来的开始时间')
      return false
    }
    setSaving(true)
    try { return await onSchedule(patch) } finally { setSaving(false) }
  }
  function start() {
    if (!target || !workspace || inactive) return
    if (native) void save(immediatePatch(target))
    else void onStart({ todoId: todo.id, expectedUpdatedAt: todo.updatedAt, workspaceId: workspace.id, ...target })
  }
  return <div className="min-w-0 space-y-3">
    {linked && <Button type="button" size="sm" variant="outline" onClick={() => setForm({ open: true, draft: automationToDraft(linked) })}>
      <Clock size={14} />查看已关联的定时任务
    </Button>}
    {!native && <p className="text-xs text-muted-foreground">更新 Core 后可安排开始时间和自动执行。</p>}
    <TodoSchedule todo={todo} native={native && !linked} disabled={inactive} onSave={save} onOpen={onOpen}
      controls={(value, onChange, startAt, endAt) => <TodoPlanControls {...{ todo, workspace, value, onChange, startAt, endAt }} dueAt={todo.dueAt} disabled={inactive} />}>
    {workspace && todo.status === 'open' && todo.execution?.status !== 'running' && <>
      <TargetControls todo={todo} workspace={workspace} disabled={inactive} onTarget={setTarget} />
      <div className="flex justify-end"><Button type="button" size="sm" onClick={start} disabled={inactive || !target}>
        <Bot size={14} />{pending ? '提前执行本次' : retry ? '重试' : '现在执行'}
      </Button></div>
    </>}
    </TodoSchedule>
  </div>
}

interface PlanProps {
  todo?: Todo
  workspace?: AgentWorkspace
  startAt?: number
  /** 本次预留结束时间；仅用于收尾预告，旧调用方可不传。 */
  endAt?: number
  dueAt?: number
  disabled: boolean
  value: PlanValue
  onChange: (value: PlanValue) => void
}

export function TodoPlanControls({ todo, workspace, startAt, endAt, dueAt, disabled, value, onChange }: PlanProps) {
  const core = useAtomValue(coreTargetsAtom)
  const { agent, remind, target } = value
  const key = JSON.stringify([core.currentId, core.generation, workspace?.id, todo?.id, todo?.execution?.id])
  const wrapUp = startAt ? resolveTodoWrapUp(startAt, endAt, dueAt) : undefined
  return <fieldset disabled={disabled} className="min-w-0 space-y-2 text-xs">
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
      <label className="flex cursor-pointer items-center gap-1.5"><input type="checkbox" className="size-4 accent-primary" checked={remind} onChange={e => onChange({ ...value, remind: e.target.checked })} />开始时提醒</label>
      <label className="flex items-center gap-1.5"><input type="checkbox" className="size-4 accent-primary" checked={agent} disabled={!workspace && !agent} onChange={e => onChange({ remind, agent: e.target.checked })} />交给 Agent</label>
    </div>
    {!workspace && <p className="text-muted-foreground">选择工作区后可交给 Agent，也可以自己处理。</p>}
    {agent && workspace && <>
      <p className="break-words">{startAt ? `${formatTodoDueDate(startAt)} 自动开始` : '请选择开始时间'} · {workspace.name} · {target?.targetSessionId ? '继续指定会话' : '新建会话'}{dueAt && ` · ${formatTodoDueDate(dueAt)} 截止`}</p>
      {startAt && startAt <= Date.now() ? <p role="alert">请选择未来的开始时间</p> : null}
      {wrapUp && <p className="rounded-md border border-primary/20 bg-primary/5 px-3 py-2 leading-relaxed text-primary">
        {formatExecutionTime(wrapUp.at)} {wrapUp.reason === 'end' ? '预留时段结束' : '任务截止'}，提醒收尾，不强制停止
      </p>}
      <TargetControls key={key} todo={todo} workspace={workspace} disabled={disabled} onTarget={next => {
        if (JSON.stringify(next) !== JSON.stringify(target)) onChange({ ...value, target: next })
      }} />
    </>}
  </fieldset>
}

function TargetControls({ todo, workspace, disabled, onTarget }: {
  todo?: Todo
  workspace: AgentWorkspace
  disabled: boolean
  onTarget: (target?: TodoExecutionTarget) => void
}) {
  const { preferences: prefs, available, channels, error, retry } = useExecutionPreferences(workspace.executionPreferences)
  const core = useAtomValue(coreTargetsAtom)
  const sessions = useAtomValue(agentSessionsAtom)
  const currentChannel = useAtomValue(agentChannelIdAtom)
  const currentModel = useAtomValue(agentModelIdAtom)
  const [override, setMode] = React.useState<'fresh' | 'last' | 'bind'>()
  const pending = todo?.execution?.status === 'pending' ? todo?.execution : undefined
  const mode = override ?? (pending ? (pending.target.targetSessionId ? 'bind' : 'fresh') : todo?.lastExecutionSessionId && prefs?.todoSession !== 'fresh' ? 'last' : 'fresh')
  const [selected, setSelected] = React.useState(pending?.target.targetSessionId ?? '')
  const [preset, setPreset] = React.useState(pending?.target.presetId ?? '')
  const [choices, setChoices] = React.useState<AgentPreset[]>([])
  const [fixed, setFixed] = React.useState<ExecutionModelRoute | undefined>(pending?.target.modelId ? { channelId: pending.target.channelId, modelId: pending.target.modelId } : undefined)
  const [child, setChild] = React.useState<string>(pending?.target.childModelPolicy?.mode ?? 'workspace')
  const [childRoute, setChildRoute] = React.useState<ExecutionModelRoute | undefined>(pending?.target.childModelPolicy?.mode === 'fixed' ? pending.target.childModelPolicy.route : undefined)
  React.useEffect(() => {
    let active = true
    listAgentPresets(workspace.slug).then(items => {
      if (active) setChoices(selectableAgentPresets(items))
    }).catch(() => { if (active) toast.error('无法读取该工作区的预设') })
    return () => { active = false }
  }, [workspace.slug, core.generation])
  const options = sessions.filter(s => s.workspaceId === workspace.id && !s.archived && !s.draft && s.channelId
    && !s.sourceDelegationId && !s.parentSessionId && (!s.sourceAutomationId || s.automationGraduated))
  const locked = mode !== 'fresh'
  const target = locked ? options.find(s => s.id === (mode === 'last' ? todo?.lastExecutionSessionId : selected)) : undefined
  // 单引擎：新执行只用 Pi；显式指向旧 Claude 会话的目标只读（不自动改绑、不迁移）。
  const agentRuntime: AgentRuntime = 'pi'
  // 目标会话的旧 Claude 历史只能查看/导出，不能作为执行目标；pending 中的旧目标同样只读。
  const legacyTarget = locked
    ? (target ? target.agentRuntime === 'claude' : pending?.target.agentRuntime === 'claude')
    : pending?.target.agentRuntime === 'claude'
  const route = locked ? target : fixed ?? (pending && !override ? pending.target : undefined) ?? prefs?.todoModel ?? { channelId: currentChannel, modelId: currentModel }
  const selectedRoute = route?.channelId && route.modelId ? { channelId: route.channelId, modelId: route.modelId } : undefined
  const unavailable = legacyTarget || (selectedRoute && available(selectedRoute, agentRuntime) === false)
  const checking = !!selectedRoute && !channels && !error
  const childModelPolicy = child === 'parent' ? { mode: 'parent' as const } : child === 'fixed' && childRoute ? { mode: 'fixed' as const, route: childRoute } : undefined
  const invalidChild = !locked && child === 'fixed' && childRoute && available(childRoute, agentRuntime) === false
  const choice: TodoExecutionTarget | undefined = !checking && !unavailable && !invalidChild && route?.channelId && route.modelId
    && (locked ? !!target : (!!prefs || !!fixed) && (child !== 'fixed' || !!childRoute))
    ? { agentRuntime, channelId: route.channelId, modelId: route.modelId ?? undefined, targetSessionId: target?.id,
        presetId: target ? target.presetId : preset || undefined, childModelPolicy: locked ? undefined : childModelPolicy }
    : undefined
  // 仅改期时保留已授权目标，包括未指定模型的渠道默认配置。
  const unchanged = pending && !override && selected === (pending.target.targetSessionId ?? '')
    && preset === (pending.target.presetId ?? '') && fixed?.modelId === pending.target.modelId
    && (!fixed || fixed.channelId === pending.target.channelId)
    && JSON.stringify(childModelPolicy) === JSON.stringify(pending.target.childModelPolicy)
  const resolved = choice && unchanged ? pending.target : choice
  const signature = JSON.stringify(resolved)
  const notify = React.useRef(onTarget)
  notify.current = onTarget
  React.useEffect(() => { notify.current(resolved) }, [signature])
  if (!prefs && !error) return <p role="status">正在加载执行偏好…</p>
  return <fieldset disabled={disabled} className="min-w-0 space-y-2 text-xs">
    <details open={unavailable || !!error || (!checking && !choice)} className="min-w-0">
      <summary className="cursor-pointer break-words text-muted-foreground">执行设置 · {locked ? target?.title || '选择会话' : '新建会话'} · {route?.modelId || '选择模型'}</summary>
      <div className="space-y-3">
    {error && <div role="alert">{error} <Button type="button" size="sm" onClick={() => void retry()}>重新加载</Button></div>}
    <div className="flex rounded-lg bg-muted p-1">
      {(['fresh', 'last', 'bind'] as const).map(key => <button type="button" key={key} disabled={key === 'last' && !todo?.lastExecutionSessionId}
        aria-pressed={key === mode} onClick={() => setMode(key)} className={cn('flex-1 rounded-md py-1.5 text-xs disabled:opacity-40', key === mode && 'bg-background font-medium shadow-sm')}>
        {{ fresh: '新建会话', last: '继续上次', bind: '指定会话' }[key]}</button>)}
    </div>
    {mode === 'bind' && <Select value={selected} onValueChange={setSelected}>
      <SelectTrigger aria-label="执行会话"><SelectValue placeholder={options.length ? '选择会话' : '没有可用会话'} /></SelectTrigger>
      <SelectContent>{options.map(s => <SelectItem key={s.id} value={s.id}>{s.title || '未命名会话'}</SelectItem>)}</SelectContent>
    </Select>}
    {locked ? <p className="rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">{target ? `${legacyTarget ? '旧 Claude 会话仅可查看，不能执行 · ' : ''}继续「${target.title}」 · ${agentRuntime} · ${target.modelId ?? '沿用原模型'} · ${choices.find(p => p.id === target.presetId)?.name ?? '沿用原预设'}` : mode === 'last' || selected ? '原会话已不可用，请选择其他会话或新建。' : '沿用目标会话的模型和预设。'}</p> : <>
      <Select value={preset || 'default-preset'} onValueChange={v => setPreset(v === 'default-preset' ? '' : v)}>
        <SelectTrigger aria-label="执行预设"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="default-preset">跟随工作区默认预设</SelectItem>{choices.map(p => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectContent>
      </Select>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2"><span className="shrink-0 text-xs">主模型 · {agentRuntime}</span>
        <ModelSelector strictProtocolFilter runtime={agentRuntime} showChannelInTrigger externalSelectedModel={route?.channelId && route.modelId ? { channelId: route.channelId, modelId: route.modelId } : null}
          onModelSelect={({ channelId, modelId }) => setFixed({ channelId, modelId })} /></div>
      <Select value={child} onValueChange={setChild}><SelectTrigger aria-label="子代理默认模型"><SelectValue /></SelectTrigger><SelectContent>
        <SelectItem value="workspace">子代理 · 跟随工作区默认</SelectItem><SelectItem value="parent">子代理 · 跟随主模型</SelectItem><SelectItem value="fixed">子代理 · 指定模型</SelectItem>
      </SelectContent></Select>
      {child === 'fixed' && <ModelSelector strictProtocolFilter runtime={agentRuntime} showChannelInTrigger externalSelectedModel={childRoute ?? null} onModelSelect={({ channelId, modelId }) => setChildRoute({ channelId, modelId })} />}
    </>}
    {invalidChild && <p role="alert">子代理模型不可用，请重新选择。</p>}
    {checking && <p role="status" className="text-xs text-muted-foreground">正在核对模型目录…</p>}
    {unavailable && (locked
      ? <div role="alert" className="space-y-2 text-xs"><p>{legacyTarget ? '旧 Claude 会话仅可查看或导出，不能作为执行目标。要新建 Pi 会话继续吗？原会话会保留。' : '原会话模型不可用。要新建会话重新选择模型吗？原会话会保留。'}</p>
          <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => setMode('fresh')}>新建会话并选择模型</Button></div>
      : <ModelRecovery scope="todo" channels={channels} runtime={agentRuntime} original={selectedRoute} disabled={disabled}
          preferred={fixed && prefs?.todoModel ? prefs.todoModel : currentChannel && currentModel ? { channelId: currentChannel, modelId: currentModel } : undefined}
          onChoose={setFixed} />)}
    </div>
    </details>
  </fieldset>
}
