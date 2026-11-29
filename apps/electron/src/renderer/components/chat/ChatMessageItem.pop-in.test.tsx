import { beforeEach, describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider, createStore } from 'jotai'
import { ChatMessageItem } from './ChatMessageItem'
import { markUserMessageEntering, resetUserMessagePopInState } from '@/lib/user-message-pop-in'
import type { ChatMessage } from '@profer/shared'

/** 构造一条 user 消息，只关心入场动画判定所需的 id/role/createdAt */
function userMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'user-message-1',
    parentId: null,
    role: 'user',
    content: '你好',
    createdAt: Date.now(),
    ...overrides,
  }
}

function renderItem(message: ChatMessage): string {
  return renderToStaticMarkup(
    <Provider store={createStore()}>
      <ChatMessageItem message={message} conversationId="conversation-1" />
    </Provider>,
  )
}

describe('用户消息 Q 弹入场的挂载判定', () => {
  beforeEach(() => {
    resetUserMessagePopInState()
  })

  test('刚发出的 user 消息挂上入场动画类', () => {
    expect(renderItem(userMessage({ id: 'fresh' }))).toContain('animate-user-message-pop-in')
  })

  test('历史 user 消息不挂入场动画类', () => {
    expect(renderItem(userMessage({ id: 'old', createdAt: Date.now() - 60_000 })))
      .not.toContain('animate-user-message-pop-in')
  })

  test('发送侧登记过意图的消息，即使时间戳很旧也挂入场动画类', () => {
    markUserMessageEntering('intent-user')
    const html = renderItem(userMessage({ id: 'intent-user', createdAt: Date.now() - 60_000 }))
    expect(html).toContain('animate-user-message-pop-in')
    expect(html).toContain('data-pop-in="intent"')
  })

  test('assistant 消息不参与入场动画', () => {
    expect(renderItem(userMessage({ id: 'assistant-1', role: 'assistant', content: '回复' })))
      .not.toContain('animate-user-message-pop-in')
  })
})
