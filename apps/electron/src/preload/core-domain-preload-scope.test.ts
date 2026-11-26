import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { AGENT_IPC_CHANNELS, VISUALIZATION_IPC } from '@profer/shared'
import { USER_PROFILE_IPC_CHANNELS } from '../types'
import { CORE_DOMAIN_CHANNELS } from '../lib/core-domain-channels'
import { CORE_PAYLOAD_CHANNELS } from '../lib/core-payload-channels'
import { CORE_MAINTENANCE_CHANNELS } from '../lib/core-maintenance-channels'

// Core 领域通道映射：入口必须指向同名领域操作，否则主进程会派发到未知操作。
test('全局记忆与迁移通道映射到 Core 领域操作', () => {
  expect(CORE_DOMAIN_CHANNELS).toMatchObject({
    [AGENT_IPC_CHANNELS.GET_GLOBAL_MEMORY_SUMMARY]: 'getGlobalMemorySummary',
    [AGENT_IPC_CHANNELS.LIST_GLOBAL_MEMORY_FILES]: 'listGlobalMemoryFiles',
    [AGENT_IPC_CHANNELS.READ_GLOBAL_MEMORY_FILE]: 'readGlobalMemoryFile',
    [AGENT_IPC_CHANNELS.WRITE_GLOBAL_MEMORY_FILE]: 'writeGlobalMemoryFile',
    [AGENT_IPC_CHANNELS.DELETE_GLOBAL_MEMORY_FILE]: 'deleteGlobalMemoryFile',
    [AGENT_IPC_CHANNELS.SEARCH_GLOBAL_MEMORY]: 'searchGlobalMemory',
    [AGENT_IPC_CHANNELS.MOVE_SESSION_TO_WORKSPACE]: 'moveManagedSession',
    [AGENT_IPC_CHANNELS.MIGRATE_CHAT_TO_AGENT]: 'migrateChatToSession',
    [AGENT_IPC_CHANNELS.CREATE_HANDOFF_SESSION]: 'createHandoffSession',
    [USER_PROFILE_IPC_CHANNELS.GET]: 'getUserProfile',
    [USER_PROFILE_IPC_CHANNELS.UPDATE]: 'updateUserProfile',
    [VISUALIZATION_IPC.LIST]: 'listVisualizations',
    [VISUALIZATION_IPC.READ]: 'readVisualization',
    [VISUALIZATION_IPC.VIEW_STATE]: 'readVisualizationViewState',
    [VISUALIZATION_IPC.SAVE_VIEW_STATE]: 'saveVisualizationViewState',
    [VISUALIZATION_IPC.EXPORT]: 'exportVisualization',
  })
})

/** 真实 preload 入口切片：scope 由 helper 捕获并附加，缺省参数被剥离。 */
function fixture(names: string[]) {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')
  const helper = source.slice(source.indexOf('let resourceTarget:'), source.indexOf('\nimport type { CustomNotificationSound'))
  const methods = names.map(name => {
    const start = source.lastIndexOf(`  ${name}: (`)
    if (start < 0) throw new Error(`未找到实际 preload 入口 ${name}`)
    // 单行箭头方法（`=> invokeScopedCoreResource(...)`）到行尾为止；多行对象方法到 `  },` 收尾。
    const firstLineEnd = source.indexOf('\n', start)
    const firstLine = source.slice(start, firstLineEnd)
    const end = firstLine.includes('=>') && !firstLine.includes('{') ? firstLineEnd : source.indexOf('\n  },', start) + 5
    if (end <= start) throw new Error(`preload 入口边界不可用 ${name}`)
    return source.slice(start, end)
  }).join('\n')
  const calls: Array<{ channel: string; args: unknown[] }> = []
  let listener: ((_event: unknown, snapshot: { currentId: string; generation: number }) => void) | undefined
  let hold = false
  let release: ((value: unknown) => void) | undefined
  const deps = {
    ipcRenderer: {
      on: (_channel: string, callback: typeof listener) => { listener = callback },
      invoke: async (channel: string, ...args: unknown[]) => {
        if (channel === 'target:list') return { currentId: 'remote-a', generation: 4 }
        calls.push({ channel, args })
        if (hold) return await new Promise(done => { release = done })
        return 'ok'
      },
    },
    CORE_TARGET_IPC_CHANNELS: { LIST: 'target:list' },
    CORE_RESOURCE_OPERATIONS: {}, CORE_CHAT_CHANNELS: new Set(),
    CORE_MAINTENANCE_CHANNELS, CORE_PAYLOAD_CHANNELS, CHAT_IPC_CHANNELS: {},
    CORE_DOMAIN_CHANNELS, AGENT_IPC_CHANNELS, USER_PROFILE_IPC_CHANNELS, VISUALIZATION_IPC,
  }
  const script = new Bun.Transpiler({ loader: 'ts' }).transformSync(`${helper}\nconst api = {${methods}}`)
  const api = new Function(...Object.keys(deps), `${script}; return api`)(...Object.values(deps)) as Record<string, (...args: unknown[]) => Promise<unknown>>
  return {
    api, calls,
    scope: { __proferCoreResourceScope: { targetId: 'remote-a', generation: 4 } },
    hold() { hold = true },
    changed: (snapshot: { currentId: string; generation: number }) => listener?.({}, snapshot),
    release: (value: unknown) => release?.(value),
  }
}

