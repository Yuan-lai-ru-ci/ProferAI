import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoreAgentRuntime } from './runtime'
import { CoreProcessHost } from './process-host'

test.skipIf(process.platform === 'win32')('Core 进程面板列出存活登记，并按 PID + 启动时间结束进程树', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-core-process-'))
  const changed: string[] = []
  const host = new CoreProcessHost(root, { onChanged: sessionId => changed.push(sessionId) })
  const child = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
  try {
    // 启动点先登记 pending，确认 PID 后转为 running；两阶段都必须出现在面板上。
    host.registerPending({ sessionId: 'session-a', command: 'sleep 30', cwd: root, launcher: 'bash' })
    expect(await host.list('session-a')).toMatchObject([{ status: 'pending', cmd: 'sleep 30' }])
    expect((await host.list('session-a'))[0]!.pid).toBeUndefined()

    host.registerShell({ sessionId: 'session-a', command: 'sleep 30', cwd: root, launcher: 'bash', pid: child.pid })
    const listed = await host.list('session-a')
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ pid: child.pid, status: 'running', source: 'pi-owned', name: 'Core 服务' })
    expect(typeof listed[0]!.startTime).toBe('number')
    expect(await host.list('other-session')).toEqual([])

    const startTime = listed[0]!.startTime!
    await expect(host.kill('session-a', child.pid, startTime + 1)).rejects.toThrow('该进程不属于本会话或已失效')
    await expect(host.kill('session-a', 999_999_999, startTime)).rejects.toThrow('该进程不属于本会话或已失效')

    const result = await host.kill('session-a', child.pid, startTime)
    expect(result.ok).toBe(true)
    expect(await host.list('session-a')).toEqual([])
    expect(changed).toContain('session-a')
  } finally {
    if (child.exitCode === null) child.kill()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Core native operation 暴露会话进程视图并校验会话', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-core-process-op-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
  try {
    const workspace = runtime.workspaces.createManaged('进程视图')
    const session = runtime.sessions.create({ workspaceId: workspace.id, title: '进程', runtime: 'pi' })
    expect(await runtime.nativeOperations.operation(session.id, 'session_processes')).toEqual([])
    await expect(runtime.nativeOperations.operation(session.id, 'kill_session_process', { pid: 999_999_999, startTime: Date.now() }))
      .rejects.toThrow('该进程不属于本会话或已失效')
    // 未知会话在派发前同步拒绝，不会落到原生操作实现里。
    expect(() => runtime.nativeOperations.operation('missing', 'session_processes')).toThrow('会话不存在或正在删除')
  } finally {
    await runtime.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})
