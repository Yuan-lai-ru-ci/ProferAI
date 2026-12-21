import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import type { Channel } from '@profer/shared'
import { isAgentModelSelectionValid, resolveAgentModelSelection } from '@/lib/agent-channel-selection'

test('表单连接测试使用启用模型，只请求 Pi（不再请求 runtime=claude）；旧 claude/双引擎选择器已移除', () => {
  const form = readFileSync(new URL('./ChannelForm.tsx', import.meta.url), 'utf8')
  expect(form).toContain("const selectedModel = models.find((model) => model.enabled)?.id")
  expect(form).toContain('modelId: selectedModel')
  expect(form).toContain("const runtime: AgentRuntimeMode | undefined = piConsumesAnthropicEndpoint && !pendingConfirmation ? 'pi' : undefined")
  expect(form).toContain('...(runtime ? { runtime } : {}),')
  expect(form).toContain('...(runtime ? { agentBaseUrl: agentEndpoint } : {}),')
  // 不再并发多内核、不再请求已退役的 Claude 引擎。
  expect(form).not.toContain('Promise.all(runtimes.map(async (runtime)')
  expect(form).not.toContain("runtime === 'claude'")
  expect(form).not.toContain('runtime: \'claude\'')
  // 旧的双引擎开关、徽章与「用于 Agent」开关都已移除：配置并启用即同时用于 Chat 与 Agent。
  expect(form).not.toContain('label="Pi 模式"')
  expect(form).not.toContain('label="Claude 模式"')
  expect(form).not.toContain('label="用于 Agent"')
  expect(form).not.toContain('label="启用实验性 Agent"')
})

test('设备登出先确认且失败不会自动关闭确认框', () => {
  const page = readFileSync(new URL('./DevicesSettings.tsx', import.meta.url), 'utf8')
  expect(page).toContain('onClick={() => setRevokeTarget(d)}')
  expect(page).toContain('<AlertDialogTitle>登出此设备？')
  expect(page).toContain('event.preventDefault()')
  expect(page).toContain('if (revokeTarget) void handleRevoke(revokeTarget.id)')
})
test('官方分组保留所有渠道与停用模型的启停入口', () => {
  const panel = readFileSync(new URL('./ChannelSettings.tsx', import.meta.url), 'utf8')
  expect(panel).toContain('onToggleChannel={handleToggle}')
  expect(panel).toContain('onToggleModel={handleToggleModel}')
  expect(panel).toContain('checked={model.enabled}')
  expect(panel).toContain('checked={channel.enabled}')
  // 旧 Claude/Pi 徽章与「用于 Agent」开关已移除：启用开关同时控制 Chat 与 Agent。
  expect(panel).not.toContain('const supportsClaude = isChannelEnabledForRuntime(channel, \'claude\')')
  expect(panel).not.toContain('用于 Agent')
  expect(panel).not.toContain('AgentUsageControl')
  expect(panel).toContain('resolveAgentModelSelection(channels, runtime, agentChannelIds')
})

