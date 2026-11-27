import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

type Invoke = (...args: unknown[]) => unknown
const source = readFileSync(new URL('./migration-ipc.ts', import.meta.url), 'utf8')
  .replace(/^import .*\n/gm, '')
  .replace('export function registerMigrationIpc', 'function registerMigrationIpc')
  .replaceAll("await import('./migration-service')", 'await loadMigrationService()')
const scopeSource = readFileSync(new URL('./core-maintenance-scope.ts', import.meta.url), 'utf8')
  .replace(/^import .*\n/gm, '').replace('export function', 'function')
const script = new Bun.Transpiler({ loader: 'ts' }).transformSync(`${scopeSource}\n${source}`)
const serviceChannels = {
  'migration:getExportPreview': 'getExportPreview', 'migration:getShareExportPreview': 'getShareExportPreview',
  'migration:inspectImportFile': 'inspectImportFile', 'migration:export': 'exportData',
  'migration:exportV2': 'exportDataV2', 'migration:parseImportFile': 'parseImportFile',
  'migration:confirmImport': 'confirmImport',
} as const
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
  const calls: Array<{ method: string; args: unknown[] }> = []
  let loads = 0
  const handlers = new Map<string, Invoke>()
  const service = Object.fromEntries(Object.values(serviceChannels).map(method => [method, (...args: unknown[]) => {
    calls.push({ method, args }); return method
  }]))
  const deps = {
    ipcMain: { handle: (channel: string, invoke: Invoke) => handlers.set(channel, invoke) },
    localCoreOwnsBusinessData, getCurrentCoreTargetId: () => state.target,
    listCoreTargets: () => ({ currentId: state.target, generation: state.generation }),
    loadMigrationService: async () => { loads++; return service },
    dialog: {
      showOpenDialog: async () => { calls.push({ method: 'open-dialog', args: [] }); return { filePaths: ['/fixture/archive'], canceled: false } },
      showSaveDialog: async () => { calls.push({ method: 'save-dialog', args: [] }); return { filePath: '/fixture/output', canceled: false } },
    },
  }
  new Function(...Object.keys(deps), `${script}; registerMigrationIpc();`)(...Object.values(deps))
  return { state, calls, get loads() { return loads },
    invoke: (channel: string, ...args: unknown[]) => handlers.get(channel)!({ sender: { isDestroyed: () => false, send() {} } }, ...args) }
}

describe('archive migration IPC Core ownership', () => {
  for (const mode of ['embedded', 'independent', 'remote'] as const) {
    for (const connection of ['connected', 'disconnected', 'unsupported']) {
      test(`${mode}/${connection}: no archive service import, local read, write or task allocation`, async () => {
        const r = register({ owns: mode !== 'remote', target: mode === 'remote' ? 'remote-one' : 'local' }, connection)
        for (const channel of Object.keys(serviceChannels)) {
          await expect(r.invoke(channel, { taskId: 'fixture-task', filePath: '/fixture/archive' })).rejects.toThrow('Core')
        }
        expect(() => r.invoke('migration:cancelExport', 'fixture-task')).toThrow('Core')
        expect(r.loads).toBe(0)
        expect(r.calls).toEqual([])
      })
    }
  }

  test('a disconnected formerly connected local Core does not restore legacy access', async () => {
    const r = register({ owns: true, target: 'local' }, 'connected')
    await expect(r.invoke('migration:getShareExportPreview')).rejects.toThrow('Core')
    r.state.owns = false; r.state.connected = false
    for (const channel of Object.keys(serviceChannels)) await expect(r.invoke(channel, {})).rejects.toThrow('Core')
    expect(r.loads).toBe(0)
    expect(r.calls).toEqual([])
  })

  test('lazy archive import yields to a new Core owner: no service operation or task runs', async () => {
    for (const channel of Object.keys(serviceChannels)) {
      const r = register({ owns: false, target: 'local' })
      const pending = r.invoke(channel, { taskId: 'late-task' })
      r.state.target = 'remote-new'
      await expect(pending).rejects.toThrow('Core')
      expect(r.loads).toBe(1)
      expect(r.calls).toEqual([])
    }
  })

  test('stale registration rechecks target; disconnected local claim remains protected', async () => {
    const r = register({ owns: false, target: 'local' })
    r.state.target = 'remote-two'
    for (const channel of Object.keys(serviceChannels)) await expect(r.invoke(channel, {})).rejects.toThrow('Core')
    r.state.target = 'local'; r.state.owns = true
    for (const channel of Object.keys(serviceChannels)) await expect(r.invoke(channel, {})).rejects.toThrow('Core')
    expect(r.loads).toBe(0)
    expect(r.calls).toEqual([])
  })

  test('legacy invokes unchanged service methods and forwards archive inputs', async () => {
    const r = register({ owns: false, target: 'local' })
    for (const [channel, method] of Object.entries(serviceChannels)) {
      await expect(r.invoke(channel, 'fixture-input', 'fixture-passphrase')).resolves.toBe(method)
    }
    expect(r.loads).toBe(Object.keys(serviceChannels).length)
    expect(r.calls.map(call => call.method)).toEqual(Object.values(serviceChannels))
    expect(r.calls.find(call => call.method === 'parseImportFile')?.args).toEqual(['fixture-input', 'fixture-passphrase'])
    expect(r.invoke('migration:cancelExport', 'not-running')).toBe(false)
  })

  test('旧 remote scope 在真正 legacy local 到达：所有归档入口不 import/调用本机', async () => {
    const r = register({ owns: false, target: 'local' })
    const stale = { __proferCoreResourceScope: { targetId: 'remote-old', generation: 0 } }
    for (const channel of Object.keys(serviceChannels)) await expect(r.invoke(channel, 'fixture', stale)).rejects.toThrow('Core')
    expect(() => r.invoke('migration:cancelExport', 'late-task', stale)).toThrow('Core')
    expect(r.loads).toBe(0)
    expect(r.calls).toEqual([])
  })

  test('lazy import 期间 local 经过 remote 再回 legacy，旧代次仍不提交服务', async () => {
    for (const channel of Object.keys(serviceChannels)) {
      const r = register({ owns: false, target: 'local' })
      const pending = r.invoke(channel, 'fixture', { __proferCoreResourceScope: { targetId: 'local', generation: 1 } })
      r.state.generation += 2
      await expect(pending).rejects.toThrow('Core')
      expect(r.loads).toBe(1)
      expect(r.calls).toEqual([])
    }
  })

  test('有效 scope 剥离，parseImportFile 可选 passphrase 不被 envelope 顶替', async () => {
    const r = register({ owns: false, target: 'local' })
    const scope = { __proferCoreResourceScope: { targetId: 'local', generation: 1 } }
    await r.invoke('migration:parseImportFile', '/fixture/archive', scope)
    await r.invoke('migration:parseImportFile', '/fixture/archive', 'secret-fixture', scope)
    expect(r.calls).toEqual([
      { method: 'parseImportFile', args: ['/fixture/archive', undefined] },
      { method: 'parseImportFile', args: ['/fixture/archive', 'secret-fixture'] },
    ])
  })

  test('native file dialogs remain host UI in Core mode and never load the archive service', async () => {
    const r = register({ owns: true, target: 'remote' })
    await expect(r.invoke('migration:openFileDialog')).resolves.toBe('/fixture/archive')
    await expect(r.invoke('migration:saveFileDialog', 'personal')).resolves.toBe('/fixture/output')
    expect(r.loads).toBe(0)
    expect(r.calls.map(call => call.method)).toEqual(['open-dialog', 'save-dialog'])
  })
})
