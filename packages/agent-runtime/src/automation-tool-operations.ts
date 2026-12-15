import type { AgentRuntime, AgentSessionMeta, Automation, CreateAutomationInput, UpdateAutomationInput } from '@profer/shared'
export interface AutomationAgentToolContext { sessionId: string; channelId: string; modelId?: string; agentRuntime?: AgentRuntime; workspaceId?: string; triggeredBy?: 'user' | 'automation' | 'delegation' | 'goal' }
export interface AutomationToolOperations {
 executionPreferences?(): import('@profer/shared').ExecutionPreferences | undefined
 listAutomations(): Automation[]
 getAutomation(id: string): Automation | undefined
 createAutomation(input: CreateAutomationInput): Automation
 updateAutomation(input: UpdateAutomationInput): Automation | undefined
 deleteAutomation(id: string): boolean
 runAutomationNow(id: string): Promise<unknown>
 broadcastAutomationsChanged(): void
 getAgentSessionMeta(id: string): AgentSessionMeta | undefined
}

/** 两种 Agent 工具使用相同的归属、默认模型和更新语义。 */
export function scopedAutomationTools(ctx: AutomationAgentToolContext, host: AutomationToolOperations): AutomationToolOperations {
  const get = (id: string) => {
    const item = host.getAutomation(id)
    if (item && item.workspaceId !== ctx.workspaceId) throw new Error('任务不属于当前工作区')
    return item
  }
  const requireTask = (id: string) => {
    const task = get(id)
    if (!task) throw new Error('定时任务不存在')
    return task
  }
  return {
    ...host,
    listAutomations: () => host.listAutomations().filter(item => item.workspaceId === ctx.workspaceId),
    getAutomation: get,
    createAutomation: input => {
      const prefs = host.executionPreferences?.()
      const workspace = input.modelPolicy === 'workspace' || (!input.boundSessionId && !input.modelPolicy && !!prefs?.automationModel)
      if (workspace && (input.boundSessionId || !prefs?.automationModel)) throw new Error('无法使用工作区默认模型，请检查会话绑定和执行偏好')
      return host.createAutomation({ ...input, workspaceId: ctx.workspaceId, sessionMode: input.sessionMode ?? prefs?.automationSession,
        ...(workspace ? { ...prefs?.automationModel, modelPolicy: 'workspace' } : {}) })
    },
    updateAutomation: input => {
      const task = requireTask(input.id)
      if (input.modelPolicy === 'workspace') {
        const route = host.executionPreferences?.()?.automationModel
        if (!route || (input.boundSessionId ?? task.boundSessionId)) throw new Error('无法使用工作区默认模型，请检查会话绑定和执行偏好')
        return host.updateAutomation({ ...input, ...route })
      }
      return host.updateAutomation(input)
    },
    deleteAutomation: id => host.deleteAutomation(requireTask(id).id),
    runAutomationNow: id => host.runAutomationNow(requireTask(id).id),
  }
}

export function taskModelInput(args: Record<string, unknown>): Pick<UpdateAutomationInput, 'channelId' | 'modelId' | 'modelPolicy'> {
  const { channelId, modelId, modelPolicy } = args
  if (channelId === undefined && modelId === undefined && modelPolicy === undefined) return {}
  if (modelPolicy === 'workspace' && channelId === undefined && modelId === undefined) return { modelPolicy }
  if (modelPolicy === 'workspace' || typeof channelId !== 'string' || typeof modelId !== 'string' || !channelId.trim() || !modelId.trim()) {
    throw new Error('固定模型需要完整渠道和型号，跟随工作区时请省略二者')
  }
  return { modelPolicy: 'fixed', channelId: channelId.trim(), modelId: modelId.trim() }
}
