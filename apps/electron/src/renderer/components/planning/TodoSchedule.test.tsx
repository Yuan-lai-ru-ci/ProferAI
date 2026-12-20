import * as React from 'react'
import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Todo, TodoExecution } from '@profer/shared'
import { TodoSchedule, schedulePatch, immediatePatch } from './TodoSchedule'

const item: Todo = { id: 't', title: '整理评审材料', status: 'open', priority: 'medium', tags: [], sessionLinks: [], reminders: [], createdAt: 1, updatedAt: 1 }
const plan: TodoExecution = { id: 'plan', todoId: 't', startAt: new Date(2026, 11, 16, 14).getTime(), target: { channelId: 'local', modelId: 'offline' }, status: 'pending', workspaceId: 'w' }
function render(execution?: TodoExecution) {
  return renderToStaticMarkup(<TodoSchedule todo={{ ...item, execution }} disabled={false} native controls={() => null} onSave={async () => true} onOpen={() => {}} />)
}

test('原生预约和日程绑定只提供一个时间来源，取消不要求另开表单', () => {
  expect(render()).toContain('安排时间')
  expect(render(plan)).toContain('改期')
  expect(render(plan)).toContain('取消自动执行')
  const event = render({ ...plan, eventId: 'event' })
  expect(event).toContain('跟随日程')
  expect(event).toContain('改期')
  expect(event).not.toContain('定时任务')
})

test('执行中不可再次预约，阻塞可调整，完成一轮后提示查看结果', () => {
  expect(render({ ...plan, status: 'running' })).not.toContain('重新安排')
  expect(render({ ...plan, status: 'blocked', error: '模型不可用' })).toContain('模型不可用')
  const result = render({ ...plan, status: 'succeeded', sessionId: 's' })
  expect(result).toContain('待确认')
  expect(result).toContain('查看执行会话')
})

test('待执行和运行中的详情标明更早的收尾计划，终态不再展示或宣称已送达', () => {
  const arrangement = { startAt: plan.startAt, endAt: plan.startAt + 3600000, remind: false }
  const renderPlan = (status: TodoExecution['status']) => renderToStaticMarkup(<TodoSchedule
    todo={{ ...item, arrangement, dueAt: plan.startAt + 7200000, execution: { ...plan, status } }}
    disabled={false} native controls={() => null} onSave={async () => true} />)
  for (const state of ['pending', 'running'] as const) {
    expect(renderPlan(state)).toContain('15:00 提醒收尾，不强制停止')
    expect(renderPlan(state)).not.toContain('已提醒')
  }
  expect(renderPlan('succeeded')).not.toContain('提醒收尾')
})

test('日程改期保留版本、提醒与执行目标，手动安排无需工作区', () => {
  const arrangement = { startAt: 10, endAt: 20, eventId: 'e', eventUpdatedAt: 3, remind: true }
  expect(schedulePatch({ ...item, arrangement, execution: plan }, 30, 40, { agent: true, remind: true, target: plan.target })).toEqual({ arrangement: { ...arrangement, startAt: 30, endAt: 40 }, execution: { startAt: 30, target: plan.target } })
  expect(schedulePatch(item, 30, undefined, { agent: false, remind: false })).toEqual({ arrangement: { startAt: 30, remind: false } })
  expect(immediatePatch(plan.target, 42)).toEqual({ runNow: true, execution: { startAt: 42, target: plan.target } })
})

test('等待批准时不重试，最近摘要和会话仍可见', () => {
  const html = renderToStaticMarkup(<TodoSchedule todo={{ ...item, execution: { ...plan, status: 'running', waitingForUser: true }, lastExecution: { ...plan, id: 'old', status: 'succeeded', summary: '整理了材料', sessionId: 's' } }} native controls={() => null} disabled={false} onSave={async () => true} onOpen={() => {}} />)
  expect(html).toContain('审批')
  expect(html).toContain('整理了材料')
  expect(html).toContain('查看执行会话')
  expect(html).not.toContain('重试')
})
