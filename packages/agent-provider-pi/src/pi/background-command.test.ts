import { expect, test } from 'bun:test'
import * as sdk from '@earendil-works/pi-coding-agent'
import type { BackgroundTaskPort } from '@profer/agent-runtime'
import { buildBackgroundCommandResultPrompt, buildBuiltinToolDefinitions, finalizePiToolDefinitions, pendingBackgroundCommandIds } from '../pi-agent-adapter'
import { compactPiToolDefinitions } from './tool-definition-compaction'

const snapshot = { taskId: 'a', command: 'printf ready', toolUseId: 'call', startedAt: 1, status: 'running' as const }
const host: BackgroundTaskPort = {
  begin() { throw Error('unexpected service') }, append() {}, attachProcess() {}, complete() {},
  async startCommand(request) {
    expect(request).toMatchObject({ sessionId: 's', toolUseId: 'call', timeoutMs: 2000, launcher: 'bash', env: { EXAMPLE: 'ok' } })
    await request.onResult?.({ exitCode: 0 } as never)
    return { ...snapshot, proferFileChanges: [{ path: '/repo/background.md', source: 'bash' }] }
  },
  listCommands: () => [snapshot],
  async getOutput(session, id, options) {
    expect([session, id, options]).toEqual(['s', 'a', { block: false }])
    return { output: 'x'.repeat(50000), isComplete: false }
  },
  async stop() {},
}
function tools(port?: BackgroundTaskPort, shellKind: 'posix' | 'wsl' | 'git-bash' = 'posix', deny = false) {
  return compactPiToolDefinitions(buildBuiltinToolDefinitions(sdk, 's', process.cwd(), deny ? async () => ({ behavior: 'deny', message: 'blocked' }) : undefined,
    { env: { EXAMPLE: 'ok' }, shellKind, shellPath: '/bin/bash' }, undefined, undefined, port))
}
const names = ['TaskOutput', 'TaskStop', 'ListBackgroundTasks']
test('后台工具仅对具备后台命令端口的 POSIX Bash 可见', () => {
  for (const group of [tools(), tools(host, 'wsl'), tools(host, 'git-bash'), finalizePiToolDefinitions(tools(host), ['Bash'])]) {
    expect(group.some(tool => names.includes(tool.name))).toBeFalse()
    expect(JSON.stringify(group.map(t => t.parameters))).not.toContain('run_in_background')
  }
})
test.skipIf(process.platform === 'win32')('SDK 后台启动只返回回执，读尾部有界且所有动作先过权限', async () => {
  const group = tools(host)
  const bash = group.find(t => t.name === 'bash')!
  expect(bash.description).toContain('run_in_background')
  const call = (tool: sdk.ToolDefinition, input: object) => tool.execute('call', input, undefined, undefined, undefined!)
  const args = { command: snapshot.command, timeout: 2, run_in_background: true }
  const receipt = await call(bash, args)
  expect(receipt.details).toMatchObject({ ...snapshot, proferFileChanges: [{ path: '/repo/background.md', source: 'bash' }] })
  expect(JSON.stringify(receipt.content)).toContain('不要立即查询')
  // 即使旧上下文仍带等待参数，模型也只能读即时快照。
  const output = await call(group.find(t => t.name === 'TaskOutput')!, { taskId: 'a', block: true, timeoutMs: 30000 })
  expect(JSON.stringify(output.content)).toContain('不要轮询')
  expect(JSON.stringify(output).length).toBeLessThan(40000)
  for (const tool of tools(host, 'posix', true).filter(t => [...names, 'bash'].includes(t.name))) {
    await expect(call(tool, args)).rejects.toThrow('blocked')
  }
})

