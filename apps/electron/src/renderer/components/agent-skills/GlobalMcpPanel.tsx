import { coreTargetsAtom, coreResourceAccess, coreResourceAccessMessage } from '@/atoms/core-target-atoms'
import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import { Button } from '@profer/ui/primitives/button'
import { ConfirmDialog } from '@profer/ui/primitives/confirm-dialog'
import { Sheet, SheetContent, SheetTitle } from '@profer/ui/primitives/sheet'
import type { AgentWorkspace, GlobalMcpDefinition, McpServerEntry } from '@profer/shared'
import { workspaceCapabilitiesVersionAtom } from '@/atoms/agent-atoms'
import { WorkspaceMultiSelect } from './WorkspaceMultiSelect'
import { McpServerForm } from '../settings/McpServerForm'

interface Props {
  workspaces: AgentWorkspace[]
  search: string
  open: boolean
  setOpen: (value: boolean) => void
}

/** Remount on target generation: private entries, drafts and pending handlers never cross Core. */
export function GlobalMcpPanel(props: Props): React.ReactElement {
  const target = useAtomValue(coreTargetsAtom)
  const accessKey = ['listGlobalMcpServers', 'saveGlobalMcpServer', 'deleteGlobalMcpServer'].map(operation => coreResourceAccess(target, operation)).join(':')
  return <TargetGlobalMcpPanel key={`${target.currentId}:${target.generation}:${accessKey}`} {...props} />
}

export function TargetGlobalMcpPanel({ workspaces, search, open, setOpen }: Props): React.ReactElement {
  const target = useAtomValue(coreTargetsAtom)
  const listAccess = coreResourceAccess(target, 'listGlobalMcpServers')
  const saveAccess = coreResourceAccess(target, 'saveGlobalMcpServer')
  const deleteAccess = coreResourceAccess(target, 'deleteGlobalMcpServer')
  const listMessage = coreResourceAccessMessage(listAccess)
  const saveMessage = coreResourceAccessMessage(saveAccess)
  const deleteMessage = coreResourceAccessMessage(deleteAccess)
  const [items, setItems] = React.useState<GlobalMcpDefinition[]>([])
  const [loaded, setLoaded] = React.useState(false)
  const [editing, setEditing] = React.useState<GlobalMcpDefinition | null>(null)
  const [ids, setIds] = React.useState<string[]>([])
  const [deleting, setDeleting] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [revision, refresh] = React.useReducer(n => n + 1, 0)
  const active = React.useRef(true)
  React.useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  const bump = useSetAtom(workspaceCapabilitiesVersionAtom)
  React.useEffect(() => {
    setItems([])
    setLoaded(false)
    if (listMessage) return
    let current = true
    void window.electronAPI.listGlobalMcpServers().then(
      list => { if (current) { setItems(list); setLoaded(true) } },
      () => { if (current) toast.error('读取所属 Core 的全局 MCP 失败') },
    )
    return () => { current = false }
  }, [revision, listMessage])
  const close = () => { if (active.current) { setOpen(false); setEditing(null); setIds([]) } }
  const changed = () => { if (active.current) { refresh(); bump(v => v + 1) } }
  const visible = items.filter(item => item.name.toLowerCase().includes(search))
  const edit = (item: GlobalMcpDefinition) => {
    if (saveMessage) return
    setEditing(item)
    setIds(item.workspaceIds)
    setOpen(true)
  }
  const save = async (name: string, entry: McpServerEntry) => {
    if (!active.current) throw new Error('Core 已切换，资源请求目标已过期')
    if (saveMessage) throw new Error(saveMessage)
    setBusy(true)
    try {
      await window.electronAPI.saveGlobalMcpServer({ name, entry, workspaceIds: ids }, editing ? 'update' : 'create')
    } catch (error) {
      if (active.current) toast.error(error instanceof Error ? error.message : '保存全局 MCP 失败')
      throw error
    } finally {
      if (active.current) setBusy(false)
    }
  }
  const remove = async () => {
    if (!active.current || deleteMessage || !deleting || busy) return
    setBusy(true)
    try {
      await window.electronAPI.deleteGlobalMcpServer(deleting)
      if (active.current) { setDeleting(null); changed() }
    } catch (error) {
      if (active.current) toast.error(error instanceof Error ? error.message : '删除全局 MCP 失败')
    } finally {
      if (active.current) setBusy(false)
    }
  }

  if (listMessage) return <p role="status" className="text-sm text-muted-foreground">{listMessage}</p>

  return (
    <section aria-label="全局 MCP" className="space-y-3">
      <p className="text-sm text-muted-foreground">
        只有勾选的工作区会使用此配置；新工作区不会自动继承。同名时使用完整的工作区配置。
      </p>
      {saveMessage && <p role="status">{saveMessage}</p>}
      {visible.map(item => (
        <div key={item.name} className="flex items-center gap-3 rounded-lg bg-muted/40 p-3">
          <strong className="flex-1 truncate">{item.name}</strong>
          <span className="text-xs text-muted-foreground">{item.entry.type} · {item.entry.enabled ? '已启用' : '已停用'} · {item.workspaceIds.length} 个工作区</span>
          <Button variant="outline" disabled={Boolean(saveMessage)} onClick={() => edit(item)}>编辑</Button>
          <Button variant="ghost" disabled={Boolean(deleteMessage)} title={deleteMessage ?? undefined} onClick={() => setDeleting(item.name)}>删除</Button>
        </div>
      ))}
      {!visible.length && <p className="text-sm text-muted-foreground">{!loaded ? '正在读取所属 Core 的全局 MCP…' : search ? '没有匹配的全局 MCP' : '尚无全局 MCP'}</p>}
      <Sheet open={open && !saveMessage} onOpenChange={next => { if (!next && !busy) close() }}>
        <SheetContent hideClose aria-describedby={undefined} className="overflow-y-auto sm:max-w-[560px] space-y-4">
          <SheetTitle>全局 MCP 配置</SheetTitle>
          {open && !saveMessage && <>
            <fieldset disabled={busy} className="space-y-2">
              <legend className="font-medium">允许使用的工作区</legend>
              <WorkspaceMultiSelect workspaces={workspaces} valueKey="id" values={ids} onChange={setIds} />
            </fieldset>
            <McpServerForm
              server={editing}
              onCancel={() => { if (!busy) close() }}
              onSaved={() => { close(); changed() }}
              onGlobalSave={save}
            />
          </>}
        </SheetContent>
      </Sheet>
      <ConfirmDialog
        open={deleting !== null && !deleteMessage}
        onOpenChange={next => { if (!next && !busy) setDeleting(null) }}
        title={`删除全局 MCP「${deleting}」？`}
        description="所有引用它的工作区将失去此服务。本地同名配置不会删除。"
        confirmLabel="删除"
        loadingLabel="删除中…"
        loading={busy}
        onConfirm={remove}
      />
    </section>
  )
}
