import { isChannelEnabledForRuntime, type AgentRuntime, type Channel, type ExecutionModelRoute } from '@profer/shared'

type CatalogChannel = Pick<Channel, 'id' | 'name' | 'provider' | 'enabled' | 'agentRuntimes' | 'agentExperimentalEnabled' | 'models'>
export type ModelChoice = { route: ExecutionModelRoute; label: string }

/** 仅展示候选，不替用户选择。目录尚未就绪与确实无可用模型必须分开。 */
export function modelChoices(channels: readonly CatalogChannel[] | undefined, runtime: AgentRuntime, original?: ExecutionModelRoute, preferred?: ExecutionModelRoute): ModelChoice[] | undefined {
  if (!channels) return undefined
  const choices: ModelChoice[] = []
  for (const channel of channels) {
    if (!isChannelEnabledForRuntime(channel, runtime)) continue
    for (const model of channel.models) {
      if (!model.enabled || (channel.id === original?.channelId && model.id === original.modelId)) continue
      const choice = { route: { channelId: channel.id, modelId: model.id }, label: `${channel.name} / ${model.name || model.id}` }
      if (channel.id === preferred?.channelId && model.id === preferred.modelId) choices.unshift(choice)
      else if (channel.id === original?.channelId && choices.length < 2) choices.push(choice)
    }
  }
  return choices.slice(0, 2)
}
