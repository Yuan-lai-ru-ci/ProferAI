import * as React from 'react'
import { expect, test } from 'bun:test'
import { createStore, Provider } from 'jotai'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Todo } from '@profer/shared'
import { planningSelectedTodoIdAtom, planningTabAtom, todosAtom } from '@/atoms/planning-atoms'
import { PlanningView } from './PlanningView'

for (const standalone of [false, true]) {
  test(`${standalone ? '独立窗' : '主窗'}无工作区待办显示起止标签、安排入口和关联会话`, () => {
    const store = createStore()
    const todo: Todo = {
      id: 'a', title: '校对', status: 'open', priority: 'medium', tags: [], reminders: [], createdAt: 1, updatedAt: 1,
      sessionLinks: [{ sessionId: 'new', firstTouchedAt: 1, lastTouchedAt: 1 }],
      arrangement: { startAt: new Date().setHours(9, 0, 0, 0), remind: false }, dueAt: new Date().setHours(17, 0, 0, 0),
    }
    store.set(todosAtom, [todo])
    store.set(planningTabAtom, 'todos')
    store.set(planningSelectedTodoIdAtom, todo.id)
    const html = renderToStaticMarkup(<Provider store={store}><PlanningView standalone={standalone} /></Provider>)
    expect(html).toContain('今天开始')
    expect(html).toContain('今天截止')
    expect(html).toContain('改期')
    expect(html).toContain('打开关联会话')
    expect(html).toContain('grid-cols-[9rem_minmax(0,1fr)]')
  })
}
