import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoreAgentRuntime } from './runtime'

// 全局记忆由 @profer/user-memory 统一实现；这里验证 Core 运行期确实将其装成领域操作。
test('Core 领域操作读写全局记忆，并沿用同一套路径与索引校验', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-core-global-memory-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
  try {
    expect(runtime.domainOperation.capabilities('owner')).toContain('domain.getGlobalMemorySummary.v1')
    // paired 只授予只读会话域操作，不暴露用户记忆。
    expect(runtime.domainOperation.capabilities('paired')).not.toContain('domain.getGlobalMemorySummary.v1')

    const summary = await runtime.domainOperation('getGlobalMemorySummary', []) as { indexExists: boolean; fileCount: number }
    expect(summary.indexExists).toBe(true)
    expect(summary.fileCount).toBeGreaterThan(0)
    const tree = await runtime.domainOperation('listGlobalMemoryFiles', []) as Array<{ relativePath: string; type: string }>
    expect(tree.some(node => node.relativePath === 'MEMORY.md' && node.type === 'file')).toBe(true)
    const index = await runtime.domainOperation('readGlobalMemoryFile', ['MEMORY.md']) as { relativePath: string; content: string; isText: boolean }
    expect(index).toMatchObject({ relativePath: 'MEMORY.md', isText: true })
    expect(index.content).toContain('全局记忆索引')

    await runtime.domainOperation('writeGlobalMemoryFile', ['notes/ideas.md', '# 想法\n\n- 用 Core 统一记忆读写'])
    expect(await runtime.domainOperation('readGlobalMemoryFile', ['notes/ideas.md'])).toMatchObject({ content: '# 想法\n\n- 用 Core 统一记忆读写' })
    const hits = await runtime.domainOperation('searchGlobalMemory', ['统一记忆']) as Array<{ relativePath: string }>
    expect(hits.map(hit => hit.relativePath)).toContain('notes/ideas.md')

    await runtime.domainOperation('deleteGlobalMemoryFile', ['notes/ideas.md'])
    await expect(runtime.domainOperation('readGlobalMemoryFile', ['notes/ideas.md'])).rejects.toThrow('全局记忆文件不存在')
    // 路径穿越、索引删除与非法参数都不会落到 500 分支之外。
    await expect(runtime.domainOperation('readGlobalMemoryFile', ['../escape.md'])).rejects.toThrow('全局记忆')
    await expect(runtime.domainOperation('deleteGlobalMemoryFile', ['MEMORY.md'])).rejects.toThrow('不能删除全局记忆索引')
    await expect(runtime.domainOperation('searchGlobalMemory', ['', 0])).rejects.toThrow('INVALID_DOMAIN_REQUEST')
    await expect(runtime.domainOperation('readGlobalMemoryFile', [42])).rejects.toThrow('INVALID_DOMAIN_REQUEST')
  } finally {
    await runtime.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})
