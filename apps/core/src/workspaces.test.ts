import { afterEach, describe, expect, test, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoreWorkspaceStore } from './workspaces'

let root = ''
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = '' })

function setup() {
  root = mkdtempSync(join(tmpdir(), 'profer-core-workspaces-'))
  return createCoreWorkspaceStore(join(root, 'config'), join(root, 'workspaces'))
}

describe('Core workspace store', () => {
  test('只读桌面 v4 索引并即时看到后续新增工作区，不回写或混入 Core 索引', () => {
    setup()
    const configDir = join(root, 'config')
    mkdirSync(configDir)
    const indexPath = join(configDir, 'agent-workspaces.json')
    const workspace = { id: 'desktop-managed', name: 'Desktop', slug: 'desktop', createdAt: 1, updatedAt: 1 }
    const store = createCoreWorkspaceStore(configDir, join(root, 'workspaces'), indexPath)
    expect(store.list()).toEqual([])
    writeFileSync(indexPath, JSON.stringify({ version: 4, workspaces: [workspace], desktopMetadata: 'preserve' }))
    const before = readFileSync(indexPath, 'utf8')
    expect(store.list()).toEqual([{ ...workspace, storageMode: 'managed' }])
    expect(() => store.createManaged('New')).toThrow('只读')
    expect(() => store.update(workspace.id, { name: 'New' })).toThrow('只读')
    expect(() => store.remove(workspace.id)).toThrow('只读')
    expect(() => store.assertRemovable(workspace.id)).toThrow('只读')
    expect(() => store.bindProject({ rootPath: root })).toThrow('只读')
    expect(() => store.relocateProject({ id: workspace.id, rootPath: root })).toThrow('只读')
    expect(readFileSync(indexPath, 'utf8')).toBe(before)
    expect(existsSync(join(configDir, 'workspaces.json'))).toBe(false)
    expect(existsSync(join(root, 'workspaces'))).toBe(false)
    const second = { ...workspace, id: 'desktop-new', slug: 'desktop-new' }
    writeFileSync(indexPath, JSON.stringify({ version: 4, workspaces: [workspace, second] }))
    expect(store.list().map(item => item.id)).toEqual(['desktop-managed', 'desktop-new'])
  })

  test('桌面项目根仍保持 project 语义，损坏索引和越界 slug 明确拒绝', () => {
    setup()
    const indexPath = join(root, 'agent-workspaces.json')
    const store = createCoreWorkspaceStore(root, join(root, 'workspaces'), indexPath)
    const workspace = { id: 'project', name: 'Project', slug: 'project', createdAt: 1, updatedAt: 1, rootPath: root }
    writeFileSync(indexPath, JSON.stringify({ version: 4, workspaces: [workspace] }))
    expect(store.list()[0]?.storageMode).toBe('project')
    writeFileSync(indexPath, JSON.stringify({ version: 4, workspaces: [{ ...workspace, slug: '../escape' }] }))
    expect(() => store.list()).toThrow('索引')
    writeFileSync(indexPath, JSON.stringify({ version: 1, workspaces: [] }))
    expect(() => store.list()).toThrow('索引')
  })

  test('本机Core可原子写入桌面v4索引并保留顶层元数据', () => {
    root = mkdtempSync(join(tmpdir(), 'profer-core-workspaces-writable-'))
    const configDir = join(root, 'config')
    mkdirSync(configDir)
    const indexPath = join(configDir, 'agent-workspaces.json')
    const original = { version: 4, desktopMetadata: { selected: 'existing' }, workspaces: [{ id: 'existing', name: 'Existing', slug: 'existing', createdAt: 1, updatedAt: 1 }] }
    writeFileSync(indexPath, JSON.stringify(original))
    let changed = 0
    const store = createCoreWorkspaceStore(configDir, join(root, 'workspaces'), indexPath, undefined, () => { changed++ }, undefined, true)
    expect(store.list().map(item => item.id)).toEqual(['existing'])
    const created = store.createManaged('Created')
    expect(store.update(created.id, { archived: true }).archived).toBe(true)
    expect(store.reorder([created.id]).map(item => item.id)).toEqual([created.id, 'existing'])
    const persisted = JSON.parse(readFileSync(indexPath, 'utf8'))
    expect(persisted.version).toBe(4)
    expect(persisted.desktopMetadata).toEqual(original.desktopMetadata)
    expect(persisted.workspaces[0].id).toBe(created.id)
    expect(changed).toBe(3)
    expect(existsSync(join(configDir, 'workspaces.json'))).toBe(false)
  })

  test('writable桌面索引拒绝越界slug和重复身份，损坏文件保持原样', () => {
    setup()
    const indexPath = join(root, 'agent-workspaces.json')
    const store = createCoreWorkspaceStore(root, join(root, 'workspaces'), indexPath, undefined, undefined, undefined, true)
    const item = { id: 'one', name: 'One', slug: 'one', createdAt: 1, updatedAt: 1 }
    for (const workspaces of [[{ ...item, slug: '../escape' }], [item, item], [item, { ...item, id: 'two', slug: 'ONE' }]]) {
      const raw = JSON.stringify({ version: 4, workspaces, extra: 'keep' })
      writeFileSync(indexPath, raw)
      expect(() => store.createManaged('Denied')).toThrow('索引')
      expect(readFileSync(indexPath, 'utf8')).toBe(raw)
    }
  })

  test('项目骨架预检查拒绝外部junction和损坏清单且不补建文件', () => {
    const store = setup()
    const project = join(root, 'repo'), outside = join(root, 'outside')
    mkdirSync(project); mkdirSync(outside)
    const link = join(project, '.profer')
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      expect(() => store.bindProject({ rootPath: project })).toThrow()
      expect(existsSync(join(outside, 'profer.json'))).toBe(false)
    } finally { unlinkSync(link) }
    mkdirSync(link)
    writeFileSync(join(link, 'profer.json'), '{broken')
    expect(() => store.bindProject({ rootPath: project })).toThrow('清单')
    expect(existsSync(join(link, 'sessions'))).toBe(false)
    expect(store.list()).toEqual([])
  })

  test('creates managed workspaces under the Core workspace root and persists the index', () => {
    const store = setup()
    const workspace = store.createManaged('Linux 项目')
    expect(workspace.storageMode).toBe('managed')
    expect(store.list()).toEqual([workspace])
    expect(() => store.createManaged('Linux 项目')).toThrow('已存在')
  })

  test('binds Linux project paths and reopens an existing binding without duplicating it', () => {
    const store = setup()
    const projectPath = join(root, 'repo')
    mkdirSync(projectPath)
    const created = store.bindProject({ rootPath: projectPath, name: 'Repo' })
    expect(created.workspace).toMatchObject({ storageMode: 'project', rootPath: realpathSync(projectPath) })
    expect(created.created).toBe(true)
    expect(store.bindProject({ rootPath: projectPath, open: true })).toMatchObject({ workspace: created.workspace, created: false })
    expect(() => store.bindProject({ rootPath: projectPath })).toThrow('已绑定')
  })

  test('项目绑定由Core补齐安全骨架，保留清单字段并拒绝覆盖未来schema', () => {
    const store = setup()
    const projectPath = join(root, 'repo'); mkdirSync(projectPath)
    const first = store.bindProject({ rootPath: projectPath, name: 'Repo' }).workspace
    for (const relativePath of ['.profer/profile.md', '.profer/memory/MEMORY.md', '.profer/mcp.json', '.profer/config.json', '.profer/.gitignore', '.profer/presets/_config.json', '.profer/profer.json']) expect(existsSync(join(projectPath, relativePath))).toBe(true)
    const manifestPath = join(projectPath, '.profer', 'profer.json')
    writeFileSync(manifestPath, JSON.stringify({ schema: 'profer.project/1', name: 'Repo', custom: 'keep' }))
    expect(store.bindProject({ rootPath: projectPath, open: true }).workspace.id).toBe(first.id)
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).custom).toBe('keep')
    writeFileSync(manifestPath, JSON.stringify({ schema: 'profer.project/99', custom: 'future' }))
    expect(() => store.bindProject({ rootPath: projectPath, open: true })).not.toThrow()
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).schema).toBe('profer.project/99')
  })

  test('Core workspace update validates name/archive and project removal preserves external root', () => {
    const store = setup()
    const managed = store.createManaged('Managed')
    const projectPath = join(root, 'repo'); mkdirSync(projectPath)
    const project = store.bindProject({ rootPath: projectPath, name: 'Repo' }).workspace
    expect(store.update(managed.id, { name: 'Renamed', archived: true })).toMatchObject({ id: managed.id, name: 'Renamed', archived: true })
    expect(store.update(managed.id, { archived: false }).archived).toBeUndefined()
    expect(() => store.update(managed.id, { name: 'Renamed' })).not.toThrow()
    expect(() => store.update(managed.id, { name: 'Repo' })).toThrow('已存在')
    expect(() => store.update(managed.id, { name: '' })).toThrow('不能为空')
    store.remove(project.id)
    expect(store.list().find(item => item.id === project.id)).toBeUndefined()
    expect(existsSync(projectPath)).toBe(true)
  })

  test('Core managed workspace removal refuses attached sessions before changing index', () => {
    const store = setup()
    const managed = store.createManaged('Managed')
    store.createManaged('Other')
    const storeWithSession = createCoreWorkspaceStore(join(root, 'config'), join(root, 'workspaces'), undefined, () => [{ id: 'session', title: 'session', workspaceId: managed.id, createdAt: 1, updatedAt: 1 }])
    expect(() => storeWithSession.remove(managed.id)).toThrow('仍有会话')
    expect(storeWithSession.list()).toHaveLength(2)
  })
  test('rejects invalid or non-existing Core-side paths', () => {
    const store = setup()
    expect(() => store.bindProject({ rootPath: 'relative/project' })).toThrow('绝对路径')
    expect(() => store.bindProject({ rootPath: join(root, 'missing') })).toThrow('不存在')
  })

})