test('全局记忆 preload 入口捕获并附带目标 scope', async () => {
  const f = fixture(['getGlobalMemorySummary', 'readGlobalMemoryFile', 'writeGlobalMemoryFile', 'searchGlobalMemory'])
  await f.api.getGlobalMemorySummary!()
  expect(f.calls.at(-1)).toEqual({ channel: AGENT_IPC_CHANNELS.GET_GLOBAL_MEMORY_SUMMARY, args: [f.scope] })
  await f.api.writeGlobalMemoryFile!('notes/ideas.md', '# 想法')
  expect(f.calls.at(-1)).toEqual({ channel: AGENT_IPC_CHANNELS.WRITE_GLOBAL_MEMORY_FILE, args: ['notes/ideas.md', '# 想法', f.scope] })
  await f.api.searchGlobalMemory!('统一记忆', undefined)
  expect(f.calls.at(-1)).toEqual({ channel: AGENT_IPC_CHANNELS.SEARCH_GLOBAL_MEMORY, args: ['统一记忆', f.scope] })

  // 等待响应期间切换目标：迟到响应必须作废，不能写入新目标的记忆。
  f.hold()
  const pending = f.api.readGlobalMemoryFile!('MEMORY.md')
  await new Promise(done => setTimeout(done, 0))
  f.changed({ currentId: 'remote-b', generation: 5 })
  f.release('late')
  await expect(pending).rejects.toThrow('Core 已切换')
})

test('会话迁移 preload 入口携带目标 scope', async () => {
  const f = fixture(['moveAgentSessionToWorkspace', 'migrateChatToAgent', 'createAgentHandoffSession'])
  const input = { sessionId: 'session-a', targetWorkspaceId: 'workspace-b' }
  await f.api.moveAgentSessionToWorkspace!(input)
  expect(f.calls.at(-1)).toEqual({ channel: AGENT_IPC_CHANNELS.MOVE_SESSION_TO_WORKSPACE, args: [input, f.scope] })
  await f.api.migrateChatToAgent!('conversation-a', 'session-a')
  expect(f.calls.at(-1)).toEqual({ channel: AGENT_IPC_CHANNELS.MIGRATE_CHAT_TO_AGENT, args: ['conversation-a', 'session-a', f.scope] })
  await f.api.createAgentHandoffSession!('session-a')
  expect(f.calls.at(-1)).toEqual({ channel: AGENT_IPC_CHANNELS.CREATE_HANDOFF_SESSION, args: [{ sessionId: 'session-a' }, f.scope] })
})

test('用户档案 preload 入口携带目标 scope', async () => {
  const f = fixture(['getUserProfile', 'updateUserProfile'])
  await f.api.getUserProfile!()
  expect(f.calls.at(-1)).toEqual({ channel: USER_PROFILE_IPC_CHANNELS.GET, args: [f.scope] })
  await f.api.updateUserProfile!({ userName: '测试' })
  expect(f.calls.at(-1)).toEqual({ channel: USER_PROFILE_IPC_CHANNELS.UPDATE, args: [{ userName: '测试' }, f.scope] })
})

test('会话内可视化 preload 入口携带目标 scope', async () => {
  const f = fixture(['listVisualizations', 'readVisualization', 'exportVisualization'])
  await f.api.listVisualizations!('session-a')
  expect(f.calls.at(-1)).toEqual({ channel: VISUALIZATION_IPC.LIST, args: ['session-a', f.scope] })
  const request = { sessionId: 'session-a', id: 'visualization-a' }
  await f.api.readVisualization!(request)
  expect(f.calls.at(-1)).toEqual({ channel: VISUALIZATION_IPC.READ, args: [request, f.scope] })
  await f.api.exportVisualization!({ ...request, revision: 'r1', theme: 'dark' })
  expect(f.calls.at(-1)).toEqual({ channel: VISUALIZATION_IPC.EXPORT, args: [{ ...request, revision: 'r1', theme: 'dark' }, f.scope] })
})
