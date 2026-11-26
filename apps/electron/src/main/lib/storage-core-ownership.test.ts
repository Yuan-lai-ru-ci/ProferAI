import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { STORAGE_IPC_CHANNELS } from '../../types'

type Invoke = (...args: unknown[]) => Promise<unknown>
// Run the whole production registration function, not a duplicate predicate or source-includes check.
// Only imports are removed: managers/settings/paths must never initialize against a user's HOME.
const source = readFileSync(new URL('./storage-ipc.ts', import.meta.url), 'utf8')
  .replace(/^import .*\n/gm, '').replace('export function registerStorageIpc', 'function registerStorageIpc')
const scopeSource = readFileSync(new URL('./core-maintenance-scope.ts', import.meta.url), 'utf8')
  .replace(/^import .*\n/gm, '').replace('export function', 'function')
const script = new Bun.Transpiler({ loader: 'ts' }).transformSync(`${scopeSource}\n${source}`)
// Exercise the real sticky ownership predicate without importing the bridge/managers.
const ownershipScript = new Bun.Transpiler({ loader: 'ts' }).transformSync(
  readFileSync(new URL('./core-business-ownership.ts', import.meta.url), 'utf8')
    .replace(/^import .*\n/gm, '').replace('export function', 'function'),
)
function register(initial: { owns: boolean; target: string }, connection = 'disconnected') {
  const state = { ...initial, generation: 1, connected: initial.owns && connection !== 'disconnected' }
  const localCoreOwnsBusinessData = new Function('isLocalCoreEnabled', 'getLocalCoreClient',
    `${ownershipScript}; return localCoreOwnsBusinessData;`)(
      () => state.owns,
      () => state.connected ? { capabilities: connection === 'unsupported' ? [] : ['chat'] } : null,
    ) as () => boolean
  const listCoreTargets = () => ({ currentId: state.target, generation: state.generation })
  // 与真实 captureCoreDomainRoute 同序：先校验/剥离 envelope 的 target+generation，
  // 再按本机所有权决定是否走 legacy。fixture 未装配 Core 传输，非 legacy 一律判为未连接，
  // 绝不回退到桌面 manager。
  const captureCoreDomainRoute = (rawArgs: unknown[]) => {
    const args = rawArgs.slice()
    const tail: unknown = args.at(-1)
    const hasScope = typeof tail === 'object' && tail !== null && '__proferCoreResourceScope' in tail
    const supplied = hasScope
      ? (tail as { __proferCoreResourceScope: { targetId?: unknown; generation?: unknown } }).__proferCoreResourceScope
      : undefined
    if (hasScope) args.pop()
    const captured = supplied ?? { targetId: state.target, generation: state.generation }
    if (captured.targetId !== state.target || captured.generation !== state.generation) {
      throw new Error('Core 已切换，拒绝旧维护请求')
    }
    if (state.target === 'local' && !localCoreOwnsBusinessData()) return null
    throw new Error('当前 Core 未连接，无法读取所属领域数据')
  }
  const calls: string[] = []
  const intervals: Array<() => void> = []
  const handlers = new Map<string, Invoke>()
  const effect = (name: string) => (...args: unknown[]) => {
    calls.push(name)
    return { name, args, freedBytes: 0 }
  }
  const deps = {
    STORAGE_IPC_CHANNELS,
    ipcMain: { handle: (channel: string, invoke: Invoke) => handlers.set(channel, invoke) },
    setInterval: (callback: () => void) => intervals.push(callback),
    getCurrentCoreTargetId: () => state.target,
    listCoreTargets,
    localCoreOwnsBusinessData,
    captureCoreDomainRoute,
    getSettings: () => { calls.push('settings'); return { archiveAfterDays: 7, autoCleanupArchivedDays: 30 } },
    DEFAULT_ARCHIVE_KEEP_PER_WORKSPACE: 5,
    calculateStorageStats: effect('stats'), cleanupStorage: effect('cleanup'), cleanupTempFiles: effect('temp'),
    previewAgentSessionCompaction: effect('preview'), compactAgentSessionStorage: effect('compact'),
    resolveMessageBlobs: effect('blobs'), autoArchiveAgentSessions: effect('archive-sessions'),
    autoArchiveConversations: effect('archive-chats'), cleanupStaleAttachedPaths: effect('stale-session-paths'),
    cleanupStaleWorkspaceAttachedPaths: effect('stale-workspace-paths'),
    console: { log() {}, error() {} },
  }
  new Function(...Object.keys(deps), `${script}; registerStorageIpc();`)(...Object.values(deps))
  return { state, calls, intervals, invoke: (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args) }
}
const channels = Object.values(STORAGE_IPC_CHANNELS)
const fixture = { categories: ['agent-sessions'], orphansOnly: true, archivedBeforeDays: 0 }

