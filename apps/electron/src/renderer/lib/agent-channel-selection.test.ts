import { describe, expect, test } from 'bun:test'
import type { Channel } from '@profer/shared'
import { resolveNewSessionDefault, isAgentModelSelectionValid, isHistoryExecutionAllowed, nextAgentChannelIdsAfterModelSelect, resolveAgentBindingState, resolveAgentModelSelection, resolveAgentRuntimeSelection, resolveAgentHistoryReadState } from './agent-channel-selection'

describe('历史会话模型有效性', () => {
  test('已停用模型不静默替换为其它模型', () => {
    const disabled = channel('openai', 'openai', ['gpt-5.5'])
    disabled.models[0]!.enabled = false
    expect(isAgentModelSelectionValid([disabled], 'pi', [], { channelId: 'openai', modelId: 'gpt-5.5' })).toBe(false)
  })
  test('已删除渠道报告无效', () => {
    expect(isAgentModelSelectionValid([], 'pi', [], { channelId: 'missing', modelId: 'model' })).toBe(false)
  })
  test('同一渠道 Pi 有效但 Claude 内核关闭时按会话 runtime 判断', () => {
    const enabled = { ...channel('openai', 'openai', ['model']), agentRuntimes: ['pi' as const] }
    expect(isAgentModelSelectionValid([enabled], 'pi', [], { channelId: 'openai', modelId: 'model' })).toBe(true)
    expect(isAgentModelSelectionValid([enabled], 'claude', [], { channelId: 'openai', modelId: 'model' })).toBe(false)
  })
  test('旧记录只勾了 claude 的启用渠道仍可用于 Pi；Claude 会话绑定仍拒绝', () => {
    const claudeOnly = { ...channel('claude-only', 'anthropic', ['model']), agentRuntimes: ['claude' as const] }
    expect(isAgentModelSelectionValid([claudeOnly], 'pi', ['claude-only'], { channelId: 'claude-only', modelId: 'model' })).toBe(true)
    expect(isAgentModelSelectionValid([claudeOnly], 'claude', ['claude-only'], { channelId: 'claude-only', modelId: 'model' })).toBe(false)
  })
  test('旧记录混合勾选保留 Pi 资格', () => {
    const mixed = { ...channel('mixed', 'anthropic', ['model']), agentRuntimes: ['pi' as const, 'claude' as const] }
    expect(isAgentModelSelectionValid([mixed], 'pi', [], { channelId: 'mixed', modelId: 'model' })).toBe(true)
  })
})
describe('会话绑定状态', () => {
  const enabled = channel('openai', 'openai', ['gpt-5.5'])
  const bound = { channelId: 'openai', modelId: 'gpt-5.5' }

  test('未绑定渠道时报告 unbound', () => {
    expect(resolveAgentBindingState([enabled], 'pi', [], null)).toBe('unbound')
    expect(resolveAgentBindingState([enabled], 'pi', [], {})).toBe('unbound')
  })

  test('渠道被删除时报告 channel_missing，而不是「没有可用模型」', () => {
    expect(resolveAgentBindingState([enabled], 'pi', [], { channelId: 'missing', modelId: 'gpt-5.5' })).toBe('channel_missing')
  })

  test('渠道被停用时报告 channel_disabled', () => {
    expect(resolveAgentBindingState([{ ...enabled, enabled: false }], 'pi', [], bound)).toBe('channel_disabled')
  })

  test('渠道在但绑定模型停用或内核不兼容时报告 model_unavailable', () => {
    const modelDisabled = { ...enabled, models: [{ id: 'gpt-5.5', name: 'gpt-5.5', enabled: false }] }
    expect(resolveAgentBindingState([modelDisabled], 'pi', [], bound)).toBe('model_unavailable')
    const piOnly = { ...enabled, agentRuntimes: ['pi' as const] }
    expect(resolveAgentBindingState([piOnly], 'claude', [], bound)).toBe('model_unavailable')
  })

  test('绑定有效时报告 ok', () => {
    expect(resolveAgentBindingState([enabled], 'pi', [], bound)).toBe('ok')
  })
})

function channel(id: string, provider: Channel['provider'], models: string[]): Channel {
  return {
    id,
    name: id,
    provider,
    baseUrl: '',
    apiKey: '',
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    models: models.map((modelId) => ({ id: modelId, name: modelId, enabled: true })),
  }
}

describe('原生Pi订阅不能由旧Claude白名单创造协议', () => {
  test('Codex/xAI即使在旧白名单中，Claude默认也不得选中', () => {
    expect(resolveAgentModelSelection([channel('codex', 'openai-codex', ['model'])], 'claude', ['codex'])).toBeNull()
    expect(resolveAgentModelSelection([channel('xai', 'xai', ['model'])], 'claude', ['xai'])).toBeNull()
  })
})

