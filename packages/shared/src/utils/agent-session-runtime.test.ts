import { describe, expect, test } from 'bun:test'
import { AgentExecutionRejectedError, assertPiExecution, canSelectAgentSessionRuntime, classifyAgentHistory, resolveAgentRuntimeChannelConflict } from './agent-session-runtime'

describe('Pi 执行准入与存量历史分离', () => {
  test('新建允许省略，旧记录缺来源不能借默认值执行', () => {
    expect(assertPiExecution(undefined)).toBe('pi')
    expect(classifyAgentHistory(undefined)).toBe('unknown')
    expect(classifyAgentHistory('claude')).toBe('claude')
    expect(classifyAgentHistory('pi')).toBe('pi')
    expect(assertPiExecution('pi', classifyAgentHistory(undefined, 'pi'))).toBe('pi')
    expect(classifyAgentHistory(undefined, 'claude')).toBe('claude')
    expect(classifyAgentHistory('future', 'pi')).toBe('unknown')
    expect(classifyAgentHistory('pi', 'claude')).toBe('conflict')
    expect(classifyAgentHistory('claude', 'pi')).toBe('conflict')
  })

  test('显式非法请求和只读记录都不能被覆盖成 Pi', () => {
    for (const input of ['claude', '', null, false, 'other']) {
      expect(() => assertPiExecution(input, 'pi')).toThrow(AgentExecutionRejectedError)
    }
    for (const identity of ['unknown', 'conflict', 'claude'] as const) {
      expect(() => assertPiExecution('pi', identity)).toThrow(AgentExecutionRejectedError)
      expect(() => assertPiExecution(undefined, identity)).toThrow('新建')
    }
  })
})

describe('会话内核绑定策略', () => {
  test('旧会话缺省字段和未加载会话保持锁定，不跟随全局默认', () => {
    expect(canSelectAgentSessionRuntime(undefined)).toBe(false)
    expect(canSelectAgentSessionRuntime({})).toBe(false)
    expect(canSelectAgentSessionRuntime({ draft: false })).toBe(false)
  })

  test('新空会话与历史空草稿允许选择，明确锁定优先于草稿', () => {
    expect(canSelectAgentSessionRuntime({ agentRuntimeLocked: false })).toBe(true)
    expect(canSelectAgentSessionRuntime({ draft: true })).toBe(true)
    expect(canSelectAgentSessionRuntime({ draft: true, agentRuntimeLocked: true })).toBe(false)
  })

  test('原生恢复和分叉资产不能因草稿或未锁标记而换内核', () => {
    for (const assets of [
      { sdkSessionId: 'native' }, { piSessionFile: '/pi/session.jsonl' },
      { piEntryBindings: { message: 'entry' } }, { piFileCheckpoints: { entry: '/checkpoint' } },
      { forkSourceSdkSessionId: 'source' }, { forkSourceDir: '/source' },
      { resumeAtMessageUuid: 'resume' }, { parentSessionId: 'parent' },
      { explorationParentSessionId: 'source' }, { sourceAutomationId: 'automation' },
    ]) {
      expect(canSelectAgentSessionRuntime({ draft: true, agentRuntimeLocked: false, ...assets })).toBe(false)
    }
    expect(canSelectAgentSessionRuntime({ draft: true, piEntryBindings: {}, piFileCheckpoints: {} })).toBe(true)
  })
})

describe('会话内核与渠道一致性', () => {
  const piChannel = { name: 'DeepSeek', provider: 'deepseek' as const, enabled: true, agentRuntimes: ['pi' as const] }
  const legacyClaudeChannel = { name: '官方 Anthropic', provider: 'anthropic' as const, enabled: true, agentRuntimes: ['claude' as const] }
  const bothChannel = { name: '双内核', provider: 'zhipu' as const, enabled: true, agentRuntimes: ['pi' as const, 'claude' as const] }

  test('渠道配置并启用即可用于 Pi，旧勾选不拦截；旧会话只能另开 Pi', () => {
    expect(resolveAgentRuntimeChannelConflict({ sessionRuntime: 'pi', channel: piChannel, channelId: 'c1' })).toBeNull()
    expect(resolveAgentRuntimeChannelConflict({ sessionRuntime: 'pi', channel: bothChannel, channelId: 'c1' })).toBeNull()
    expect(resolveAgentRuntimeChannelConflict({ sessionRuntime: 'pi', channel: legacyClaudeChannel, channelId: 'c1' })).toBeNull()
    expect(resolveAgentRuntimeChannelConflict({ sessionRuntime: 'claude', channel: bothChannel, channelId: 'c1' })).toContain('新建 Pi 会话')
    expect(resolveAgentRuntimeChannelConflict({ sessionRuntime: 'claude', channel: piChannel, channelId: 'c1' }))
      .toContain('新建 Pi 会话')
  })

  test('只判内核：未指定渠道、渠道已不存在或已停用都不在这里拒绝', () => {
    // 渠道缺失/停用属于另一类失败（旧链 channel_not_found preflight、新链凭据解析），
    // 在这里判死会误伤拿不到渠道注册表的宿主（隔离测试、标题生成、渠道刚被删除）。
    expect(resolveAgentRuntimeChannelConflict({ sessionRuntime: 'pi', channel: legacyClaudeChannel })).toBeNull()
    expect(resolveAgentRuntimeChannelConflict({ sessionRuntime: 'pi', channel: undefined, channelId: 'gone' })).toBeNull()
    expect(resolveAgentRuntimeChannelConflict({ sessionRuntime: 'pi', channel: { ...legacyClaudeChannel, enabled: false }, channelId: 'c1' }))
      .toBeNull()
  })

  test('缺 agentRuntimes 的老渠道同样按启用状态放行', () => {
    const legacyPi = { name: '旧 DeepSeek', provider: 'deepseek' as const, enabled: true }
    const legacyAnthropic = { name: '旧 Anthropic', provider: 'anthropic' as const, enabled: true }
    expect(resolveAgentRuntimeChannelConflict({ sessionRuntime: 'pi', channel: legacyPi, channelId: 'c1' })).toBeNull()
    expect(resolveAgentRuntimeChannelConflict({ sessionRuntime: 'pi', channel: legacyAnthropic, channelId: 'c1' })).toBeNull()
    expect(resolveAgentRuntimeChannelConflict({ sessionRuntime: 'claude', channel: legacyAnthropic, channelId: 'c1' })).toContain('仅可查看')
  })
})
