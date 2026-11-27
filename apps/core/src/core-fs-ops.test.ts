import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { assertOperablePath, copyEntry, moveEntry, readEntryPreview, renameEntry, trashEntry } from './core-fs-ops'

const cleanup: string[] = []
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }) })
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'core-fs-scope-'))); cleanup.push(root)
  const config = join(root, 'config'), workbench = join(config, 'session-workspaces', 'sid')
  mkdirSync(workbench, { recursive: true })
  writeFileSync(join(workbench, 'result.txt'), 'result')
  writeFileSync(join(config, 'credential.json'), 'private')
  return { root, config, workbench, file: join(workbench, 'result.txt') }
}
describe('会话工作台是 Core 配置保护中的受限例外', () => {
  test('Given 默认系统操作 When 指向工作台 Then 仍然拒绝', () => {
    const { config, workbench, file } = fixture()
    for (const path of [config, workbench, file]) expect(() => assertOperablePath(path, config)).toThrow()
    expect(() => renameEntry(file, 'new.txt', config)).toThrow()
    expect(() => trashEntry(file, config)).toThrow()
    expect(() => readEntryPreview(file, config)).toThrow()
  })
  test('Given 显式当前工作台 When 读写子文件 Then 成功，但不准操作工作台根及其他配置', () => {
    const { config, workbench, file } = fixture()
    expect(readEntryPreview(file, config, undefined, workbench)?.base64).toBe(Buffer.from('result').toString('base64'))
    const renamed = renameEntry(file, 'renamed.txt', config, workbench).path
    mkdirSync(join(workbench, 'copies'))
    const copied = copyEntry(renamed, join(workbench, 'copies'), config, false, workbench).path
    mkdirSync(join(workbench, 'moved'))
    const moved = moveEntry(copied, join(workbench, 'moved'), config, false, workbench).path
    const trash = trashEntry(moved, config, workbench).path
    expect(readFileSync(trash, 'utf8')).toBe('result')
    for (const path of [workbench, config, join(config, 'credential.json'), join(config, 'session-workspaces')]) {
      expect(() => trashEntry(path, config, workbench)).toThrow()
    }
    expect(() => moveEntry(renamed, config, config, false, workbench)).toThrow()
    expect(() => renameEntry(renamed, '../credential.json', config, workbench)).toThrow()
  })
  test('Given 工作台内链接指向凭据或其他会话 When 读取/写入 Then 不放开链接真实路径', () => {
    const { config, workbench, file } = fixture()
    const other = join(config, 'session-workspaces', 'other')
    mkdirSync(other); writeFileSync(join(other, 'private.txt'), 'other')
    symlinkSync(other, join(workbench, 'escape'))
    symlinkSync(join(config, 'credential.json'), join(workbench, 'credential-link'))
    for (const path of [join(workbench, 'credential-link'), join(workbench, 'escape', 'private.txt')]) {
      expect(() => readEntryPreview(path, config, undefined, workbench)).toThrow()
    }
    expect(() => copyEntry(file, join(workbench, 'escape'), config, false, workbench)).toThrow()
    // 即使工作台路径本身是链接，也不能把它当作另一个配置目录的授权凭证。
    const fake = join(config, 'session-workspaces', 'fake')
    symlinkSync(config, fake)
    expect(() => readEntryPreview(join(fake, 'credential.json'), config, undefined, fake)).toThrow()
  })
})

