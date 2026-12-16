import { expect, mock, test } from 'bun:test'
let target = 'remote'
const calls: string[] = []
mock.module('./core-business-ownership', () => ({ localCoreOwnsBusinessData: () => false }))
mock.module('./core-target-service', () => ({ getCurrentCoreTargetId: () => target }))
mock.module('./config-paths', () => ({ getPlanningDatabasePath: () => { throw new Error('不应访问数据库') } }))
mock.module('./planning-todo-execution', () => ({ desktopTodoExecution: {} }))
mock.module('@profer/agent-runtime', () => ({
  createTodoScheduler: ({ ownsPlanning }: { ownsPlanning: () => boolean }) => ({
    start: () => calls.push('start'), tick: () => calls.push(`tick:${ownsPlanning()}`),
    refresh: () => calls.push(`refresh:${ownsPlanning()}`), dispose: () => calls.push('dispose'),
  }),
}))
const manager = await import('./planning-manager')
test('远端启动不调度，切回本地启动；再次切回重新对账且复用调度器', () => {
  manager.checkDesktopTodoExecutions()
  expect(calls).toEqual([])
  target = 'local'
  manager.checkDesktopTodoExecutions()
  target = 'remote'
  manager.checkDesktopTodoExecutions()
  target = 'local'
  manager.checkDesktopTodoExecutions()
  manager.stopDesktopTodoExecutions()
  expect(calls).toEqual(['start', 'refresh:false', 'tick:true', 'dispose'])
})
