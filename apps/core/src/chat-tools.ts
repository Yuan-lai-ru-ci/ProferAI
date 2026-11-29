import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { ChatToolInfo, ChatToolMeta } from '@profer/shared'
import type { ChatRuntimePorts } from '../../../packages/core/src/chat-runtime-ports'
import { CHAT_HOST_TOOL_IDS, chatHostDefinitions, executeChatHostTool, type ChatHostRun, type ChatHostToolPorts } from './chat-host-tools'
import { formatSearchResults, isWebServiceAvailable, loadCoreWebServiceConfig, searchWeb, type WebServiceConfig } from './web-service'

const META: ChatToolMeta = {
  id: 'web-search', name: '联网搜索', description: '通过当前 Core 的 Tavily 配置搜索', icon: 'Globe',
  category: 'builtin', executorType: 'builtin', params: [{ name: 'query', type: 'string', description: '搜索关键词', required: true }],
}

export function createCoreChatTools(configDir: string, host?: ChatHostToolPorts & { current(conversationId: string, runId: string): ChatHostRun | undefined }) {
  const file = join(configDir, 'chat-tool-state.json')
  const webFile = join(configDir, 'web-search.json')
  const MAX_API_KEY_LENGTH = 500

  /** 凭据只落 Core 配置目录；写入前重读，避免覆盖别的字段。 */
  function writeWebConfig(next: WebServiceConfig): void {
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
    const tmp = `${webFile}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' })
      renameSync(tmp, webFile)
    } finally { try { unlinkSync(tmp) } catch {} }
  }

  /** 空字符串表示清除凭据；其余只接受 trim 后的非空串。 */
  function nextWebConfig(args: unknown[]): WebServiceConfig {
    if (args.length !== 2 || args[0] !== META.id || !args[1] || typeof args[1] !== 'object' || Array.isArray(args[1])) throw new Error('Core Chat 工具凭据参数无效')
    const input = args[1] as Record<string, unknown>
    if (Object.keys(input).length !== 1 || typeof input.apiKey !== 'string') throw new Error('Core Chat 工具凭据参数无效')
    const apiKey = input.apiKey.trim()
    if (apiKey.length > MAX_API_KEY_LENGTH) throw new Error('Core Chat 工具凭据过长')
    // 保留 Core 侧原有的服务启用状态，只替换凭据，避免清空其它配置。
    const current = loadCoreWebServiceConfig(configDir)
    return { ...(apiKey ? { apiKey } : {}), ...(current.enabled !== undefined ? { enabled: current.enabled } : {}) }
  }

  async function testConnection(): Promise<{ success: boolean; message: string }> {
    const config = loadCoreWebServiceConfig(configDir)
    if (config.enabled === false) return { success: false, message: '当前 Core 已禁用联网搜索' }
    if (!isWebServiceAvailable(config)) return { success: false, message: '尚未配置 Tavily API Key' }
    try {
      const result = await searchWeb(config, { query: 'Profer connectivity test', maxResults: 1 })
      return { success: true, message: `连接成功，Tavily 搜索 API 可用（返回 ${result.results.length} 条结果）` }
    } catch (error) {
      // 错误正文可能含上游细节，长度截断后回传；凭据本身不在正文里。
      const message = error instanceof Error ? error.message : String(error)
      return { success: false, message: message.slice(0, 200) || '联网搜索测试失败' }
    }
  }
  function enabled(): boolean {
    let stored: unknown
    try { stored = JSON.parse(readFileSync(file, 'utf8')) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw error
    }
    if (!stored || typeof stored !== 'object' || !('webSearch' in stored) || typeof stored.webSearch !== 'boolean') throw new Error('Core Chat 工具配置无效')
    return stored.webSearch
  }
  function info(): ChatToolInfo[] {
    return [{ meta: META, enabled: enabled(), available: isWebServiceAvailable(loadCoreWebServiceConfig(configDir)) }, ...(host ? CHAT_HOST_TOOL_IDS.map(id => ({
      meta: { id, name: id === 'chat-preview-attachment' ? '桌面附件预览' : '写入桌面剪贴板', description: '每次执行都需要发起窗口确认。', category: 'builtin' as const, executorType: 'builtin' as const, params: [] },
      enabled: true, available: true,
    })) : [])]
  }
  function operation(operation: unknown, args: unknown[]) {
    if (operation === 'list' && args.length === 0) return info()
    if (operation === 'update_credentials') {
      if (!Array.isArray(args)) throw new Error('Core Chat 工具操作无效')
      writeWebConfig(nextWebConfig(args))
      return info()
    }
    if (operation !== 'update_state' || args.length !== 2 || args[0] !== META.id || !args[1] || typeof args[1] !== 'object' || !('enabled' in args[1]) || typeof args[1].enabled !== 'boolean') throw new Error('Core Chat 工具操作无效')
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify({ webSearch: args[1].enabled }), { mode: 0o600, flag: 'wx' })
      renameSync(tmp, file)
    } finally { try { unlinkSync(tmp) } catch {} }
    return info()
  }
  /** 测试连接由 Core 执行：凭据不出 Core，也不经桌面中转。 */
  async function test(args: unknown[]) {
    if (args.length !== 1 || args[0] !== META.id) throw new Error('Core Chat 工具测试参数无效')
    return await testConnection()
  }
  const getEnabledTools: ChatRuntimePorts['getEnabledTools'] = (ids = []) => {
    if (ids.some(id => id !== META.id && !(host && (CHAT_HOST_TOOL_IDS as readonly string[]).includes(id)))) throw new Error('当前 Core 不支持所选 Chat 工具')
    const hostTools = host ? chatHostDefinitions(ids) : []
    if (!ids.includes(META.id)) return { tools: hostTools }
    if (!enabled() || !isWebServiceAvailable(loadCoreWebServiceConfig(configDir))) throw new Error('当前 Core 的联网搜索未启用或未配置')
    return {
      tools: [...hostTools, { name: 'web_search', description: 'Search the web when requested or when current sources are needed. Respect any user request not to use the network.', parameters: { type: 'object', properties: { query: { type: 'string', description: 'Search query' } }, required: ['query'] } }],
    }
  }
  const executeToolCalls = async (calls: Parameters<ChatRuntimePorts['executeToolCalls']>[0], context: Parameters<ChatRuntimePorts['executeToolCalls']>[1] & { enabledToolIds?: readonly string[]; signal?: AbortSignal }) => {
    const results: Awaited<ReturnType<ChatRuntimePorts['executeToolCalls']>> = []
    for (const call of calls) {
      try {
        if (call.name === 'chat_preview_attachment' || call.name === 'chat_write_clipboard') {
          const run = host?.current(context.conversationId, context.runId)
          if (!host || !run) { results.push({ toolCallId: call.id, isError: true, content: '本轮未绑定可用桌面宿主' }); continue }
          const files = new Map([...(context.currentAttachments ?? []), ...(context.previousUserAttachments ?? []), ...(context.previousAssistantAttachments ?? [])].map(item => [item.localPath, item]))
          results.push(await executeChatHostTool(host, run, context.enabledToolIds ?? [], [...files.values()], call))
          continue
        }
        if (call.name !== 'web_search' || !context.enabledToolIds?.includes(META.id) || !enabled() || typeof call.arguments.query !== 'string' || call.arguments.query.length > 4000) throw new Error('Core Chat 工具调用无效')
        const result = await searchWeb(loadCoreWebServiceConfig(configDir), { query: call.arguments.query, signal: context.signal })
        results.push({ toolCallId: call.id, content: formatSearchResults(result).slice(0, 32_000) })
      } catch { results.push({ toolCallId: call.id, isError: true, content: '当前 Core 无法完成搜索' }) }
    }
    return results
  }
  return { operation, test, getEnabledTools, executeToolCalls }
}