describe('nextAgentChannelIdsAfterModelSelect', () => {
  test('旧 Claude 选择不写入 Claude 白名单', () => {
    const channelIds = ['anthropic']
    expect(nextAgentChannelIdsAfterModelSelect(channelIds, 'kimi', 'claude')).toBe(channelIds)
  })

  test('Claude 也不追加新增渠道', () => {
    expect(nextAgentChannelIdsAfterModelSelect(['anthropic'], 'kimi', 'claude')).toEqual(['anthropic'])
  })

  test('keeps the list unchanged when Claude channel is already present', () => {
    const channelIds = ['anthropic', 'kimi']
    expect(nextAgentChannelIdsAfterModelSelect(channelIds, 'kimi', 'claude')).toBe(channelIds)
  })

  test('does not mark Pi-selected channels as Claude-compatible', () => {
    const channelIds = ['anthropic']
    expect(nextAgentChannelIdsAfterModelSelect(channelIds, 'openai-responses', 'pi')).toBe(channelIds)
  })

  test('does not migrate a Pi default channel into the Claude whitelist', () => {
    const channelIds: string[] = []
    expect(nextAgentChannelIdsAfterModelSelect(channelIds, 'openai-responses', 'pi')).toBe(channelIds)
  })
})

describe('resolveAgentModelSelection', () => {
  const channels = [
    channel('claude', 'anthropic', ['claude-sonnet-4-6']),
    channel('openai', 'openai', ['gpt-5.5']),
    channel('ollama', 'ollama', ['qwen3:8b']),
  ]

  test('Pi selects an OpenAI protocol model', () => {
    expect(resolveAgentModelSelection(channels, 'pi', ['claude'])).toEqual({
      channelId: 'openai',
      modelId: 'gpt-5.5',
    })
  })

  test('Claude 没有执行资格，不会自动选中任何模型', () => {
    expect(resolveAgentModelSelection([channels[2]!], 'claude', ['ollama'])).toBeNull()
    expect(resolveAgentModelSelection(channels, 'claude', ['claude'])).toBeNull()
  })

  test('给定失效的首选绑定 When 解析模型 Then 不落到其它模型（保留空结果供界面修复）', () => {
    const first = channel('openai', 'openai', ['gpt-5.5'])
    const second = channel('dev', 'deepseek', ['deepseek-flash'])
    // 首选渠道仍在，但绑定的模型被停用：不得改选其它渠道的模型
    const disabledModel = { ...first, models: [{ id: 'gpt-5.5', name: 'gpt-5.5', enabled: false }] }
    expect(resolveAgentModelSelection([disabledModel, second], 'pi', [], { channelId: 'openai', modelId: 'gpt-5.5' })).toBeNull()
    // 首选渠道模型全部停用：同样不落到其它渠道
    const allDisabled = { ...first, models: [{ id: 'gpt-5.5', name: 'gpt-5.5', enabled: false }] }
    expect(resolveAgentModelSelection([allDisabled, second], 'pi', [], { channelId: 'openai', modelId: 'gpt-5.5' })).toBeNull()
    // 首选渠道存在但模型已删除
    expect(resolveAgentModelSelection([first, second], 'pi', [], { channelId: 'openai', modelId: 'gone' })).toBeNull()
    // 首选渠道已删除
    expect(resolveAgentModelSelection([second], 'pi', [], { channelId: 'missing', modelId: 'gpt-5.5' })).toBeNull()
  })

  test('首选只缺一个字段时不得回退到其它模型，作为无效保留待修复', () => {
    const first = channel('openai', 'openai', ['gpt-5.5'])
    const second = channel('dev', 'deepseek', ['deepseek-flash'])
    expect(resolveAgentModelSelection([first, second], 'pi', [], { channelId: 'openai' })).toBeNull()
    expect(resolveAgentModelSelection([first, second], 'pi', [], { channelId: undefined, modelId: 'deepseek-flash' })).toBeNull()
    expect(resolveAgentModelSelection([first, second], 'pi', [], { channelId: '', modelId: 'deepseek-flash' })).toBeNull()
  })

  test('全新无首选时才按首选渠道提议默认模型', () => {
    const first = channel('openai', 'openai', ['gpt-5.5'])
    const second = channel('dev', 'deepseek', ['deepseek-flash'])
    expect(resolveAgentModelSelection([first, second], 'pi', [], null)).toEqual({ channelId: 'openai', modelId: 'gpt-5.5' })
    expect(resolveAgentModelSelection([first, second], 'pi', [])).toEqual({ channelId: 'openai', modelId: 'gpt-5.5' })
  })

  test('多次刷新保留失效绑定：目录重放不会把失效首选换成其它模型', () => {
    const first = channel('openai', 'openai', ['gpt-5.5'])
    const second = channel('dev', 'deepseek', ['deepseek-flash'])
    const current = { channelId: 'openai', modelId: 'gpt-5.5' }
    const live = { ...first, models: [{ id: 'gpt-5.5', name: 'gpt-5.5', enabled: false }] }
    for (let round = 0; round < 3; round += 1) {
      expect(resolveAgentModelSelection([live, second], 'pi', [], current)).toBeNull()
    }
    // 首选恢复启用后可继续使用原绑定
    expect(resolveAgentModelSelection([first, second], 'pi', [], current)).toEqual(current)
  })

  test('Pi keeps a Claude model as the current selection', () => {
    expect(resolveAgentModelSelection(channels, 'pi', ['claude'], {
      channelId: 'claude',
      modelId: 'claude-sonnet-4-6',
    })).toEqual({
      channelId: 'claude',
      modelId: 'claude-sonnet-4-6',
    })
  })

  test('Pi falls back to an Anthropic protocol model when no OpenAI model exists', () => {
    expect(resolveAgentModelSelection([channels[0]!], 'pi', [])).toEqual({
      channelId: 'claude',
      modelId: 'claude-sonnet-4-6',
    })
  })

  test('Pi keeps the current Claude model selection', () => {
    expect(resolveAgentModelSelection(channels, 'pi', [], {
      channelId: 'claude',
      modelId: 'claude-sonnet-4-6',
    })).toEqual({
      channelId: 'claude',
      modelId: 'claude-sonnet-4-6',
    })
  })

})

