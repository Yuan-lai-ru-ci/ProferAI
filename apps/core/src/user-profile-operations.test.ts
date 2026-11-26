import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoreAgentRuntime } from './runtime'

test('Core 领域操作读写用户档案，并拒绝未知字段', async () => {
  const root = mkdtempSync(join(tmpdir(), 'profer-core-profile-'))
  const runtime = createCoreAgentRuntime({ host: '127.0.0.1', port: 0, configDir: root, workspaceRoot: join(root, 'workspaces') })
  try {
    expect(runtime.domainOperation.capabilities('owner')).toContain('domain.getUserProfile.v1')
    expect(runtime.domainOperation.capabilities('owner')).toContain('domain.updateUserProfile.v1')
    expect(runtime.domainOperation.capabilities('paired')).not.toContain('domain.updateUserProfile.v1')

    const initial = await runtime.domainOperation('getUserProfile', []) as { userName: string; avatar: string }
    expect(initial.userName).toBeString()
    expect(initial.avatar).toBeString()

    const updated = await runtime.domainOperation('updateUserProfile', [{ userName: '  测试用户  ' }]) as { userName: string; avatar: string }
    expect(updated.userName).toBe('测试用户')
    // 合并更新：未提供的字段沿用旧值。
    expect(updated.avatar).toBe(initial.avatar)
    expect(await runtime.domainOperation('getUserProfile', [])).toEqual(updated)

    await expect(runtime.domainOperation('updateUserProfile', [{ userName: '   ' }])).rejects.toThrow('用户名无效')
    await expect(runtime.domainOperation('updateUserProfile', [{ nickname: 'x' }])).rejects.toThrow('未知的用户档案字段')
    await expect(runtime.domainOperation('updateUserProfile', [{}])).rejects.toThrow('没有可更新的用户档案字段')
    await expect(runtime.domainOperation('updateUserProfile', ['bad'])).rejects.toThrow('用户档案更新参数无效')
  } finally {
    await runtime.shutdown()
    rmSync(root, { recursive: true, force: true })
  }
})
