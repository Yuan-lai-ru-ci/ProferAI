import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateEnvironmentStore, readEnvironmentStore, writeEnvironmentStore } from './execution-environment-store'

function tempFile(name: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'profer-env-store-'))
  return { dir, path: join(dir, name) }
}

test('环境存储读写往返', () => {
  const { dir, path } = tempFile('environments.json')
  try {
    writeEnvironmentStore(path, { version: 1, currentId: 'env-1', environments: [{
      id: 'env-1', name: '这台电脑', kind: 'local', targetId: 'local', folders: ['/tmp/work'],
      worktreeDefault: true, envVars: { PATH: '/opt/bin' }, lifecycle: 'app', createdAt: 1, updatedAt: 2,
    }] })
    const read = readEnvironmentStore(path)
    expect(read.currentId).toBe('env-1')
    expect(read.environments[0]).toMatchObject({ name: '这台电脑', folders: ['/tmp/work'], envVars: { PATH: '/opt/bin' } })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('缺失文件返回空存储，损坏文件阻止覆盖', () => {
  const { dir, path } = tempFile('environments.json')
  try {
    expect(readEnvironmentStore(path).environments).toEqual([])
    writeFileSync(path, '{broken')
    expect(() => readEnvironmentStore(path)).toThrow('环境配置损坏')
    writeFileSync(path, JSON.stringify({ version: 99, environments: [] }))
    expect(() => readEnvironmentStore(path)).toThrow('格式或版本')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('首次迁移：本机环境 + 每个远程内核一对一枚举，当前环境跟随偏好', () => {
  const migrated = migrateEnvironmentStore({ version: 1, environments: [] }, [
    { id: 'local', name: 'Mac', kind: 'local' },
    { id: 't1', name: '备用内核', kind: 'remote' },
  ], 't1', 1_000)
  expect(migrated.changed).toBe(true)
  const [local, paired] = migrated.file.environments
  expect(local).toMatchObject({ name: '这台电脑', kind: 'local', targetId: 'local', lifecycle: 'app' })
  expect(paired).toMatchObject({ name: '备用内核', kind: 'paired', targetId: 't1', lifecycle: 'detached' })
  expect(migrated.file.currentId).toBe(paired!.id)
})

test('本机独立常驻 Core 迁移为 detached 生命周期', () => {
  const migrated = migrateEnvironmentStore({ version: 1, environments: [] }, [
    { id: 'local', name: 'Mac', kind: 'local', detached: true },
  ], 'local', 1)
  expect(migrated.file.environments[0]).toMatchObject({ kind: 'local', lifecycle: 'detached' })
})

test('已有环境时迁移幂等', () => {
  const file = { version: 1 as const, environments: [{ id: 'env-x', name: 'x', kind: 'local' as const, targetId: 'local', folders: [], envVars: {}, lifecycle: 'app' as const, createdAt: 1, updatedAt: 1 }] }
  const migrated = migrateEnvironmentStore(file, [{ id: 'local', name: 'Mac', kind: 'local' }], 'local')
  expect(migrated.changed).toBe(false)
  expect(migrated.file.environments).toHaveLength(1)
})

test('写入即标记已迁移：删光环境后不会在下次读取时把默认环境迁回来', () => {
  const { dir, path } = tempFile('environments.json')
  try {
    // 模拟用户把所有环境删掉的落盘结果（本模块的删除路径同样经 writeEnvironmentStore）。
    writeEnvironmentStore(path, { version: 1, environments: [] })
    const read = readEnvironmentStore(path)
    expect(read.initialized).toBe(true)
    const migrated = migrateEnvironmentStore(read, [{ id: 'local', name: 'Mac', kind: 'local' }], 'local')
    expect(migrated.changed).toBe(false)
    expect(migrated.file.environments).toEqual([])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})