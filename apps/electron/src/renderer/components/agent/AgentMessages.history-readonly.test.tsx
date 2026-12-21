import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider, createStore } from 'jotai'
import type { SDKMessage } from '@profer/shared'
import { AgentMessages } from './AgentMessages'

/** 旧 Claude 历史的一条用户消息：只读展示，禁止任何执行类入口。 */
function legacyMessage(): SDKMessage {
  return {
    type: 'user',
    uuid: 'u1',
    message: { content: [{ type: 'text', text: '请保留历史消息。' }] },
    parent_tool_use_id: null,
  } as unknown as SDKMessage
}

function renderReadOnly(
  props: Partial<React.ComponentProps<typeof AgentMessages>> = {},
): string {
  return renderToStaticMarkup(
    React.createElement(
      Provider,
      { store: createStore() },
      React.createElement(AgentMessages, {
        sessionId: 'legacy',
        messagesLoaded: true,
        persistedSDKMessages: [legacyMessage()],
        streaming: false,
        historyReadOnly: true,
        historyReadOnlyNotice: '此 Claude 历史仅可查看或导出；请新建会话继续。',
        ...props,
      }),
    ),
  )
}

const countOf = (markup: string, needle: string): number => markup.split(needle).length - 1

describe('AgentMessages 只读历史（旧 Claude / 身份未辨认）', () => {
  test('只读提示只出现一条，不再与输入区重复同一句', () => {
    const markup = renderReadOnly()
    expect(countOf(markup, '此 Claude 历史仅可查看或导出')).toBe(1)
    // 唯一的提示块用 data-agent-history-readonly 标记，供界面/测试唯一识别。
    expect(countOf(markup, 'data-agent-history-readonly="true"')).toBe(1)
  })

  test('提供“新建会话”动作（另开 Pi，不覆盖旧记录）', () => {
    const markup = renderReadOnly({ onOpenPiSession: () => {} })
    expect(countOf(markup, 'data-agent-open-pi-session="true"')).toBe(1)
  })

  test('未传 onOpenPiSession 时不渲染动作按钮', () => {
    const markup = renderReadOnly()
    expect(countOf(markup, 'data-agent-open-pi-session="true"')).toBe(0)
  })

  test('不再暴露“模型不可用 / 前往设置”这类修复引导', () => {
    const markup = renderReadOnly()
    expect(markup).not.toContain('模型不可用')
    expect(markup).not.toContain('前往设置')
  })

  test('只读态不渲染执行类入口（修改重发 / 重试 / 压缩）', () => {
    const markup = renderReadOnly({
      onEditUserMessage: () => {},
      onRegenerateLastTurn: () => {},
      onCompact: () => {},
    })
    expect(countOf(markup, '修改重发')).toBe(0)
    expect(countOf(markup, '压缩上下文')).toBe(0)
  })

  test('提示文案缺省时用通用说明，仍只有一条', () => {
    const markup = renderReadOnly({ historyReadOnlyNotice: undefined })
    expect(countOf(markup, '此历史会话仅可查看或导出')).toBe(1)
  })
})

