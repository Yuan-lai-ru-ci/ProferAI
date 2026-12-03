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

test('project 排除工作区根下的 .profer 与构建产物，不排除源码目录', () => {
  const root = join('/work', 'app')
  const excludes = workspaceShadowExclusions({ storageMode: 'project', rootPath: root })
  expect(excludes).toContain(join(root, '.profer'))
  expect(excludes).toContain(join(root, 'artifacts'))
  expect(excludes).toContain(join(root, 'node_modules'))
  expect(excludes).not.toContain(root)
  expect(excludes.some(path => isWithinPath(path, join(root, 'src', 'app.ts')))).toBe(false)
})
test('附加根排除构建产物与历史归档，不排除源码目录', () => {
  const root = join('/Users/me', 'dev')
  const excludes = workspaceShadowExclusions({ storageMode: 'managed', rootPath: root, kind: 'attached' })
  expect(excludes).toContain(join(root, 'artifacts'))
  expect(excludes).toContain(join(root, 'releases'))
  expect(excludes).toContain(join(root, 'out-commercial'))
  expect(excludes.some(path => isWithinPath(path, join(root, 'profer-main', 'packages', 'session-store')))).toBe(false)
  // 附加根不是 managed 根：不应把 Profer 的 skills/workspace-files 之类当成私有目录。
  expect(excludes).not.toContain(join(root, 'skills'))
})

test('managed 根不因构建产物规则误伤同名用户目录', () => {
  const root = join('/Users/me/.profer/agent-workspaces', 'profer')
  const excludes = workspaceShadowExclusions({ storageMode: 'managed', rootPath: root, kind: 'managed' })
  expect(excludes).not.toContain(join(root, 'artifacts'))
  expect(excludes).not.toContain(join(root, 'releases'))
})
