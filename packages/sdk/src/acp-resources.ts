import { isAbsolute } from 'node:path'
import { assertGlobalMcpDefinition, readGlobalMcpDefinitions, reservedMcpName } from '@profer/session-store/mcp-sources'
import { isEffectiveAgentPresetMcpServerAllowed, type EffectiveAgentPresetPolicy } from '@profer/shared'
import { buildPiMcpTools, normalizeMcpToolNameSegment, PiMcpClientManager } from '@profer/agent-provider-pi/pi/mcp-tools'

export type ClientServer = { name: string } & (
  | { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { type: 'http' | 'sse'; url: string; headers: Record<string, string> }
)
export type ResourceApproval = (title: string, signal: AbortSignal) => Promise<boolean>
const key = (name: string) => normalizeMcpToolNameSegment(name).toLowerCase()

/** 客户端指定的配置不合入磁盘配置，也不进入共享的工作区连接池。 */
export function validateClientServers(servers: ClientServer[]) {
  const names = new Set<string>()
  for (const { name, ...transport } of servers) {
    const normalized = key(name)
    if (names.has(normalized) || reservedMcpName(normalized) || reservedMcpName(normalized.replaceAll('_', '-'))) throw new Error('MCP 名称冲突')
    names.add(normalized)
    if (transport.type === 'stdio') {
      if (!isAbsolute(transport.command) || /[\x00-\x1f]/.test(transport.command)) throw new Error('无效 MCP 命令')
    } else {
      const target = new URL(transport.url)
      if (target.username || target.password) throw new Error('地址不接受身份信息')
      for (const [header, value] of Object.entries(transport.headers)) {
        if (/^(host|content-length|transfer-encoding|connection)$/i.test(header)) throw new Error('无效请求头')
        new Headers([[header, value]])
      }
    }
    assertGlobalMcpDefinition({ name, entry: { ...transport, enabled: true }, workspaceIds: [] })
  }
}

/** 每次 allow_once 只覆盖本轮连接；同项目的下一轮、其他会话及恢复后的首轮均须重新授权。 */
export class ClientToolScope {
  private readonly manager = new PiMcpClientManager()
  constructor(private readonly servers: ClientServer[], private readonly approve: ResourceApproval) {}
  async prepare(dir: string, sessionId: string, policy: EffectiveAgentPresetPolicy, signal: AbortSignal) {
    const tools: Awaited<ReturnType<typeof buildPiMcpTools>> = []
    if (!this.servers.length || policy.disabledToolGroups.includes('mcp')) return tools
    const configured = new Set<string>()
    try { for (const row of readGlobalMcpDefinitions(dir)) configured.add(key(row.name)) }
    catch { return tools }
    for (const { name, ...transport } of this.servers) {
      signal.throwIfAborted()
      if (configured.has(key(name)) || !isEffectiveAgentPresetMcpServerAllowed(policy, name)) continue
      const target = transport.type === 'stdio' ? transport.command : new URL(transport.url).origin
      if (!await this.approve(`本轮启用 MCP · ${name} (${transport.type}) · ${target}`, signal)) continue
      signal.throwIfAborted()
      try {
        const startup = AbortSignal.any([signal, AbortSignal.timeout(30000)])
        const group = await buildPiMcpTools({ [name]: { ...transport, clientScoped: true } }, policy,
          { manager: this.manager, strict: true, workspaceSlug: sessionId, signal: startup })
        signal.throwIfAborted()
        tools.push(...group)
      } catch {
        signal.throwIfAborted()
        await this.manager.closeServer(name, '客户端工具不可用', sessionId)
        console.warn('[ACP] 一项客户端 MCP 服务不可用，已跳过。')
      }
    }
    return tools
  }
  close() { return this.manager.dispose() }
}
