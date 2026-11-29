import { beforeEach, describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider, createStore } from 'jotai'
import { SDKMessageRenderer } from './SDKMessageRenderer'
import { markUserMessageEntering, resetUserMessagePopInState } from '@/lib/user-message-pop-in'

/** 构造一条 Agent 用户输入消息；`_createdAt` 是渲染层唯一的时间戳来源 */
function userInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'user',
    uuid: 'agent-user-1',
    message: { content: [{ type: 'text', text: '你好' }] },
    parent_tool_use_id: null,
    _createdAt: Date.now(),
    ...overrides,
  }
}

function renderMessage(message: Record<string, unknown>): string {
  return renderToStaticMarkup(
    <Provider store={createStore()}>
      <SDKMessageRenderer message={message as never} allMessages={[message as never]} />
    </Provider>,
  )
}

describe('Agent 用户消息 Q 弹入场的挂载判定', () => {
  beforeEach(() => {
    resetUserMessagePopInState()
  })

  test('刚发出的用户输入挂上入场动画类', () => {
    expect(renderMessage(userInput({ uuid: 'agent-fresh' }))).toContain('animate-user-message-pop-in')
  })

  test('历史用户输入不挂入场动画类', () => {
    expect(renderMessage(userInput({ uuid: 'agent-old', _createdAt: Date.now() - 60_000 })))
      .not.toContain('animate-user-message-pop-in')
  })

  test('发送侧登记过意图的用户输入，即使没有时间戳也挂入场动画类', () => {
    markUserMessageEntering('agent-intent')
    const html = renderMessage(userInput({ uuid: 'agent-intent', _createdAt: undefined }))
    expect(html).toContain('animate-user-message-pop-in')
    expect(html).toContain('data-pop-in="intent"')
  })

  test('缺少时间戳的历史消息不挂入场动画类', () => {
    expect(renderMessage(userInput({ uuid: 'agent-no-ts', _createdAt: undefined })))
      .not.toContain('animate-user-message-pop-in')
  })
})