describe('resolveAgentRuntimeSelection 内核跟着渠道走', () => {
  const piOnly = { ...channel('deepseek', 'deepseek', ['deepseek-flash']), agentRuntimes: ['pi' as const] }
  const claudeCapable = { ...channel('claude', 'anthropic', ['claude-sonnet-4-6']), agentRuntimes: ['pi' as const, 'claude' as const] }

  test('默认 claude 但只有 Pi 渠道时回退 Pi，不再判定成没有 Agent 渠道', () => {
    expect(resolveAgentRuntimeSelection([piOnly], 'claude', [])).toEqual({
      runtime: 'pi',
      channelId: 'deepseek',
      modelId: 'deepseek-flash',
    })
  })

  test('当前内核有可用渠道时保持用户选择的内核', () => {
    expect(resolveAgentRuntimeSelection([piOnly, claudeCapable], 'pi', ['claude'])).toEqual({
      runtime: 'pi',
      channelId: 'deepseek',
      modelId: 'deepseek-flash',
    })
  })

  test('渠道全部停用时不回退 Claude，直接返回空；旧 claude 勾选的启用渠道仍按 Pi 选中', () => {
    const legacyEnabled = { ...channel('claude', 'anthropic', ['claude-sonnet-4-6']), agentRuntimes: ['claude' as const] }
    expect(resolveAgentRuntimeSelection([legacyEnabled], 'pi', [])).toEqual({ runtime: 'pi', channelId: 'claude', modelId: 'claude-sonnet-4-6' })
    expect(resolveAgentRuntimeSelection([{ ...legacyEnabled, enabled: false }], 'pi', [])).toBeNull()
  })

  test('两个内核都没有可用渠道时返回 null', () => {
    expect(resolveAgentRuntimeSelection([{ ...piOnly, enabled: false }], 'claude', [])).toBeNull()
    expect(resolveAgentRuntimeSelection([], 'claude', [])).toBeNull()
  })

  test('首选失效时不因内核回退改选其它模型，保留原绑定', () => {
    const first = channel('openai', 'openai', ['gpt-5.5'])
    const second = channel('dev', 'deepseek', ['deepseek-flash'])
    const current = { channelId: 'openai', modelId: 'gpt-5.5' }
    const live = { ...first, models: [{ id: 'gpt-5.5', name: 'gpt-5.5', enabled: false }] }
    expect(resolveAgentRuntimeSelection([live, second], 'pi', [], current)).toBeNull()
    expect(resolveAgentRuntimeSelection([live, second], 'claude', [], current)).toBeNull()
  })

  test('回退时沿用当前会话已绑定的渠道与模型', () => {
    expect(resolveAgentRuntimeSelection([piOnly], 'claude', [], {
      channelId: 'deepseek',
      modelId: 'deepseek-flash',
    })).toEqual({ runtime: 'pi', channelId: 'deepseek', modelId: 'deepseek-flash' })
  })
})


