import { atom, useAtomValue } from 'jotai'
import { atomFamily } from 'jotai/utils'
import { Hourglass, Server, Terminal } from 'lucide-react'
import { agentSessionStreamingStateAtomFamily } from '@/atoms/agent-atoms'
import { commandAtomFamily } from './background-command-state'

const waitingAtomFamily = atomFamily((id: string) => atom(get => {
  const stream = get(agentSessionStreamingStateAtomFamily(id))
  return !stream?.running && stream?.backgroundWaiting === true
}))

export function SessionBackgroundMarkers({ sessionId }: { sessionId: string }) {
  const waiting = useAtomValue(waitingAtomFamily(sessionId))
  const commands = useAtomValue(commandAtomFamily(sessionId))
  const task = commands.some(c => c.status === 'running' && c.kind !== 'service')
  const service = commands.some(c => c.status === 'running' && c.kind === 'service')
  if (!waiting && !task && !service) return null
  return <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
    {waiting && <span title="等待后台任务唤醒"><Hourglass size={11} aria-label="等待后台任务唤醒" /></span>}
    {task && <span title="后台命令运行中"><Terminal size={11} aria-label="后台命令运行中" /></span>}
    {service && <span title="常驻服务运行中"><Server size={11} aria-label="常驻服务运行中" /></span>}
  </span>
}
