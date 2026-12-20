import { atom } from 'jotai'
import { atomFamily } from 'jotai/utils'
import type { BackgroundCommandSnapshot, GetTaskOutputResult } from '@profer/shared'
import type { BackgroundTask } from '@/atoms/agent-atoms'

// 侧栏和任务面板共用快照；一个窗口只注册一个 IPC 监听器。
const refreshers = new Map<string, Set<() => void>>()
let unsubscribe: (() => void) | undefined
export const commandAtomFamily = atomFamily(createCommandAtom)

// 生命周期跟随会话视图，重挂时从宿主恢复，不参与普通工具流的清理。
export function createCommandAtom(sessionId: string) {
  const commands = atom<BackgroundCommandSnapshot[]>([])
  commands.onMount = (set) => {
    const api = window.electronAPI
    let revision = 0
    const refresh = async () => {
      const current = ++revision
      try {
        const snapshot = await api.listBackgroundCommands(sessionId)
        if (current === revision) set(snapshot)
      } catch (error) {
        if (current === revision) console.warn('读取后台命令失败', error)
      }
    }
    const listeners = refreshers.get(sessionId) ?? new Set<() => void>()
    listeners.add(refresh)
    refreshers.set(sessionId, listeners)
    unsubscribe ??= api.onBackgroundCommandsChanged(id => refreshers.get(id)?.forEach(fn => fn()))
    void refresh()
    return () => {
      revision++
      listeners.delete(refresh)
      if (!listeners.size) refreshers.delete(sessionId)
      if (!refreshers.size) {
        unsubscribe?.()
        unsubscribe = undefined
      }
    }
  }
  return commands
}

export function asTask(command: BackgroundCommandSnapshot): BackgroundTask {
  return {
    id: command.taskId, kind: command.kind ?? 'task', type: 'shell', toolUseId: command.toolUseId,
    startTime: command.startedAt, elapsedSeconds: 0, intent: command.command,
  }
}

export function activeTasks(tasks: BackgroundTask[], commands: BackgroundCommandSnapshot[]): BackgroundTask[] {
  const byId = new Map(tasks.map(task => [task.id, task]))
  for (const command of commands) {
    if (command.status === 'running') byId.set(command.taskId, asTask(command))
    else byId.delete(command.taskId)
  }
  return [...byId.values()]
}

export function watchOutput(
  read: () => Promise<GetTaskOutputResult>,
  follow: boolean,
  update: (result: GetTaskOutputResult) => void,
  fail: (error: unknown) => void,
): () => void {
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const poll = async () => {
    try {
      const result = await read()
      if (closed) return
      update(result)
      if (follow && !result.isComplete) timer = setTimeout(poll, 1500)
    } catch (error) {
      if (!closed) fail(error)
    }
  }
  void poll()
  return () => {
    closed = true
    clearTimeout(timer)
  }
}
