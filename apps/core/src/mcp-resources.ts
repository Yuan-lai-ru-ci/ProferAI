import { assertResourcePath, resourceObject, resourceText } from './resource-paths'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isEffectiveAgentPresetMcpServerAllowed } from '@profer/shared'
import type { EffectiveAgentPresetPolicy, GlobalMcpDefinition } from '@profer/shared'
import type { PiMcpServers } from '@profer/agent-provider-pi/pi/mcp-tools'

function read(path: string): PiMcpServers {
  assertResourcePath(path)
  if (!existsSync(path)) return {}
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!value || typeof value !== 'object' || !('servers' in value) || !value.servers || typeof value.servers !== 'object' || Array.isArray(value.servers)) throw new Error('Core MCP配置servers格式错误')
  const servers = value.servers as PiMcpServers
  if (Object.values(servers).some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry))) throw new Error('Core MCP条目无效')
  return servers
}

/** Core global assignment -> workspace -> project local; never read desktop or another Core.
 * owner is optional for existing workspace-only callers. Local names fully shadow
 * globals so global credentials never leak into a workspace override. */
export function loadCoreMcpServers(configDir: string | undefined, project: boolean, policy: EffectiveAgentPresetPolicy, owner?: { configDir: string; workspaceId?: string }): PiMcpServers {
  if (policy.allowedMcpServerNames?.length === 0) return {}
  if (!configDir) {
    if (policy.allowedMcpServerNames?.length) throw new Error('Core所需MCP缺少所属工作区')
    return {}
  }
  const globals = owner?.workspaceId ? Object.fromEntries(readCoreGlobalMcpDefinitions(owner.configDir).filter(row => row.workspaceIds.includes(owner.workspaceId!)).map(row => [row.name, row.entry])) : {}
  const base = read(join(configDir, 'mcp.json'))
  const local = project ? read(join(configDir, 'mcp.local.json')) : {}
  const merged = { ...globals, ...base } as PiMcpServers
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

// Reserved built-in/product identities must never be replaced by user transports.
const reserved = new Set(['automation', 'memory-archive', 'collaboration', 'task-graph', 'goal', 'agent-presets', 'planning', 'visualization', 'agent-preview', 'agent-image-output', 'agent-gpt-image', 'agent-skin', 'ppt-delivery', 'clipboard', 'browser', 'host', 'web', 'global-memory', 'lark-mcp', 'memos-cloud'])
export function assertCoreGlobalMcpDefinition(value: unknown): asserts value is GlobalMcpDefinition {
  const row = resourceObject(value), name = resourceText(row.name)
  if (!/^[a-zA-Z0-9_-]+$/.test(name) || name.includes('__') || /^plugin_[0-9a-f]{16}$/i.test(name) || name in Object.prototype || name === 'prototype' || reserved.has(name.toLowerCase())) throw new Error('全局 MCP 名称无效或已由系统保留')
  if (Object.keys(row).some(key => !['name', 'entry', 'workspaceIds'].includes(key))) throw new Error('全局 MCP 定义字段无效')
  if (!Array.isArray(row.workspaceIds) || row.workspaceIds.some(id => typeof id !== 'string' || !id.trim() || id.includes('\0')) || new Set(row.workspaceIds).size !== row.workspaceIds.length) throw new Error('全局 MCP 工作区 ID 必须无重复且非空')
  const entry = resourceObject(row.entry)
  if (typeof entry.enabled !== 'boolean') throw new Error('全局 MCP enabled 无效')
  const common = ['type', 'enabled', 'externalStatePaths']
  if (entry.externalStatePaths !== undefined && (!Array.isArray(entry.externalStatePaths) || entry.externalStatePaths.some(p => typeof p !== 'string' || !isAbsolute(p) || p.includes('\0')))) throw new Error('全局 MCP 外部路径无效')
  const map = (value: unknown) => { const obj = resourceObject(value); for (const [key, text] of Object.entries(obj)) { if (!key.trim() || key in Object.prototype || key === 'prototype') throw new Error('全局 MCP 凭据键无效'); resourceText(text, 8192) } }
  if (entry.type === 'stdio') {
    if (Object.keys(entry).some(key => ![...common, 'command', 'args', 'env', 'timeout'].includes(key)) || !resourceText(entry.command, 8192).trim()) throw new Error('全局 MCP stdio 配置无效')
    if (entry.args !== undefined && (!Array.isArray(entry.args) || entry.args.length > 256 || entry.args.some(arg => typeof arg !== 'string' || arg.length > 8192 || arg.includes('\0')))) throw new Error('全局 MCP args 无效')
    if (entry.env !== undefined) map(entry.env)
    if (entry.timeout !== undefined && (typeof entry.timeout !== 'number' || !Number.isFinite(entry.timeout) || entry.timeout <= 0)) throw new Error('全局 MCP timeout 无效')
  } else {
    if (!['http', 'sse'].includes(String(entry.type)) || Object.keys(entry).some(key => ![...common, 'url', 'headers'].includes(key))) throw new Error('全局 MCP transport 无效')
    const url = resourceText(entry.url, 8192)
    if (!URL.canParse(url) || !['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('全局 MCP URL 无效')
    if (entry.headers !== undefined) map(entry.headers)
  }
}

/** Existing desktop array format, but read exclusively from the owning Core config root. */
export function readCoreGlobalMcpDefinitions(configDir: string): GlobalMcpDefinition[] {
  const path = assertResourcePath(join(configDir, 'global-mcp.json'))
  if (!existsSync(path)) return []
  let rows: unknown
  try { rows = JSON.parse(readFileSync(path, 'utf8')) } catch { throw new Error('全局 MCP 配置不是有效 JSON') }
  if (!Array.isArray(rows)) throw new Error('全局 MCP 配置必须是定义列表')
  rows.forEach(assertCoreGlobalMcpDefinition)
  if (new Set(rows.map(row => row.name)).size !== rows.length) throw new Error('全局 MCP 名称重复')
  return rows
}
