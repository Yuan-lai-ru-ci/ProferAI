import * as React from 'react'
import { atom, useAtom, useAtomValue, useStore } from 'jotai'
import { Check, ChevronDown, ChevronUp, CircleAlert, ExternalLink, History, Loader2, RefreshCw, Square, Terminal } from 'lucide-react'
import type { BackgroundCommandSnapshot, SessionProcessInfo, SDKBackgroundTaskSummary } from '@profer/shared'
import { sdkBackgroundTasksAtomFamily, agentSessionTaskPanelModeAtomFamily, reviewedBackgroundTaskFailuresAtomFamily } from '@/atoms/agent-atoms'
import { AgentComposerToolTrigger } from '../ai-elements/composer/ComposerTool'
import { ScrollRegion } from '../ai-elements/scroll-region'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@profer/ui/primitives/alert-dialog'
import { toast } from 'sonner'

// history 只保留工具栏的回看入口，不占用输入框上方的空间。
export type TaskPanelMode = 'closed' | 'open' | 'history'
export function TaskHistoryButton({ sessionId }: { sessionId: string }) {
  const [mode, setMode] = useAtom(agentSessionTaskPanelModeAtomFamily(sessionId))
  if (mode !== 'history') return null
  return <AgentComposerToolTrigger label="后台命令历史" tooltip="后台命令历史" onClick={() => setMode('open')}>
    <History className="size-4" />
  </AgentComposerToolTrigger>
}

const TERMINAL_SDK_TASK_STATUSES = new Set(['exited', 'completed', 'failed', 'stopped', 'killed', 'cancelled'])

export function extraSdkTasks(tasks: SDKBackgroundTaskSummary[], taskIds: string[]) {
  const known = new Set(taskIds)
  return tasks.filter(t => t.type !== 'shell' && !known.has(t.id) && !TERMINAL_SDK_TASK_STATUSES.has(t.status))
}

export function activeSdkShellTasks(tasks: SDKBackgroundTaskSummary[], taskIds: string[]) {
  const known = new Set(taskIds)
  return tasks.filter(task => task.type === 'shell' && !known.has(task.id) && !TERMINAL_SDK_TASK_STATUSES.has(task.status))
}

export function sdkTaskServiceCount(tasks: SDKBackgroundTaskSummary[], registered: number, activeIds: string[] = []): number {
  const activeSdk = tasks.filter(task => !TERMINAL_SDK_TASK_STATUSES.has(task.status))
  const sdkIds = new Set(activeSdk.map(task => task.id))
  const agents = new Set(activeSdk.filter(task => task.type !== 'shell').map(task => task.id))
  const shellCount = activeSdk.filter(task => task.type === 'shell').length
  const activeCommands = new Set(activeIds.filter(id => !sdkIds.has(id)))
  return agents.size + Math.max(registered, shellCount) + activeCommands.size
}

export interface SessionProcessInfoWithSdkTask extends SessionProcessInfo { sdkTaskId?: string; description?: string; command?: string; sdkType?: string }

export function serviceUrl(proc: SessionProcessInfoWithSdkTask, remote: boolean): string | undefined {
  if (remote || proc.source !== 'pi-owned' || proc.status === 'pending' || !proc.pid || !proc.startTime) return
  const port = proc.ports[0]
  return port && Number.isInteger(port) && port > 0 && port <= 65535 ? `http://localhost:${port}` : undefined
}

interface TaskRailProps {
  count: number
  failedCount: number
  open: boolean
  onToggle: () => void
  children: React.ReactNode
  latest?: BackgroundCommandSnapshot['status']
}

export function TaskRail({ count, failedCount, open, onToggle, children, latest }: TaskRailProps) {
  const regionId = React.useId()
  const Chevron = open ? ChevronDown : ChevronUp
  const finished = latest === 'completed' ? '后台命令已完成' : latest === 'stopped' ? '后台命令已停止' : '后台命令历史'
  return (
    <section aria-label="后台任务与服务" className="service-rail relative min-w-0 rounded-t-[24px] border-x-[0.5px] border-t-[0.5px] border-border bg-muted/25 pb-5">
      <button type="button" aria-expanded={open} aria-controls={open ? regionId : undefined} onClick={onToggle}
        className="flex h-9 w-full items-center gap-2 rounded-t-[24px] px-4 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-focus/30">
        {count > 0 ? <Loader2 className="size-3.5 shrink-0 animate-spin" />
          : failedCount ? <CircleAlert className="size-3.5 shrink-0 text-destructive" />
            : latest === 'completed' ? <Check className="size-3.5 shrink-0 text-success" /> : <History className="size-3.5 shrink-0" />}
        <span className="flex min-w-0 flex-1 items-center gap-2" aria-live="polite">
          {count > 0 ? <span className="truncate">{count} 个任务运行中</span> : !failedCount && <span className="truncate">{finished}</span>}
          {failedCount > 0 && <span className="shrink-0 text-destructive">{failedCount} 项失败</span>}
        </span>
        <Chevron className="size-3.5 shrink-0" />
      </button>
      {open && <ScrollRegion id={regionId} role="region" aria-label="任务和服务列表"
        className="max-h-[min(32vh,280px)] overflow-y-auto border-t border-border/40 px-2.5 py-1.5 text-xs">
        {children}
      </ScrollRegion>}
    </section>
  )
}

