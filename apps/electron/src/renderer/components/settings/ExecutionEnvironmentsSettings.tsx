/**
 * 设置 → 环境：用户唯一可见的执行目标列表。
 *
 * 主路径不出现 Token、pin、endpoint、隧道或 transport；这些细节由应用在打开环境时处理。
 */
import * as React from 'react'
import { SettingsLoadingRows } from './SettingsLoadingRows'
import { useAtomValue } from 'jotai'
import { toast } from 'sonner'
import { toIpcErrorText } from '@/lib/ipc-error-text'
import { Laptop, Plus, RefreshCw, Trash2 } from 'lucide-react'
import type { EnvironmentCreateInput, EnvironmentKind, EnvironmentUpdateInput, ProferEnvironment } from '@profer/shared'
import { Button } from '@profer/ui/primitives/button'
import { ConfirmDialog } from '@profer/ui/primitives/confirm-dialog'
import { Input } from '@profer/ui/primitives/input'
import { Label } from '@profer/ui/primitives/label'
import { Switch } from '@profer/ui/primitives/switch'
import { Textarea } from '@profer/ui/primitives/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@profer/ui/primitives/select'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { executionEnvironmentPendingAtom, useExecutionEnvironments } from '@/atoms/execution-environment-atoms'
import { environmentDisplayStatus, resolveEnvironmentAction } from '@/lib/execution-environment-display'
import { RemoteCoreSettings } from './RemoteCoreSettings'
import { ENVIRONMENT_KIND_LABELS, formatEnvVars, formatFolders, parseEnvVarsText, parseFoldersText } from '@/lib/execution-environment-form'

interface TargetOption {
  id: string
  name: string
  kind: 'local' | 'remote'
}

function errorMessage(error: unknown): string {
  return toIpcErrorText(error, '环境操作失败')
}