test('桌面托管 fresh boot 初始化 v4 默认工作区，重复初始化不重复写入', () => {
  root = mkdtempSync(join(tmpdir(), 'core-default-'))
  const index = join(root, 'agent-workspaces.json')
  const store = createCoreWorkspaceStore(root, join(root, 'workspaces'), index, undefined, undefined, undefined, true)
  const workspace = store.ensureDesktopDefault()
  expect(workspace).toMatchObject({ slug: 'default', name: '默认工作区', storageMode: 'managed' })
  expect(existsSync(join(root, 'workspaces/default'))).toBe(true)
  const before = readFileSync(index, 'utf8')
  expect(JSON.parse(before).version).toBe(4)
  expect(createCoreWorkspaceStore(root, join(root, 'workspaces'), index, undefined, undefined, undefined, true).ensureDesktopDefault()?.id).toBe(workspace?.id)
  expect(readFileSync(index, 'utf8')).toBe(before)
  expect(existsSync(join(root, 'workspaces.json'))).toBe(false)
})

test('默认初始化保留已有项目与索引元数据，不改变 headless 和只读桌面行为', () => {
  const headless = setup()
  expect(headless.ensureDesktopDefault()).toBeUndefined()
  expect(headless.list()).toEqual([])
  const index = join(root, 'agent-workspaces.json')
  const original = { version: 4, selected: 'project', workspaces: [{ id: 'project', name: 'Project', slug: 'project', rootPath: root, storageMode: 'project', createdAt: 1, updatedAt: 1 }] }
  writeFileSync(index, JSON.stringify(original))
  const readonly = createCoreWorkspaceStore(root, join(root, 'workspaces'), index)
  expect(readonly.ensureDesktopDefault()).toBeUndefined()
  expect(JSON.parse(readFileSync(index, 'utf8'))).toEqual(original)
  const writable = createCoreWorkspaceStore(root, join(root, 'workspaces'), index, undefined, undefined, undefined, true)
  writable.ensureDesktopDefault()
  const saved = JSON.parse(readFileSync(index, 'utf8'))
  expect(saved.selected).toBe('project')
  expect(saved.workspaces.find((item: { id: string }) => item.id === 'project')).toEqual(original.workspaces[0])
  expect(saved.workspaces.filter((item: { slug: string }) => item.slug === 'default')).toHaveLength(1)
})

