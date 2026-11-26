import { describe, expect, test } from 'bun:test'
import type { ChatToolInfo } from '@profer/shared'
import { routeCoreChatTools, type ChatToolRoutingSnapshot } from './core-chat-tool-routing'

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
})