export function ExecutionEnvironmentsSettings(): React.ReactElement {
  const { snapshot: state, refresh: reload, open, openLocal, retry, error } = useExecutionEnvironments()
  const pending = useAtomValue(executionEnvironmentPendingAtom)
  const devices = useAtomValue(coreTargetsAtom)
  const targets = devices.targets.filter(target => target.kind === 'remote' && (!target.endpoints?.length || target.endpoints.some(ep => !ep.label?.startsWith('ssh:'))))
  const [editing, setEditing] = React.useState<ProferEnvironment | 'new' | null>(null)
  const [deleteTarget, setDeleteTarget] = React.useState<ProferEnvironment | null>(null)
  const [deleting, setDeleting] = React.useState(false)
  const busy = Boolean(deleting || pending || state?.openingId)
  const restoring = devices.startup === 'restoring'
  const report = (cause: unknown): void => { toast.error(errorMessage(cause)) }

  const handleDelete = async (environment: ProferEnvironment): Promise<void> => {
    setDeleting(true)
    try {
      await window.electronAPI.deleteEnvironment(environment.id)
      await reload()
      setDeleteTarget(null)
      toast.success('环境已删除')
    } catch (error) {
      toast.error(errorMessage(error))
    } finally { setDeleting(false) }
  }

  const handleSaved = async (): Promise<void> => {
    setEditing(null)
    await reload().catch(error => toast.error(`环境加载失败：${errorMessage(error)}`))
  }

  return (
    <div id="settings-environments-targets" className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold">执行环境</h2>
          <p className="text-sm text-muted-foreground">新建只保存配置。打开环境后，新任务将在所选设备上执行。</p>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void reload().catch(error => toast.error(errorMessage(error)))}>
            <RefreshCw className="size-3.5" aria-hidden="true" />刷新
          </Button>
          <Button size="sm" disabled={busy} onClick={() => setEditing('new')}>
            <Plus className="size-3.5" aria-hidden="true" />新建环境
          </Button>
        </div>
      </div>

      {error && <p role="alert" className="text-sm text-destructive-text">{error}</p>}
      {state && !state.environments.some(e => e.id === state.currentId && e.kind === 'local') && (
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void openLocal().catch(report)}>回到这台电脑</Button>
      )}
      {!state ? (
        !error && <SettingsLoadingRows label="正在加载环境" />
      ) : state.environments.length === 0 ? (
        <p className="text-sm text-muted-foreground">还没有环境。新建一个开始。</p>
      ) : (
        <div className="grid gap-3">
          {state.environments.map(environment => {
            const current = state.currentId === environment.id
            const connection = state.states[environment.id]
            const opening = (state.openingId ?? pending) === environment.id
            const status = environmentDisplayStatus(environment, connection, { current, opening })
            const action = resolveEnvironmentAction(environment, connection, { current, restoring })
            return <div key={environment.id} className="rounded-lg settings-card p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-sm font-medium">
                    <Laptop className="size-4 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate">{environment.name}</span>
                    {current && <span className="shrink-0 text-xs text-muted-foreground">当前</span>}
                  </p>
                  <p className="mt-1 truncate text-xs text-muted-foreground">
                    {ENVIRONMENT_KIND_LABELS[environment.kind]} · {status.label}
                    {' · '}{environment.kind === 'local' ? '随桌面退出' : environment.lifecycle === 'app' ? '随桌面退出' : '常驻'}
                    {' · '}{environment.folders.length} 个文件夹
                    {' · '}{Object.keys(environment.envVars).length} 个变量
                    {environment.kind === 'ssh' && environment.sshHost ? ` · ${environment.sshHost}` : ''}
                  </p>
                  {connection?.error && <p className="mt-1 text-xs text-destructive-text">{connection.error}</p>}
                </div>
                <div className="flex shrink-0 gap-2">
                  {action !== 'noop' && <Button size="sm" variant="outline" disabled={busy}
                    onClick={() => void (action === 'retry' ? retry : open)(environment.id).catch(report)}>
                    {action === 'retry' ? '重试连接' : '打开'}
                  </Button>}
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(environment)}>编辑</Button>
                  <Button size="sm" variant="ghost" disabled={busy} aria-label={`删除环境 ${environment.name}`} onClick={() => setDeleteTarget(environment)}>
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </div>
          })}
        </div>
      )}

      {editing && (
        <EnvironmentEditor
          key={editing === 'new' ? 'new' : editing.id}
          initial={editing === 'new' ? null : editing}
          targets={targets}
          onCancel={() => setEditing(null)}
          onSaved={() => void handleSaved()}
        />
      )}

      <RemoteCoreSettings />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={open => { if (!open && !busy) setDeleteTarget(null) }}
        title="删除环境"
        description={deleteTarget ? `删除「${deleteTarget.name}」？只会移除桌面上的环境配置；不会撤销设备授权或停止远端服务。` : ''}
        confirmLabel="删除"
        loading={busy}
        onConfirm={() => { if (deleteTarget) void handleDelete(deleteTarget) }}
      />
    </div>
  )
}

interface EnvironmentEditorProps {
  initial: ProferEnvironment | null
  targets: TargetOption[]
  onCancel: () => void
  onSaved: () => void
}

