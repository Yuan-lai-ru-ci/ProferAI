/**
 * 模型选择与验证工具
 *
 * 在协作委派时验证目标渠道和模型的可用性。
 */

import { delegationModelRecovery } from '@profer/agent-runtime/delegation-tools'
import { getVisibleChannelById } from './channel-manager'
import { DEFAULT_AGENT_RUNTIME, isChannelEnabledForRuntime } from '@profer/shared'
import type { AgentRuntime, ChannelModel, ProviderType } from '@profer/shared'

export interface AvailableAgentModel {
  id: string
  name: string
  source?: ChannelModel['source']
}

export interface AvailableAgentModelsForChannel {
  channelId: string
  channelName: string
  provider: ProviderType
  models: AvailableAgentModel[]
}

export function assertEnabledModelForChannel(input: {
  channelId?: string
  modelId?: string
  runtime?: AgentRuntime
  purpose: string
  delegation?: { triggeredBy?: 'user' | 'automation' | 'goal' | 'delegation'; continuing?: boolean }
}): string | undefined {
  if (input.modelId == null) return undefined
  const runtime = input.runtime ?? DEFAULT_AGENT_RUNTIME

  const modelId = input.modelId.trim()
  if (!modelId) {
    throw new Error(`${input.purpose}模型 ID 不能为空`)
  }
  if (!input.channelId) {
    throw new Error(`${input.purpose}需要可用的 channelId`)
  }

  const channelId = input.channelId
  const channel = getVisibleChannelById(channelId)
  const recovery = (models?: ChannelModel[]) => input.delegation
    ? `。${delegationModelRecovery({ ...input.delegation, channelId, modelId, models })}` : ''
  if (!channel || !isChannelEnabledForRuntime(channel, runtime)) {
    throw new Error(`${input.purpose}引用的渠道不存在、未启用或未开放 Agent: ${channelId}${recovery()}`)
  }

  const model = channel.models.find((item) => item.id === modelId && item.enabled)
  if (!model) {
    throw new Error(`${input.purpose}模型不属于当前渠道或未启用: ${modelId}${recovery(channel.models)}`)
  }

  return modelId
}

export function listEnabledAgentModelsForChannel(
  channelId: string | undefined,
  purpose: string,
  runtime: AgentRuntime = DEFAULT_AGENT_RUNTIME,
): AvailableAgentModelsForChannel {
  if (!channelId) {
    throw new Error(`${purpose}需要可用的 channelId`)
  }

  const channel = getVisibleChannelById(channelId)
  if (!channel || !isChannelEnabledForRuntime(channel, runtime)) {
    throw new Error(`${purpose}引用的渠道不存在、未启用或未开放 Agent: ${channelId}`)
  }

  return {
    channelId: channel.id,
    channelName: channel.name,
    provider: channel.provider,
    models: channel.models
      .filter((model) => model.enabled)
      .map((model) => ({
        id: model.id,
        name: model.name,
        source: model.source,
      })),
  }
}
