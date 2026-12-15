import * as React from 'react'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { isChannelEnabledForAnyRuntime, parseGlobalExecutionPreferences, type AgentWorkspace, type ExecutionModelRoute, type WorkspaceExecutionPreferences } from '@profer/shared'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@profer/ui/primitives/select'
import { Button } from '@profer/ui/primitives/button'
import { settingsOpenAtom, settingsTabAtom } from '@/atoms/settings-tab'
import { executionScopeAtom, acceptExecutionAtom, patchPreferences } from '@/atoms/execution-preferences'
import { useExecutionPreferences } from '@/hooks/useExecutionPreferences'
import { agentWorkspacesAtom } from '@/atoms/agent-atoms'

const routes = [
  ['automationModel', '定时任务', '选择跟随默认模型的任务将在下次执行时生效。', '创建时选择'],
  ['todoModel', 'Todo 执行', '用于新建处理会话，续跑保留原模型。', '跟随当前选择'],
  ['childModel', '协作子代理', '岗位和任务均未指定时使用。', '跟随父会话'],
] as const
const sessions = [
  ['automationSession', '定时任务', '仅影响新建任务。', { daily: '按天复用', reuse: '长期续跑', fresh: '每次新建' }],
  ['todoSession', 'Todo 执行', '无可续跑的历史记录时新建会话。', { last: '优先继续上次', fresh: '默认新建' }],
] as const
const keyOf = (r: ExecutionModelRoute) => JSON.stringify([r.channelId, r.modelId])
type Props = { workspace?: AgentWorkspace; global?: boolean }

export function ExecutionPreferences(props: Props) {
  const scope = useAtomValue(executionScopeAtom)
  if (!props.global && !props.workspace) return <p className="text-muted-foreground">请先选择工作区。</p>
  return <Editor key={`${scope}:${props.workspace?.id}`} {...props} />
}

