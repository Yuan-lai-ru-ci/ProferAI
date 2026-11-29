import { describe, expect, test } from 'bun:test'
import type { ChatToolInfo } from '@profer/shared'
import { routeCoreChatToolTest, routeCoreChatTools, type ChatToolRoutingSnapshot } from './core-chat-tool-routing'

const scope = { targetId: 'remote-a', generation: 3 }
const tool = { meta: { id: 'web-search', name: '联网搜索' }, enabled: true, available: true } as ChatToolInfo
function state(overrides: Partial<ChatToolRoutingSnapshot> = {}): ChatToolRoutingSnapshot {
  return {
    targetId: 'remote-a', generation: 3, ownsBusinessData: true,
    capabilities: ['chat', 'chat.tools.v1', 'chat.tools.configure.v1'],
    client: { chatOperation: async <T>() => [tool] as T }, ...overrides,
  }
}

describe('Core Chat 工具路由', () => {
  test('Given Core 持有 Chat When 列目录 Then 映射 chat_tools_list 且不要求 scope', async () => {
    const calls: unknown[] = []
    const current = state({ client: { chatOperation: async <T>(operation: string, args: unknown[]) => { calls.push(operation, args); return [tool] as T } } })
    await expect(routeCoreChatTools('list', [], undefined, () => current)).resolves.toEqual({ tools: [tool] })
    expect(calls).toEqual(['chat_tools_list', []])
  })
  test('Given 切换开关 When 带 scope Then 映射 chat_tools_update_state；缺 scope 拒绝', async () => {
    const calls: unknown[] = []
    const current = state({ client: { chatOperation: async <T>(operation: string, args: unknown[]) => { calls.push(operation, args); return [tool] as T } } })
    await routeCoreChatTools('update_state', ['web-search', { enabled: false }], scope, () => current)
    expect(calls).toEqual(['chat_tools_update_state', ['web-search', { enabled: false }]])
    await expect(routeCoreChatTools('update_state', ['web-search', { enabled: false }], undefined, () => current)).rejects.toThrow('缺少 Core 目标')
  })
  test('Given 桌面仍持有 Chat When 读目录 Then 返回 null 交回本机配置', async () => {
    await expect(routeCoreChatTools('list', [], undefined, () => state({ targetId: 'local', ownsBusinessData: false, client: null }))).resolves.toBeNull()
  })
  test('Given 缺少工具能力 When 读写 Then 拒绝且不回退本机', async () => {
    await expect(routeCoreChatTools('list', [], undefined, () => state({ capabilities: ['chat'] }))).rejects.toThrow('不支持 Chat 工具')
    await expect(routeCoreChatTools('update_state', ['web-search', { enabled: true }], scope, () => state({ capabilities: ['chat', 'chat.tools.v1'] }))).rejects.toThrow('不允许修改 Chat 工具配置')
  })
  test('Given Core 未连接 When 读目录 Then 明确失败', async () => {
    await expect(routeCoreChatTools('list', [], undefined, () => state({ client: null }))).rejects.toThrow('未连接')
  })
  test('Given 过期 scope When 请求 Then 在发出前拒绝', async () => {
    await expect(routeCoreChatTools('list', [], { targetId: 'remote-b', generation: 1 }, () => state())).rejects.toThrow('已切换')
  })
  test('Given 响应前切换目标 When 回执 Then 丢弃旧结果', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let current = state({ client: { chatOperation: async <T>() => { await gate; return [tool] as T } } })
    const pending = routeCoreChatTools('list', [], undefined, () => current)
    current = state({ targetId: 'remote-b', generation: 4 })
    release()
    await expect(pending).rejects.toThrow('已切换')
  })
  test('Given 具备凭据能力 When 写凭据与测试 Then 分别映射到 Core 操作', async () => {
    const calls: unknown[] = []
    const capabilities = ['chat', 'chat.tools.v1', 'chat.tools.configure.v1', 'chat.tools.credentials.v1']
    const current = state({ capabilities, client: { chatOperation: async <T>(operation: string, args: unknown[]) => {
      calls.push(operation, args)
      return (operation === 'chat_tools_test' ? { success: true, message: 'ok' } : [tool]) as T
    } } })
    await routeCoreChatTools('update_credentials', ['web-search', { apiKey: 'k' }], scope, () => current)
    expect(calls).toEqual(['chat_tools_update_credentials', ['web-search', { apiKey: 'k' }]])
    await expect(routeCoreChatToolTest(['web-search'], scope, () => current)).resolves.toEqual({ success: true, message: 'ok' })
    expect(calls.at(-2)).toBe('chat_tools_test')
    expect(calls.at(-1)).toEqual(['web-search'])
  })
  test('Given 缺少凭据能力 When 写凭据或测试 Then 拒绝且不回退桌面', async () => {
    await expect(routeCoreChatTools('update_credentials', ['web-search', { apiKey: 'k' }], scope, () => state())).rejects.toThrow('不支持在设置中配置')
    await expect(routeCoreChatToolTest(['web-search'], scope, () => state())).rejects.toThrow('不支持 Chat 工具连接测试')
  })
  test('Given 凭据写入缺 scope When 请求 Then 在发出前拒绝', async () => {
    const capabilities = ['chat', 'chat.tools.v1', 'chat.tools.configure.v1', 'chat.tools.credentials.v1']
    await expect(routeCoreChatTools('update_credentials', ['web-search', { apiKey: 'k' }], undefined, () => state({ capabilities }))).rejects.toThrow('缺少 Core 目标')
  })
  test('Given 桌面仍持有 Chat When 测试连接 Then 返回 null 交回桌面凭据', async () => {
    await expect(routeCoreChatToolTest(['web-search'], { targetId: 'local', generation: 3 }, () => state({ targetId: 'local', ownsBusinessData: false, client: null }))).resolves.toBeNull()
  })
})
