import { expect, test } from 'bun:test'
import { normalizeEnvironmentCreate, normalizeEnvironmentUpdate, type EnvironmentTargetContext } from './execution-environment-rules'

const context: EnvironmentTargetContext = { localTargetId: 'local', targetIds: new Set(['local', 't1']) }

test('local/paired/ssh 创建契约', () => {
  const local = normalizeEnvironmentCreate({ name: ' 这台电脑 ', kind: 'local' }, context, 10)
  expect(local).toMatchObject({ name: '这台电脑', kind: 'local', targetId: 'local', lifecycle: 'app', folders: [], envVars: {} })

  const paired = normalizeEnvironmentCreate({ name: '备用内核', kind: 'paired', targetId: 't1' }, context, 10)
  expect(paired).toMatchObject({ kind: 'paired', targetId: 't1', lifecycle: 'detached' })

  const ssh = normalizeEnvironmentCreate({ name: '构建机', kind: 'ssh', sshHost: 'build-box' }, context, 10)
  expect(ssh).toMatchObject({ kind: 'ssh', sshHost: 'build-box', lifecycle: 'detached' })
  expect(ssh.targetId).toBeUndefined()
})

test('非法输入明确拒绝', () => {
  expect(() => normalizeEnvironmentCreate({ name: '  ', kind: 'local' }, context)).toThrow('环境名称')
  expect(() => normalizeEnvironmentCreate({ name: 'x'.repeat(81), kind: 'local' }, context)).toThrow('环境名称')
  expect(() => normalizeEnvironmentCreate({ name: 'p', kind: 'paired', targetId: 'missing' }, context)).toThrow('已配对的远程内核')
  expect(() => normalizeEnvironmentCreate({ name: 'p', kind: 'paired' }, context)).toThrow('已配对的远程内核')
  expect(() => normalizeEnvironmentCreate({ name: 'p', kind: 'paired', targetId: 'local' }, context)).toThrow('已配对的远程内核')
  expect(() => normalizeEnvironmentCreate({ name: 's', kind: 'ssh', sshHost: 'bad host' }, context)).toThrow('SSH 主机名')
  expect(() => normalizeEnvironmentCreate({ name: 'f', kind: 'local', folders: ['relative/path'] }, context)).toThrow('绝对路径')
  expect(() => normalizeEnvironmentCreate({ name: 'v', kind: 'local', envVars: { '1BAD': 'x' } }, context)).toThrow('变量名无效')
  expect(() => normalizeEnvironmentCreate({ name: 'k', kind: 'nope' as never }, context)).toThrow()
})

test('文件夹去重、变量与生命周期覆盖；本机永远随桌面退出', () => {
  const env = normalizeEnvironmentCreate({
    name: 'e', kind: 'local', lifecycle: 'detached', worktreeDefault: true,
    folders: ['~/work', '~/work', '/data'], envVars: { A: '1', B: 'two' },
  }, context, 5)
  expect(env.folders).toEqual(['~/work', '/data'])
  expect(env.lifecycle).toBe('app')
  expect(env.worktreeDefault).toBe(true)
  expect(env.envVars).toEqual({ A: '1', B: 'two' })
})

test('Windows 盘符与 UNC 绝对路径同样合法', () => {
  const env = normalizeEnvironmentCreate({
    name: 'win', kind: 'local',
    folders: ['C:\\Users\\me\\work', 'D:/data', '\\\\server\\share\\repo'],
  }, context, 5)
  expect(env.folders).toEqual(['C:\\Users\\me\\work', 'D:/data', '\\\\server\\share\\repo'])
})

test('更新：kind 不可变、跨类型字段拒绝、其余字段按值覆盖', () => {
  const current = normalizeEnvironmentCreate({ name: '当前', kind: 'paired', targetId: 't1', folders: ['/a'], envVars: { X: '1' } }, context, 1)
  const updated = normalizeEnvironmentUpdate(current, { id: current.id, name: '改名', folders: ['/b'], envVars: { Y: '2' }, worktreeDefault: true }, context, 2)
  expect(updated).toMatchObject({ name: '改名', folders: ['/b'], envVars: { Y: '2' }, worktreeDefault: true, updatedAt: 2 })
  expect(updated.targetId).toBe('t1')
  expect(() => normalizeEnvironmentUpdate(current, { id: current.id, sshHost: 'host' }, context)).toThrow('只有 SSH 环境')
  expect(() => normalizeEnvironmentUpdate({ ...current, kind: 'local' }, { id: current.id, targetId: 't1' }, context)).toThrow('只有配对环境')
  expect(() => normalizeEnvironmentUpdate(current, { id: current.id, targetId: 'missing' }, context)).toThrow('已配对的远程内核')
  expect(() => normalizeEnvironmentUpdate(current, { id: current.id, targetId: 'local' }, context)).toThrow('已配对的远程内核')
})