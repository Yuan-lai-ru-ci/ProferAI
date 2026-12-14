import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as sdk from '@earendil-works/pi-coding-agent'
import { buildBackgroundCommandResultPrompt, buildBuiltinToolDefinitions } from '@profer/agent-provider-pi'
import { createExecutionService } from './execution-service'
import { PiBackgroundTaskManager } from './pi-background-task-manager'

// 真实 SDK → 受控执行器 → 任务管理器；每次重建工具，模拟下一轮复用同一个宿主。
test.skipIf(process.platform === 'win32')('后台命令交接后可继续前台操作，跨轮读日志和停止，其他会话不可操作', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'profer-background-'))
  const execution = createExecutionService()
  const manager = new PiBackgroundTaskManager(execution)
  const turn = new AbortController()
  const call = async (sessionId: string, name: string, input: object, signal?: AbortSignal) => {
    const tools = buildBuiltinToolDefinitions(sdk, sessionId, cwd, undefined,
      { env: {}, shellKind: 'posix', shellPath: '/bin/bash' }, undefined, execution, manager)
    const tool = tools.find(t => t.name === name)!
    return tool.execute(crypto.randomUUID(), input, signal, undefined, undefined!)
  }
  try {
    const receipt = await call('a', 'bash', {
      command: 'printf ready > marker && printf running && exec sleep 15',
      timeout: 20, run_in_background: true,
    }, turn.signal)
    turn.abort()
    const [task] = manager.listCommands('a')
    expect(task?.status).toBe('running')
    const taskId = task!.taskId
    expect(JSON.stringify(receipt.content)).toContain(taskId)
    const foreground = await call('a', 'bash', { command: 'while [ ! -f marker ]; do sleep 0.02; done; cat marker', timeout: 2 })
    expect(JSON.stringify(foreground.content)).toContain('ready')
    expect((await call('a', 'TaskOutput', { taskId })).details).toMatchObject({ output: 'running', isComplete: false })
    expect(JSON.stringify((await call('a', 'ListBackgroundTasks', {})).content)).toContain(taskId)
    for (const action of ['TaskOutput', 'TaskStop']) await expect(call('b', action, { taskId })).rejects.toThrow()
    await call('a', 'TaskStop', { taskId })
    expect(manager.listCommands('a')[0]?.status).toBe('stopped')
    expect((await call('a', 'TaskOutput', { taskId })).details).toMatchObject({ status: 'stopped', isComplete: true })
  } finally {
    await manager.disposeCommands()
    rmSync(cwd, { recursive: true, force: true })
  }
})

// 真实进程验证“自动续跑”依赖的两个事实：等待能拿到真实退出码与输出，提示只陈述真实终态。
test.skipIf(process.platform === 'win32')('后台命令终态可被等待，并生成只含真实结果的续轮提示', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'profer-background-wake-'))
  const execution = createExecutionService()
  const manager = new PiBackgroundTaskManager(execution)
  try {
    const receipt = await manager.startCommand({
      sessionId: 'a', toolUseId: 'call', shell: '/bin/bash', cwd,
      command: 'printf "checks passed\\n"; printf "warn line\\n" >&2; exit 4',
    })
    expect(receipt.status).toBe('running')
    const { snapshot, output } = await manager.waitForCommand('a', receipt.taskId)
    expect(snapshot).toMatchObject({ status: 'failed', exitCode: 4 })
    expect(output).toContain('checks passed')
    expect(output).toContain('warn line')
    const prompt = buildBackgroundCommandResultPrompt([{ ...snapshot, output }])
    expect(prompt).toContain('退出码: 4')
    expect(prompt).toContain('checks passed')
    expect(prompt).toContain('启动成功不等于命令成功')
  } finally {
    await manager.disposeCommands()
    rmSync(cwd, { recursive: true, force: true })
  }
})
