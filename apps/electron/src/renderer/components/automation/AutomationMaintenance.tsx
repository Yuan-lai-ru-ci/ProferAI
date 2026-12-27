import { Button } from '@profer/ui/primitives/button'
import { confirmAction } from '@/atoms/confirm-dialog-atom'
import * as React from 'react'
import { toast } from 'sonner'
import { useAtomValue } from 'jotai'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import type { AutomationMaintenanceInput, AutomationOutboxEntry } from '@profer/shared'

interface Mirror { workspaceId: string; pending: boolean; error?: string }
interface Inspection { workspaceId: string; hash: string; count: number; generation: number }

/** 在现有 Automation 列表中显式处理副本冲突及未确认投递。 */
export function AutomationMaintenance(): React.ReactElement {
  const target = useAtomValue(coreTargetsAtom)
  return <CoreAutomationMaintenance key={`${target.currentId}:${target.generation}`} />
}

function CoreAutomationMaintenance(): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [mirrors, setMirrors] = React.useState<Mirror[]>([])
  const [outbox, setOutbox] = React.useState<AutomationOutboxEntry[]>([])
  const [generation, setGeneration] = React.useState<number>()
  const [inspection, setInspection] = React.useState<Inspection>()
  const request = React.useCallback(async <T,>(input: AutomationMaintenanceInput): Promise<{ result: T; coreGeneration: number }> => {
    const value = await window.electronAPI.automationMaintenance(input)
    if (!value || typeof value !== 'object' || !('result' in value) || !('coreGeneration' in value) || typeof value.coreGeneration !== 'number') throw new Error('Core 维护响应无效')
    return value as { result: T; coreGeneration: number }
  }, [])
  const refresh = async (): Promise<void> => {
    const a = await request<Mirror[]>({ operation: 'mirrors' })
    const b = await request<AutomationOutboxEntry[]>({ operation: 'outbox', coreGeneration: a.coreGeneration })
    setMirrors(a.result); setOutbox(b.result); setGeneration(b.coreGeneration); setInspection(undefined)
  }
  React.useEffect(() => {
    if (!open) return
    let live = true
    let latest = 0
    const cleanup = window.electronAPI.onAutomationChanged(() => {
      const version = ++latest
      void request<AutomationOutboxEntry[]>({ operation: 'outbox', coreGeneration: generation }).then(result => {
        if (live && latest === version) setOutbox(result.result)
      }).catch(() => { /* explicit refresh presents errors */ })
    })
    return () => { live = false; cleanup() }
  }, [open, generation, request])
  const perform = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true)
    try { await action() } catch (error) { toast.error(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }
  return <div className="px-2 py-2 text-sm">
    <Button size="sm" variant="secondary" disabled={busy} onClick={() => { setOpen(!open); if (!open) void perform(refresh) }}>项目副本与通知队列</Button>
    {open && <div className="mt-2 space-y-3 rounded-xl bg-muted/40 p-3">
      <Button size="sm" variant="secondary" disabled={busy} onClick={() => void perform(refresh)}>刷新</Button>
      <Button size="sm" variant="secondary" className="ml-2" disabled={busy} onClick={() => void perform(async () => { await request({ operation: 'mirrors_retry', coreGeneration: generation }); await refresh() })}>重试副本同步</Button>
      {mirrors.map(mirror => <div key={mirror.workspaceId} className="space-y-1">
        <div>{mirror.workspaceId} · {mirror.error ?? (mirror.pending ? '待同步' : '已同步')}</div>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void perform(async () => {
          const data = await request<{ hash: string; automations: unknown[] }>({ operation: 'mirror_inspect', workspaceId: mirror.workspaceId, coreGeneration: generation })
          setInspection({ workspaceId: mirror.workspaceId, hash: data.result.hash, count: data.result.automations.length, generation: data.coreGeneration })
        })}>检查项目副本</Button>
      </div>)}
      {inspection && <div className="space-y-2">
        <p>已检查 {inspection.workspaceId}，包含 {inspection.count} 个任务。恢复后任务保持暂停。</p>
        {(['mirror_restore', 'mirror_resolve'] as const).map(operation => <Button size="sm" variant="secondary" key={operation} className="mr-2" disabled={busy} onClick={() => {
          void (async () => {
            const confirmed = await confirmAction({
              title: operation === 'mirror_restore' ? '从项目副本恢复？' : '以 Core 为准解决冲突？',
              description: operation === 'mirror_restore' ? '将项目副本中的较新任务恢复到当前 Core，恢复后任务保持暂停。' : '将使用当前 Core 数据覆盖已检查的项目副本。',
              confirmLabel: operation === 'mirror_restore' ? '恢复' : '覆盖副本',
              variant: operation === 'mirror_restore' ? 'default' : 'destructive',
            })
            if (!confirmed) return
            await perform(async () => { await request({ operation, workspaceId: inspection.workspaceId, expectedHash: inspection.hash, coreGeneration: inspection.generation }); await refresh() })
          })()
        }}>{operation === 'mirror_restore' ? '从项目副本恢复' : '以 Core 为准解决冲突'}</Button>)}
      </div>}
      <div>通知队列（{outbox.length}）</div>
      {outbox.map(item => <div key={item.id} className="space-y-1"><p>{item.automationName} · {item.status}{item.error ? ` · ${item.error}` : ''}</p>
        {item.status === 'uncertain' && <Button size="sm" variant="secondary" disabled={busy} onClick={() => {
          void (async () => {
            const confirmed = await confirmAction({
              title: '确认重试发送通知？',
              description: '该通知可能已经送达，重试可能重复发送。',
              confirmLabel: '继续重试',
              variant: 'default',
            })
            if (!confirmed) return
            await perform(async () => { await request({ operation: 'notification_retry', id: item.id, coreGeneration: generation }); await refresh() })
          })()
        }}>确认并重试通知</Button>}
      </div>)}
    </div>}
  </div>
}