function EnvironmentEditor({ initial, targets, onCancel, onSaved }: EnvironmentEditorProps): React.ReactElement {
  const [name, setName] = React.useState(initial?.name ?? '')
  const [kind, setKind] = React.useState<EnvironmentKind>(initial?.kind ?? 'local')
  const [targetId, setTargetId] = React.useState(initial?.targetId && initial.targetId !== 'local' ? initial.targetId : targets.find(target => target.kind === 'remote')?.id ?? '')
  const [sshHost, setSshHost] = React.useState(initial?.sshHost ?? '')
  const [foldersText, setFoldersText] = React.useState(initial ? formatFolders(initial.folders) : '')
  const [worktreeDefault, setWorktreeDefault] = React.useState(initial?.worktreeDefault === true)
  const [envVarsText, setEnvVarsText] = React.useState(initial ? formatEnvVars(initial.envVars) : '')
  const [busy, setBusy] = React.useState(false)

  const save = async (): Promise<void> => {
    setBusy(true)
    try {
      const common = {
        name,
        folders: parseFoldersText(foldersText),
        worktreeDefault,
        envVars: parseEnvVarsText(envVarsText),
      }
      if (initial) {
        const input: EnvironmentUpdateInput = {
          id: initial.id,
          ...common,
          ...(kind === 'paired' ? { targetId } : {}),
          ...(kind === 'ssh' ? { sshHost } : {}),
        }
        await window.electronAPI.updateEnvironment(input)
        toast.success('环境已更新')
      } else {
        const input: EnvironmentCreateInput = {
          ...common,
          kind,
          ...(kind === 'paired' ? { targetId } : {}),
          ...(kind === 'ssh' ? { sshHost } : {}),
        }
        await window.electronAPI.createEnvironment(input)
        toast.success('环境已创建')
      }
      onSaved()
    } catch (error) {
      toast.error(errorMessage(error))
    } finally { setBusy(false) }
  }

  return (
    <section className="settings-card space-y-4 p-4" aria-label={initial ? '编辑环境' : '新建环境'}>
      <h3 className="text-sm font-semibold">{initial ? '编辑环境' : '新建环境'}</h3>
      <div className="grid gap-2">
        <Label htmlFor="environment-name">名称</Label>
        <Input id="environment-name" value={name} onChange={event => setName(event.currentTarget.value)} placeholder="例如：这台电脑 / 开发机 / 构建机" />
      </div>
      <div className="grid gap-2">
        <Label>类型</Label>
        <Select value={kind} disabled={initial !== null} onValueChange={value => setKind(value as EnvironmentKind)}>
          <SelectTrigger><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="local">这台电脑</SelectItem>
            <SelectItem value="paired">已配对设备</SelectItem>
            <SelectItem value="ssh">SSH 主机</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {kind === 'paired' && (
        <div className="grid gap-2">
          <Label>关联设备</Label>
          {!targets.length && <Button size="sm" variant="outline" onClick={() => {
            document.getElementById('environment-pairing')?.focus()
          }}>还没有已配对设备，去配对</Button>}
          <Select disabled={!targets.length} value={targetId} onValueChange={setTargetId}>
            <SelectTrigger><SelectValue placeholder="选择设备" /></SelectTrigger>
            <SelectContent>
              {targets.filter(target => target.kind === 'remote').map(target => <SelectItem key={target.id} value={target.id}>{target.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      )}
      {kind === 'ssh' && (
        <div className="grid gap-2">
          <Label htmlFor="environment-ssh-host">SSH 主机</Label>
          <Input id="environment-ssh-host" value={sshHost} onChange={event => setSshHost(event.currentTarget.value)} placeholder="~/.ssh/config 中的 Host 名" />
          <p className="text-xs text-muted-foreground">填写 SSH 配置中的主机别名。远端可使用支持 serve 的 Profer CLI；旧版自动部署受系统与架构限制。</p>
        </div>
      )}
      <div className="grid gap-2">
        <Label htmlFor="environment-folders">文件夹（每行一个，绝对路径或 ~/ 开头）</Label>
        <Textarea id="environment-folders" rows={3} value={foldersText} onChange={event => setFoldersText(event.currentTarget.value)} placeholder="/Users/you/work" />
        <p className="text-xs text-muted-foreground">当前版本仅保存此配置；会话执行接入后生效。</p>
      </div>
      <div className="flex items-center justify-between gap-3">
        <div>
          <Label htmlFor="environment-worktree">每会话使用独立 git worktree</Label>
          <p className="text-xs text-muted-foreground">默认关闭；仅对 git 仓库中的文件夹生效，执行接入后启用。</p>
        </div>
        <Switch id="environment-worktree" checked={worktreeDefault} onCheckedChange={setWorktreeDefault} />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="environment-env-vars">环境变量（每行 KEY=VALUE）</Label>
        <Textarea id="environment-env-vars" rows={3} value={envVarsText} onChange={event => setEnvVarsText(event.currentTarget.value)} placeholder="PATH=/opt/tools/bin" />
        <p className="text-xs text-muted-foreground">当前版本仅保存此配置；会话执行接入后注入。</p>
      </div>
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>取消</Button>
        <Button size="sm" disabled={busy || (kind === 'paired' && !targetId)} onClick={() => void save()}>{initial ? '保存修改' : '创建环境'}</Button>
      </div>
    </section>
  )
}