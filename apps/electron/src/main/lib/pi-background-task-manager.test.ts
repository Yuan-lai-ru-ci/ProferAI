import { describe, expect, test } from 'bun:test'
import { createExecutionService } from './execution-service'
import { PiBackgroundTaskManager } from './pi-background-task-manager'
import type { RuntimeProcessRecord } from './runtime-process-registry'

function serviceRecord(overrides: Partial<RuntimeProcessRecord> = {}): RuntimeProcessRecord {
  return {
    id: 'task-restore-1',
    sessionId: 'session-restore',
    runtime: 'pi',
    source: 'pi-owned',
    launcher: 'bash',
    likelyService: true,
    command: 'npm run dev',
    cwd: '/tmp/project',
    shellPid: 100,
    pid: 101,
    startTime: 1_700_000_000_000,
    ports: [5173],
    launchedAt: 1_700_000_000_000,
    lastObservedAt: 1_700_000_000_500,
    status: 'running',
    ...overrides,
  }
}

describe('PiBackgroundTaskManager', () => {
  test('按 sessionId + taskId 隔离输出，并保留输出 tail', async () => {
    const manager = new PiBackgroundTaskManager()
    manager.begin('session-1', 'task-1', 'npm run dev')
    manager.append('session-1', 'task-1', 'ready\n')
    manager.complete('session-1', 'task-1', 'completed', '服务已结束')

    await expect(manager.getOutput('session-1', 'task-1')).resolves.toEqual({
      output: 'ready\n',
      isComplete: true,
      status: 'completed',
      summary: '服务已结束',
    })
    await expect(manager.getOutput('session-2', 'task-1')).rejects.toThrow('不存在或不属于当前会话')
  })

  test('阻塞查询等待后台任务进入终态', async () => {
    const manager = new PiBackgroundTaskManager()
    manager.begin('session-1', 'task-1', 'npm run dev')
    setTimeout(() => manager.complete('session-1', 'task-1', 'stopped'), 30)

    await expect(manager.getOutput('session-1', 'task-1', { block: true, timeoutMs: 500 })).resolves.toMatchObject({
      isComplete: true,
      status: 'stopped',
    })
  })

  test('从持久化 registry record 恢复任务句柄，不虚构历史输出', async () => {
    const manager = new PiBackgroundTaskManager()
    manager.hydrate(serviceRecord())

    await expect(manager.getOutput('session-restore', 'task-restore-1')).resolves.toMatchObject({
      output: '',
      isComplete: false,
      status: 'running',
    })
  })

  test('非服务 record 不会被恢复为后台任务', async () => {
    const manager = new PiBackgroundTaskManager()
    manager.hydrate(serviceRecord({ likelyService: false, id: 'short-command' }))

    await expect(manager.getOutput('session-restore', 'short-command')).rejects.toThrow('不存在或不属于当前会话')
  })
})

const request = { sessionId: 's', toolUseId: 't', shell: '/bin/bash', cwd: process.cwd() }