describe('recursive and final-target authorization', () => {
  test('Given recursive source with protected descendants When copy/move/rename/trash Then reject before changing any fixture', () => {
    const { root, config } = fixture()
    const project = join(root, 'project'), destination = join(root, 'destination')
    mkdirSync(join(project, '.profer', 'sessions', 'B'), { recursive: true }); mkdirSync(destination)
    const secret = join(project, '.profer', 'sessions', 'B', 'private.txt')
    writeFileSync(secret, 'private')
    const assertPath = (path: string) => {
      if (path.includes(`${join(project, '.profer')}`)) throw new Error('protected descendant')
      return path
    }
    expect(() => copyEntry(project, destination, config, false, undefined, assertPath)).toThrow()
    expect(() => moveEntry(project, destination, config, false, undefined, assertPath)).toThrow()
    expect(() => renameEntry(project, 'renamed', config, undefined, assertPath)).toThrow()
    expect(() => trashEntry(project, config, undefined, assertPath)).toThrow()
    expect(readFileSync(secret, 'utf8')).toBe('private')
  })
  test('Given destination overwrite contains protected descendants When copy/move Then reject before deleting target', () => {
    const { root, config } = fixture()
    const source = join(root, 'source', 'folder'), destination = join(root, 'destination')
    const target = join(destination, 'folder'), secret = join(target, 'private.txt')
    mkdirSync(source, { recursive: true }); mkdirSync(target, { recursive: true })
    writeFileSync(join(source, 'public.txt'), 'public'); writeFileSync(secret, 'private')
    const assertPath = (path: string) => { if (path === secret) throw new Error('protected'); return path }
    expect(() => copyEntry(source, destination, config, true, undefined, assertPath)).toThrow()
    expect(() => moveEntry(source, destination, config, true, undefined, assertPath)).toThrow()
    expect(readFileSync(secret, 'utf8')).toBe('private')
  })
  test('Given symlink alias or missing destination ancestor When validating system paths Then reject config escape', () => {
    const { root, config } = fixture()
    symlinkSync(config, join(root, 'alias'))
    expect(() => assertOperablePath(join(root, 'alias', 'credential.json'), config)).toThrow()
    expect(() => assertOperablePath(join(root, 'alias', 'new', 'deeper.txt'), config, 'destination')).toThrow()
    const source = join(root, 'bundle'); mkdirSync(source)
    symlinkSync(join(config, 'credential.json'), join(source, 'hidden-link'))
    const destination = join(root, 'destination'); mkdirSync(destination)
    expect(() => copyEntry(source, destination, config)).toThrow()
    expect(() => trashEntry(source, config)).toThrow()
    expect(readFileSync(join(config, 'credential.json'), 'utf8')).toBe('private')
  })
})

test('Given a relative symlink in source When relocated onto a protected target Then reject projected tree before writing', () => {
  const { root, config } = fixture()
  const source = join(root, 'source', 'bundle'), destination = join(root, 'destination')
  mkdirSync(source, { recursive: true }); mkdirSync(destination)
  writeFileSync(join(root, 'source', 'safe.txt'), 'safe')
  writeFileSync(join(destination, 'safe.txt'), 'private')
  symlinkSync('../safe.txt', join(source, 'link.txt'))
  const assertPath = (path: string) => {
    if (path === join(destination, 'safe.txt')) throw new Error('protected')
    return path
  }
  // The same relative link resolves differently after copy/move/rename.
  expect(() => copyEntry(source, destination, config, false, undefined, assertPath)).toThrow()
  expect(readFileSync(join(destination, 'safe.txt'), 'utf8')).toBe('private')
})

test('Given overwrite target is ancestor of source When copy/move Then reject instead of deleting the source first', () => {
  const { root, config } = fixture()
  const source = join(root, 'folder', 'nested', 'folder')
  mkdirSync(source, { recursive: true }); writeFileSync(join(source, 'public.txt'), 'keep')
  expect(() => copyEntry(source, root, config, true)).toThrow()
  expect(readFileSync(join(source, 'public.txt'), 'utf8')).toBe('keep')
  expect(() => moveEntry(source, root, config, true)).toThrow()
  expect(readFileSync(join(source, 'public.txt'), 'utf8')).toBe('keep')
})

test('Given final destination does not exist When policy denies basename target Then rename/copy/move reject before changing source', () => {
  const { root, config } = fixture()
  const source = join(root, 'public.txt'), destination = join(root, 'destination')
  mkdirSync(destination); writeFileSync(source, 'keep')
  const assertPath = (path: string) => {
    if (path === join(destination, 'public.txt') || path === join(root, 'denied.txt')) throw new Error('protected destination')
    return path
  }
  expect(() => renameEntry(source, 'denied.txt', config, undefined, assertPath)).toThrow()
  expect(() => copyEntry(source, destination, config, false, undefined, assertPath)).toThrow()
  expect(() => moveEntry(source, destination, config, false, undefined, assertPath)).toThrow()
  expect(readFileSync(source, 'utf8')).toBe('keep')
})

test('Given 目录含悬空符号链接 When 回收整棵树 Then 不再整体失败', () => {
  const { config, workbench } = fixture()
  const tree = join(workbench, 'tree')
  mkdirSync(tree)
  writeFileSync(join(tree, 'ok.txt'), 'ok')
  symlinkSync(join(tree, 'missing-target'), join(tree, 'dangling'))
  const trashed = trashEntry(tree, config, workbench).path
  expect(lstatSync(join(trashed, 'dangling')).isSymbolicLink()).toBe(true)
  expect(readFileSync(join(trashed, 'ok.txt'), 'utf8')).toBe('ok')
})