interface RuntimeProcessPanelProps {
  sessionId: string
  remote: boolean
  activeIds: string[]
  finished: BackgroundCommandSnapshot[]
  history: React.ReactNode
  children: React.ReactNode
  viewingOutput: boolean
}

export function RuntimeProcessPanel({ sessionId, remote, activeIds, finished, history, children, viewingOutput }: RuntimeProcessPanelProps) {
  const [mode, setMode] = useAtom(agentSessionTaskPanelModeAtomFamily(sessionId))
  const open = mode === 'open'
  const sdkTasks = useAtomValue(sdkBackgroundTasksAtomFamily(sessionId))
  const extra = extraSdkTasks(sdkTasks, activeIds)
  const [registeredCount, setRegisteredCount] = React.useState(0)
  const [reviewed, setReviewed] = useAtom(reviewedBackgroundTaskFailuresAtomFamily(sessionId))
  const latest = finished[0]
  const failures = finished.filter(t => t.status === 'failed' && !reviewed.includes(t.taskId))
  const count = sdkTaskServiceCount(sdkTasks, registeredCount, activeIds)

  // 折叠时只读归属登记数，完整列表在展开后获取。
  React.useEffect(() => {
    let version = 0
    const refresh = async () => {
      const current = ++version
      try {
        const n = await window.electronAPI.getSessionProcessCount(sessionId)
        if (version === current) setRegisteredCount(n)
      } catch { /* 切换 Core 期间保留上次计数 */ }
    }
    const off = window.electronAPI.onRuntimeProcessesChanged(event => {
      if (event.sessionId === sessionId) void refresh()
    })
    void refresh()
    return () => { version++; off() }
  }, [sessionId])

  const previousCount = React.useRef(0)
  React.useEffect(() => {
    const wasRunning = previousCount.current > 0
    previousCount.current = count
    if (count || failures.length) {
      if (mode === 'history') setMode('closed')
      return
    }
    if (!latest) { setMode('closed'); return }
    if (viewingOutput || (open && !wasRunning) || mode === 'history') return
    const remaining = Math.max(0, (latest.endedAt ?? latest.startedAt) + 3000 - Date.now())
    if (latest.status === 'failed' || !remaining) { setMode('history'); return }
    const timer = window.setTimeout(() => setMode('history'), remaining)
    return () => window.clearTimeout(timer)
  }, [count, failures.length, mode, latest, open, viewingOutput, setMode])

  if (!count && !failures.length && (!latest || mode === 'history' || (mode === 'closed' && latest.status === 'failed'))) return null
  const toggle = () => {
    if (open && failures.length) {
      setReviewed(previous => [...previous, ...failures.map(t => t.taskId)].slice(-64))
    }
    setMode(open ? (count ? 'closed' : 'history') : 'open')
  }
  return (
    <TaskRail count={count} failedCount={failures.length} open={open} onToggle={toggle} latest={latest?.status}>
      {children}
      {extra.length > 0 && <div className="px-1.5 py-1 text-[11px] text-muted-foreground">其他后台任务</div>}
      {extra.map(task => <div key={task.id} className="flex items-center gap-2 px-1.5 py-2">
        <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate" title={task.command || task.description}>{task.command || task.description || task.type}</span>
      </div>)}
      {registeredCount > 0 || sdkTasks.some(task => task.type === 'shell' && !TERMINAL_SDK_TASK_STATUSES.has(task.status))
        ? <Services sessionId={sessionId} remote={remote} sdkTasks={sdkTasks} onCount={setRegisteredCount} /> : null}
      {history}
    </TaskRail>
  )
}

