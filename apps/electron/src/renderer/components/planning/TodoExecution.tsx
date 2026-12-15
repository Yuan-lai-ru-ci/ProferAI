import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { Bot, Clock } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@profer/ui/primitives/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@profer/ui/primitives/select'
import { DEFAULT_AGENT_RUNTIME, type AgentPreset, type AgentWorkspace, type ExecutionModelRoute, type StartTodoAgentInput, type Todo } from '@profer/shared'
import { agentChannelIdAtom, agentModelIdAtom, agentRuntimeAtom, agentSessionsAtom } from '@/atoms/agent-atoms'
import { automationFormAtom, automationsAtom, automationToDraft, createEmptyDraft } from '@/atoms/automation-atoms'
import { ModelRecovery } from '@/components/agent-skills/ModelRecovery'
import { useExecutionPreferences } from '@/hooks/useExecutionPreferences'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { selectableAgentPresets } from '@/components/agent/preset-selector-utils'
import { ModelSelector } from '@/components/chat/ModelSelector'
import { listAgentPresets } from '@/domains/automation/automation-api'
import { buildTodoAgentPrompt } from '@/lib/todo-agent-prompt'
import { cn } from '@/lib/utils'

interface Props {
  todo: Todo
  workspace: AgentWorkspace
  disabled: boolean
  onStart: (input: StartTodoAgentInput) => Promise<void>
}

export function TodoExecution(props: Props) {
  const core = useAtomValue(coreTargetsAtom)
  return <TodoControls key={JSON.stringify([core.currentId, core.generation, props.workspace.id, props.todo.id])} {...props} />
}

