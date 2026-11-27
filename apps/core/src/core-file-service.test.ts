import { expect, test } from 'bun:test'
import { assertSessionPathAllowed, createSessionFilePolicy, listCoreFolderEntries, readCoreFile, searchCoreFiles } from './core-file-service'
import { copyEntry, moveEntry, renameEntry, trashEntry } from './core-fs-ops'
import type { AgentWorkspace, AgentSessionMeta } from '@profer/shared'
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, unlink } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoreAgentRuntime } from './runtime'
import { createCoreServer, listenCoreServer, closeCoreServer } from './server'

// 只使用临时文件和临时Core；HTTP客户端提交的candidateBasePaths不能扩大授权。
test('Core文件读取按所属会话授权，project/managed搜索与预览不串读或链接逃逸', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profer-core-files-'))
  const config = { host: '127.0.0.1', port: 0, configDir: join(root, 'config'), workspaceRoot: join(root, 'workspaces'), mockAgent: true }
  const runtime = createCoreAgentRuntime(config)
  const server = createCoreServer({ version: 'fixture', runtime, apiKey: 'fixture-only' })
  await listenCoreServer(server, '127.0.0.1', 0)
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const api = (session: string, path: string, auth = true) => fetch(`${base}/sessions/${session}/files/${path}`, { headers: auth ? { authorization: 'Bearer fixture-only' } : {} })
  try {
    const projectRoot = join(root, 'project'), outside = join(root, 'outside')
    await mkdir(projectRoot); await mkdir(outside)
    const workspace = runtime.workspaces.bindProject({ rootPath: projectRoot }).workspace
    const session = runtime.sessions.create({ title: 'files', runtime: 'pi', workspaceId: workspace.id })
    const other = runtime.sessions.create({ title: 'other', runtime: 'pi', workspaceId: workspace.id })
    await writeFile(join(projectRoot, 'report.txt'), '中文 report')
    await writeFile(join(projectRoot, '.profer', 'mcp.json'), 'PRIVATE_CONFIG')
    await writeFile(join(outside, 'secret.txt'), 'PRIVATE_OUTSIDE')
    const attached = join(outside, 'attached.txt')
    await writeFile(attached, 'allowed attached file')
    await mkdir(join(projectRoot, '.profer', 'sessions', other.id), { recursive: true })
    const otherFile = join(projectRoot, '.profer', 'sessions', other.id, 'other.txt')
    await writeFile(otherFile, 'PRIVATE_OTHER_SESSION')
    const ownFile = join(projectRoot, '.profer', 'sessions', session.id, 'own.txt')
    await writeFile(ownFile, 'own data')
    expect((await api(session.id, 'search?query=report', false)).status).toBe(401)
    expect(await (await api(session.id, 'search?query=report')).json()).toMatchObject({ entries: [expect.objectContaining({ name: 'report.txt' })] })
    const result = await (await api(session.id, 'read?path=report.txt')).json() as { resolvedPath: string; base64: string; mime: string; version: { hash: string; size: number } }
    expect(result.resolvedPath).toBe(realpathSync(join(projectRoot, 'report.txt')))
    expect(Buffer.from(result.base64, 'base64').toString('utf8')).toBe('中文 report')
    expect(result.version.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(result.version.size).toBe(Buffer.byteLength('中文 report'))
    for (const path of [join(outside, 'secret.txt'), '../outside/secret.txt', otherFile, '.profer/mcp.json']) {
      expect((await api(session.id, `read?path=${encodeURIComponent(path)}&candidateBasePaths=${encodeURIComponent(outside)}`)).status).toBe(404)
    }
    expect((await api(session.id, `read?path=${encodeURIComponent(ownFile)}`)).status).toBe(200)
    await symlink(join(outside, 'secret.txt'), join(projectRoot, 'escape.txt'), 'file')
    expect((await api(session.id, 'read?path=escape.txt')).status).toBe(404)
    expect(JSON.stringify(await (await api(session.id, 'search?query=escape')).json())).not.toContain('escape.txt')
    await unlink(join(projectRoot, 'escape.txt'))
    runtime.sessions.updateMeta(session.id, { attachedFiles: [attached] })
    expect((await api(session.id, `read?path=${encodeURIComponent(attached)}`)).status).toBe(200)
    expect((await api(session.id, `read?path=${encodeURIComponent(join(outside, 'secret.txt'))}`)).status).toBe(404)
    const managed = runtime.workspaces.createManaged('Managed')
    const managedSession = runtime.sessions.create({ title: 'managed files', runtime: 'pi', workspaceId: managed.id })
    const managedOther = runtime.sessions.create({ title: 'managed other', runtime: 'pi', workspaceId: managed.id })
    const managedRoot = join(config.workspaceRoot, managed.slug)
    await mkdir(join(managedRoot, managedSession.id), { recursive: true }); await mkdir(join(managedRoot, managedOther.id), { recursive: true })
    await writeFile(join(managedRoot, managedSession.id, 'a.txt'), 'managed own')
    await writeFile(join(managedRoot, managedOther.id, 'b.txt'), 'managed other')
    await writeFile(join(managedRoot, 'config.json'), JSON.stringify({ attachedFiles: [attached] }))
    expect((await api(managedSession.id, 'read?path=a.txt')).status).toBe(200)
    expect((await api(managedSession.id, `read?path=${encodeURIComponent(join(managedRoot, managedOther.id, 'b.txt'))}`)).status).toBe(404)
    expect((await api(managedSession.id, `read?path=${encodeURIComponent(join(managedRoot, 'config.json'))}`)).status).toBe(404)
    expect((await api(managedSession.id, `read?path=${encodeURIComponent(attached)}`)).status).toBe(200)
    await symlink(outside, join(managedRoot, managedSession.id, 'linked'), 'junction')
    expect((await api(managedSession.id, 'read?path=linked/secret.txt')).status).toBe(404)
    expect(JSON.stringify(await (await api(managedSession.id, 'search?query=secret')).json())).not.toContain('secret.txt')
    await unlink(join(managedRoot, managedSession.id, 'linked'))
    expect((await api('missing', 'read?path=report.txt')).status).toBeGreaterThanOrEqual(400)
    await runtime.deletions.request(managedOther.id)
    expect((await api(managedOther.id, 'read?path=b.txt')).status).toBeGreaterThanOrEqual(400)
    await rm(projectRoot, { recursive: true })
    expect((await api(session.id, 'read?path=report.txt')).status).toBeGreaterThanOrEqual(400)
    expect((await api(session.id, 'search?query=report')).status).toBeGreaterThanOrEqual(400)
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('PRIVATE_OUTSIDE')
  } finally { await closeCoreServer(server); await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
}, 20000)


test('Given project A/B private storage When browsing or validating B/config Then deny without leaking names; own/public remain accessible', async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'core-file-policy-')))
  const configRoot = join(root, 'config'), workspaceRoot = join(root, 'managed'), project = join(root, 'project')
  const own = join(project, '.profer', 'sessions', 'session-A'), other = join(project, '.profer', 'sessions', 'session-B')
  const workbench = join(configRoot, 'session-workspaces', 'session-A')
  try {
    for (const dir of [own, other, workbench, workspaceRoot]) await mkdir(dir, { recursive: true })
    const workspace = { id: 'ws', slug: 'project', storageMode: 'project', rootPath: project } as AgentWorkspace
    const session = { id: 'session-A', workspaceId: 'ws' } as AgentSessionMeta
    const args = [configRoot, workspaceRoot, workspace, session] as const
    await writeFile(join(own, 'own.txt'), 'own')
    await writeFile(join(other, 'private.txt'), 'private')
    await writeFile(join(project, 'public.txt'), 'public')
    await writeFile(join(project, '.profer', 'mcp.json'), 'private config')
    for (const dir of [other, join(other, 'not-created'), join(project, '.profer')]) {
      expect(() => listCoreFolderEntries(...args, dir)).toThrow()
      expect(() => assertSessionPathAllowed(...args, dir)).toThrow()
    }
    for (const path of [join(other, 'private.txt'), join(project, '.profer', 'mcp.json')]) {
      expect(readCoreFile(...args, path)).toBeNull()
      expect(() => assertSessionPathAllowed(...args, path)).toThrow()
    }
    for (const path of [join(own, 'own.txt'), join(project, 'public.txt')]) {
      expect(readCoreFile(...args, path)).not.toBeNull()
      expect(assertSessionPathAllowed(...args, path)).toBe(path)
    }
    expect(listCoreFolderEntries(...args, own).map(entry => entry.name)).toEqual(['own.txt'])
    expect(listCoreFolderEntries(...args, project).map(entry => entry.name)).toContain('public.txt')
    expect(listCoreFolderEntries(...args, project).map(entry => entry.name)).not.toContain('.profer')
    await symlink(other, join(project, 'private-alias'))
    await symlink(root, join(project, 'outside-alias'))
    for (const path of [join(project, 'private-alias', 'private.txt'), join(project, 'private-alias', 'missing', 'new.txt'), join(project, 'outside-alias', 'missing', 'new.txt')]) {
      expect(() => assertSessionPathAllowed(...args, path)).toThrow()
    }
    expect(listCoreFolderEntries(...args, project).map(entry => entry.name)).not.toContain('private-alias')
    // Even an explicitly attached broad ancestor must not override known private areas.
    session.attachedDirectories = [root]
    const searched = searchCoreFiles(...args, 'private.txt')
    expect(searched.entries).toEqual([])
    expect(searched.total).toBe(0)
    expect(() => assertSessionPathAllowed(...args, join(other, 'private.txt'))).toThrow()
    expect(await readFile(join(other, 'private.txt'), 'utf8')).toBe('private')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Given a private root symlinked onto another session When reading Then trusted roots cannot grant B through aliases', async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'core-file-policy-alias-')))
  try {
    const config = join(root, 'config'), managed = join(root, 'managed'), project = join(root, 'project')
    const own = join(project, '.profer', 'sessions', 'A'), other = join(project, '.profer', 'sessions', 'B')
    await mkdir(own, { recursive: true }); await mkdir(other, { recursive: true })
    const secret = join(other, 'secret.txt'); await writeFile(secret, 'private')
    const workspace = { id: 'ws', slug: 'project', storageMode: 'project', rootPath: project } as AgentWorkspace
    const session = { id: 'A', workspaceId: 'ws' } as AgentSessionMeta
    await symlink(secret, join(project, '.profer', 'profile.md'))
    // A malformed trusted root is rejected, not promoted into a new authorization root.
    expect(() => readCoreFile(config, managed, workspace, session, secret)).toThrow()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Given more private matches than search limit When searching attached ancestor Then counts do not expose hidden matches', async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'core-file-policy-count-')))
  try {
    const project = join(root, 'project'), other = join(project, '.profer', 'sessions', 'B')
    await mkdir(other, { recursive: true })
    await writeFile(join(project, 'visible-match.txt'), 'public')
    for (let index = 0; index < 10; index++) await writeFile(join(other, `hidden-match-${index}.txt`), 'private')
    const workspace = { id: 'ws', slug: 'project', storageMode: 'project', rootPath: project } as AgentWorkspace
    const session = { id: 'A', workspaceId: 'ws', attachedDirectories: [root] } as AgentSessionMeta
    const result = searchCoreFiles(join(root, 'config'), join(root, 'managed'), workspace, session, 'match', 1)
    expect(JSON.stringify(result)).not.toContain('hidden-match')
    // Duplicate entries from explicitly attached roots retain their existing semantics.
    expect(result.total).toBeGreaterThan(0)
    expect(result.entries[0]?.name).toBe('visible-match.txt')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Given session runtime mutations When source includes project private descendants Then reject before changing project', async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'core-file-runtime-policy-')))
  const config = { host: '127.0.0.1', port: 0, configDir: join(root, 'config'), workspaceRoot: join(root, 'workspaces'), mockAgent: true }
  const runtime = createCoreAgentRuntime(config)
  try {
    const project = join(root, 'project'), destination = join(root, 'destination')
    await mkdir(project); await mkdir(destination)
    const workspace = runtime.workspaces.bindProject({ rootPath: project }).workspace
    const session = runtime.sessions.create({ title: 'A', runtime: 'pi', workspaceId: workspace.id })
    const other = runtime.sessions.create({ title: 'B', runtime: 'pi', workspaceId: workspace.id })
    const secret = join(project, '.profer', 'sessions', other.id, 'private.txt')
    await writeFile(secret, 'private')
    runtime.sessions.updateMeta(session.id, { attachedDirectories: [destination] })
    for (const path of [join(project, '.profer', 'mcp.json'), secret]) {
      expect(() => runtime.renameSessionEntry(session.id, path, 'renamed.txt')).toThrow()
      expect(() => runtime.trashSessionEntry(session.id, path)).toThrow()
      expect(() => runtime.copySessionEntry(session.id, path, destination)).toThrow()
      expect(() => runtime.moveSessionEntry(session.id, path, destination)).toThrow()
      expect(() => runtime.previewSessionFile(session.id, path)).toThrow()
    }
    expect(() => runtime.copySessionEntry(session.id, project, destination)).toThrow()
    expect(() => runtime.moveSessionEntry(session.id, project, destination)).toThrow()
    expect(() => runtime.renameSessionEntry(session.id, project, 'renamed-project')).toThrow()
    expect(() => runtime.trashSessionEntry(session.id, project)).toThrow()
    expect(await readFile(secret, 'utf8')).toBe('private')
    const own = join(project, '.profer', 'sessions', session.id, 'own.txt')
    await writeFile(own, 'own')
    expect(runtime.previewSessionFile(session.id, own)?.base64).toBe(Buffer.from('own').toString('base64'))
    const copy = runtime.copySessionEntry(session.id, own, destination)
    expect(await readFile(copy.path, 'utf8')).toBe('own')
    const renamed = runtime.renameSessionEntry(session.id, copy.path, 'renamed.txt')
    const moved = runtime.moveSessionEntry(session.id, renamed.path, project)
    expect(await readFile(moved.path, 'utf8')).toBe('own')
    runtime.trashSessionEntry(session.id, moved.path)
    expect(runtime.readFile(session.id, moved.path)).toBeNull()
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }) }
})