test('桌面托管 runtime 首次启动即提供默认工作区，重启身份不变', async () => {
  const { createCoreAgentRuntime } = await import('./runtime')
  root = mkdtempSync(join(tmpdir(), 'core-runtime-default-'))
  const config = { host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces'), desktopWorkspaceIndexPath: join(root, 'agent-workspaces.json'), desktopWorkspaceIndexWritable: true }
  let runtime = createCoreAgentRuntime(config)
  let id: string
  try {
    expect(runtime.workspaces.list()).toHaveLength(1)
    expect(runtime.workspaces.list()[0]).toMatchObject({ slug: 'default', name: '默认工作区' })
    id = runtime.workspaces.list()[0]!.id
  } finally { await runtime.shutdown() }
  runtime = createCoreAgentRuntime(config)
  try { expect(runtime.workspaces.list().map(item => item.id)).toEqual([id]) }
  finally { await runtime.shutdown() }
})

test('执行偏好按工作区保存，拒绝半对模型、过期修改，旧归档操作保留配置', () => {
  const store = setup()
  const first = store.createManaged('First')
  const other = store.createManaged('Other')
  const executionPreferences = { todoModel: null, todoSession: null, childModel: { channelId: 'a', modelId: 'fast' }, automationSession: 'fresh' as const }
  const clock = spyOn(Date, 'now').mockReturnValue(first.updatedAt)
  try {
    const saved = store.update(first.id, { executionPreferences, expectedUpdatedAt: first.updatedAt })
    const renamed = store.update(first.id, { name: 'Renamed' })
    expect(renamed.executionPreferences).toEqual(executionPreferences)
    expect(renamed.updatedAt).toBeGreaterThan(saved.updatedAt)
    expect(store.update(first.id, { archived: true }).updatedAt).toBeGreaterThan(renamed.updatedAt)
  } finally { clock.mockRestore() }
  expect(store.list().find(w => w.id === other.id)?.executionPreferences).toBeUndefined()
  expect(() => store.update(first.id, { executionPreferences: {}, expectedUpdatedAt: first.updatedAt })).toThrow('刷新')
  expect(() => store.update(first.id, { executionPreferences: { childModel: { channelId: 'a', modelId: '' } } })).toThrow('模型')
  expect(store.update(first.id, { executionPreferences: {} }).executionPreferences).toEqual({})
})
