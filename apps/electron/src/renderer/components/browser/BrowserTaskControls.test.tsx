import { expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BrowserTaskControls } from './BrowserTaskControls'

function render(manual: boolean, viewing: boolean, pending = false): string {
  return renderToStaticMarkup(<BrowserTaskControls title="结算页" manual={manual} viewing={viewing} pending={pending} onView={() => {}} onToggle={() => {}} />)
}

test('未查看的任务页分别提供查看和接管，不用悬停', () => {
  const html = render(false, false)
  expect(html).toContain('结算页')
  expect(html).toContain('查看任务页</button>')
  expect(html).toContain('接管任务页</button>')
})

test('已接管状态说明暂停范围；切换期间不可重复操作', () => {
  const html = render(true, true)
  expect(html).toContain('Agent 已暂停操作浏览器')
  expect(html).toContain('交还给 Agent</button>')
  expect(html).not.toContain('查看任务页')
  expect(render(false, false, true).match(/ disabled=""/g)).toHaveLength(2)
})
