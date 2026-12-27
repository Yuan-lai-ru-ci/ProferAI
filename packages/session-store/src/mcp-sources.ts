import { assertResourcePath, resourceObject, resourceText } from './resource-paths'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { GlobalMcpDefinition } from '@profer/shared'
type McpServers = Record<string, Record<string, unknown>>

export function readMcpServers(path: string): McpServers {
  assertResourcePath(path)
  if (!existsSync(path)) return {}
  let value: unknown
  try { value = JSON.parse(readFileSync(path, 'utf8')) } catch { throw new Error('工作区 MCP 配置不是有效 JSON') }
  if (!value || typeof value !== 'object' || !('servers' in value) || !value.servers || typeof value.servers !== 'object' || Array.isArray(value.servers)) throw new Error('工作区 MCP配置servers格式错误')
  const servers = value.servers as McpServers
  if (Object.values(servers).some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry))) throw new Error('工作区 MCP条目无效')
  return servers
}

// 产品内置名称不得由用户配置的传输替换。
const reserved = new Set(['automation', 'memory-archive', 'collaboration', 'task-graph', 'goal', 'agent-presets', 'planning', 'visualization', 'agent-preview', 'agent-image-output', 'agent-gpt-image', 'agent-skin', 'ppt-delivery', 'clipboard', 'browser', 'host', 'web', 'global-memory', 'lark-mcp', 'memos-cloud'])
export function reservedMcpName(name: string): boolean {
  return name.includes('__') || /^plugin_[0-9a-f]{16}$/i.test(name) || name in Object.prototype || name === 'prototype' || reserved.has(name.toLowerCase())
}

export function assertGlobalMcpDefinition(value: unknown): asserts value is GlobalMcpDefinition {
  const row = resourceObject(value), name = resourceText(row.name)
  if (!/^[a-zA-Z0-9_-]+$/.test(name) || reservedMcpName(name)) throw new Error('全局 MCP 名称无效或已由系统保留')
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

/** 兼容桌面数组格式，只读当前宿主的配置根。 */
export function readGlobalMcpDefinitions(configDir: string): GlobalMcpDefinition[] {
  const path = assertResourcePath(join(configDir, 'global-mcp.json'))
  if (!existsSync(path)) return []
  let rows: unknown
  try { rows = JSON.parse(readFileSync(path, 'utf8')) } catch { throw new Error('全局 MCP 配置不是有效 JSON') }
  if (!Array.isArray(rows)) throw new Error('全局 MCP 配置必须是定义列表')
  rows.forEach(assertGlobalMcpDefinition)
  if (new Set(rows.map(row => row.name)).size !== rows.length) throw new Error('全局 MCP 名称重复')
  return rows
}

/** 先按工作区稳定 ID 分配，再整项覆盖。禁用记录也必须遮住全局同名项。 */
export function assignedMcpServers(owner: { configDir: string; workspaceId?: string } | undefined, directory: string) {
  const globals: McpServers = {}
  if (owner?.workspaceId) {
    for (const row of readGlobalMcpDefinitions(owner.configDir)) {
      if (row.workspaceIds.includes(owner.workspaceId)) globals[row.name] = { ...row.entry }
    }
  }
  const base = readMcpServers(join(directory, 'mcp.json'))
  const merged: McpServers = { ...globals, ...base }
  return { merged, base }
}
