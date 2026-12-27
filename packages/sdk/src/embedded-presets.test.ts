import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveEmbeddedPreset } from './embedded-presets'
import type { AgentWorkspace } from '@profer/shared'

test('旧会话指定预设失效时拒绝执行，项目目录不自动提供预设', () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-preset-'))
  try {
    const workspace = { id: 'one', slug: 'one' } as AgentWorkspace
    const dir = join(root, 'agent-workspaces', workspace.slug)
    mkdirSync(dir, { recursive: true })
    const preset = { id: 'review', name: '只读', description: '检查', createdAt: 1, updatedAt: 1, permissionMode: 'plan', mcpServerNames: [] }
    writeFileSync(join(dir, 'agent-presets.json'), JSON.stringify({ presets: [preset], defaultPresetId: 'review' }))
    expect(() => resolveEmbeddedPreset(root, workspace, { presetId: 'missing' })).toThrow()
    const resolved = resolveEmbeddedPreset(root, workspace, {})
    expect(resolved.policy.permissionMode).toBe('plan')
    expect(resolved.reference.presetId).toBe('review')
    expect(() => resolveEmbeddedPreset(root, workspace, { presetReference: { presetId: 'review', presetScope: 'workspace', workspaceSlug: 'one', presetVersion: '2' } })).toThrow()
    expect(resolved.presets.some(p => p.reference.presetId === 'standard')).toBe(true)
    writeFileSync(join(dir, 'agent-presets.json'), JSON.stringify({ presets: [preset], defaultPresetId: 'review', disabledWorkspacePresetIds: ['review'] }))
    expect(() => resolveEmbeddedPreset(root, workspace, {})).toThrow()
    expect(resolveEmbeddedPreset(root, workspace, { presetId: 'standard' }).reference.presetId).toBe('standard')
    expect(() => resolveEmbeddedPreset(root, workspace, { presetReference: { presetId: 'review', presetScope: 'workspace', workspaceSlug: 'other' } })).toThrow()
    mkdirSync(join(root, '.profer'))
    writeFileSync(join(root, '.profer', 'agent-presets.json'), 'not json')
    expect(resolveEmbeddedPreset(root, { ...workspace, storageMode: 'project', rootPath: root }, {}).reference.presetId).toBe('standard')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
