import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { isWithinPath, workspaceShadowExclusions } from './exclusions'

test('managed 只排除 Profer 私有路径，不排除工作区根本身或用户同名目录', () => {
  const root = join('/Users/me/.profer/agent-workspaces', 'profer')
  const excludes = workspaceShadowExclusions({ storageMode: 'managed', rootPath: root })
  expect(excludes).toContain(join(root, 'skills'))
  expect(excludes).toContain(join(root, 'workspace-files'))
  expect(excludes).toContain(join(root, 'agent-presets.json'))
  expect(excludes).not.toContain(root)
  expect(excludes.some(path => isWithinPath(path, join(root, 'src', 'app.ts')))).toBe(false)
})

test('project 只排除工作区根下的 .profer', () => {
  expect(workspaceShadowExclusions({ storageMode: 'project', rootPath: join('/work', 'app') })).toEqual([join('/work', 'app', '.profer')])
})