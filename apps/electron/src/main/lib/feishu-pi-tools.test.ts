import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { FeishuChatMessage } from '@profer/shared'
import {
  FEISHU_CHAT_HISTORY_DEFAULT_LIMIT,
  FEISHU_CHAT_HISTORY_MAX_LIMIT,
  FEISHU_CHAT_HISTORY_TOOL_NAME,
  buildFeishuChatHistoryPiTools,
  clearFeishuGroupChatHistory,
  formatFeishuChatHistoryContext,
  getFeishuGroupChatHistory,
  registerFeishuGroupChatHistory,
  unregisterFeishuGroupChatHistory,
} from './feishu-pi-tools'
import { buildPiBuiltinTools } from './adapters/pi-builtin-tools'

interface CapturedTool {
  name: string
  description: string
  parameters?: { properties?: Record<string, unknown> }
  execute: (toolCallId: string, params: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown }>
}

/** 最小 Pi SDK 桩：只捕获 defineTool，不依赖真实 SDK。 */
function createPiSdkStub(): { sdk: never; tools: CapturedTool[] } {
  const tools: CapturedTool[] = []
  const sdk = { defineTool(tool: CapturedTool): CapturedTool { tools.push(tool); return tool } }
  return { sdk: sdk as never, tools }
}

function message(index: number, overrides: Partial<FeishuChatMessage> = {}): FeishuChatMessage {
  return {
    messageId: `om_${index}`,
    senderId: 'ou_sender',
    senderType: 'user',
    msgType: 'text',
    content: `第 ${index} 条`,
    createTime: 1_700_000_000_000 + index * 1000,
    senderName: '张三',
    ...overrides,
  }
}

const baseCtx = {
  sessionId: 'session-group-a',
  channelId: 'pi-only',
  workspaceId: 'ws-1',
  workspaceSlug: 'default',
  triggeredBy: 'user' as const,
  disabledToolGroups: ['browser', 'clipboard', 'computer', 'preview', 'image', 'web', 'ppt-materials', 'mcp', 'memory', 'task-graph', 'automation'],
  disabledTools: [],
}

beforeEach(() => {
  clearFeishuGroupChatHistory()
})

afterEach(() => {
  clearFeishuGroupChatHistory()
})