test('Given managed storage and attached ancestor When listing/searching/validating Then other sessions and Core credentials stay private', async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'core-file-managed-policy-')))
  try {
    const config = join(root, 'config'), managed = join(root, 'managed'), base = join(managed, 'ws')
    const own = join(base, 'A'), other = join(base, 'B'), workbench = join(config, 'session-workspaces', 'A')
    for (const dir of [own, other, workbench, join(base, 'workspace-files')]) await mkdir(dir, { recursive: true })
    await writeFile(join(own, 'own.txt'), 'own'); await writeFile(join(other, 'secret.txt'), 'secret')
    await writeFile(join(workbench, 'result.txt'), 'result'); await writeFile(join(config, 'credential.json'), 'credential')
    const workspace = { id: 'ws', slug: 'ws', storageMode: 'managed' } as AgentWorkspace
    const session = { id: 'A', workspaceId: 'ws', attachedDirectories: [root] } as AgentSessionMeta
    const args = [config, managed, workspace, session] as const
    for (const path of [other, join(other, 'missing'), config, join(config, 'credential.json'), join(base, 'config.json')]) {
      expect(() => assertSessionPathAllowed(...args, path)).toThrow()
    }
    expect(() => listCoreFolderEntries(...args, other)).toThrow()
    expect(readCoreFile(...args, join(other, 'secret.txt'))).toBeNull()
    expect(readCoreFile(...args, join(config, 'credential.json'))).toBeNull()
    expect(searchCoreFiles(...args, 'secret.txt').total).toBe(0)
    expect(listCoreFolderEntries(...args, own)[0]?.name).toBe('own.txt')
    expect(listCoreFolderEntries(...args, workbench)[0]?.name).toBe('result.txt')
    expect(readCoreFile(...args, join(workbench, 'result.txt'))).not.toBeNull()
    expect(assertSessionPathAllowed(...args, join(workbench, 'new', 'result.txt'))).toBe(join(workbench, 'new', 'result.txt'))
    expect(listCoreFolderEntries(...args, join(own, 'not-created'))).toEqual([])
  } finally { await rm(root, { recursive: true, force: true }) }
})