test('模型能直接看到“后台命令结束后自动唤醒、无需轮询等待”', () => {
  const group = tools(host)
  const bash = group.find(t => t.name === 'bash')!
  expect(bash.description).toContain('run_in_background')
  expect(bash.description).toContain('自动')
  expect(bash.description).toContain('无需轮询')
  const guidelines = ((bash as { promptGuidelines?: string[] }).promptGuidelines ?? []).join('\n')
  expect(guidelines).toContain('run_in_background')
  expect(guidelines).toContain('自动唤醒')
  // 参数描述也要保留，否则压缩 schema 后模型只剩一个无说明的布尔字段。
  const schema = JSON.stringify(bash.parameters)
  expect(schema).toContain('run_in_background')
  expect(schema).toContain('自动唤醒')
  expect(schema).toContain('persistent')
  expect(bash.description).toContain('超预算仅通知')
  const taskOutput = group.find(t => t.name === 'TaskOutput')!
  expect(taskOutput.description).toContain('自动')
  expect(taskOutput.parameters).toHaveProperty('properties', { taskId: expect.anything() })
  expect(bash.description).toContain('结束本轮')
})

test.skipIf(process.platform === 'win32')('普通任务回执引导交还本轮，常驻服务不承诺唤醒', async () => {
  const bash = tools({ ...host,
    async waitForCommand() { throw Error('不应在启动时等待') },
    async startCommand({ persistent }) { return { ...snapshot, kind: persistent ? 'service' : 'task' } },
  }).find(t => t.name === 'bash')!
  const launch = async (persistent: boolean) => JSON.stringify((await bash.execute('call', {
    command: snapshot.command, run_in_background: true, persistent,
  }, undefined, undefined, undefined!)).content)
  const task = await launch(false)
  expect(task).toContain('结束本轮')
  expect(task).toContain('自动唤醒')
  expect(await launch(true)).not.toContain('自动唤醒')
})

test('后台结果提示陈述真实终态、截断超长输出，并明确“启动成功不等于成功”', () => {
  const prompt = buildBackgroundCommandResultPrompt([{
    taskId: 'bg_1', toolUseId: 'call', command: 'bun test --isolate', startedAt: 1,
    status: 'failed', exitCode: 2, summary: '退出码: 2', output: `${'x'.repeat(20_000)}TAIL`,
  }])
  expect(prompt).toContain('<background_command_result>')
  expect(prompt).toContain('命令: bun test --isolate')
  expect(prompt).toContain('状态: failed')
  expect(prompt).toContain('退出码: 2')
  expect(prompt).toContain('启动成功不等于命令成功')
  expect(prompt).toContain('TAIL')
  expect(prompt.length).toBeLessThan(13_000)
})

test('无输出时明确标注，不伪造结果', () => {
  const prompt = buildBackgroundCommandResultPrompt([{
    taskId: 'bg_2', toolUseId: 'call', command: 'true', startedAt: 1, status: 'completed', exitCode: 0, output: '',
  }])
  expect(prompt).toContain('状态: completed')
  expect(prompt).toContain('输出: （无）')
  expect(prompt).not.toContain('说明:')
})

test('只回注本轮启动、尚未汇报的命令；已完成也要补报，他人任务不参与', () => {
  const port = { listCommands: (sessionId: string) => sessionId === 's'
    ? [
        { taskId: 'mine-running', status: 'running' },
        { taskId: 'mine-done', status: 'completed' },
        { taskId: 'service', kind: 'service', status: 'running' },
        { taskId: 'foreign-running', status: 'running' },
      ] as never
    : [] }
  // 已结束但没回注过的命令也要补报，否则本轮内完成的测试结果会丢。
  expect(pendingBackgroundCommandIds(port, 's', new Set(['mine-running', 'mine-done', 'service']))).toEqual(['mine-running', 'mine-done'])
  // 已回注过的不重复汇报。
  expect(pendingBackgroundCommandIds(port, 's', new Set(['mine-running', 'mine-done', 'service']), new Set(['mine-done']))).toEqual(['mine-running'])
  // 用户手动启动的无关任务不参与自动续轮。
  expect(pendingBackgroundCommandIds(port, 's', new Set())).toEqual([])
  // 缺少端口（其他宿主）时不假装能续轮。
  expect(pendingBackgroundCommandIds(undefined, 's', new Set(['mine-running']))).toEqual([])
})
