import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChannelsConfig } from '@profer/shared'
import {
  assertEnabledModelForChannel,
  listEnabledAgentModelsForChannel,
} from './agent-model-selection'

const configDir = mkdtempSync(join(tmpdir(), 'profer-agent-model-selection-'))
const channelsPath = join(configDir, 'channels.json')
const originalConfigDir = process.env.PROFER_CONFIG_DIR

function writeChannels(agentRuntimes: Array<'pi' | 'claude'> = ['pi']): void {
  const config: ChannelsConfig = {
    version: 1,
    channels: [{
      id: 'pi-only-channel',
      name: 'Pi only',
      provider: 'custom',
      baseUrl: 'https://example.com/v1',
      agentBaseUrl: 'https://example.com/v1',
      apiKey: 'test-secret',
      models: [
        { id: 'enabled-model', name: 'Enabled model', enabled: true },
        { id: 'disabled-model', name: 'Disabled model', enabled: false },
      ],
      enabled: true,
      agentRuntimes,
      createdAt: 1,
      updatedAt: 1,
    }],
  }
  writeFileSync(channelsPath, JSON.stringify(config, null, 2), 'utf-8')
}

beforeEach(() => {
  process.env.PROFER_CONFIG_DIR = configDir
  writeChannels()
})

afterAll(() => {
  if (originalConfigDir === undefined) delete process.env.PROFER_CONFIG_DIR
  else process.env.PROFER_CONFIG_DIR = originalConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

describe('Agent 模型渠道校验', () => {
  test('Given 渠道只开放 Pi When 校验 Pi 模型 Then 允许使用', () => {
    expect(assertEnabledModelForChannel({
      channelId: 'pi-only-channel',
      modelId: 'enabled-model',
      runtime: 'pi',
      purpose: '测试 Pi 分叉',
    })).toBe('enabled-model')
  })

  test('Given 渠道只开放 Pi When 按 Claude 校验同一模型 Then 拒绝', () => {
    expect(() => assertEnabledModelForChannel({
      channelId: 'pi-only-channel',
      modelId: 'enabled-model',
      runtime: 'claude',
      purpose: '测试 Claude 委派',
    })).toThrow('未开放 Agent')
  })

  test('Given 未传 runtime When 校验模型 Then 按产品默认内核（Pi）校验', () => {
    expect(assertEnabledModelForChannel({
      channelId: 'pi-only-channel',
      modelId: 'enabled-model',
      purpose: '测试旧调用方',
    })).toBe('enabled-model')
  })

  test('Given 渠道只开放 Pi When 列出 Pi 模型 Then 仅返回启用模型', () => {
    expect(listEnabledAgentModelsForChannel('pi-only-channel', '测试 Pi 模型', 'pi')).toMatchObject({
      channelId: 'pi-only-channel',
      models: [{ id: 'enabled-model', name: 'Enabled model' }],
    })
  })

  test('Given 模型已停用 When 按 Pi 校验 Then 拒绝该模型', () => {
    expect(() => assertEnabledModelForChannel({
      channelId: 'pi-only-channel',
      modelId: 'disabled-model',
      runtime: 'pi',
      purpose: '测试 Pi 分叉',
    })).toThrow('模型不属于当前渠道或未启用')
  })

  test('委派询问只列出当前可用型号；定时触发不进入问答', () => {
    const input = { channelId: 'pi-only-channel', modelId: 'removed', runtime: 'pi', purpose: '创建协作子会话' } as const
    expect(() => assertEnabledModelForChannel({ ...input, delegation: { triggeredBy: 'user' } })).toThrow(/同渠道可用型号：\["enabled-model"\].*AskUserQuestion/)
    expect(() => assertEnabledModelForChannel({ ...input, delegation: { triggeredBy: 'automation' } })).toThrow('不等待问答')
    expect(() => assertEnabledModelForChannel({ ...input, delegation: { continuing: true } })).toThrow('保留原会话')
  })

  test('Given 渠道同时开放 Pi 与 Claude When 按 Claude 校验 Then 拒绝且 Pi 仍可用', () => {
    writeChannels(['pi', 'claude'])
    expect(() => assertEnabledModelForChannel({
      channelId: 'pi-only-channel',
      modelId: 'enabled-model',
      runtime: 'claude',
      purpose: '测试 Claude 委派',
    })).toThrow('未开放 Agent')
    expect(() => listEnabledAgentModelsForChannel('pi-only-channel', '测试 Claude 模型', 'claude'))
      .toThrow('未开放 Agent')
    expect(assertEnabledModelForChannel({
      channelId: 'pi-only-channel',
      modelId: 'enabled-model',
      runtime: 'pi',
      purpose: '测试 Pi 委派',
    })).toBe('enabled-model')
  })

  test('Given 渠道仅留旧 Claude 勾选 When 按 Pi 校验 Then 放行；按 Claude 校验仍拒绝', () => {
    writeChannels(['claude'])
    expect(assertEnabledModelForChannel({
      channelId: 'pi-only-channel', modelId: 'enabled-model', runtime: 'pi', purpose: '测试 Pi 委派',
    })).toBe('enabled-model')
    expect(listEnabledAgentModelsForChannel('pi-only-channel', '测试 Pi 模型')).toMatchObject({ channelId: 'pi-only-channel' })
    expect(() => assertEnabledModelForChannel({
      channelId: 'pi-only-channel', modelId: 'enabled-model', runtime: 'claude', purpose: '测试 Claude 委派',
    })).toThrow('未开放 Agent')
  })

  test('Given 渠道未明确记录内核 Then 启用即可用于 Pi（含 xAI），Claude 仍拒绝', () => {
    process.env.PROFER_CONFIG_DIR = configDir
    writeFileSync(join(configDir, 'channels.json'), JSON.stringify({
      version: 1,
      channels: [
        { id: 'legacy-default', name: 'Legacy', provider: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'test-secret', enabled: true, createdAt: 1, updatedAt: 1, models: [{ id: 'enabled-model', name: 'Enabled model', enabled: true }] },
        { id: 'legacy-xai', name: 'Legacy xAI', provider: 'xai', baseUrl: 'https://api.x.ai/v1', apiKey: 'test-secret', enabled: true, createdAt: 1, updatedAt: 1, models: [{ id: 'enabled-model', name: 'Enabled model', enabled: true }] },
      ],
    }))
    expect(assertEnabledModelForChannel({ channelId: 'legacy-default', modelId: 'enabled-model', purpose: '缺省内核推导' })).toBe('enabled-model')
    expect(assertEnabledModelForChannel({ channelId: 'legacy-xai', modelId: 'enabled-model', runtime: 'pi', purpose: '缺省内核推导' })).toBe('enabled-model')
    expect(() => assertEnabledModelForChannel({ channelId: 'legacy-xai', modelId: 'enabled-model', runtime: 'claude', purpose: '缺省内核推导' })).toThrow('未开放 Agent')
  })
})
