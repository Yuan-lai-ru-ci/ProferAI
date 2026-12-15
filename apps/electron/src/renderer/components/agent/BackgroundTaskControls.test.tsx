import { expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createStore } from 'jotai'
import { Dialog } from '@profer/ui/primitives/dialog'
import { RuntimeProcessPanel, TaskRail, activeSdkShellTasks, extraSdkTasks, serviceUrl, sdkTaskServiceCount } from './RuntimeProcessPanel'
import { ActiveTasksBar } from './ActiveTasksBar'
import { CommandHistory, TaskOutput } from './BackgroundTaskControls'
import { activeTasks, asTask, createCommandAtom, watchOutput } from './background-command-state'

const running = { taskId: 'bg_12345a', toolUseId: 'tool', command: 'bun test', startedAt: 1000, status: 'running' } as const
const failed = { ...running, status: 'failed', endedAt: 3400, exitCode: 2 } as const

test('任务和服务共用一行入口，展开前不挂载明细，失败提示单独保留', () => {
  const render = (open: boolean, count: number, failedCount: number) => renderToStaticMarkup(
    <TaskRail open={open} count={count} failedCount={failedCount} onToggle={() => {}}>
      <span>测试明细</span>
    </TaskRail>,
  )
  const closed = render(false, 3, 1)
  expect(closed.match(/service-rail/g)).toHaveLength(1)
  expect(closed).toContain('3 个任务运行中')
  expect(closed).toContain('1 项失败')
  expect(closed).not.toContain('测试明细')
  expect(render(true, 3, 0)).toContain('测试明细')
  expect(render(false, 0, 1)).not.toContain('运行中')
})

test('打开历史会话时旧命令首帧不占输入区，新完成、未处理失败和运行任务仍可见', () => {
  const completed = { ...running, status: 'completed', endedAt: Date.now() } as const
  const old = { ...completed, endedAt: completed.endedAt - 4000 }
  const render = (command: typeof completed | typeof failed, activeIds: string[] = []) =>
    renderToStaticMarkup(<RuntimeProcessPanel sessionId="history" remote={false} activeIds={activeIds}
      finished={[command]} viewingOutput={false} history={null}>{null}</RuntimeProcessPanel>)
  expect(render(old)).toBe('')
  expect(render(completed)).toContain('后台命令已完成')
  expect(render(failed)).toContain('1 项失败')
  expect(render(old, ['active'])).toContain('1 个任务运行中')
})

test('SDK 摘要不重复计入活跃任务，已结束的任务不占运行数', () => {
  const row = { type: 'shell', id: 'shell', status: 'running', description: 'build' }
  const rows = [row, { ...row, id: 'done', status: 'failed' }, { ...row, id: 'other' }]
  expect(extraSdkTasks(rows, ['shell']).map(t => t.id)).toEqual([])
  expect(sdkTaskServiceCount(rows, 0, ['other'])).toBe(2)
  expect(sdkTaskServiceCount([row], 0, ['shell'])).toBe(1)
  expect(activeSdkShellTasks([row], [])).toEqual([row])
  expect(activeSdkShellTasks([row], ['shell'])).toEqual([])
})

test('只为已确认的本地服务提供浏览器入口', () => {
  const service = { name: 'vite', cmd: 'bun dev', pid: 2, startTime: 1, ports: [5173], source: 'pi-owned' as const }
  expect(serviceUrl(service, false)).toBe('http://localhost:5173')
  expect(serviceUrl(service, true)).toBeUndefined()
  expect(serviceUrl({ ...service, status: 'pending' }, false)).toBeUndefined()
  expect(serviceUrl({ ...service, ports: [] }, false)).toBeUndefined()
})

test('工具先返回仍保留命令，终态先到时迟来的普通任务不会重新显示', () => {
  const task = asTask(running)
  expect(activeTasks([], [running])).toEqual([task])
  expect(activeTasks([task], [running])).toEqual([task])
  expect(activeTasks([task], [failed])).toEqual([])
})

test('并发同名命令有独立操作，失败历史可回看长输出', () => {
  const tasks = activeTasks([], [running, { ...running, taskId: 'bg_98765b' }])
  const output = '<error>' + 'x'.repeat(12000)
  const html = renderToStaticMarkup(<div style={{ width: 320 }}>
    <ActiveTasksBar tasks={tasks} onTaskClick={() => {}} onTaskStop={async () => {}} onTaskOutput={async () => {}} />
    <CommandHistory finished={[failed]} onOutput={() => {}} />
    <Dialog><TaskOutput sessionId="a" task={{ ...asTask(failed), output }} command={failed} cacheOutput={() => {}} /></Dialog>
  </div>)
  for (const task of tasks) {
    expect(html).toContain(`停止任务 ${task.id}`)
    expect(html).toContain(`查看任务 ${task.id} 的输出`)
  }
  expect(html).toContain('失败 · 退出码 2 · 2.4s')
  expect(html).toContain('&lt;error&gt;' + 'x'.repeat(12000))
})

test('其他会话事件、过期列表和卸载后的响应均被隔离', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const requests: Array<(items: Array<typeof running | typeof failed>) => void> = []
  let notify: (id: string) => void = () => {}
  let unsubscribed = false
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: {
    listBackgroundCommands: () => new Promise(resolve => requests.push(resolve)),
    onBackgroundCommandsChanged: (listener: typeof notify) => {
      notify = listener
      return () => { unsubscribed = true }
    },
  } } })
  try {
    const store = createStore()
    const commands = createCommandAtom('a')
    const close = store.sub(commands, () => {})
    notify('b')
    expect(requests).toHaveLength(1)
    notify('a')
    requests[1]!([failed])
    requests[0]!([running])
    await Promise.resolve()
    expect(store.get(commands)).toEqual([failed])
    notify('a')
    close()
    requests[2]!([running])
    await Promise.resolve()
    expect(unsubscribed).toBe(true)
    expect(store.get(commands)).toEqual([failed])
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('关闭旧输出后只接受当前任务的结果', async () => {
  const seen: string[] = []
  const open = (output: string) => watchOutput(async () => ({ output, isComplete: true }), true,
    result => seen.push(result.output), () => seen.push('error'))
  open('old')()
  const close = open('new')
  await Promise.resolve()
  close()
  expect(seen).toEqual(['new'])
})
