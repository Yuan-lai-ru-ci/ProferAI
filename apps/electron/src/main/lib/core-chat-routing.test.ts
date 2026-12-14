import { describe, expect, test } from 'bun:test'
import { CHAT_IPC_CHANNELS } from '@profer/shared'
import { routeCoreChat, namespaceCoreChatId, parseCoreChatId, type ChatRoutingSnapshot } from './core-chat-routing'
import { namespaceCoreSessionId } from './core-target-service'

const scope = { __proferCoreResourceScope: { targetId: 'linux', generation: 4 } }
function state(overrides: Partial<ChatRoutingSnapshot> = {}): ChatRoutingSnapshot {
  return { targetId: 'linux', generation: 4, coreId: 'linux-core', ownsBusinessData: true, capabilities: ['chat'], client: { chatOperation: async <T>() => undefined as T }, ...overrides }
}

describe('Core Chat 调用归属', () => {
  test('Given 同rawId两端对话 When 编码 Then 拥有独立Chat命名空间', () => {
    const id = namespaceCoreChatId('same-id', 'linux/core:one')
    expect(parseCoreChatId(id)).toEqual({ coreId: 'linux/core:one', conversationId: 'same-id' })
    expect(parseCoreChatId('core:linux:same-id')).toBeNull()
    expect(parseCoreChatId('core-chat:%E0%A4%:same-id')).toBeNull()
  })
  test('远端侧聊创建与列表请求使用原始 Agent 会话 ID，返回值恢复桌面命名空间', async () => {
    const calls: unknown[] = []
    const current = state({ client: { chatOperation: async <T>(operation: string, args: unknown[]) => {
      calls.push(operation, args)
      if (operation === CHAT_IPC_CHANNELS.CREATE_SIDE_CHAT) return { id: 'side-raw', sideChatSessionId: 'agent-raw', channelId: 'channel', modelId: 'model' } as T
      return [{ id: 'side-raw', sideChatSessionId: 'agent-raw' }] as T
    } } })
    const sessionId = 'core:linux-core:agent-raw'
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.CREATE_SIDE_CHAT, [sessionId, scope], () => current))
      .resolves.toEqual({ result: { id: namespaceCoreChatId('side-raw', 'linux-core'), sideChatSessionId: namespaceCoreSessionId('agent-raw', 'linux-core'), channelId: 'channel', modelId: 'model' } })
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.LIST_CONVERSATIONS, [true, sessionId, scope], () => current))
      .resolves.toEqual({ result: [{ id: namespaceCoreChatId('side-raw', 'linux-core'), sideChatSessionId: namespaceCoreSessionId('agent-raw', 'linux-core') }] })
    expect(calls).toEqual([
      CHAT_IPC_CHANNELS.CREATE_SIDE_CHAT, ['agent-raw'],
      CHAT_IPC_CHANNELS.LIST_CONVERSATIONS, [true, 'agent-raw'],
    ])
  })
  test('本机侧聊原始会话 ID 保持不变，拒绝属于其他 Core 的远程 ID', async () => {
    const localScope = { __proferCoreResourceScope: { targetId: 'local', generation: 4 } }
    const current = state({ targetId: 'local', coreId: 'local-core', client: { chatOperation: async <T>(_operation: string, args: unknown[]) => args as T } })
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.CREATE_SIDE_CHAT, ['agent-raw', localScope], () => current)).resolves.toEqual({ result: ['agent-raw'] })
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.CREATE_SIDE_CHAT, ['core:other:agent-raw', localScope], () => current)).rejects.toThrow('所属Core')
  })
  test('Given 远端发送 When 同scope Then 转rawId并在connect后继续保护', async () => {
    let calls: unknown[] = []
    const current = state({ client: { chatOperation: async <T>(operation: string, args: unknown[], assertCurrent?: () => void) => { assertCurrent?.(); calls = [operation, args]; return undefined as T } } })
    await routeCoreChat(CHAT_IPC_CHANNELS.SEND_MESSAGE, [{ conversationId: namespaceCoreChatId('raw', 'linux-core'), runId: 'run', userMessage: 'hello', channelId: 'linux-channel', modelId: 'chosen-model' }, scope], () => current)
    expect(calls).toEqual([CHAT_IPC_CHANNELS.SEND_MESSAGE, [{ conversationId: 'raw', runId: 'run', userMessage: 'hello', channelId: 'linux-channel', modelId: 'chosen-model' }]])
  })
  test.each([
    ['缺scope', [], '缺少'],
    ['过期scope', [{ __proferCoreResourceScope: { targetId: 'mac', generation: 3 } }], '过期'],
  ])('Given %s When 请求 Then 拒绝而非读本机', async (_name, args, message) => {
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.LIST_CONVERSATIONS, args, () => state())).rejects.toThrow(message)
  })
  test('Given 断连或无能力 When 请求 Then 准确拒绝', async () => {
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.LIST_CONVERSATIONS, [scope], () => state({ client: null }))).rejects.toThrow('不会回退')
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.LIST_CONVERSATIONS, [scope], () => state({ capabilities: [] }))).rejects.toThrow('不支持')
  })
  test('Core未广告可选Chat能力时，客户端拒绝工具和插件请求', async () => {
    const calls: unknown[] = []
    const current = state({ client: { chatOperation: async <T>(operation: string, args: unknown[]) => { calls.push(operation, args); return undefined as T } } })
    const request = { conversationId: namespaceCoreChatId('raw', 'linux-core'), runId: 'run', userMessage: 'hello', channelId: 'channel', modelId: 'model' }
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.SEND_MESSAGE, [{ ...request, enabledToolIds: ['web'] }, scope], () => current)).rejects.toThrow('不会发送工具请求')
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.SEND_MESSAGE, [{ ...request, pluginRuntimeKey: 'plugin' }, scope], () => current)).rejects.toThrow('不会发送插件请求')
    expect(calls).toEqual([])
  })
  test('持久提交解码Core对话/附件身份并命名空间回执', async () => {
    const calls: unknown[] = []
    const current = state({ capabilities: ['chat', 'chat.requests.v1'], client: { chatOperation: async <T>(operation: string, args: unknown[], assertCurrent?: () => void) => {
      assertCurrent?.(); calls.push(operation, args)
      return { version: 1, accepted: true, conversationId: 'raw', runId: 'run-1', acceptedAt: 7 } as T
    } } })
    const result = await routeCoreChat(CHAT_IPC_CHANNELS.SUBMIT_REQUEST, [{
      conversationId: namespaceCoreChatId('raw', 'linux-core'), runId: 'run-1', userMessage: 'hi', messageHistory: [],
      channelId: 'channel', modelId: 'model', attachments: [{ id: 'a', filename: 'x', mediaType: 'text/plain', localPath: 'core-chat-file:linux-core:raw%2Fa', size: 1 }],
    }, scope], () => current)
    expect(calls[0]).toBe('chat:submit-request')
    expect(calls[1]).toMatchObject([{ conversationId: 'raw', attachments: [{ localPath: 'raw/a' }] }])
    expect(result?.result).toMatchObject({ accepted: true, conversationId: namespaceCoreChatId('raw', 'linux-core'), runId: 'run-1' })
  })
  test('状态查询只读取明确的原run并保护目标切换', async () => {
    let current = state({ capabilities: ['chat', 'chat.requests.v1'], client: { chatOperation: async <T>(operation: string, args: unknown[]) => {
      expect(operation).toBe('chat:request-status'); expect(args).toEqual([{ conversationId: 'raw', runId: 'original' }])
      return { version: 1, found: false, conversationId: 'raw', runId: 'original' } as T
    } } })
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.REQUEST_STATUS, [{ conversationId: namespaceCoreChatId('raw', 'linux-core'), runId: 'original' }, scope], () => current))
      .resolves.toMatchObject({ result: { found: false, conversationId: namespaceCoreChatId('raw', 'linux-core'), runId: 'original' } })
    current = state({ targetId: 'mac', generation: 5 })
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.REQUEST_STATUS, [{ conversationId: namespaceCoreChatId('raw', 'linux-core'), runId: 'original' }, scope], () => current)).rejects.toThrow('过期')
  })
  test('持久提交不回退，缺能力/断连/旧桌面均明确失败', async () => {
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.SUBMIT_REQUEST, [{ conversationId: namespaceCoreChatId('raw', 'linux-core'), runId: 'r' }, scope], () => state())).rejects.toThrow('不会回退')
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.SUBMIT_REQUEST, [{ conversationId: namespaceCoreChatId('raw', 'linux-core'), runId: 'r' }, scope], () => state({ capabilities: ['chat', 'chat.requests.v1'], client: null }))).rejects.toThrow('未连接')
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.SUBMIT_REQUEST, [{ conversationId: 'raw', runId: 'r' }], () => state({ targetId: 'local', ownsBusinessData: false, client: null }))).rejects.toThrow('不会回退')
  })

  test('Given 另一Core或裸对话ID When 当前Linux读取 Then 不读同名对话', async () => {
    for (const id of ['core-chat:mac-core:raw', 'raw']) await expect(routeCoreChat(CHAT_IPC_CHANNELS.GET_MESSAGES, [id, scope], () => state())).rejects.toThrow('所属Core')
  })
  test('Given 旧local桌面 When 裸ID请求 Then 保留原处理器；namespaced旧目标不退桌面', async () => {
    const local = state({ targetId: 'local', ownsBusinessData: false, client: null })
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.GET_MESSAGES, ['raw'], () => local)).resolves.toBeNull()
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.GET_MESSAGES, ['core-chat:linux-core:raw'], () => local)).rejects.toThrow('所属Core')
  })
  test('Given 普通正文以Core前缀开头 When 旧桌面或远端发送 Then 不将正文误认身份', async () => {
    const local = state({ targetId: 'local', ownsBusinessData: false, client: null })
    for (const userMessage of ['core-chat:这是正文', 'core-chat-file:这是正文']) {
      await expect(routeCoreChat(CHAT_IPC_CHANNELS.SEND_MESSAGE, [{ conversationId: 'raw', userMessage }], () => local)).resolves.toBeNull()
      const current = state()
      await expect(routeCoreChat(CHAT_IPC_CHANNELS.SEND_MESSAGE, [{ conversationId: 'core-chat:linux-core:raw', userMessage }, scope], () => current)).resolves.toEqual({ result: undefined })
    }
  })
  test('Given HTTP迟到 When 已切目标 Then 拒绝响应', async () => {
    let current = state()
    current.client = { chatOperation: async <T>() => { current = state({ targetId: 'mac', generation: 5 }); return [] as T } }
    await expect(routeCoreChat(CHAT_IPC_CHANNELS.LIST_CONVERSATIONS, [scope], () => current)).rejects.toThrow('旧Core')
  })
})
