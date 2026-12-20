import * as React from 'react'
import type { BackgroundCommandSnapshot } from '@profer/shared'
import { ScrollRegion } from '../ai-elements/scroll-region'
import { formatElapsed, shortenId } from './TaskBadge'
import { activeTasks, asTask, commandAtomFamily, watchOutput } from './background-command-state'
import { RuntimeProcessPanel } from './RuntimeProcessPanel'
import { useAtom, useAtomValue } from 'jotai'
import { toast } from 'sonner'
import { FileOutput, Loader2 } from 'lucide-react'
import { backgroundTasksAtomFamily, type BackgroundTask } from '@/atoms/agent-atoms'
import { ActiveTasksBar } from './ActiveTasksBar'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@profer/ui/primitives/alert-dialog'
import { Dialog, DialogContent, DialogTitle } from '@profer/ui/primitives/dialog'

interface BackgroundTaskControlsProps {
  sessionId: string
  remote: boolean
}

export function BackgroundTaskControls(props: BackgroundTaskControlsProps): React.ReactElement | null {
  return <SessionTasks key={props.sessionId} {...props} />
}

function SessionTasks({ sessionId, remote }: BackgroundTaskControlsProps) {
  const commands = useAtomValue(commandAtomFamily(sessionId))
  const [tasks, setTasks] = useAtom(backgroundTasksAtomFamily(sessionId))
  const [pendingStop, setPendingStop] = React.useState<BackgroundTask | null>(null)
  const [stopping, setStopping] = React.useState(false)
  const [outputTask, setOutputTask] = React.useState<BackgroundTask | null>(null)
  const mounted = React.useRef(false)
  React.useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const active = activeTasks(tasks, commands)
  const finished = commands.filter(command => command.status !== 'running')
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
  const selected = commands.find(command => command.taskId === outputTask?.id)
  const pendingEnded = finished.some(command => command.taskId === pendingStop?.id)
  React.useEffect(() => {
    if (pendingEnded) setPendingStop(null)
  }, [pendingEnded])

  const cacheOutput = React.useCallback((id: string, output: string) => {
    setTasks(previous => previous.map(item => item.id === id ? { ...item, output } : item))
  }, [setTasks])

  const stopTask = React.useCallback(async () => {
    if (!pendingStop || stopping || pendingEnded) return
    setStopping(true)
    try {
      await window.electronAPI.stopTask({ sessionId, taskId: pendingStop.id, type: pendingStop.type })
      if (!commands.some(command => command.taskId === pendingStop.id)) {
        setTasks((previous) => previous.filter((task) => task.id !== pendingStop.id))
      }
      if (!mounted.current) return
      toast.success('已发送停止请求')
      setPendingStop(null)
    } catch (error) {
      if (!mounted.current) return
      toast.error('停止后台任务失败', { description: error instanceof Error ? error.message : String(error) })
    } finally {
      if (mounted.current) setStopping(false)
    }
  }, [pendingStop, stopping, pendingEnded, commands, sessionId, setTasks])

  const handleTaskClick = React.useCallback((toolUseId: string) => {
    const target = document.querySelector<HTMLElement>(`[data-tool-use-id="${CSS.escape(toolUseId)}"]`)
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [])

  return (
    <>
      <RuntimeProcessPanel sessionId={sessionId} remote={remote}
        serviceCount={active.filter(task => task.kind === 'service').length}
        activeIds={active.map(task => task.id)} finished={finished} viewingOutput={!!outputTask}
        history={finished.length > 0 && <CommandHistory finished={finished} onOutput={setOutputTask} />}>
        {active.length > 0 && <div className="px-1.5 py-1 text-[11px] text-muted-foreground">后台任务</div>}
        <ActiveTasksBar tasks={active} onTaskClick={handleTaskClick}
          onTaskStop={async task => setPendingStop(task)} onTaskOutput={async task => setOutputTask(task)} />
      </RuntimeProcessPanel>

      <AlertDialog open={pendingStop !== null} onOpenChange={(open) => !open && !stopping && setPendingStop(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{pendingStop?.kind === 'service' ? '停止常驻服务？' : '停止后台任务？'}</AlertDialogTitle>
            <AlertDialogDescription className="line-clamp-4 break-all">
              {pendingStop?.intent || '将停止选中的后台任务。'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={stopping}>取消</AlertDialogCancel>
            <AlertDialogAction disabled={stopping} onClick={(event) => { event.preventDefault(); void stopTask() }}>
              {stopping && <Loader2 className="mr-2 size-4 animate-spin" />}
              停止任务
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={outputTask !== null} onOpenChange={(open) => { if (!open) setOutputTask(null) }}>
        <DialogContent className="flex max-h-[80vh] w-[min(900px,92vw)] flex-col gap-3">
          {outputTask && <TaskOutput key={outputTask.id} sessionId={sessionId} task={outputTask}
            command={selected} cacheOutput={cacheOutput} />}
        </DialogContent>
      </Dialog>
    </>
  )
}

function commandLabel(command: BackgroundCommandSnapshot): string {
  const status = { running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止' }[command.status]
  const exit = command.exitCode == null ? '' : ` · 退出码 ${command.exitCode}`
  const elapsed = command.endedAt == null ? '' : ` · ${formatElapsed((command.endedAt - command.startedAt) / 1000)}`
  return status + exit + elapsed
}

export function TaskOutput({ sessionId, task, command, cacheOutput }: {
  sessionId: string
  task: BackgroundTask
  command?: BackgroundCommandSnapshot
  cacheOutput: (id: string, output: string) => void
}) {
  const [output, setOutput] = React.useState(task.output)
  const [error, setError] = React.useState<string>()
  const [retry, setRetry] = React.useState(0)
  const region = React.useRef<HTMLDivElement>(null)
  const follow = React.useRef(true)
  const status = command?.status
  React.useEffect(() => {
    setError(undefined)
    return watchOutput(
      () => window.electronAPI.getTaskOutput({ sessionId, taskId: task.id }),
      status === 'running',
      result => {
        setOutput(result.output)
        if (!status) {
          cacheOutput(task.id, result.output)
          if (result.status && result.status !== 'running') {
            toast.info(`任务状态：${result.status}`, { description: result.summary })
          }
        }
      },
      reason => setError(reason instanceof Error ? reason.message : '读取任务输出失败'),
    )
  }, [sessionId, task.id, status, cacheOutput, retry])

  React.useLayoutEffect(() => {
    if (status && region.current && follow.current) region.current.scrollTop = region.current.scrollHeight
  }, [output, status])

  return <>
    <DialogTitle className="flex min-w-0 items-center gap-2 pr-6 text-sm">
      <FileOutput className="size-4 shrink-0" />
      <span className="truncate" title={task.intent}>{task.intent || `${task.type === 'shell' ? 'Shell' : 'Agent'} 后台任务输出`}</span>
    </DialogTitle>
    {command && <p role="status" className="text-xs text-muted-foreground">{shortenId(command.taskId)} · {commandLabel(command)} · 末段输出</p>}
    {command?.status === 'failed' && command.summary && command.exitCode == null && (
      <p className="line-clamp-3 break-all text-xs text-destructive">{command.summary}</p>
    )}
    {error && <p role="alert" className="text-sm text-destructive">{error} <button type="button" className="underline" onClick={() => setRetry(n => n + 1)}>重试</button></p>}
    {output === undefined && !error && <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="size-3 animate-spin" />正在读取任务输出</div>}
    {output !== undefined && <ScrollRegion ref={region} tabIndex={0} aria-label="任务输出" role="region"
      onScroll={({ currentTarget: el }) => { follow.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 8 }}
      className="max-h-[60vh] min-h-24 overflow-auto rounded-md border border-border/60 bg-muted/20 p-3 text-xs text-foreground/80">
      <pre className="whitespace-pre-wrap [overflow-wrap:anywhere]">{output || '暂无可用输出'}</pre>
    </ScrollRegion>}
  </>
}

export function CommandHistory({ finished, onOutput }: {
  finished: BackgroundCommandSnapshot[]
  onOutput: (task: BackgroundTask) => void
}) {
  return (
    <details className="min-w-0 px-1.5 text-xs text-muted-foreground" open>
      <summary className="cursor-pointer py-1.5 hover:text-foreground">已结束的命令 · {finished.length}</summary>
      {finished.map(command => (
        <button key={command.taskId} type="button" title={command.command}
          onClick={() => onOutput(asTask(command))}
          className="flex w-full items-center gap-2 rounded py-1.5 text-left hover:bg-muted focus-visible:outline-offset-[-2px]">
          <FileOutput className="size-3.5 shrink-0" />
          <span className="truncate font-mono text-foreground">{command.command}</span>
          <span className={`ml-auto shrink-0 text-[11px] tabular-nums ${command.status === 'failed' ? 'text-destructive' : ''}`}>{commandLabel(command)}</span>
        </button>
      ))}
    </details>
  )
}