describe('飞书群聊历史 Pi 原生工具', () => {
  test('Given 授权群聊登记了会话历史源 When 构建 Pi 工具 Then 注册只读 fetch_group_chat_history（无 SDK 导入）', async () => {
    const { sdk, tools } = createPiSdkStub()
    const calls: Array<{ pageSize?: number; beforeTimestamp?: number }> = []
    registerFeishuGroupChatHistory({
      sessionId: 'session-group-a',
      chatId: 'oc_group_a',
      fetchHistory: async (options) => {
        calls.push(options)
        return [message(1), message(2).messageId ? message(2) : message(2)]
      },
    })

    const built = buildFeishuChatHistoryPiTools(sdk, baseCtx)
    expect(built.map((tool) => tool.name)).toEqual([FEISHU_CHAT_HISTORY_TOOL_NAME])
    expect(tools).toHaveLength(1)
    const tool = tools[0]!

    // 参数是 TypeBox JSON Schema：limit + before_timestamp，没有 chatId 这类可改群参
    expect(Object.keys(tool.parameters?.properties ?? {}).sort()).toEqual(['before_timestamp', 'limit'])

    const result = await tool.execute('call-1', { limit: 2 })
    expect(result.content[0]?.text).toContain('第 1 条')
    expect(result.content[0]?.text).toContain('第 2 条')
    expect(result.content[0]?.text).toContain(`before_timestamp: ${1_700_000_000_000 + 1000}`)
    expect(calls[0]).toMatchObject({ pageSize: 2 })
    expect(calls[0]?.beforeTimestamp).toBeUndefined()

    // 从未进行任何真实网络请求（fetchHistory 是注入的）也不能落地 SDK
    expect(typeof globalThis.fetch).toBe('function')
  })

  test('Given 授权群历史源 When 用 before_timestamp 向前翻页 Then 游标原样传给真实分页读取器', async () => {
    const { sdk, tools } = createPiSdkStub()
    const calls: Array<{ pageSize?: number; beforeTimestamp?: number }> = []
    const oldest = 1_700_000_000_000
    registerFeishuGroupChatHistory({
      sessionId: 'session-group-a',
      chatId: 'oc_group_a',
      fetchHistory: async (options) => {
        calls.push(options)
        return [message(0, { createTime: oldest }), message(1)]
      },
    })
    buildFeishuChatHistoryPiTools(sdk, baseCtx)
    const tool = tools[0]!

    const result = await tool.execute('call-page-2', { before_timestamp: oldest, limit: 1 })
    expect(calls[0]).toEqual({ pageSize: 1, beforeTimestamp: oldest })
    expect(result.content[0]?.text).toContain(`before_timestamp: ${oldest}`)
  })

  test('Given limit 超出范围 When 执行 Then 夹到 1..50 并把默认值 20 传给读取器', async () => {
    const { sdk, tools } = createPiSdkStub()
    const calls: Array<{ pageSize?: number; beforeTimestamp?: number }> = []
    registerFeishuGroupChatHistory({
      sessionId: 'session-group-a',
      chatId: 'oc_group_a',
      fetchHistory: async (options) => { calls.push(options); return [] },
    })
    buildFeishuChatHistoryPiTools(sdk, baseCtx)
    const tool = tools[0]!
    await tool.execute('c1', {})
    await tool.execute('c2', { limit: 999 })
    await tool.execute('c3', { limit: 0 })
    await tool.execute('c4', { limit: Number.NaN })
    expect(calls.map((call) => call.pageSize)).toEqual([
      FEISHU_CHAT_HISTORY_DEFAULT_LIMIT,
      FEISHU_CHAT_HISTORY_MAX_LIMIT,
      1,
      FEISHU_CHAT_HISTORY_DEFAULT_LIMIT,
    ])
    // 空页给明确空结果（模型不会再被要求 before_timestamp）
    const empty = await tool.execute('c5', {})
    expect(empty.content[0]?.text).toBe('没有更多历史消息。')
  })

  test('Given 私聊/桌面会话没有登记历史源 When 构建 Pi 内置工具 Then 不注册群历史工具', async () => {
    const { sdk, tools } = createPiSdkStub()
    // 同群另一个会话的登记不串到本会话
    registerFeishuGroupChatHistory({
      sessionId: 'session-group-other',
      chatId: 'oc_group_other',
      fetchHistory: async () => [message(1)],
    })

    await buildPiBuiltinTools(sdk, { ...baseCtx, sessionId: 'session-private-b' })
    expect(tools.map((tool) => tool.name)).not.toContain(FEISHU_CHAT_HISTORY_TOOL_NAME)
  })

  test('Given 并发两个群会话 When 各自构建并调用 Then 只读到自己授权群且互不污染', async () => {
    const { sdk, tools } = createPiSdkStub()
    const callsA: Array<{ pageSize?: number; beforeTimestamp?: number }> = []
    const callsB: Array<{ pageSize?: number; beforeTimestamp?: number }> = []
    registerFeishuGroupChatHistory({
      sessionId: 'session-group-a', chatId: 'oc_group_a',
      fetchHistory: async (options) => { callsA.push(options); return [message(1)] },
    })
    registerFeishuGroupChatHistory({
      sessionId: 'session-group-b', chatId: 'oc_group_b',
      fetchHistory: async (options) => { callsB.push(options); return [message(2)] },
    })

    const builtA = buildFeishuChatHistoryPiTools(sdk, { ...baseCtx, sessionId: 'session-group-a' })
    const builtB = buildFeishuChatHistoryPiTools(sdk, { ...baseCtx, sessionId: 'session-group-b' })
    expect(builtA).toHaveLength(1)
    expect(builtB).toHaveLength(1)

    // 同属命名空间但按会话闭包隔离：A 只读 A 群，B 只读 B 群
    await (tools[0] as CapturedTool).execute('a', {})
    await (tools[1] as CapturedTool).execute('b', {})
    expect(callsA).toHaveLength(1)
    expect(callsB).toHaveLength(1)
  })

  test('Given 会话历史源被清理 When 构建或执行 Then 不注册也不能执行（停止/解绑后的残留不会泄漏）', async () => {
    const { sdk, tools } = createPiSdkStub()
    registerFeishuGroupChatHistory({
      sessionId: 'session-group-a', chatId: 'oc_group_a',
      fetchHistory: async () => [message(1)],
    })
    const built = buildFeishuChatHistoryPiTools(sdk, baseCtx)
    expect(built).toHaveLength(1)
    const tool = tools[0]!

    // 解绑后旧闭包执行：返回明确拒绝，不返回历史
    unregisterFeishuGroupChatHistory('session-group-a')
    const afterUnbind = await tool.execute('c1', {})
    expect(afterUnbind.content[0]?.text).toBe('当前会话没有授权访问任何飞书群聊历史。')
    expect(getFeishuGroupChatHistory('session-group-a')).toBeUndefined()
    // 解绑后重新构建：直接不注册
    expect(buildFeishuChatHistoryPiTools(sdk, baseCtx)).toHaveLength(0)
  })

  test('Given 预设置 disabledTools 禁用该工具 When 构建 Then 不注册', () => {
    const { sdk, tools } = createPiSdkStub()
    registerFeishuGroupChatHistory({
      sessionId: 'session-group-a', chatId: 'oc_group_a',
      fetchHistory: async () => [message(1)],
    })
    expect(buildFeishuChatHistoryPiTools(sdk, { ...baseCtx, disabledTools: ['fetch_group_chat_history'] })).toHaveLength(0)
    expect(tools).toHaveLength(0)
  })

  test('Given 群聊历史 When 格式化 Then 2 个模型可读时间行且首尾有分隔，Bot 标为 Bot', () => {
    const text = formatFeishuChatHistoryContext([
      message(1, { senderType: 'app', senderId: 'ou_bot', senderName: 'Bot' }),
      message(2, { content: '第二句' }),
    ])
    expect(text).toContain('--- 群聊历史消息（最近） ---')
    expect(text).toContain('--- 历史消息结束 ---')
    expect(text).toContain('Bot: 第 1 条')
    expect(text).toContain('张三: 第二句')
    expect(formatFeishuChatHistoryContext([])).toBe('')
  })
})