function Services({ sessionId, remote, sdkTasks, onCount }: { sessionId: string; remote: boolean; sdkTasks: SDKBackgroundTaskSummary[]; onCount: (count: number) => void }) {
  const store = useStore()
  const [rows, setRows] = React.useState<SessionProcessInfoWithSdkTask[]>([])
  const [loading, setLoading] = React.useState(false)
  const [pending, setPending] = React.useState<SessionProcessInfoWithSdkTask | null>(null)
  const [stopping, setStopping] = React.useState(false)
  const revision = React.useRef(0)
  const refresh = React.useCallback(async () => {
    const current = ++revision.current
    setLoading(true)
    try {
      const services: SessionProcessInfo[] = await window.electronAPI.listSessionProcesses({
        sessionId,
        sdkShellTasks: sdkTasks.filter((task): task is SDKBackgroundTaskSummary & { type: 'shell' } => task.type === 'shell'),
      })
      if (current !== revision.current) return
      const found = new Set(services.flatMap(proc => proc.sdkTaskId ? [proc.sdkTaskId] : []))
      const merged: SessionProcessInfoWithSdkTask[] = services.map(proc => {
        const task = proc.sdkTaskId ? sdkTasks.find(item => item.id === proc.sdkTaskId) : undefined
        return task ? { ...proc, description: task.description, command: task.command, sdkType: task.type } : proc
      })
      const missingSdk: SessionProcessInfoWithSdkTask[] = activeSdkShellTasks(sdkTasks, [...found]).map(task => ({ sdkTaskId: task.id, name: task.description || 'Shell', description: task.description, command: task.command, cmd: task.command || task.description, ports: [], source: 'sdk' as const }))
      setRows([...merged, ...missingSdk])
      onCount(services.length)
    } catch (error) {
      if (current === revision.current) toast.error('读取服务失败', { description: String(error) })
    } finally {
      if (current === revision.current) setLoading(false)
    }
  }, [sessionId, sdkTasks, onCount])
  React.useEffect(() => {
    void refresh()
    const timer = window.setTimeout(refresh, 3000)
    const off = window.electronAPI.onRuntimeProcessesChanged(event => {
      if (event.sessionId === sessionId) void refresh()
    })
    return () => { revision.current++; window.clearTimeout(timer); off() }
  }, [sessionId, refresh])

  async function visit(url: string) {
    try {
      const { captureBrowserOpenIntent, openBrowserTabManually } = await import('@/lib/browser-tab')
      const intent = captureBrowserOpenIntent(store, sessionId)
      window.electronAPI.setAgentBrowserForeground(sessionId)
      const state = await window.electronAPI.createAgentBrowserTab({ sessionId, url })
      openBrowserTabManually(store, sessionId, state, state.activeTabId, intent)
    } catch (error) { toast.error('打开服务失败', { description: String(error) }) }
  }

  async function stop() {
    if (!pending?.pid || !pending.startTime || stopping) return
    setStopping(true)
    try {
      const { pid, startTime, source } = pending
      const result = await window.electronAPI.killProcess({ sessionId, pid, startTime, source })
      if (!result.ok) toast.error(result.message)
    } catch (error) { toast.error('停止服务失败', { description: String(error) }) }
    finally { setPending(null); setStopping(false); void refresh() }
  }

  return <>
    <div className="flex items-center justify-between pl-1.5 pr-1 text-[11px] text-muted-foreground">
      {remote ? '远程服务' : '本地服务'}
      <button type="button" aria-label="刷新服务" title="刷新服务" className="grid size-7 place-items-center rounded hover:bg-muted" disabled={loading} onClick={refresh}>
        <RefreshCw className={loading ? 'size-3 animate-spin' : 'size-3'} />
      </button>
    </div>
    {rows.map((proc, index) => {
      const canStop = !!proc.pid && !!proc.startTime && proc.source === 'pi-owned' && proc.status !== 'pending'
      const url = serviceUrl(proc, remote)
      const label = proc.command || proc.cmd || proc.name
      return <div key={proc.pid ?? `pending-${index}`} className="flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-0.5 hover:bg-muted/50">
        <span className="grid size-3.5 shrink-0 place-items-center"><span className={`size-1.5 rounded-full ${proc.status === 'pending' ? 'bg-muted-foreground' : 'bg-success'}`} /></span>
        <span className="min-w-0 flex-1 truncate font-mono" title={label}>{label}</span>
        {url ? <button type="button" onClick={() => void visit(url)} title={`在浏览器打开 ${url}`}
          className="inline-flex h-7 shrink-0 items-center gap-1 text-muted-foreground hover:text-foreground">
          localhost:{proc.ports[0]} <ExternalLink className="size-3.5" />
        </button> : <span className="max-w-[40%] truncate text-muted-foreground">{proc.status === 'pending' ? '确认中' : proc.ports.map(port => `:${port}`).join(' ')}</span>}
        {canStop && <button type="button" onClick={() => setPending(proc)} title="停止服务" aria-label={`停止服务 ${label}`}
          className="grid size-7 shrink-0 place-items-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"><Square className="size-3.5" /></button>}
      </div>
    })}
    <AlertDialog open={!!pending} onOpenChange={value => { if (!value && !stopping) setPending(null) }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>停止运行服务？</AlertDialogTitle>
          <AlertDialogDescription>会先尝试正常停止，超时后强制结束整个进程树。</AlertDialogDescription>
        </AlertDialogHeader>
        {pending && <div className="break-all rounded-lg bg-muted/40 p-3 text-xs">
          <p>{pending.cmd || pending.name}（PID {pending.pid}）</p>
          {pending.cwd && <p className="text-muted-foreground">{pending.cwd}</p>}
        </div>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={stopping}>取消</AlertDialogCancel>
          <AlertDialogAction disabled={stopping} onClick={e => { e.preventDefault(); void stop() }}>
            {stopping ? '停止中…' : '停止服务'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>
}