function TodoControls({ todo, workspace, disabled, onStart }: Props) {
  const { preferences: prefs, available, channels, error, retry } = useExecutionPreferences(workspace.executionPreferences)
  const core = useAtomValue(coreTargetsAtom)
  const sessions = useAtomValue(agentSessionsAtom)
  const runtime = useAtomValue(agentRuntimeAtom)
  const currentChannel = useAtomValue(agentChannelIdAtom)
  const currentModel = useAtomValue(agentModelIdAtom)
  const automations = useAtomValue(automationsAtom)
  const setForm = useSetAtom(automationFormAtom)
  const linked = automations.find(a => a.workspaceId === workspace.id && a.linkedTodoId === todo.id && a.active)
  const [override, setMode] = React.useState<'fresh' | 'last' | 'bind'>()
  const mode = override ?? (todo.lastExecutionSessionId && prefs?.todoSession !== 'fresh' ? 'last' : 'fresh')
  const [selected, setSelected] = React.useState('')
  const [preset, setPreset] = React.useState('')
  const [choices, setChoices] = React.useState<AgentPreset[]>([])
  const [fixed, setFixed] = React.useState<ExecutionModelRoute>()
  const [child, setChild] = React.useState('workspace')
  const [childRoute, setChildRoute] = React.useState<ExecutionModelRoute>()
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
  const target = locked ? options.find(s => s.id === (mode === 'last' ? todo.lastExecutionSessionId : selected)) : undefined
  const agentRuntime = target ? target.agentRuntime ?? DEFAULT_AGENT_RUNTIME : runtime
  const route = locked ? target : fixed ?? prefs?.todoModel ?? { channelId: currentChannel, modelId: currentModel }
  const selectedRoute = route?.channelId && route.modelId ? { channelId: route.channelId, modelId: route.modelId } : undefined
  const unavailable = selectedRoute && available(selectedRoute, agentRuntime) === false
  const checking = !!selectedRoute && !channels && !error
  if (!prefs && !error) return <p role="status">正在加载执行偏好…</p>
  const childModelPolicy = child === 'parent' ? { mode: 'parent' as const } : child === 'fixed' && childRoute ? { mode: 'fixed' as const, route: childRoute } : undefined
  const start = () => {
    if (checking || (!prefs && !locked && !fixed) || unavailable || !route?.channelId || (locked && !target)) return
    void onStart({ todoId: todo.id, expectedUpdatedAt: todo.updatedAt, workspaceId: workspace.id, agentRuntime,
      channelId: route.channelId, modelId: route.modelId ?? undefined, targetSessionId: target?.id,
      presetId: target ? target.presetId : preset || undefined, childModelPolicy: locked ? undefined : childModelPolicy })
  }
  const schedule = () => {
    if (linked) { setForm({ open: true, draft: automationToDraft(linked) }); return }
    if (!prefs) return
    const draft = createEmptyDraft()
    const when = new Date()
    when.setDate(when.getDate() + 1)
    when.setHours(9, 0, 0, 0)
    setForm({ open: true, draft: { ...draft, name: todo.title, workspaceId: workspace.id, linkedTodoId: todo.id,
      prompt: buildTodoAgentPrompt(todo.id, agentRuntime, todo), scheduleType: 'once', scheduledAt: when.getTime(),
      agentRuntime, presetId: target ? target.presetId : preset || undefined, sessionMode: prefs.automationSession ?? 'daily',
      modelPolicy: prefs?.automationModel ? 'workspace' : 'fixed', channelId: prefs?.automationModel?.channelId ?? route?.channelId ?? '',
      modelId: prefs?.automationModel?.modelId ?? route?.modelId ?? undefined, childModelPolicy: locked ? undefined : childModelPolicy } })
  }
  return <div className="space-y-3">
    {error && <div role="alert">{error} <Button size="sm" onClick={() => void retry()}>重新加载</Button></div>}
    <div className="flex rounded-lg bg-muted p-1">
      {(['fresh', 'last', 'bind'] as const).map(key => <button type="button" key={key} disabled={key === 'last' && !todo.lastExecutionSessionId}
        aria-pressed={key === mode} onClick={() => setMode(key)} className={cn('flex-1 rounded-md py-1.5 text-xs disabled:opacity-40', key === mode && 'bg-background font-medium shadow-sm')}>
        {{ fresh: '新建会话', last: '继续上次', bind: '指定会话' }[key]}</button>)}
    </div>
    {mode === 'bind' && <Select value={selected} onValueChange={setSelected}>
      <SelectTrigger aria-label="执行会话"><SelectValue placeholder={options.length ? '选择会话' : '没有可用会话'} /></SelectTrigger>
      <SelectContent>{options.map(s => <SelectItem key={s.id} value={s.id}>{s.title || '未命名会话'}</SelectItem>)}</SelectContent>
    </Select>}
    {locked ? <p className="rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">{target ? `继续「${target.title}」 · ${agentRuntime} · ${target.modelId ?? '沿用原模型'} · ${choices.find(p => p.id === target.presetId)?.name ?? '沿用原预设'}` : mode === 'last' || selected ? '原会话已不可用，请选择其他会话或新建。' : '沿用目标会话的模型和预设。'}</p> : <>
      <Select value={preset || 'default-preset'} onValueChange={v => setPreset(v === 'default-preset' ? '' : v)}>
        <SelectTrigger aria-label="执行预设"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="default-preset">跟随工作区默认预设</SelectItem>{choices.map(p => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectContent>
      </Select>
      <div className="flex min-w-0 items-center justify-between gap-2"><span className="shrink-0 text-xs">主模型 · {agentRuntime}</span>
        <ModelSelector strictProtocolFilter runtime={agentRuntime} showChannelInTrigger externalSelectedModel={route?.channelId && route.modelId ? { channelId: route.channelId, modelId: route.modelId } : null}
          onModelSelect={({ channelId, modelId }) => setFixed({ channelId, modelId })} /></div>
      <Select value={child} onValueChange={setChild}><SelectTrigger aria-label="子代理默认模型"><SelectValue /></SelectTrigger><SelectContent>
        <SelectItem value="workspace">子代理 · 跟随工作区默认</SelectItem><SelectItem value="parent">子代理 · 跟随主模型</SelectItem><SelectItem value="fixed">子代理 · 指定模型</SelectItem>
      </SelectContent></Select>
      {child === 'fixed' && <ModelSelector strictProtocolFilter runtime={agentRuntime} showChannelInTrigger externalSelectedModel={childRoute ?? null} onModelSelect={({ channelId, modelId }) => setChildRoute({ channelId, modelId })} />}
    </>}
    {checking && <p role="status" className="text-xs text-muted-foreground">正在核对模型目录…</p>}
    {unavailable && (locked
      ? <div role="alert" className="space-y-2 text-xs"><p>原会话模型不可用。要新建会话重新选择模型吗？原会话会保留。</p>
          <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => setMode('fresh')}>新建会话并选择模型</Button></div>
      : <ModelRecovery scope="todo" channels={channels} runtime={agentRuntime} original={selectedRoute} disabled={disabled}
          preferred={fixed && prefs?.todoModel ? prefs.todoModel : currentChannel && currentModel ? { channelId: currentChannel, modelId: currentModel } : undefined}
          onChoose={setFixed} />)}
    <div className="flex flex-wrap justify-end gap-2">
      <Button type="button" size="sm" variant="outline" onClick={schedule} disabled={disabled || (!linked && !prefs) || (!linked && todo.status !== 'open')}><Clock size={14} />{linked ? '查看定时任务' : '设为定时执行'}</Button>
      <Button type="button" size="sm" onClick={start} disabled={disabled || checking || (!prefs && !locked && !fixed) || unavailable || todo.status !== 'open' || !route?.channelId || (!locked && child === 'fixed' && !childRoute)}><Bot size={14} />{locked ? '继续执行' : '交给 Agent'}</Button>
    </div>
  </div>
}
