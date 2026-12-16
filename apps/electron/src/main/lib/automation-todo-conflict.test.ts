import { afterAll, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const original = process.env.PROFER_CONFIG_DIR
const dir = mkdtempSync(join(tmpdir(), 'profer-legacy-todo-'))
process.env.PROFER_CONFIG_DIR = dir
mock.module('./planning-manager', () => ({
  getTodo: () => ({ execution: { status: 'pending' } }),
  getCalendarEvent: () => ({ todoId: 'planned' }),
}))
const manager = await import('./automation-manager')
afterAll(() => {
  if (original === undefined) delete process.env.PROFER_CONFIG_DIR
  else process.env.PROFER_CONFIG_DIR = original
  rmSync(dir, { recursive: true, force: true })
})
test('桌面旧任务关联已有预约的待办时允许保留草稿，禁止并行启动', () => {
  const base = { name: '历史', prompt: '材料', intervalMinutes: 30, scheduleType: 'interval' as const, workspaceId: 'workspace', channelId: 'chan', modelId: 'model' }
  const old = manager.createAutomation({ ...base, active: false, linkedTodoId: 'planned' })
  expect(() => manager.updateAutomation({ id: old.id, active: true })).toThrow('执行安排')
  expect(() => manager.createAutomation({ ...base, linkedCalendarEventId: 'event' })).toThrow('执行安排')
  expect(manager.getAutomation(old.id)?.active).toBe(false)
})
