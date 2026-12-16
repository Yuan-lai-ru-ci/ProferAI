import * as React from 'react'
import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createStore, Provider } from 'jotai'
import { coreTargetsAtom } from '@/atoms/core-target-atoms'
import { TodoExecution, TodoPlanControls } from './TodoExecution'
import type { Todo } from '@profer/shared'

const todo: Todo = { id: 't', title: '材料', priority: 'medium', tags: [], sessionLinks: [], reminders: [], status: 'open', createdAt: 1, updatedAt: 1 }

test('未分配工作区仍可设置提醒，默认自行处理', () => {
  const html = renderToStaticMarkup(<TodoPlanControls disabled={false} value={{ agent: false, remind: false }} onChange={() => {}} />)
  expect(html).toContain('开始时提醒')
  expect(html).toContain('选择工作区')
  expect(html).not.toContain('执行设置')
})

test('本机支持手动安排，旧 Core 提示升级，声明原生能力后开放安排', () => {
  const store = createStore()
  const render = () => renderToStaticMarkup(<Provider store={store}><TodoExecution todo={todo} disabled={false} onSchedule={async () => true} onStart={async () => {}} /></Provider>)
  expect(render()).toContain('安排时间')
  const target = { ...store.get(coreTargetsAtom).targets[0]!, executionOwner: 'core' as const, capabilities: ['planning'] }
  store.set(coreTargetsAtom, { currentId: 'local', generation: 1, targets: [target] })
  expect(render()).toContain('更新 Core')
  store.set(coreTargetsAtom, { currentId: 'local', generation: 2, targets: [{ ...target, capabilities: ['planning', 'planning.todo-execution.v1'] }] })
  expect(render()).toContain('安排时间')
})