test('Given unified session policy supplied to fs-ops When copying project or aliasing private descendants Then reject; public/own operations succeed', async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'core-file-composed-policy-')))
  try {
    const project = join(root, 'project'), config = join(root, 'config'), managed = join(root, 'managed'), destination = join(root, 'destination')
    const own = join(project, '.profer', 'sessions', 'A'), other = join(project, '.profer', 'sessions', 'B')
    for (const dir of [own, other, destination]) await mkdir(dir, { recursive: true })
    await writeFile(join(other, 'private.txt'), 'private'); await writeFile(join(own, 'own.txt'), 'own')
    const workspace = { id: 'ws', slug: 'project', storageMode: 'project', rootPath: project } as AgentWorkspace
    const session = { id: 'A', workspaceId: 'ws', attachedDirectories: [destination] } as AgentSessionMeta
    const assertPath = createSessionFilePolicy(config, managed, workspace, session).assertAllowed
    expect(() => copyEntry(project, destination, config, false, undefined, assertPath)).toThrow()
    expect(() => moveEntry(project, destination, config, false, undefined, assertPath)).toThrow()
    expect(() => renameEntry(project, 'renamed-project', config, undefined, assertPath)).toThrow()
    expect(() => trashEntry(project, config, undefined, assertPath)).toThrow()
    const publicFolder = join(project, 'public-folder'); await mkdir(publicFolder)
    await symlink(other, join(publicFolder, 'private-link'))
    expect(() => copyEntry(publicFolder, destination, config, false, undefined, assertPath)).toThrow()
    expect(await readFile(join(other, 'private.txt'), 'utf8')).toBe('private')
    const copied = copyEntry(join(own, 'own.txt'), destination, config, false, undefined, assertPath)
    expect(await readFile(copied.path, 'utf8')).toBe('own')
    const renamed = renameEntry(copied.path, 'renamed.txt', config, undefined, assertPath)
    const moved = moveEntry(renamed.path, project, config, false, undefined, assertPath)
    const trashed = trashEntry(moved.path, config, undefined, assertPath)
    expect(await readFile(trashed.path, 'utf8')).toBe('own')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Given recursive source links to project root When copying Then link must not carry protected descendants indirectly', async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'core-file-link-tree-')))
  try {
    const project = join(root, 'project'), source = join(root, 'source'), destination = join(root, 'destination')
    await mkdir(join(project, '.profer', 'sessions', 'B'), { recursive: true }); await mkdir(source); await mkdir(destination)
    await writeFile(join(project, '.profer', 'sessions', 'B', 'private.txt'), 'private')
    await symlink(project, join(source, 'project-link'))
    const workspace = { id: 'ws', slug: 'project', storageMode: 'project', rootPath: project } as AgentWorkspace
    const session = { id: 'A', workspaceId: 'ws', attachedDirectories: [source, destination] } as AgentSessionMeta
    const config = join(root, 'config')
    const assertPath = createSessionFilePolicy(config, join(root, 'managed'), workspace, session).assertAllowed
    expect(() => copyEntry(source, destination, config, false, undefined, assertPath)).toThrow()
  } finally { await rm(root, { recursive: true, force: true }) }
})
