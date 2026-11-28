import { expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSessionMeta, AgentWorkspace } from '@profer/shared'

const root = mkdtempSync(join(tmpdir(), 'profer-catalog-cache-'))
mock.module('electron', () => ({ app: { getPath: () => root, getVersion: () => 'test-version' } }))
const { invalidateCatalogPresets, readCatalogCache, readCatalogPresets, saveCatalogPresets, saveCatalogSessions, saveCatalogWorkspaces } = await import('./core-catalog-cache')

const session = { id: 'session-1', title: '缓存会话', workspaceId: 'workspace-1', updatedAt: 10 } as AgentSessionMeta
const workspace = { id: 'workspace-1', slug: 'profer', name: 'Profer' } as AgentWorkspace
const preset = { id: 'preset-1', name: '预设', description: '', isBuiltin: false, createdAt: 1, updatedAt: 1 } as never

test('目录缓存按内核身份隔离，写入后立即可读', () => {
  try {
    saveCatalogSessions({ id: 'local', coreId: 'core-a' }, [session])
    saveCatalogWorkspaces({ id: 'local', coreId: 'core-a' }, [workspace])

    expect(readCatalogCache({ id: 'local', coreId: 'core-a' })).toMatchObject({
      targetId: 'local', coreId: 'core-a', sessions: [session], workspaces: [workspace],
    })
    // 同一 target 换了内核：绝不跨内核复用。
    expect(readCatalogCache({ id: 'local', coreId: 'core-b' })).toBeNull()
    // 身份尚未确认（启动早期）时允许先按 targetId 读取。
    expect(readCatalogCache({ id: 'local' })?.sessions).toEqual([session])
    // 其他目标不共享缓存。
    expect(readCatalogCache({ id: 'remote-1', coreId: 'core-a' })).toBeNull()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('预设缓存按内核身份与工作区隔离，写操作后可整体失效', () => {
  try {
    saveCatalogPresets({ id: 'local', coreId: 'core-a' }, 'profer', [preset])
    expect(readCatalogPresets({ id: 'local', coreId: 'core-a' }, 'profer')?.presets).toEqual([preset])
    expect(readCatalogPresets({ id: 'local', coreId: 'core-b' }, 'profer')).toBeNull()
    expect(readCatalogPresets({ id: 'local', coreId: 'core-a' }, 'another')).toBeNull()
    invalidateCatalogPresets({ id: 'local' })
    expect(readCatalogPresets({ id: 'local', coreId: 'core-a' }, 'profer')).toBeNull()
    // 失效只影响预设，不连带清空会话目录。
    expect(readCatalogCache({ id: 'local', coreId: 'core-a' })?.sessions).toEqual([session])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
