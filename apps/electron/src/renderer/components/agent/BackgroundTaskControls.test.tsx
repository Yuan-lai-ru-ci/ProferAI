import { expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createStore } from 'jotai'
import type { BackgroundCommandSnapshot } from '@profer/shared'
import { Dialog } from '@profer/ui/primitives/dialog'
import { RuntimeProcessPanel, TaskRail, activeSdkShellTasks, extraSdkTasks, serviceUrl, sdkTaskServiceCount } from './RuntimeProcessPanel'
import { ActiveTasksBar } from './ActiveTasksBar'
import { CommandHistory, TaskOutput } from './BackgroundTaskControls'
import { activeTasks, asTask, createCommandAtom, watchOutput } from './background-command-state'

const running = { taskId: 'bg_12345a', toolUseId: 'tool', command: 'bun test', startedAt: 1000, status: 'running' } as const
const failed = { ...running, status: 'failed', endedAt: 3400, exitCode: 2 } as const

test('任务和服务共用一行入口，展开前不挂载明细', () => {
  const render = (open: boolean) => renderToStaticMarkup(
    <TaskRail open={open} count={3} onToggle={() => {}}>
      <span>测试明细</span>
    </TaskRail>,
  )
  const closed = render(false)
  expect(closed.match(/service-rail/g)).toHaveLength(1)
  expect(closed).toContain('3 个任务运行中')
  expect(closed).not.toContain('测试明细')
  expect(render(true)).toContain('测试明细')
})

test('失败不显示统计或告警，不覆盖运行状态，也不让旧历史常驻输入区', () => {
  const completed = { ...running, status: 'completed', endedAt: Date.now() } as const
  const old = { ...completed, endedAt: completed.endedAt - 4000 }
  const failures = Array.from({ length: 4 }, (_, i) => ({ ...failed, taskId: `failed-${i}`, endedAt: Date.now() }))
  const render = (finished: BackgroundCommandSnapshot[], activeIds: string[] = []) =>
    renderToStaticMarkup(<RuntimeProcessPanel sessionId="history" remote={false} activeIds={activeIds}
      finished={finished} viewingOutput={false} history={null}>{null}</RuntimeProcessPanel>)
  expect(render([old, failed])).toBe('')
  expect(render([failed])).toBe('')
  expect(render([completed])).toContain('后台命令已完成')
  const history = render(failures)
  expect(history).toContain('后台任务历史')
  expect(history).not.toMatch(/失败|text-destructive|已完成|text-success/)
  const active = render(failures, ['active'])
  expect(active).toContain('1 个任务运行中')
  expect(active).not.toContain('失败')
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

test('服务沿用任务停止入口，折叠时仍显示独立状态', () => {
  const tasks = activeTasks([], [{ ...running, kind: 'service' }])
  const render = (open: boolean) => renderToStaticMarkup(
    <TaskRail open={open} count={1} serviceCount={1} onToggle={() => {}}>
      <ActiveTasksBar tasks={tasks} onTaskClick={() => {}} onTaskStop={async () => {}} />
    </TaskRail>,
  )
  expect(render(false)).toContain('常驻服务运行中')
  expect(render(true)).toContain('停止常驻服务 bg_12345a')
})
