import * as React from 'react'
import { test, expect } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createStore, Provider } from 'jotai'
import { TooltipProvider } from '@profer/ui/primitives/tooltip'
import { agentWorkspacesAtom } from '@/atoms/agent-atoms'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { CalendarLink, calendarPlan, type CalendarPlanDraft } from './CalendarTodoPlan'
import { MonthCalendar } from './CalendarWorkspace'
import type { Todo } from '@profer/shared'

const startAt = new Date(2030, 5, 5, 14).getTime()
const todo: Todo = { id: 'todo', title: '材料', notes: '原说明', priority: 'medium', status: 'open', createdAt: 1, updatedAt: 3, tags: [], reminders: [], sessionLinks: [], dueAt: startAt + 3600000 }
const draft: CalendarPlanDraft = { title: '会议', notes: '说明', todoId: todo.id, allDay: false, autoExecuteTodo: false, startAt }
const self = { agent: false, remind: true }

test('普通关联和仅改期不下发授权，新建只填写一次，现有带版本', () => {
  expect(calendarPlan(draft, todo)).toBeUndefined()
  expect(calendarPlan({ ...draft, eventId: 'event' }, todo)).toBeUndefined()
  expect(calendarPlan({ ...draft, plan: self }, todo)).toEqual({ expectedUpdatedAt: 3, remind: true, target: undefined })
  expect(calendarPlan({ ...draft, todoId: '__none__', newTodo: { workspaceId: 'w' }, plan: self })?.create).toEqual({ title: '会议', notes: '说明', workspaceId: 'w' })
  expect(() => calendarPlan({ ...draft, plan: { ...self, agent: true } }, todo)).toThrow()
})

test('月历分别显示开始与截止，日程提供开始时只保留截止标记', () => {
  const render = (eventId?: string) => renderToStaticMarkup(<TooltipProvider><MonthCalendar monthStart={new Date(2030, 5, 1).getTime()} today={0} todos={[{ ...todo, arrangement: { startAt, eventId, remind: false } }]} events={[]} automations={[]} onSelectEvent={() => {}} onSelectTodo={() => {}} /></TooltipProvider>)
  expect(render()).toContain('开始')
  expect(render()).toContain('截止')
  expect(render('meeting')).not.toContain('开始')
})

test('本机新建可选自己处理和 Agent，旧 Core 仅保留普通关联', () => {
  const store = createStore()
  const render = () => renderToStaticMarkup(<Provider store={store}><CalendarLink draft={{ ...draft, plan: self }} todos={[todo]} patch={() => {}} /></Provider>)
  expect(render()).toContain('交给 Agent')
  expect(render()).toContain('新建')
  store.set(coreTargetsAtom, { currentId: 'local', generation: 1, targets: [{ id: 'local', name: '旧版本', kind: 'local', status: 'connected', capabilities: ['planning'] }] })
  expect(render()).not.toContain('安排待办')
  expect(render()).toContain('关联 Todo')
})

test('日程预留结束早于任务截止时，Agent 只预告一次更早的收尾时刻', () => {
  const store = createStore()
  store.set(agentWorkspacesAtom, [{ id: 'w', slug: 'project', name: '项目', createdAt: 1, updatedAt: 1 }])
  const planned = { ...draft, endAt: startAt + 30 * 60_000, plan: { agent: true, remind: false, target: { channelId: 'test' } } }
  const html = renderToStaticMarkup(<Provider store={store}><CalendarLink draft={planned} todos={[{ ...todo, workspaceId: 'w' }]} patch={() => {}} /></Provider>)
  expect(html).toContain('14:30')
  expect(html.match(/提醒收尾/g)).toHaveLength(1)
})

test('执行被领取后版本变化，未保存的授权不能重放', () => {
  const plan = { agent: true, remind: false, version: todo.updatedAt, target: { channelId: 'default' } }
  expect(() => calendarPlan({ ...draft, plan }, { ...todo, updatedAt: 4 })).toThrow()
  expect(calendarPlan({ ...draft, plan }, todo)?.target).toEqual(plan.target)
})
