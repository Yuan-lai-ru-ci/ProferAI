import { expect, test } from 'bun:test'
import { buildGoalToastDescription, GOAL_TOAST_SUMMARY_LENGTH } from './goal-toast'

test('短目标原样展示，只折叠空白', () => {
  expect(buildGoalToastDescription('让 HOOMD 支持\n双活性盘'))
    .toBe('让 HOOMD 支持 双活性盘 · 沿用当前会话上下文与工作历史')
})

test('多段长目标压成单行，不把全文带进 toast', () => {
  const goal = '第一段目标说明。\n\n要回答的问题：在本来就会动的盘床里，用少量盘替换同尺寸颗粒。\n\n【起点】新建独立 worktree 和分支。'
  const description = buildGoalToastDescription(goal)
  expect(description).not.toContain('\n')
  expect(description.endsWith('· 沿用当前会话上下文与工作历史')).toBe(true)
  expect(description).toContain('第一段目标说明。 要回答的问题')
})

test('超长目标在摘要上限处截断并加省略号', () => {
  const goal = '让 HOOMD 支持双活性盘'.repeat(40)
  const description = buildGoalToastDescription(goal)
  const summary = description.slice(0, description.lastIndexOf(' · 沿用当前会话上下文与工作历史'))
  expect(summary.endsWith('…')).toBe(true)
  expect(summary.length).toBeLessThanOrEqual(GOAL_TOAST_SUMMARY_LENGTH + 1)
  expect(description.length).toBeLessThan(goal.length)
})
