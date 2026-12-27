import { join } from 'node:path'
import { assignedMcpServers, readMcpServers } from '@profer/session-store/mcp-sources'
export { assertGlobalMcpDefinition as assertCoreGlobalMcpDefinition, readGlobalMcpDefinitions as readCoreGlobalMcpDefinitions } from '@profer/session-store/mcp-sources'
import { isEffectiveAgentPresetMcpServerAllowed, type EffectiveAgentPresetPolicy } from '@profer/shared'
import type { PiMcpServers } from '@profer/agent-provider-pi/pi/mcp-tools'

/** Core global assignment -> workspace -> project local; never read desktop or another Core.
 * owner is optional for existing workspace-only callers. Local names fully shadow
 * globals so global credentials never leak into a workspace override. */
export function loadCoreMcpServers(configDir: string | undefined, project: boolean, policy: EffectiveAgentPresetPolicy, owner?: { configDir: string; workspaceId?: string }): PiMcpServers {
  if (policy.allowedMcpServerNames?.length === 0) return {}
  if (!configDir) {
    if (policy.allowedMcpServerNames?.length) throw new Error('Core所需MCP缺少所属工作区')
    return {}
  }
  const { base, merged } = assignedMcpServers(owner, configDir)
  const local = project ? readMcpServers(join(configDir, 'mcp.local.json')) : {}
  for (const [name, entry] of Object.entries(local)) merged[name] = { ...base[name], ...entry,
    env: { ...(base[name]?.env as object ?? {}), ...(entry.env as object ?? {}) },
    headers: { ...(base[name]?.headers as object ?? {}), ...(entry.headers as object ?? {}) },
  }
  const selected: PiMcpServers = {}
  for (const [name, entry] of Object.entries(merged)) {
    if (!isEffectiveAgentPresetMcpServerAllowed(policy, name) || entry.enabled === false) continue
    if (name === 'planning' || name === 'goal') throw new Error('用户MCP不能覆盖Core内置控制服务器')
    const { enabled: _enabled, isBuiltin: _builtin, ...transport } = entry
    const type = transport.type ?? (transport.command ? 'stdio' : transport.url ? 'http' : undefined)
    if (!['stdio', 'http', 'sse'].includes(String(type))) throw new Error('Core MCP transport不支持')
    selected[name] = { ...transport, type }
  }
  if (policy.allowedMcpServerNames?.some(name => !Object.hasOwn(selected, name))) throw new Error('Core预设所需MCP不存在、禁用或不可用')
  return selected
}
