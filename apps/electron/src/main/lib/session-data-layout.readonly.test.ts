import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
mock.module('electron', () => ({ app: { isPackaged: false }, BrowserWindow: { getAllWindows: () => [] } }))
const { previewAgentSessionCompaction } = await import('./agent-session-compaction')
const roots: string[] = []
let previousConfigDir: string | undefined
beforeEach(() => { previousConfigDir = process.env.PROFER_CONFIG_DIR })
afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.PROFER_CONFIG_DIR
  else process.env.PROFER_CONFIG_DIR = previousConfigDir
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture(): string { const root = mkdtempSync(join(tmpdir(), 'session-enumeration-readonly-')); roots.push(root); return root }
function tree(path: string): unknown {
  if (!existsSync(path)) return null
  const info = lstatSync(path), mode = info.mode & 0o777
  if (info.isSymbolicLink()) return { mode, link: readlinkSync(path) }
  if (!info.isDirectory()) return { mode, bytes: readFileSync(path).toString('base64') }
  return { mode, entries: readdirSync(path).sort().map(name => ({ name, tree: tree(join(path, name)) })) }
}
test('preview missing root stays missing before any fixture initialization', async () => {
  const root = fixture(); process.env.PROFER_CONFIG_DIR = join(root, 'missing')
  const before = tree(root)
  expect((await previewAgentSessionCompaction()).scannedFiles).toBe(0)
  expect(tree(root)).toEqual(before)
  expect((await previewAgentSessionCompaction()).scannedFiles).toBe(0)
  expect(tree(root)).toEqual(before)
})
for (const suffix of ['', '.tmp', '.bak']) test(`preview discovers real project via ${suffix || 'main'} index without chmod/recovery/migration`, async () => {
  const root = fixture(), config = join(root, 'config'), project = join(root, 'project')
  const sid = '00000000-0000-4000-8000-000000000001'
  const data = join(project, '.profer', 'sessions', sid)
  mkdirSync(data, { recursive: true }); mkdirSync(config, { mode: 0o755 }); chmodSync(config, 0o755)
  process.env.PROFER_CONFIG_DIR = config
  writeFileSync(join(config, 'agent-workspaces.json') + suffix, JSON.stringify({ version: 4, workspaces: [{ id: 'project', slug: 'project', storageMode: 'project', rootPath: project }] }))
  const payload = 'project payload😀'.repeat(25_000)
  writeFileSync(join(data, 'messages.jsonl'), JSON.stringify({ type: 'user', content: payload }) + '\r\n')
  const before = tree(root)
  const result = await previewAgentSessionCompaction()
  expect(result).toMatchObject({ scannedFiles: 1, rewrittenFiles: 1, rewrittenLines: 1, blobCount: 1, failedFiles: 0, errors: [] })
  expect(tree(root)).toEqual(before)
  expect(await previewAgentSessionCompaction()).toEqual(result)
  expect(tree(root)).toEqual(before)
})

test('pure root resolution never initializes; normal getConfigDir still creates and secures', async () => {
  const root = fixture(), config = join(root, 'config')
  process.env.PROFER_CONFIG_DIR = config
  const { resolveConfigDirReadOnly, getConfigDir } = await import('./config-root')
  expect(resolveConfigDirReadOnly()).toBe(config)
  expect(existsSync(config)).toBe(false)
  expect(getConfigDir()).toBe(config)
  expect(existsSync(config)).toBe(true)
  if (process.platform !== 'win32') expect(lstatSync(config).mode & 0o777).toBe(0o700)
  const preexisting = join(root, 'preexisting')
  mkdirSync(preexisting); chmodSync(preexisting, 0o755)
  const originalMode = lstatSync(preexisting).mode
  process.env.PROFER_CONFIG_DIR = preexisting
  expect(resolveConfigDirReadOnly()).toBe(preexisting)
  expect(lstatSync(preexisting).mode).toBe(originalMode)
  getConfigDir()
  if (process.platform !== 'win32') expect(lstatSync(preexisting).mode & 0o777).toBe(0o700)
})
test('explicit readonly enumeration uses requested root, does not switch to ambient config, and never cleans invalid tmp', async () => {
  const root = fixture(), config = join(root, 'selected'), ambient = join(root, 'must-stay-missing')
  mkdirSync(config, { mode: 0o755 }); chmodSync(config, 0o755)
  process.env.PROFER_CONFIG_DIR = ambient
  writeFileSync(join(config, 'agent-workspaces.json.tmp'), '{broken')
  const project = join(root, 'project'), sid = '00000000-0000-4000-8000-000000000002'
  const data = join(project, '.profer', 'sessions', sid)
  mkdirSync(data, { recursive: true })
  const messages = join(data, 'messages.jsonl'); writeFileSync(messages, '{}\r\n')
  writeFileSync(join(config, 'agent-workspaces.json.bak'), JSON.stringify({ workspaces: [{ slug: 'actual-project', rootPath: project }] }))
  const before = tree(root)
  const { listAllSessionMessageFilesReadOnly } = await import('./session-data-layout')
  const { listProjectWorkspaceRootsReadOnly } = await import('./workspace-locator')
  expect(listProjectWorkspaceRootsReadOnly(config)).toEqual([{ slug: 'actual-project', rootPath: realpathSync(project) }])
  expect(listAllSessionMessageFilesReadOnly(config)).toEqual([{ sessionId: sid, path: join(realpathSync(data), 'messages.jsonl'), kind: 'project', fileName: 'messages.jsonl', parseable: true }])
  expect(tree(root)).toEqual(before)
  expect(existsSync(ambient)).toBe(false)
})
