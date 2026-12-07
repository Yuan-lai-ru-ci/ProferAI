/**
 * Pi 编辑集账本 + 根映射的行为测试。
 *
 * 这里不跑 git（captureEdits 的落盘由 session-store 的 edit-set 测试覆盖），
 * 只锁两件容易静默错的事：
 * 1. 同一路径多次受控写入时，before 必须是本轮最早的一份、after 必须是最新的一份；
 * 2. 绝对路径映射回根时，根外路径与越界相对路径绝不能进入编辑集。
 */

import { describe, expect, mock, test } from 'bun:test'
import { join, resolve } from 'node:path'

mock.module('electron', () => ({
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => undefined },
  app: { getPath: () => '', isPackaged: false },
  clipboard: { readText: () => '', writeText: () => undefined },
  dialog: {},
  nativeImage: {},
  nativeTheme: {},
  Notification: class {},
  powerMonitor: {},
  powerSaveBlocker: {},
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (v: string) => Buffer.from(v), decryptString: (v: Buffer) => v.toString() },
  screen: {},
  shell: {},
  systemPreferences: {},
}))

const { createShadowEditSink, mapEditFactsToShadowEdits } = await import('./workspace-shadow-edits')

const managedRoot = resolve('/work/managed')
const attachedRoot = resolve('/work/attached')

describe('shadow 编辑集账本', () => {
  test('同一路径多次写入：before 保留最早，after 使用最新', () => {
    const sink = createShadowEditSink()
    const firstBefore = new TextEncoder().encode('v1')
    const firstAfter = new TextEncoder().encode('v2')
    const secondAfter = new TextEncoder().encode('v3')
    sink.record({ path: join(managedRoot, 'a.txt'), before: firstBefore, after: firstAfter })
    sink.record({ path: join(managedRoot, 'a.txt'), before: firstAfter, after: secondAfter })

    const [edit] = sink.list()
    expect(edit?.path).toBe(join(managedRoot, 'a.txt'))
    expect(new TextDecoder().decode(edit?.before)).toBe('v1')
    expect(new TextDecoder().decode(edit?.after)).toBe('v3')
    expect(sink.size()).toBe(1)
  })

  test('写入后被删除：after 清空，保留 before', () => {
    const sink = createShadowEditSink()
    sink.record({ path: join(managedRoot, 'gone.txt'), after: new TextEncoder().encode('new') })
    sink.record({ path: join(managedRoot, 'gone.txt') })
    const [edit] = sink.list()
    expect(edit?.before).toBeUndefined()
    expect(edit?.after).toBeUndefined()
  })

  test('本轮新建后又编辑的文件保持新增身份，回退不会恢复到中间版本', () => {
    const path = join(managedRoot, 'created.txt')
    const first = new TextEncoder().encode('first')
    const last = new TextEncoder().encode('last')
    const writes = [{ path, after: first }, { path, before: first, after: last }]
    const sink = createShadowEditSink()
    for (const write of writes) sink.record(write)
    expect(sink.list()).toEqual([{ path, after: last }])
    const root = { rootId: 'managed-root', rootPath: managedRoot, kind: 'managed' as const }
    expect(mapEditFactsToShadowEdits([root], writes)).toEqual([
      { rootId: root.rootId, rootPath: managedRoot, relativePath: 'created.txt', after: last },
    ])
  })

  test('新建文件只记 after，修改文件两侧都记', () => {
    const sink = createShadowEditSink()
    sink.record({ path: join(managedRoot, 'new.txt'), after: new TextEncoder().encode('x') })
    sink.record({ path: join(managedRoot, 'old.txt'), before: new TextEncoder().encode('a'), after: new TextEncoder().encode('b') })
    const list = sink.list()
    expect(list).toHaveLength(2)
    expect(list.find(item => item.path.endsWith('new.txt'))?.before).toBeUndefined()
    expect(list.find(item => item.path.endsWith('old.txt'))?.before).toBeDefined()
  })
})

describe('编辑集根映射', () => {
  const roots = [
    { rootId: 'managed-root', rootPath: managedRoot, kind: 'managed' as const },
    { rootId: 'attached-root', rootPath: attachedRoot, kind: 'attached' as const },
  ]

  test('落在附加根里的写入映射到对应 rootId 与相对路径', () => {
    const edits = mapEditFactsToShadowEdits(roots, [
      { path: join(attachedRoot, 'profer-main/src/a.ts'), after: new TextEncoder().encode('a') },
    ])
    expect(edits).toEqual([
      {
        rootId: 'attached-root',
        rootPath: attachedRoot,
        relativePath: 'profer-main/src/a.ts',
        after: new TextEncoder().encode('a'),
      },
    ])
  })

  test('根外路径、根自身与越界相对路径都被剔除', () => {
    const edits = mapEditFactsToShadowEdits(roots, [
      { path: '/tmp/outside.txt', after: new TextEncoder().encode('x') },
      { path: managedRoot, after: new TextEncoder().encode('x') },
      { path: join(managedRoot, '..', 'sibling.txt'), after: new TextEncoder().encode('x') },
    ])
    expect(edits).toEqual([])
  })

  test('同一路径事实重复出现时仍按 before 最早 / after 最新合并', () => {
    const path = join(managedRoot, 'a.txt')
    const edits = mapEditFactsToShadowEdits(roots, [
      { path, before: new TextEncoder().encode('v1'), after: new TextEncoder().encode('v2') },
      { path, before: new TextEncoder().encode('v2'), after: new TextEncoder().encode('v3') },
    ])
    expect(edits).toHaveLength(1)
    expect(new TextDecoder().decode(edits[0]?.before)).toBe('v1')
    expect(new TextDecoder().decode(edits[0]?.after)).toBe('v3')
  })
})