describe('历史身份只读分类（D02，原始字段在归一前判断）', () => {
  test('显式 pi 会话可写，旧 Claude 历史只读并另开 Pi', () => {
    expect(resolveAgentHistoryReadState({ agentRuntime: 'pi' })).toBe('writable')
    expect(resolveAgentHistoryReadState({ agentRuntime: 'claude' })).toBe('legacy-claude')
    expect(isHistoryExecutionAllowed('writable')).toBe(true)
    expect(isHistoryExecutionAllowed('legacy-claude')).toBe(false)
  })

  test('存量缺字段：只有未写入过执行证据的草稿才可写；带证据的缺字段只读待辨认', () => {
    // 全新/未写入 runtime 的草稿：可写（新建即 Pi）
    expect(resolveAgentHistoryReadState({ draft: true })).toBe('writable')
    expect(resolveAgentHistoryReadState({ draft: true, agentRuntimeLocked: false })).toBe('writable')
    // 缺字段且无「未写入草稿」标志：保守当旧记录，只读待辨认
    expect(resolveAgentHistoryReadState({})).toBe('unconfirmed')
    // 有原生执行证据却缺 runtime：只读待辨认
    expect(resolveAgentHistoryReadState({ sdkSessionId: 'sdk-1' })).toBe('unconfirmed')
    expect(resolveAgentHistoryReadState({ piSessionFile: '/tmp/pi.jsonl' })).toBe('unconfirmed')
    expect(resolveAgentHistoryReadState({ piEntryBindings: { 'u-1': 'entry-1' } })).toBe('unconfirmed')
    expect(resolveAgentHistoryReadState({ forkSourceSdkSessionId: 'sdk-2' })).toBe('unconfirmed')
    expect(resolveAgentHistoryReadState({ parentSessionId: 'parent' })).toBe('unconfirmed')
    expect(resolveAgentHistoryReadState({ sourceAutomationId: 'auto-1' })).toBe('unconfirmed')
    // 显式锁定（agentRuntimeLocked=true）但缺 runtime：只读待辨认，不能当新会话
    expect(resolveAgentHistoryReadState({ draft: true, agentRuntimeLocked: true, sdkSessionId: 'sdk-3' })).toBe('unconfirmed')
  })

  test('显式非 pi（含 null/空串）与未知值只读未确认，不归一为 pi', () => {
    for (const value of [null, '', 'unknown', 'claude-code', 1] as const) {
      expect(resolveAgentHistoryReadState({ agentRuntime: value })).toBe('unconfirmed')
      expect(isHistoryExecutionAllowed(resolveAgentHistoryReadState({ agentRuntime: value }))).toBe(false)
    }
  })
})


describe('先开空会话再配置首个渠道', () => {
  const fresh = { agentRuntime: 'pi', agentRuntimeLocked: false } as const
  const channels = [channel('first', 'deepseek', ['one', 'two'])]
  const preferred = { channelId: 'first', modelId: 'two' }
  test('目录到达后可直接用完整默认值；没有首选才提议首个模型', () => {
    expect(resolveNewSessionDefault(fresh, [], null, null)).toBeNull()
    expect(resolveNewSessionDefault(fresh, channels, null, null)).toEqual({ channelId: 'first', modelId: 'one' })
    expect(resolveNewSessionDefault(fresh, channels, 'first', 'two')).toEqual(preferred)
    expect(resolveNewSessionDefault(fresh, channels, 'first', null)).toBeNull()
    expect(resolveNewSessionDefault(fresh, channels, 'other', 'two')).toBeNull()
    expect(resolveNewSessionDefault(fresh, [{ ...channels[0]!, enabled: false }], null, null)).toBeNull()
    expect(resolveNewSessionDefault(fresh, [{ ...channels[0]!, agentRuntimes: ['claude'] }], null, null)).toEqual({ channelId: 'first', modelId: 'one' })
  })
  test('不可覆盖历史、部分绑定、已有执行记录或委派', () => {
    for (const item of [{ channelId: 'removed' }, { modelId: 'two' }, preferred, { agentRuntimeLocked: true },
      { agentRuntime: 'claude' as const }, { agentRuntime: undefined }, { sdkSessionId: 'native' }, { parentSessionId: 'p' }]) {
      expect(resolveNewSessionDefault({ ...fresh, ...item }, channels, 'first', 'two')).toBeNull()
    }
  })
})
