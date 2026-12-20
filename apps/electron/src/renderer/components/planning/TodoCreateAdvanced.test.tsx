import * as React from 'react'
import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createStore, Provider } from 'jotai'
import { advancedTodoIssue, emptyAdvancedDraft, TodoCreateAdvanced, TodoCreateAdvancedToggle } from './TodoCreateAdvanced'

const workspace = { id: 'w1', name: '项目 A', slug: 'project-a', createdAt: 1, updatedAt: 1 }
const tag = { id: 't1', name: '待评审', createdAt: 1, updatedAt: 1 }

function props(overrides: Partial<Parameters<typeof TodoCreateAdvanced>[0]> = {}) {
  return {
    advanced: false,
    tags: [tag],
    agentWorkspaces: [workspace],
    draft: emptyAdvancedDraft('all'),
    patch: () => {},
    dueAt: undefined as number | undefined,
    issue: '',
    disabled: false,
    ...overrides,
  }
}

test('高级入口默认存在且收起，折叠时无已设置圆点', () => {
  const html = renderToStaticMarkup(<TodoCreateAdvancedToggle advanced={false} edited={false} onToggleAdvanced={() => {}} />)
  expect(html).toContain('高级')
  expect(html).toContain('aria-expanded="false"')
  expect(html).not.toContain('已设置')
})

test('折叠但已有填写内容时显示“已设置”圆点', () => {
  const html = renderToStaticMarkup(<TodoCreateAdvancedToggle advanced={false} edited onToggleAdvanced={() => {}} />)
  expect(html).toContain('已设置')
})

test('展开后呈现描述/标签/项目/安排时间与执行配置', () => {
  const future = new Date(2030, 5, 5, 14).getTime()
  const html = renderToStaticMarkup(<Provider store={createStore()}><TodoCreateAdvanced {...props({ advanced: true, draft: { ...emptyAdvancedDraft('all'), start: future } })} /></Provider>)
  expect(html).toContain('描述')
  expect(html).toContain('标签')
  expect(html).toContain('执行项目')
  expect(html).toContain('安排时间')
  expect(html).toContain('开始时提醒')
})

test('有冲突时显示错误提示并带 role=alert', () => {
  const html = renderToStaticMarkup(<Provider store={createStore()}><TodoCreateAdvanced {...props({ issue: '预留结束时间要晚于开始时间' })} /></Provider>)
  expect(html).toContain('预留结束时间要晚于开始时间')
  expect(html).toContain('role="alert"')
})


test('高级安排不允许倒置时段、过期自动开始或缺失执行目标；普通添加不依赖执行配置', () => {
  const draft = emptyAdvancedDraft('inbox')
  expect(draft.project).toBe('')
  expect(advancedTodoIssue(draft)).toBeUndefined()
  const start = Date.now() + 60_000
  expect(advancedTodoIssue({ ...draft, start, until: start })).toContain('预留结束')
  const run = { ...draft, plan: { agent: true, remind: false } }
  expect(advancedTodoIssue({ ...run, start: Date.now() - 1000 })).toContain('未来')
  expect(advancedTodoIssue({ ...run, start }, start)).toContain('计划完成')
  expect(advancedTodoIssue({ ...run, start })).toContain('执行配置')
})
