import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentWorkspace } from '@profer/shared'
import { assertResourcePath } from './resource-paths'

/** Counts owned storage, not the project checkout, attachments on external mounts, or arbitrary user paths. */
export function readCoreStorageOverview(configDir: string, workspaceRoot: string, workspaces: readonly AgentWorkspace[]) {
  const projectRoots = workspaces.filter(ws => ws.storageMode === 'project' && ws.rootPath).map(ws => join(ws.rootPath!, '.profer'))
  const physicalFiles = new Set<string>(), categories = [
    { key: 'agent-sessions', label: 'Agent 会话', roots: [join(configDir, 'agent-sessions'), ...projectRoots.map(root => join(root, 'sessions'))] },
    { key: 'sdk-config', label: 'Core 运行数据', roots: ['sdk-config', 'core-runtime', 'chat-requests', 'retention', 'retired-data'].map(name => join(configDir, name)) },
    { key: 'agent-checkpoints', label: '会话检查点', roots: ['agent-checkpoints', 'pi-checkpoints', 'agent-rewind'].map(name => join(configDir, name)) },
    { key: 'workspaces', label: '工作区文件', roots: workspaces.map(ws => join(ws.storageMode === 'project' ? join(ws.rootPath!, '.profer') : join(workspaceRoot, ws.slug), 'workspace-files')) },
    { key: 'conversations', label: 'Chat 对话', roots: [join(configDir, 'conversations'), join(configDir, 'conversations.json')] },
    { key: 'attachments', label: '附件', roots: ['attachments', 'agent-attachment-backups', 'session-workspaces'].map(name => join(configDir, name)) },
    { key: 'session-blobs', label: '会话载荷', roots: [join(configDir, 'blobs'), ...projectRoots.map(root => join(root, 'blobs'))] },
    { key: 'temp-files', label: '临时文件', roots: [join(configDir, 'temp')] },
  ].map(({ roots, key, label }) => {
    let bytes = 0, count = 0
    const walk = (path: string) => {
      let item
      try { item = lstatSync(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
      if (item.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name))
      if (!item.isFile()) return
      const identity = `${item.dev}:${item.ino}`
      if (physicalFiles.has(identity)) return
      physicalFiles.add(identity); bytes += item.size; count++
    }
    for (const root of new Set(roots)) walk(assertResourcePath(root))
    // Overview is inventory only. It must never imply that an unclassified file is safe to collect.
    return { key, label, bytes, count, hasOrphans: false, orphanBytes: 0, orphanCount: 0 }
  })
  return { categories, totalBytes: categories.reduce((total, item) => total + item.bytes, 0), calculatedAt: Date.now() }
}
