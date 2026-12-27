import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider, createStore } from 'jotai'
import type { SDKMessage } from '@profer/shared'
import { AgentMessages } from './AgentMessages'

function picture(i: number): SDKMessage {
  return {
    type: 'user', uuid: `result-${i}`, parent_tool_use_id: null,
    message: { content: [{
      type: 'tool_result', tool_use_id: `read-${i}`,
      content: [{ type: 'image', mimeType: 'image/png', data: `iVBORw0KGgo${i}` }],
    }] },
  }
}

function render(count: number, props: Partial<React.ComponentProps<typeof AgentMessages>> = {}): string {
  return renderToStaticMarkup(
    <Provider store={createStore()}>
      <AgentMessages
        sessionId="s1" messagesLoaded streaming persistedSDKMessages={[picture(99)]}
        liveMessages={Array.from({ length: count }, (_, i) => picture(i))}
        {...props}
      />
    </Provider>,
  )
}

const label = '查看模型已读图片'

describe('运行行临时阅图', () => {
  test('仅历史有图时没有入口；单图不叠放', () => {
    expect(render(0)).not.toContain(label)
    const html = render(1)
    expect(html).toContain(`${label}（1 张）`)
    expect(html.match(/<img [^>]*src="data:image\/png/g)).toHaveLength(1)
  })

  test('折叠状态只渲染最近两张，最新在前，计数只含本轮', () => {
    const html = render(5)
    const row = html.slice(html.indexOf('data-agent-running-indicator="true"')).split('</button>')[0]!
    expect(row).toContain(`${label}（5 张）`)
    expect(row.match(/iVBORw0KGgo\d/g)).toEqual(['iVBORw0KGgo3', 'iVBORw0KGgo4'])
  })

  test('只有消息末尾的折叠工具行与计时共用右侧图栏，继续输出正文后不占用正文宽度', () => {
    const runStartedAtFallback = Date.now()
    const liveMessages = [
      { type: 'user', uuid: 'ask', parent_tool_use_id: null, message: { content: [{ type: 'text', text: '检查截图' }] } },
      { type: 'assistant', uuid: 'tool', parent_tool_use_id: null, message: { content: [
        { type: 'text', text: '正在检查。' },
        { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/screen.png' } },
      ] } },
      picture(1),
    ].map((message, i) => ({ ...message, _createdAt: runStartedAtFallback + i }))
    // 同一条工具状态：没读到图片，或当前入口隐藏时，都不能给右栏预留宽度。
    const pending = render(0, { liveMessages: liveMessages.slice(0, -1), runStartedAtFallback })
    const hidden = render(0, { liveMessages, runStartedAtFallback, hidden: true })
    for (const withoutPreview of [pending, hidden]) {
      expect(withoutPreview).toContain('streaming-current-step')
      expect(withoutPreview).toContain('data-agent-running-indicator="true"')
      expect(withoutPreview).not.toContain('agent-running-with-images')
      expect(withoutPreview).not.toContain('agent-image-stack')
    }
    const html = render(0, { liveMessages, runStartedAtFallback })
    expect(html).toContain('data-tail-activity="true"')
    expect(html).toContain('agent-running-with-images')
    const reply = render(0, { runStartedAtFallback, liveMessages: [...liveMessages, {
      type: 'assistant', uuid: 'reply', parent_tool_use_id: null, _createdAt: runStartedAtFallback + 3,
      message: { content: [{ type: 'text', text: '读图后的正文。' }] },
    }] })
    expect(reply).not.toContain('data-tail-activity')
    expect(reply).toContain(label)
  })

  test('终态、失败、隐藏会话即使仍有桥接消息也不显示入口', () => {
    expect(render(2, { streaming: false })).not.toContain(label)
    expect(render(2, { streaming: false, stoppedByUser: true })).not.toContain(label)
    expect(render(2, { streamError: '失败' })).not.toContain(label)
    expect(render(2, { hidden: true })).not.toContain(label)
  })
})