describe('storage IPC Core single writer', () => {
  // Connectivity and advertised capability cannot grant fallback: none of these S0 APIs exists on Core.
  for (const mode of ['embedded', 'independent', 'remote'] as const) {
    for (const connection of ['connected', 'disconnected', 'unsupported']) {
      test(`${mode}/${connection}: all six handlers and startup work touch no desktop business data`, async () => {
        const r = register({ owns: mode !== 'remote', target: mode === 'remote' ? 'remote-one' : 'local' }, connection)
        await Promise.resolve()
        r.intervals.forEach(run => run())
        for (const channel of channels) {
          await expect(r.invoke(channel, fixture)).rejects.toThrow('Core')
        }
        expect(r.calls).toEqual([])
      })
    }
  }

  test('a formerly connected local Core remains owner after mode flag and client disappear', async () => {
    const r = register({ owns: true, target: 'local' }, 'connected')
    r.state.owns = false; r.state.connected = false
    for (const channel of channels) await expect(r.invoke(channel, fixture)).rejects.toThrow('Core')
    r.intervals.forEach(run => run())
    expect(r.calls).toEqual([])
  })

  test('ownership and selected target are rechecked per invocation and timer, not captured at registration', async () => {
    const r = register({ owns: false, target: 'local' })
    // Let the legacy startup job finish before simulating a target change.
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    r.calls.length = 0
    r.state.target = 'remote-two'
    for (const channel of channels) await expect(r.invoke(channel, fixture)).rejects.toThrow('Core')
    r.intervals.forEach(run => run())
    expect(r.calls).toEqual([])
    r.state.target = 'local'
    r.state.owns = true // a disconnected formerly-owned local Core never returns ownership
    for (const channel of channels) await expect(r.invoke(channel, fixture)).rejects.toThrow('Core')
    expect(r.calls).toEqual([])
  })

  test('legacy retains startup auto-archive, path cleanup and both cleanup jobs plus all handlers', async () => {
    const r = register({ owns: false, target: 'local' })
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    expect(r.calls).toEqual(['settings', 'archive-chats', 'archive-sessions', 'stale-session-paths', 'stale-workspace-paths', 'settings', 'temp', 'cleanup'])
    r.calls.length = 0
    for (const channel of channels) await r.invoke(channel, fixture)
    expect(r.calls).toEqual(['stats', 'cleanup', 'temp', 'preview', 'compact', 'blobs'])
  })

  test('旧 remote scope 延迟到真正 legacy local 后到达，六通道副作用为零', async () => {
    const r = register({ owns: false, target: 'local' })
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    r.calls.length = 0
    const stale = { __proferCoreResourceScope: { targetId: 'remote-old', generation: 0 } }
    for (const channel of channels) await expect(r.invoke(channel, fixture, stale)).rejects.toThrow('Core')
    expect(r.calls).toEqual([])
  })

  test('同目标旧代次被拒绝；有效 scope 剥离后 legacy 参数保持原样', async () => {
    const r = register({ owns: false, target: 'local' })
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    r.calls.length = 0
    await expect(r.invoke(STORAGE_IPC_CHANNELS.CLEANUP, fixture,
      { __proferCoreResourceScope: { targetId: 'local', generation: 0 } })).rejects.toThrow('Core')
    expect(r.calls).toEqual([])
    const result = await r.invoke(STORAGE_IPC_CHANNELS.CLEANUP, fixture,
      { __proferCoreResourceScope: { targetId: 'local', generation: 1 } })
    expect(result).toMatchObject({ name: 'cleanup', args: [fixture] })
  })

  test('startup cleanup does not continue archive deletion if Core claims ownership during temp cleanup await', async () => {
    const r = register({ owns: false, target: 'local' })
    r.state.owns = true
    await Promise.resolve(); await Promise.resolve()
    expect(r.calls).not.toContain('cleanup')
  })
})