function Editor({ workspace }: Props) {
  const { scope, snapshot, channels, error, retry, catalogError, refresh } = useExecutionPreferences()
  const store = useStore()
  const setWorkspaces = useSetAtom(agentWorkspacesAtom)
  const accept = useSetAtom(acceptExecutionAtom)
  const setTab = useSetAtom(settingsTabAtom)
  const setOpen = useSetAtom(settingsOpenAtom)
  const [saving, setSaving] = React.useState(false)
  const [failure, setFailure] = React.useState('')
  if (!snapshot) return error ? <div role="alert">{error} <Button variant="outline" onClick={() => void retry()}>重新加载</Button></div>
    : <p role="status">正在加载执行偏好…</p>
  const prefs = workspace ? workspace.executionPreferences ?? {} : snapshot.preferences
  const options = (channels ?? []).filter(isChannelEnabledForAnyRuntime).flatMap(channel =>
    channel.models.filter(model => model.enabled).map(model => ({ route: { channelId: channel.id, modelId: model.id }, label: `${channel.name} / ${model.name || model.id}` })))
  const current = () => store.get(executionScopeAtom) === scope
  const save = async (patch?: WorkspaceExecutionPreferences) => {
    if (!current() || saving) return
    const next = patch ? patchPreferences(prefs, patch) : {}
    setSaving(true)
    try {
      if (workspace) {
        const updated = await window.electronAPI.updateAgentWorkspace(workspace.id, { executionPreferences: next, expectedUpdatedAt: workspace.updatedAt })
        if (!current()) return
        const actual = updated.executionPreferences ?? {}
        const keys = new Set([...Object.keys(actual), ...Object.keys(next)] as (keyof WorkspaceExecutionPreferences)[])
        if ([...keys].some(k => JSON.stringify(actual[k]) !== JSON.stringify(next[k]))) throw new Error('当前 Core 未保存该偏好，请检查版本')
        setWorkspaces(items => items.map(item => item.id === updated.id && item.updatedAt <= updated.updatedAt ? updated : item))
      } else {
        // 全局编辑器的“系统默认”删除字段，不产生工作区专用的 null。
        const updated = await window.electronAPI.updateGlobalExecutionPreferences(parseGlobalExecutionPreferences(next), snapshot.updatedAt)
        if (!current()) return
        accept(scope, updated)
      }
      toast.success('已更新执行偏好')
    } catch (error) {
      if (current()) setFailure(error instanceof Error ? error.message : '保存执行偏好失败')
    } finally { setSaving(false) }
  }
  const reload = async () => {
    setSaving(true)
    try {
      if (workspace) {
        const latest = (await window.electronAPI.listAgentWorkspaces()).find(item => item.id === workspace.id)
        if (!current()) return
        if (!latest) throw new Error('工作区已不可用')
        setWorkspaces(items => items.map(item => item.id === latest.id && item.updatedAt <= latest.updatedAt ? latest : item))
      }
      setFailure('')
      await retry()
    } catch (error) { setFailure(error instanceof Error ? error.message : '重新加载失败') }
    finally { setSaving(false) }
  }
  const row = (key: keyof WorkspaceExecutionPreferences, title: string, hint: string, system: string, items: Record<string, string>) => {
    const model = key.endsWith('Model')
    const encode = (value: WorkspaceExecutionPreferences[typeof key]) => typeof value === 'object' && value ? keyOf(value) : value ?? 'system'
    const value = workspace && prefs[key] === undefined ? 'inherit' : encode(prefs[key])
    const inherited = encode(snapshot.preferences[key])
    const label = (id: string) => id === 'system' ? system : items[id] ?? `${channels ? '模型不可用' : '等待模型目录'} · ${JSON.parse(id).join(' / ')}`
    const change = (id: string) => {
      const selection = id === 'inherit' ? undefined : id === 'system' ? (workspace ? null : undefined)
        : model ? options.find(item => keyOf(item.route) === id)?.route : id
      if (model && !selection && id !== 'inherit' && id !== 'system') return
      void save({ [key]: selection })
    }
    return <div key={key} className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
      <div className="min-w-0"><h3 className="text-sm font-medium">{title}</h3><p className="mt-1 text-xs text-muted-foreground">{hint}</p></div>
      <Select disabled={saving || !!failure} value={value} onValueChange={change}>
        <SelectTrigger aria-label={title + (model ? '默认模型' : '会话策略')} className="w-full min-w-0 sm:w-[46%]"><SelectValue /></SelectTrigger>
        <SelectContent>
          {workspace && <SelectItem value="inherit">继承全局 · {label(inherited)}</SelectItem>}
          <SelectItem value="system">系统默认 · {system}</SelectItem>
          {value !== 'inherit' && value !== 'system' && !items[value] && <SelectItem disabled value={value}>{label(value)}</SelectItem>}
          {Object.entries(items).map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  }
  return <div className="mx-auto max-w-4xl space-y-4 pb-8">
    <div className="flex flex-wrap items-center gap-2">
      <p className="mr-auto text-sm text-muted-foreground" role="status">{saving ? '正在保存…' : workspace ? `仅影响工作区「${workspace.name}」` : '适用于当前 Core 中继承全局偏好的工作区。'}</p>
      {workspace && <Button variant="ghost" size="sm" onClick={() => { setTab('execution-preferences'); setOpen(true) }}>管理全局偏好</Button>}
      <Button variant="outline" size="sm" disabled={saving || !!failure || !Object.keys(prefs).length} onClick={() => void save()}>{workspace ? '全部继承' : '恢复系统默认'}</Button>
    </div>
    {failure && <div role="alert" className="text-sm text-destructive">{failure} <Button variant="outline" disabled={saving} onClick={() => void reload()}>重新加载</Button></div>}
    {!channels && (catalogError ? <div role="alert">读取模型目录失败 <Button variant="outline" onClick={refresh}>重试</Button></div> : <p role="status">正在加载模型目录…</p>)}
    <h2 className="text-sm font-medium text-muted-foreground">默认模型</h2>
    <div className="divide-y divide-border/50 rounded-xl border border-border/60 bg-card">
      {routes.map(([key, title, hint, system]) => row(key, title, hint, system, Object.fromEntries(options.map(item => [keyOf(item.route), item.label]))))}
    </div>
    <h2 className="text-sm font-medium text-muted-foreground">默认会话策略</h2>
    <div className="divide-y divide-border/50 rounded-xl border border-border/60 bg-card">
      {sessions.map(([key, title, hint, items]) => row(key, title, hint, 'daily' in items ? items.daily : items.last, items))}
    </div>
  </div>
}
