import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { STORAGE_IPC_CHANNELS, USER_PROFILE_IPC_CHANNELS } from '../types'
import { CHAT_IPC_CHANNELS } from '@profer/shared'
import { CORE_DOMAIN_CHANNELS } from '../lib/core-domain-channels'
import { CORE_PAYLOAD_CHANNELS } from '../lib/core-payload-channels'
import { CORE_MAINTENANCE_CHANNELS } from '../lib/core-maintenance-channels'

const maintenanceMethods: Record<string, string> = {
  getStorageStats: STORAGE_IPC_CHANNELS.GET_STATS, cleanupStorage: STORAGE_IPC_CHANNELS.CLEANUP,
  cleanupTempStorage: STORAGE_IPC_CHANNELS.CLEANUP_TEMP, previewSessionCompaction: STORAGE_IPC_CHANNELS.SESSION_COMPACTION_PREVIEW,
  applySessionCompaction: STORAGE_IPC_CHANNELS.SESSION_COMPACTION_APPLY, resolveSessionMessageBlobs: STORAGE_IPC_CHANNELS.SESSION_RESOLVE_BLOBS,
  migrationGetExportPreview: 'migration:getExportPreview', migrationGetShareExportPreview: 'migration:getShareExportPreview',
  migrationInspectImportFile: 'migration:inspectImportFile', migrationExport: 'migration:export', migrationExportV2: 'migration:exportV2',
  migrationCancelExport: 'migration:cancelExport', migrationParseImportFile: 'migration:parseImportFile', migrationConfirmImport: 'migration:confirmImport',
  previewCoreGc: 'core-domain:storage-gc-preview', prepareCoreGc: 'core-domain:storage-gc-prepare', purgeCoreGc: 'core-domain:storage-gc-purge',
  getProfileAccessState: USER_PROFILE_IPC_CHANNELS.GET_ACCESS_STATE,
  setProfileAccessPassword: USER_PROFILE_IPC_CHANNELS.SET_ACCESS_PASSWORD,
  unlockUserProfile: USER_PROFILE_IPC_CHANNELS.UNLOCK,
}
interface Snapshot { currentId: string; generation: number }
function fixture(list: () => Promise<Snapshot>, result: () => Promise<unknown> = async () => 'ok') {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')
  const helper = source.slice(source.indexOf('let resourceTarget:'), source.indexOf('\nimport type { CustomNotificationSound'))
  const methods = [...Object.keys(maintenanceMethods), 'migrationOpenFileDialog', 'migrationSaveFileDialog', 'migrationCancelImport']
    .map(name => {
      const start = source.lastIndexOf(`  ${name}: (`)
      const end = source.indexOf('\n  },', start)
      if (start < 0 || end < start) throw new Error(`未找到实际 preload 入口 ${name}`)
      return source.slice(start, end + 5)
    }).join('\n')
  const calls: Array<{ channel: string; args: unknown[] }> = []
  let listener: ((_event: unknown, snapshot: Snapshot) => void) | undefined
  const deps = {
    ipcRenderer: {
      on: (_channel: string, callback: typeof listener) => { listener = callback },
      invoke: async (channel: string, ...args: unknown[]) => {
        if (channel === 'target:list') return list()
        calls.push({ channel, args }); return result()
      },
    },
    CORE_TARGET_IPC_CHANNELS: { LIST: 'target:list' }, STORAGE_IPC_CHANNELS, USER_PROFILE_IPC_CHANNELS,
    CORE_RESOURCE_OPERATIONS: {}, CORE_CHAT_CHANNELS: new Set(),
    CORE_MAINTENANCE_CHANNELS, CORE_PAYLOAD_CHANNELS,
    CHAT_IPC_CHANNELS, CORE_DOMAIN_CHANNELS,
  }
  const script = new Bun.Transpiler({ loader: 'ts' }).transformSync(`${helper}\nconst api = {${methods}}`)
  const api = new Function(...Object.keys(deps), `${script}; return api`)(...Object.values(deps)) as Record<string, (...args: unknown[]) => Promise<unknown>>
  return { calls, api, changed: (snapshot: Snapshot) => listener?.({}, snapshot) }
}

test('maintenance preload 入口捕获并附带目标 scope；可选参数不变', async () => {
  const f = fixture(async () => ({ currentId: 'remote-a', generation: 4 }))
  for (const [name, channel] of Object.entries(maintenanceMethods)) {
    await f.api[name]!('fixture', undefined)
    expect(f.calls.at(-1)).toMatchObject({ channel })
    expect(f.calls.at(-1)?.args.at(-1)).toEqual({ __proferCoreResourceScope: { targetId: 'remote-a', generation: 4 } })
  }
  const parse = f.calls.find(call => call.channel === 'migration:parseImportFile')
  expect(parse?.args).toEqual(['fixture', { __proferCoreResourceScope: { targetId: 'remote-a', generation: 4 } }])
})

test('maintenance 首次 LIST 等待时切 legacy：旧 remote 请求不发出', async () => {
  let resolve!: (snapshot: Snapshot) => void
  const f = fixture(() => new Promise(done => { resolve = done }))
  const request = f.api.cleanupStorage!({ categories: [] })
  f.changed({ currentId: 'local', generation: 2 })
  resolve({ currentId: 'remote-old', generation: 1 })
  await expect(request).rejects.toThrow('Core')
  expect(f.calls).toEqual([])
})

test('maintenance 迟到响应在切 legacy 后拒绝且保留发送时的 remote scope', async () => {
  let resolve!: (value: unknown) => void
  const f = fixture(async () => ({ currentId: 'remote-old', generation: 1 }), () => new Promise(done => { resolve = done }))
  f.changed({ currentId: 'remote-old', generation: 1 })
  const request = f.api.migrationExportV2!({ taskId: 'fixture' })
  f.changed({ currentId: 'local', generation: 2 })
  resolve('late')
  await expect(request).rejects.toThrow('Core')
  expect(f.calls[0]?.args.at(-1)).toEqual({ __proferCoreResourceScope: { targetId: 'remote-old', generation: 1 } })
})

test('宿主 dialogs 和临时解压目录取消不携带业务 scope', async () => {
  const f = fixture(async () => { throw new Error('宿主操作不应查询 Core') })
  await f.api.migrationOpenFileDialog!()
  await f.api.migrationSaveFileDialog!('personal')
  await f.api.migrationCancelImport!('/fixture/temp')
  expect(f.calls).toEqual([
    { channel: 'migration:openFileDialog', args: [] },
    { channel: 'migration:saveFileDialog', args: ['personal'] },
    { channel: 'migration:cancelImport', args: ['/fixture/temp'] },
  ])
})

test('业务 maintenance 白名单与 preload 入口一致，不纳入宿主对话框/temp cancelImport', () => {
  expect([...CORE_MAINTENANCE_CHANNELS].sort()).toEqual(Object.values(maintenanceMethods).sort())
})
