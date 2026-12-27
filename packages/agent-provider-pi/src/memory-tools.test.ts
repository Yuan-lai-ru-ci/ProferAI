import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readGlobalMemoryFile } from '@profer/user-memory'
import { loadPiMemoryTools } from './memory-tools'

let roots: string[] = []
afterEach(async () => { await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))); roots = [] })
const root = async () => { const path = await mkdtemp(join(tmpdir(), 'profer-memory-tool-')); roots.push(path); return path }
function get(tools: Awaited<ReturnType<typeof loadPiMemoryTools>>, name: string) { const tool = tools.find(item => item.name.endsWith(`__${name}`)); expect(tool).toBeDefined(); return tool! }
const outputText = (tool: { content: { type: string; text?: string }[] }) => tool.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')

test('全局主题读写唯一索引，追加去重并拒绝越界路径和无证据推断', async () => {
  const configDir = await root(), ctx = { configDir, disabledTools: [], disabledToolGroups: [], getPermissionMode: () => 'auto', signal: new AbortController().signal }
  const tools = await loadPiMemoryTools(ctx), search = get(tools, 'search_global_memory'), read = get(tools, 'read_global_memory'), append = get(tools, 'append_global_memory')
  const first = await append.execute('a', { category: 'preferences', entry: '写简洁中文答复' }, new AbortController().signal, undefined, {} as never)
  expect(outputText(first)).toContain('added')
  const again = await append.execute('b', { category: 'preferences', entry: '写简洁中文答复' }, new AbortController().signal, undefined, {} as never)
  expect(outputText(again)).toContain('false')
  expect(outputText(await search.execute('c', { query: '中文答复' }, new AbortController().signal, undefined, {} as never))).toContain('preferences.md')
  expect(outputText(await read.execute('d', { relativePath: 'preferences.md' }, new AbortController().signal, undefined, {} as never))).toContain('写简洁中文答复')
  await expect(read.execute('e', { relativePath: '../outside.md' }, new AbortController().signal, undefined, {} as never)).rejects.toThrow()
  await expect(append.execute('f', { category: 'inference', entry: '无依据', confidence: 'high', evidence: [{ sessionId: 'one', date: '2026-12-25', observation: 'only one' }] }, new AbortController().signal, undefined, {} as never)).rejects.toThrow('confidence=high')
  expect(readGlobalMemoryFile(configDir, 'MEMORY.md').content).toContain('# 全局记忆索引')
})

test('计划模式和预设禁用不注册追加工具，执行期再次收紧', async () => {
  const configDir = await root()
  let mode = 'auto'
  const base = { configDir, workspaceConfigDir: configDir, workspaceStorageMode: 'managed' as const, disabledTools: [], disabledToolGroups: [], getPermissionMode: () => mode, signal: new AbortController().signal }
  let tools = await loadPiMemoryTools(base)
  const append = get(tools, 'append_global_memory')
  mode = 'plan'
  await expect(append.execute('x', { category: 'preferences', entry: 'must stop' }, new AbortController().signal, undefined, {} as never)).rejects.toThrow('计划模式')
  mode = 'auto'
  tools = await loadPiMemoryTools({ ...base, disabledToolGroups: ['memory'] })
  expect(tools).toEqual([])
  tools = await loadPiMemoryTools({ ...base, disabledTools: ['append_global_memory'] })
  expect(tools.some(t => t.name.endsWith('__append_global_memory'))).toBe(false)
  expect(tools.some(t => t.name.endsWith('__read_global_memory'))).toBe(true)
  const workspaceTools = await loadPiMemoryTools(base)
  expect(workspaceTools.some(t => t.name.endsWith('__search_memory'))).toBe(true)
})

test('不同工作区 memory-archive 搜索隔离，搜索发生在公开范围之外会返回私有工作区内容', async () => {
  const configDir = await root(), one = join(configDir, 'one'), two = join(configDir, 'two')
  await mkdir(join(one, '.profer', 'memory'), { recursive: true }); await mkdir(join(two, '.profer', 'memory'), { recursive: true })
  await writeFile(join(one, '.profer', 'memory', 'MEMORY.md'), 'orange-project-7c91')
  await writeFile(join(two, '.profer', 'memory', 'MEMORY.md'), 'violet-project-b25e')
  const make = (workspaceConfigDir: string) => loadPiMemoryTools({ configDir, workspaceConfigDir, workspaceStorageMode: 'managed', getPermissionMode: () => 'auto', signal: new AbortController().signal })
  const a = get(await make(one), 'search_memory'), b = get(await make(two), 'search_memory')
  expect(outputText(await a.execute('a', { query: 'orange-project-7c91' }, new AbortController().signal, undefined, {} as never))).toContain('orange-project-7c91')
  expect(outputText(await a.execute('b', { query: 'violet-project-b25e' }, new AbortController().signal, undefined, {} as never))).not.toContain('violet-project-b25e')
  expect(outputText(await b.execute('c', { query: 'violet-project-b25e' }, new AbortController().signal, undefined, {} as never))).toContain('violet-project-b25e')
})
