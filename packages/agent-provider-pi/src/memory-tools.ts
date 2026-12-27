import { join } from 'node:path'
import { Type } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { appendGlobalMemoryFile, readGlobalMemoryFile, searchGlobalMemory } from '@profer/user-memory'
import { z } from 'zod'
import { searchMemoryArchive, memoryFreshnessNote, memoryHitAgeDays } from './memory-archive-search'

export const GLOBAL_MEMORY_APPEND_DESCRIPTION = '主动沉淀跨工作区用户记忆：profile 为明确背景，preferences 为稳定偏好，inference 须有至少两个不同会话的高置信度证据。写入前搜索去重。不得写凭据、敏感或第三方个人信息、临时状态、项目专属内容及无证据推断。'
const names = ['search_memory', 'search_global_memory', 'read_global_memory', 'append_global_memory'] as const
export const GLOBAL_MEMORY_TOOL_NAMES = ['mcp__global-memory__search_global_memory', 'mcp__global-memory__read_global_memory', 'mcp__global-memory__append_global_memory'] as const
type Name = typeof names[number]
const fullName = (name: Name) => `mcp__${name === 'search_memory' ? 'memory-archive' : 'global-memory'}__${name}`
const descriptions: Record<Name, string> = {
  search_memory: '全文检索当前工作区独立 memory-archive 下已沉淀的知识。只读。',
  search_global_memory: '检索当前 Profer 配置根中跨工作区共享的用户记忆。信息可能过时，动态状态须和用户当轮信息核对。只读。',
  read_global_memory: '按相对 Markdown 路径读取全局记忆主题；只读取搜索命中或用户明确指定的文件。只读。',
  append_global_memory: GLOBAL_MEMORY_APPEND_DESCRIPTION,
}
export interface PiMemoryToolContext {
  configDir: string
  workspaceConfigDir?: string
  workspaceStorageMode?: 'managed' | 'project'
  disabledTools?: readonly string[]
  disabledToolGroups?: readonly string[]
  getPermissionMode: () => string
  signal: AbortSignal
}
const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }], details: value })

const schemas = {
  search_memory: z.object({ query: z.string().min(1).max(200), topK: z.number().int().min(1).max(20).optional() }),
  search_global_memory: z.object({ query: z.string().min(1).max(200), topK: z.number().int().min(1).max(20).optional() }),
  read_global_memory: z.object({ relativePath: z.string().min(1).max(500) }),
  append_global_memory: z.object({
    category: z.enum(['profile', 'preferences', 'inference']), entry: z.string().min(3).max(2000), confidence: z.literal('high').optional(),
    evidence: z.array(z.object({ sessionId: z.string().min(1).max(200), date: z.string(), observation: z.string().min(1).max(300) })).min(2).max(5).optional(),
  }).superRefine((input, ctx) => {
    if (/[\r\n]/.test(input.entry)) ctx.addIssue({ code: 'custom', message: '记忆必须是一条单行结论', path: ['entry'] })
    if (input.category === 'inference' && (input.confidence !== 'high' || !input.evidence || new Set(input.evidence.map(item => item.sessionId.trim())).size < 2
      || input.evidence.some(item => !/^\d{4}-\d{2}-\d{2}$/.test(item.date) || !Number.isFinite(Date.parse(item.date)) || /[\r\n\x00-\x1f]/.test(item.sessionId + item.observation)))) {
      ctx.addIssue({ code: 'custom', message: '推断须 confidence=high，且提供至少两个不同会话的日期与具体依据' })
    }
  }),
}

export async function loadPiMemoryTools(context: PiMemoryToolContext): Promise<ToolDefinition[]> {
  if (context.disabledToolGroups?.includes('memory')) return []
  const sdk = await import('@earendil-works/pi-coding-agent')
  const available = names.filter(name => (name !== 'search_memory' || Boolean(context.workspaceConfigDir))
    && !context.disabledTools?.includes(name) && !context.disabledTools?.includes(fullName(name))
    && (name !== 'append_global_memory' || context.getPermissionMode() !== 'plan'))
  const tools = available.map(name => sdk.defineTool({
    name: fullName(name), label: name, description: descriptions[name], parameters: Type.Unsafe<Record<string, unknown>>(z.toJSONSchema(schemas[name])),
    async execute(_id, input, signal) {
      const active = signal ? AbortSignal.any([context.signal, signal]) : context.signal
      active.throwIfAborted()
      if (name === 'search_global_memory') {
        const args = schemas.search_global_memory.parse(input)
        const hits = searchGlobalMemory(context.configDir, args.query, args.topK ?? 5)
        return result({ hits, freshnessNote: '记忆可能过时；涉及动态状态时与用户当轮信息核对。' })
      }
      if (name === 'read_global_memory') {
        const args = schemas.read_global_memory.parse(input)
        return result(readGlobalMemoryFile(context.configDir, args.relativePath))
      }
      if (name === 'append_global_memory') {
      if (name === 'append_global_memory' && context.getPermissionMode() === 'plan') throw new Error('计划模式禁止写入全局记忆')
      const args = schemas.append_global_memory.parse(input)
        const paths = { profile: 'user-profile.md', preferences: 'preferences.md', inference: 'user-sense.md' } as const
        const entry = `- ${args.entry.trim().replace(/^[-*]\s+/, '')}`
        return result({ ...appendGlobalMemoryFile(context.configDir, paths[args.category], entry), path: paths[args.category] })
      }
      if (context.disabledToolGroups?.includes('memory')) throw new Error('当前预设禁止工作区记忆')
      const args = schemas.search_memory.parse(input)
      if (!context.workspaceConfigDir) return result({ hits: [], message: '当前运行时未配置工作区记忆。' })
      const root = context.workspaceStorageMode === 'project'
        ? join(context.workspaceConfigDir, 'memory')
        : join(context.workspaceConfigDir, '.profer', 'memory')
      const hits = searchMemoryArchive(root, args.query, args.topK ?? 5)
      return result({ hits: hits.map(hit => ({ file: hit.relativePath, content: hit.content, ageDays: memoryHitAgeDays(hit) })), freshnessNote: memoryFreshnessNote(hits), message: hits.length ? undefined : '当前工作区 memory 中没有匹配内容。' })
    },
  }))
  return tools.filter(tool => {
    const short = tool.name.split('__').at(-1) ?? tool.name
    return !context.disabledToolGroups?.includes('memory')
      && !context.disabledTools?.includes(tool.name) && !context.disabledTools?.includes(short)
  })
}