test('Given 所属Core有效渠道 When 校验历史绑定 Then 检查指定模型，历史 claude 绑定明确拒绝', () => {
  const view = readFileSync(new URL('../agent/AgentView.tsx', import.meta.url), 'utf8')
  // 接线守卫只盯实际校验调用；模型是否可用由下面的真实函数行为断言覆盖。
  expect(view).toMatch(/isAgentModelSelectionValid\(globalChannels,\s*sessionAgentRuntime,\s*effectiveAgentChannelIds,/)
  expect(view).toContain('const usesCoreCatalog = isRemoteCore')
  // 执行组件实际使用的目录选择表达式，避免复制分支实现后测试与接线脱节。
  // 所属 Core 目录取全部渠道（无桌面白名单），本机目录取 agentChannelIds。
  const expression = view.match(/\(\) => (usesCoreCatalog \? globalChannels\.map\(channel => channel\.id\) : agentChannelIds),/)?.[1]
  expect(expression).toBeDefined()
  const selectIds = new Function('usesCoreCatalog', 'globalChannels', 'agentChannelIds', `return ${expression}`) as (core: boolean, channels: Channel[], ids: string[]) => string[]
  const channel: Channel = { id: 'core-channel', name: 'Core', provider: 'anthropic', baseUrl: '', apiKey: '',
    enabled: true, createdAt: 0, updatedAt: 0, agentRuntimes: ['pi'],
    models: [{ id: 'bound-model', name: 'Bound', enabled: true }, { id: 'other-model', name: 'Other', enabled: true }] }
  const selection = { channelId: channel.id, modelId: 'bound-model' }
  // D02：Pi 是唯一执行内核，可用性只看渠道勾选的内核（agentRuntimes），不再依赖桌面渠道白名单。
  for (const usesCoreCatalog of [true, false]) {
    const ids = selectIds(usesCoreCatalog, [channel], ['desktop-channel'])
    expect(ids).toEqual(usesCoreCatalog ? [channel.id] : ['desktop-channel'])
    // 无论白名单命中与否，只看渠道自身是否启用 Pi：绑定都有效
    expect(isAgentModelSelectionValid([channel], 'pi', ids, selection)).toBe(true)
  }
  expect(isAgentModelSelectionValid([channel], 'pi', [channel.id], selection)).toBe(true)
  expect(isAgentModelSelectionValid([channel], 'pi', ['desktop-channel'], selection)).toBe(true)
  const unavailable = { ...channel, models: channel.models.map(model => ({ ...model, enabled: model.id !== 'bound-model' })) }
  expect(isAgentModelSelectionValid([unavailable], 'pi', [channel.id], selection)).toBe(false)
  expect(isAgentModelSelectionValid([channel], 'pi', [channel.id], { ...selection, modelId: 'missing' })).toBe(false)
  // 旧 claude 会话绑定（渠道与模型都启用）必须明确拒绝，不静默改绑到其它模型。
  expect(isAgentModelSelectionValid([channel], 'claude', [channel.id], selection)).toBe(false)
  expect(resolveAgentModelSelection([channel], 'pi', [channel.id], selection)).toEqual(selection)
  expect(resolveAgentModelSelection([channel], 'claude', [channel.id], selection)).toBeNull()
})

test('Given 绑定失效 When 选择器解析 Then 保留旧绑定供修复，不因刷新落到其它模型', () => {
  // 两个渠道，首选绑定失效、另一个渠道仍可用：解析结果为空，不回退到另一个渠道的模型。
  const first: Channel = { id: 'first', name: 'First', provider: 'openai', baseUrl: '', apiKey: '',
    enabled: true, createdAt: 0, updatedAt: 0, agentRuntimes: ['pi'],
    models: [{ id: 'first-model', name: 'FirstModel', enabled: false }] }
  const second: Channel = { id: 'second', name: 'Second', provider: 'deepseek', baseUrl: '', apiKey: '',
    enabled: true, createdAt: 0, updatedAt: 0, agentRuntimes: ['pi'],
    models: [{ id: 'second-model', name: 'SecondModel', enabled: true }] }
  const bound = { channelId: 'first', modelId: 'first-model' }
  for (let round = 0; round < 3; round += 1) {
    expect(resolveAgentModelSelection([first, second], 'pi', [], bound)).toBeNull()
  }
  // 只缺一个字段（模型）也不得改选其它模型
  expect(resolveAgentModelSelection([first, second], 'pi', [], { channelId: 'first', modelId: undefined })).toBeNull()
  // 首选恢复启用后可继续使用原绑定
  const restored = { ...first, models: [{ id: 'first-model', name: 'FirstModel', enabled: true }] }
  expect(resolveAgentModelSelection([restored, second], 'pi', [], bound)).toEqual(bound)
  // 全新无首选时才提议默认模型（Pi 优先 OpenAI 协议渠道）
  expect(resolveAgentModelSelection([first, second], 'pi', [], null)).toEqual({ channelId: 'second', modelId: 'second-model' })
})

test('历史 Agent metadata 缺模型时不会继承其它默认，不自动改写metadata', () => {
  const view = readFileSync(new URL('../agent/AgentView.tsx', import.meta.url), 'utf8')
  expect(view).toContain('sessionMeta ? sessionMetaChannelId ?? initialModel?.channelId ?? null')
  expect(view).toContain('sessionMeta ? sessionMeta.modelId ?? initialModel?.modelId ?? null')
  expect(view).not.toContain('自动补全会话模型持久化失败')
  expect(view).not.toContain('computedSelectedModel ?? stableSelectedModelRef.current')
})

test('目录已加载后失效模型不得继续显示上次缓存名称', () => {
  const selector = readFileSync(new URL('../chat/ModelSelector.tsx', import.meta.url), 'utf8')
  expect(selector).toContain('channelsLoaded ? currentModelInfo : null')
})