describe.skipIf(process.platform === 'win32')('Pi 本地后台命令', () => {
  test('同命令独立接管，停止只结束指定进程组，另一份保留非零结果', async () => {
    const manager = new PiBackgroundTaskManager(createExecutionService())
    const signal = new AbortController()
    const events: string[] = []
    const results: Array<number | null> = []
    const off = manager.onCommandsChanged(id => events.push(id))
    const input = { ...request, signal: signal.signal, command: 'sleep 1 & echo $!; wait; echo done >&2; exit 7', onResult: (r: { exitCode: number | null }) => { results.push(r.exitCode) } }
    try {
      const [a, b] = await Promise.all([manager.startCommand(input), manager.startCommand(input)])
      signal.abort()
      expect(a.taskId).toStartWith('bg_')
      expect(a.taskId).not.toBe(b.taskId)
      await expect(manager.stop('other', a.taskId)).rejects.toThrow('不属于')
      await expect(manager.getOutput('other', a.taskId)).rejects.toThrow('不属于')
      const { output } = await manager.getOutput('s', a.taskId, { block: true, timeoutMs: 100 })
      expect(output.trim()).toMatch(/^\d+$/)
      const other = await manager.getOutput('s', b.taskId, { block: true, timeoutMs: 100 })
      expect(other.output.trim()).toMatch(/^\d+$/)
      expect(other.output).not.toBe(output)
      expect(events).toHaveLength(2)
      await manager.stop('s', a.taskId)
      await manager.stop('s', a.taskId)
      expect((await manager.getOutput('s', a.taskId)).status).toBe('stopped')
      expect(() => process.kill(Number(output), 0)).toThrow()
      expect((await manager.getOutput('s', b.taskId, { block: true })).output).toContain('done')
      expect(manager.listCommands('s').find(t => t.taskId === b.taskId)).toMatchObject({ status: 'failed', exitCode: 7 })
      expect(events).toEqual(['s', 's', 's', 's'])
      expect(results).toHaveLength(2)
      expect(results).toContain(7)
    } finally {
      off()
      await manager.disposeCommands()
    }
    expect(manager.listCommands('s')).toEqual([])
  })

  test('启动失败与提前取消不登记，超时不是手动停止', async () => {
    const manager = new PiBackgroundTaskManager(createExecutionService())
    const input = { ...request, command: 'sleep 2' }
    await expect(manager.startCommand({ ...input, cwd: '/dev/null/missing' })).rejects.toThrow()
    await expect(manager.startCommand({ ...input, signal: AbortSignal.abort() })).rejects.toThrow()
    expect(manager.listCommands('s')).toEqual([])
    const task = await manager.startCommand({ ...input, timeoutMs: 50 })
    expect(await manager.getOutput('s', task.taskId, { block: true })).toMatchObject({ status: 'failed', summary: expect.stringContaining('超时') })
  })

  test('终态回调可异步返回文件事实，并在查询与通知快照中保留', async () => {
    const manager = new PiBackgroundTaskManager(createExecutionService())
    const completed: Array<{ path: string; source: string }> = []
    const off = manager.onCommandCompleted((_sessionId, task) => {
      const fact = task.proferFileChanges?.[0]
      if (fact) completed.push(fact)
    })
    try {
      const task = await manager.startCommand({
        ...request,
        command: 'printf output',
        async onResult() {
          await Promise.resolve()
          return [{ path: '/workspace/result.md', source: 'bash' }]
        },
      })
      const result = await manager.waitForCommand('s', task.taskId)
      expect(result.snapshot.proferFileChanges).toEqual([{ path: '/workspace/result.md', source: 'bash' }])
      expect(completed).toEqual([{ path: '/workspace/result.md', source: 'bash' }])
    } finally {
      off()
      await manager.disposeCommands('s')
    }
  })

  test('接管前取消、按会话清理和退出期间的迟到启动', async () => {
    const manager = new PiBackgroundTaskManager(createExecutionService())
    const input = { ...request, command: 'sleep 3' }
    const controller = new AbortController()
    const pending = manager.startCommand({ ...input, signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(manager.listCommands('s')).toEqual([])
    try {
      await manager.startCommand(input)
      const other = await manager.startCommand({ ...input, sessionId: 'other' })
      await manager.disposeCommands('s')
      expect(manager.listCommands('s')).toEqual([])
      expect(manager.listCommands('other')).toEqual([other])
      const queued = manager.startCommand(input)
      const closing = manager.disposeCommands()
      await expect(queued).rejects.toThrow()
      await expect(manager.startCommand(input)).rejects.toThrow('退出')
      await closing
      expect(manager.listCommands('other')).toEqual([])
      await expect(manager.startCommand(input)).rejects.toThrow('退出')
    } finally {
      await manager.disposeCommands()
    }
  })

  test('快速完成保留有界尾部，分块 UTF-8 不串流', async () => {
    const manager = new PiBackgroundTaskManager(createExecutionService())
    let completionOutput = ''
    const off = manager.onCommandCompleted((_sessionId, _task, output) => { completionOutput = output })
    const task = await manager.startCommand({ ...request,
      command: `printf '%070000d' 0; printf '\\344'; sleep 0.05; printf '错误' >&2; sleep 0.05; printf '\\270\\255'`,
    })
    const result = await manager.getOutput('s', task.taskId, { block: true })
    expect(result.status).toBe('completed')
    expect(result.output).toStartWith('[前文已截断]\n')
    expect(completionOutput).toStartWith('[前文已截断]\n')
    off()
    expect(result.output.length).toBeLessThan(65_560)
    expect(result.output).toContain('错误')
    expect(result.output).toContain('中')
    expect(result.output).not.toContain('�')
    expect(manager.listCommands('s')[0]?.status).toBe('completed')
  })

  test('等待终态可挂起、可立即返回、可被停止取消，且完成通知只发一次', async () => {
    const manager = new PiBackgroundTaskManager(createExecutionService())
    const completed: Array<{ taskId: string; status: string; output: string }> = []
    const off = manager.onCommandCompleted((_sessionId, task, output) => completed.push({ taskId: task.taskId, status: task.status, output }))
    try {
      const running = await manager.startCommand({ ...request, command: 'printf ready; sleep 0.2; printf done >&2; exit 3' })
      await expect(manager.waitForCommand('other', running.taskId)).rejects.toThrow('不属于')
      const result = await manager.waitForCommand('s', running.taskId)
      expect(result.snapshot).toMatchObject({ status: 'failed', exitCode: 3 })
      expect(result.output).toContain('ready')
      expect(result.output).toContain('done')
      expect(completed).toEqual([{ taskId: running.taskId, status: 'failed', output: 'ready' + 'done' }])
      // 已完成的任务立即返回，不重复发完成通知。
      await expect(manager.waitForCommand('s', running.taskId)).resolves.toMatchObject({ snapshot: { status: 'failed' } })
      expect(completed).toHaveLength(1)

      const slow = await manager.startCommand({ ...request, command: 'sleep 5' })
      const controller = new AbortController()
      const cancelled = manager.waitForCommand('s', slow.taskId, controller.signal)
      controller.abort()
      await expect(cancelled).rejects.toThrow('取消')
      await manager.stop('s', slow.taskId)
    } finally {
      off()
      await manager.disposeCommands()
    }
  })
})

test.skipIf(process.platform === 'win32')('常驻独立登记；脱离前后终态均只通知一次，删除时静默清理', async () => {
  const registered: number[] = []
  const manager = new PiBackgroundTaskManager(createExecutionService(), (_, __, ___, ____, pid, persistent) => {
    if (pid && persistent) registered.push(pid)
    return undefined
  })
  const notices: string[] = []
  manager.onDetachedResult((sessionId, task, output) => notices.push(`${sessionId}:${task.kind}:${task.exitCode}:${output}`))
  try {
    const service = await manager.startCommand({ ...request, persistent: true, command: 'printf ready; exit 3' })
    expect(service.kind).toBe('service')
    expect(registered).toHaveLength(1)
    await manager.waitForCommand('s', service.taskId)
    const short = await manager.startCommand({ ...request, command: 'printf result' })
    await manager.waitForCommand('s', short.taskId)
    manager.detachCommand('s', short.taskId)
    manager.detachCommand('s', short.taskId)
    const long = await manager.startCommand({ ...request, command: 'sleep 5' })
    manager.detachCommand('s', long.taskId)
    expect((await manager.getOutput('s', long.taskId)).status).toBe('running')
  } finally {
    await manager.disposeCommands('s')
  }
  expect(notices).toEqual(['s:service:3:ready', 's:task:0:result'])
})