describe('AgentView 只读历史（旧 Claude）', () => {
  const originalWindow = (globalThis as { window?: unknown }).window

  function stubWindow(): void {
    const target: Record<string, unknown> = { platform: 'darwin', isPackaged: false }
    ;(globalThis as { window?: unknown }).window = {
      electronAPI: new Proxy(target, {
        get: (t, k) => {
          if (k in t) return t[k as string]
          if (typeof k === 'symbol' || k === 'then') return undefined
          if (String(k).startsWith('on')) return () => () => {}
          if (String(k).startsWith('is')) return () => false
          return async () => null
        },
      }),
    }
  }

  async function renderLegacyAgentView(): Promise<string> {
    stubWindow()
    const { AgentView } = await import('./AgentView')
    const agent = await import('@/atoms/agent-atoms')
    const { coreTargetsAtom } = await import('@/atoms/core-target-atoms')
    const { channelsAtom, channelsLoadedAtom } = await import('@/atoms/chat-atoms')
    const store = createStore()
    const ws = { name: '验收工作区', id: 'ws', slug: 'isolated', type: 'personal', createdAt: 1, updatedAt: 1 }
    const model = { name: 'Claude Sonnet 4.5', id: 'claude-sonnet-4-5', enabled: true }
    const channel = { id: 'b', provider: 'anthropic', name: '独立地址 B', baseUrl: 'https://chat.invalid', agentBaseUrl: 'https://agent.invalid', enabled: true, apiKey: '', models: [model], agentRuntimes: ['pi'] }
    const now = Date.now()
    const session = { id: 'legacy', title: '历史记录', workspaceId: 'ws', modelId: model.id, channelId: 'b', agentRuntime: 'claude', agentRuntimeLocked: true, createdAt: now, updatedAt: now }
    store.set(coreTargetsAtom as never, { currentId: 'local', generation: 1, targets: [{ id: 'local', name: '本机', kind: 'local', executionOwner: 'legacy', status: 'connected' }] } as never)
    store.set(agent.agentSessionsAtom as never, [session] as never)
    store.set(agent.agentWorkspacesAtom as never, [ws] as never)
    store.set(agent.currentAgentWorkspaceIdAtom as never, 'ws' as never)
    store.set(agent.currentAgentSessionIdAtom as never, 'legacy' as never)
    store.set(agent.agentChannelIdAtom as never, 'b' as never)
    store.set(agent.agentModelIdAtom as never, model.id as never)
    store.set(agent.agentChannelIdsAtom as never, ['b'] as never)
    store.set(agent.agentSettingsReadyAtom as never, true as never)
    store.set(channelsAtom as never, [channel] as never)
    store.set(channelsLoadedAtom as never, true as never)
    return renderToStaticMarkup(React.createElement(Provider, { store }, React.createElement(AgentView, { sessionId: 'legacy', standalone: true })))
  }

  test('旧 Claude 历史不渲染可写 Composer（无 data-input-mode=agent），只留只读状态', async () => {
    try {
      const html = await renderLegacyAgentView()
      expect(html).toContain('此 Claude 历史仅可查看或导出')
      // 只读提示只出现一次（不再与输入区/绑定诊断重复）
      expect(html.split('此 Claude 历史仅可查看或导出').length - 1).toBe(1)
      // 不渲染可写 Composer（无 data-input-mode=agent），也无“模型不可用/前往设置”
      expect(html).not.toContain('data-input-mode="agent"')
      expect(html).not.toContain('模型不可用')
      expect(html).not.toContain('前往设置')
    } finally {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
  })
})

describe('AgentView handleOpenPiSession 入参（不传旧渠道/旧模型）', () => {
  test('createAgentSession 只传工作区，不传旧 channelId/modelId', async () => {
    const { readFileSync } = await import('node:fs')
    const path = await import('node:path')
    const source = readFileSync(path.join(import.meta.dir, 'AgentView.tsx'), 'utf8')
    const start = source.indexOf('const handleOpenPiSession')
    expect(start).toBeGreaterThan(-1)
    // 取到该函数结束（下一个 const handleRetryInNewSession）
    const end = source.indexOf('const handleRetryInNewSession', start)
    const body = source.slice(start, end === -1 ? start + 800 : end)
    expect(body).toContain('createAgentSession(')
    // 第 2 参（旧渠道）与第 4 参（旧模型）都为空：只传工作区，避免把只读历史的绑定带到新会话
    expect(body).toMatch(/createAgentSession\(\s*undefined,\s*undefined,\s*currentWorkspaceId \|\| undefined,?\s*\)/)
    expect(body).not.toContain('agentChannelId')
    expect(body).not.toContain('agentModelId')
  })
})
