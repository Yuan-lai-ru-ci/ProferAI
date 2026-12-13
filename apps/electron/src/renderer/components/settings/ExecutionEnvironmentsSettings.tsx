/**
 * 设置 → 环境：用户唯一可见的执行目标列表。
 *
 * 主路径不出现 Token、pin、endpoint、隧道或 transport；这些细节由应用在打开环境时处理。
 */
import * as React from 'react'
import { SettingsLoadingRows } from './SettingsLoadingRows'
import { useAtom } from 'jotai'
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
import { executionEnvironmentsAtom } from '@/atoms/execution-environments'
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
  const [state, setState] = useAtom(executionEnvironmentsAtom)
  const [targets, setTargets] = React.useState<TargetOption[]>([])
  const [editing, setEditing] = React.useState<ProferEnvironment | 'new' | null>(null)
  const [deleteTarget, setDeleteTarget] = React.useState<ProferEnvironment | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [loadError, setLoadError] = React.useState('')

  const reload = React.useCallback(async (): Promise<void> => {
    setLoadError('')
    const [list, snapshot] = await Promise.all([window.electronAPI.listEnvironments(), window.electronAPI.listCoreTargets()])
      .catch(error => {
        setLoadError(errorMessage(error))
        throw error
      })
    setState({ ...list, loaded: true })
    setTargets(snapshot.targets.map(target => ({ id: target.id, name: target.name, kind: target.kind })))
  }, [setState])

  React.useEffect(() => {
    void reload().catch(error => toast.error(`环境加载失败：${errorMessage(error)}`))
  }, [reload])

  const handleOpen = async (environment: ProferEnvironment): Promise<void> => {
    setBusy(true)
    try {
      await window.electronAPI.openEnvironment(environment.id)
      await reload()
      toast.success(`已打开环境：${environment.name}`)
    } catch (error) {
      toast.error(errorMessage(error))
    } finally { setBusy(false) }
  }

  const handleDelete = async (environment: ProferEnvironment): Promise<void> => {
    setBusy(true)
    try {
      const list = await window.electronAPI.deleteEnvironment(environment.id)
      setState({ ...list, loaded: true })
      setDeleteTarget(null)
      toast.success('环境已删除')
    } catch (error) {
      toast.error(errorMessage(error))
    } finally { setBusy(false) }
  }

  const handleSaved = async (): Promise<void> => {
    setEditing(null)
    await reload().catch(error => toast.error(`环境加载失败：${errorMessage(error)}`))
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold">环境</h2>
          <p className="text-sm text-muted-foreground">会话在所选环境中执行；线路、凭据与端口由应用自动处理。</p>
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

      {!state.loaded ? (
        loadError ? <p role="alert" className="text-sm text-destructive">{loadError}</p> : <SettingsLoadingRows label="正在加载环境" />
      ) : state.environments.length === 0 ? (
        <p className="text-sm text-muted-foreground">还没有环境。新建一个开始。</p>
      ) : (
        <div className="grid gap-3">
          {state.environments.map(environment => (
            <div key={environment.id} className="rounded-lg settings-card p-4">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-sm font-medium">
                    <Laptop className="size-4 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate">{environment.name}</span>
                    {state.currentId === environment.id && <span className="shrink-0 text-xs text-muted-foreground">当前</span>}
                  </p>
                  <p className="mt-1 truncate text-xs text-muted-foreground">
                    {ENVIRONMENT_KIND_LABELS[environment.kind]}
                    {' · '}{environment.kind === 'local' ? '随桌面退出' : environment.lifecycle === 'app' ? '随桌面退出' : '常驻'}
                    {' · '}{environment.folders.length} 个文件夹
                    {' · '}{Object.keys(environment.envVars).length} 个变量
                    {environment.kind === 'ssh' && environment.sshHost ? ` · ${environment.sshHost}` : ''}
                  </p>
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void handleOpen(environment)}>打开</Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(environment)}>编辑</Button>
                  <Button size="sm" variant="ghost" disabled={busy} aria-label={`删除环境 ${environment.name}`} onClick={() => setDeleteTarget(environment)}>
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {editing && (
        <EnvironmentEditor
          initial={editing === 'new' ? null : editing}
          targets={targets}
          onCancel={() => setEditing(null)}
          onSaved={() => void handleSaved()}
        />
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={open => { if (!open && !busy) setDeleteTarget(null) }}
        title="删除环境"
        description={deleteTarget ? `删除「${deleteTarget.name}」？只会移除桌面上的环境配置；已配对的设备授权与远端 Core 保持不动。` : ''}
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
        <Input id="environment-name" value={name} onChange={event => setName(event.currentTarget.value)} placeholder="例如：这台电脑 / 备用内核 / 构建机" />
      </div>
      <div className="grid gap-2">
        <Label>类型</Label>
        <Select value={kind} disabled={initial !== null} onValueChange={value => setKind(value as EnvironmentKind)}>
          <SelectTrigger><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="local">这台电脑</SelectItem>
            <SelectItem value="paired">已配对内核</SelectItem>
            <SelectItem value="ssh">SSH 主机</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {kind === 'paired' && (
        <div className="grid gap-2">
          <Label>关联内核</Label>
          <Select value={targetId} onValueChange={setTargetId}>
            <SelectTrigger><SelectValue placeholder="选择内核" /></SelectTrigger>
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
          <p className="text-xs text-muted-foreground">当前仅支持与桌面同平台同架构的远端（macOS ⇄ macOS、Linux ⇄ Linux）；Windows 桌面暂不支持 SSH 环境。</p>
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
        <Button size="sm" disabled={busy} onClick={() => void save()}>{initial ? '保存修改' : '创建环境'}</Button>
      </div>
    </section>
  )
}